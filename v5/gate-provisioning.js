import { createPublicKey, sign } from 'node:crypto';
import { canonical } from '../shared.js';
import { boundAuthorization, verifyBoundRecoveryRecord } from './bound-recovery.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { GATE_CONTEXT_DOMAIN, gateBinding } from '../web/v2-gate-context.js';

export function provisionGateContext(state, storeId, deviceId, handoffId, issuerKeyId, privateKey, now) {
  const deny = () => { throw Error('V2_GATE_CONTEXT_UNAVAILABLE'); };
  const device = state.devices[deviceId];
  const row = state.recoveryHandoffs[handoffId];
  if (!device || device.status !== 'ACTIVE' || device.closed || device.gateClosed || !row || row.grant?.payload?.version !== 2 ||
      row.status !== 'HANDOFF_COMMITTED' || row.deviceId !== deviceId) deny();

  const bound = boundAuthorization(state, row.authorizationId);
  const pass = state.recoveryPasses[row.recoveryPassId];
  const ownership = state.recoveryHandoffBindings[row.originalPassId];
  const receipt = state.recoveryHandoffOperations[row.operationId];
  const person = bound?.authorization.passengers.find(p => p.passId === row.originalPassId);
  const issuance = pass && state.recoveryPassOperations[pass.operationId];
  const passBinding = person && state.recoveryPassBindings[`${row.authorizationId}#${person.passengerId}`];
  if (!person || !pass || !ownership || !receipt || !issuance ||
      passBinding?.recoveryPassId !== row.recoveryPassId ||
      ownership.handoffId !== handoffId || ownership.ownershipId !== row.ownershipId ||
      ownership.authorizationId !== row.authorizationId || ownership.recoveryPassId !== row.recoveryPassId ||
      canonical(device.configurationIdentity) !== canonical(bound.identity) ||
      !bound.config.departures.find(d => d.id === device.departureId)?.gates.some(g => g.id === device.gateId)) deny();

  const pool = recoveryPoolAvailability(state, bound.config, device.departureId);
  if (!pool.eligible || !pool.conserved || pool.committed < bound.authorization.capacity.seats) deny();

  const binding = {
    authorizationId: row.authorizationId,
    authorizationCommitRevision: bound.authorization.commitRevision,
    capacityCommitmentId: `CAPACITYCOMMIT#${row.authorizationId}`,
    recoveryPassId: row.recoveryPassId,
    originalPassId: person.passId,
    originalDepartureId: person.originalDepartureId,
    passengerId: person.passengerId,
    recoveryDepartureId: device.departureId,
    configurationIdentity: bound.identity,
    handoffId,
    operationId: row.operationId,
    ownershipId: ownership.ownershipId,
    quantity: 1,
    deviceId,
    devicePublicKey: device.publicKey,
    gateId: device.gateId,
    enrollmentEpoch: device.enrollmentRevision,
  };
  const passEnvelope = {payload: pass.payload, signature: pass.signature};
  const trust = new Map([[issuerKeyId, createPublicKey(privateKey)]]);
  if (!receipt.result.handoffs.some(grant => canonical(grant) === canonical(row.grant)) ||
      !issuance.result.passes.some(entry => canonical(entry) === canonical(passEnvelope)) ||
      !verifyBoundRecoveryRecord('pass', passEnvelope, trust, gateBinding(binding, 'pass')).authentic ||
      !verifyBoundRecoveryRecord('grant', row.grant, trust, binding).authentic ||
      !Number.isSafeInteger(now) || now < pass.payload.notBefore || now >= pass.payload.expiresAt) deny();

  const payload = {version: 1, storeId, issuerKeyId, issuedAt: now,
    expiresAt: Math.min(now + 300_000, pass.payload.expiresAt), binding,
    historicalConfiguration: bound.config};
  const signature = sign(null, Buffer.from(`${GATE_CONTEXT_DOMAIN}\n${canonical(payload)}`), privateKey).toString('base64');
  return {context: {payload, signature}, pass: passEnvelope, grant: row.grant};
}
