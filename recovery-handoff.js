import { createHash, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { canonical } from './shared.js';
import { getPassengerRecoveryAuthorization, evaluatePassengerRecoveryEligibility } from './passenger-recovery/authorization.js';
import { getRecoveryPassIssuance, verifyRecoveryPass, recoveryIssuerKeyIdFor } from './recovery-pass.js';
import { recoveryPoolAvailability } from './recovery-pool.js';

export const RECOVERY_HANDOFF_PROTOCOL = 'YATRASEAL_RECOVERY_BOARDING_GRANT';
export const RECOVERY_HANDOFF_DOMAIN = 'YATRASEAL:RECOVERY_BOARDING_HANDOFF:V1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const signedBytes = payload => Buffer.from(`${RECOVERY_HANDOFF_DOMAIN}\n${canonical(payload)}`);
const opDigest = request => hash({ operationId: request.operationId, authorizationId: request.authorizationId, gateId: request.gateId, deviceId: request.deviceId });
const keys = state => { state.recoveryHandoffs ||= {}; state.recoveryHandoffOperations ||= {}; state.recoveryHandoffBindings ||= {}; state.recoveryAdmissions ||= {}; };
const payloadKeys = ['authorizationCommitRevision','authorizationId','capacityCommitmentId','deviceId','domain','enrollmentEpoch','gateId','handoffId','issuerKeyId','issuedAt','operationId','originalDepartureId','originalPassId','ownershipId','ownershipRevision','passengerId','protocol','quantity','recoveryDepartureId','recoveryPassId','version'];

export function recoveryOwnershipRevision(state, config) {
  const pool = recoveryPoolAvailability(state, config, 'DEMO-RECOVERY-001');
  return hash({ pool: { capacity: pool.capacity, available: pool.available, committed: pool.committed, eligible: pool.eligible, conserved: pool.conserved },
    authorizations: Object.values(state.passengerRecoveryAuthorizations || {}).filter(a => a.recoveryDepartureId === 'DEMO-RECOVERY-001').map(a => ({ authorizationId: a.authorizationId, commitRevision: a.commitRevision, seats: a.capacity?.seats, passStatus: a.passStatus })),
    handoffs: Object.values(state.recoveryHandoffs || {}).map(h => ({ handoffId: h.handoffId, recoveryPassId: h.recoveryPassId, authorizationId: h.authorizationId, deviceId: h.deviceId, status: h.status })) });
}

export function validateRecoveryHandoffGrant(grant) {
  const p = grant?.payload;
  if (!grant || typeof grant !== 'object' || Array.isArray(grant) || !p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).sort().join('|') !== payloadKeys.slice().sort().join('|')) return false;
  return p.protocol === RECOVERY_HANDOFF_PROTOCOL && p.domain === RECOVERY_HANDOFF_DOMAIN && p.version === 1 && UUID.test(p.handoffId || '') && UUID.test(p.operationId || '') && UUID.test(p.authorizationId || '') && UUID.test(p.deviceId || '') && UUID.test(p.ownershipId || '') && UUID.test(p.recoveryPassId || '') && p.capacityCommitmentId === `CAPACITYCOMMIT#${p.authorizationId}` && /^YS-[A-Z0-9-]{4,40}$/.test(p.originalPassId || '') && /^PAX-[A-Z0-9][A-Z0-9_-]{0,59}$/.test(p.passengerId || '') && p.originalDepartureId === 'DEMO-WINTER-001' && p.recoveryDepartureId === 'DEMO-RECOVERY-001' && /^[A-Z][A-Z0-9-]*$/.test(p.gateId || '') && Number.isSafeInteger(p.enrollmentEpoch) && p.enrollmentEpoch >= 1 && p.quantity === 1 && /^[0-9a-f]{64}$/.test(p.authorizationCommitRevision || '') && /^[0-9a-f]{64}$/.test(p.ownershipRevision || '') && /^[a-zA-Z0-9._-]{1,64}$/.test(p.issuerKeyId || '') && Number.isSafeInteger(p.issuedAt) && typeof grant.signature === 'string' && Buffer.from(grant.signature, 'base64').length === 64 && Buffer.from(grant.signature, 'base64').toString('base64') === grant.signature;
}

export function verifyRecoveryHandoffGrant(grant, trustedIssuerKeys) {
  if (!validateRecoveryHandoffGrant(grant)) return { authentic: false, errorCode: 'MALFORMED_RECOVERY_HANDOFF_GRANT' };
  const trusted = trustedIssuerKeys instanceof Map ? trustedIssuerKeys.get(grant.payload.issuerKeyId) : trustedIssuerKeys?.[grant.payload.issuerKeyId];
  if (!trusted) return { authentic: false, errorCode: 'UNKNOWN_RECOVERY_ISSUER' };
  try { return verify(null, signedBytes(grant.payload), trusted.type === 'public' ? trusted : createPublicKey(trusted), Buffer.from(grant.signature, 'base64')) ? { authentic: true } : { authentic: false, errorCode: 'RECOVERY_HANDOFF_SIGNATURE_INVALID' }; }
  catch { return { authentic: false, errorCode: 'RECOVERY_HANDOFF_SIGNATURE_INVALID' }; }
}

function existingClosure(state, deviceId) {
  return Object.values(state.signedRecords || {}).some(row => row.record?.body?.deviceId === deviceId && row.record.body.type === 'GATE_CLOSURE' && row.record.body.payload?.closed === true);
}

export function commitRecoveryCapacityHandoff(state, request, privateKey, issuerPublicKey, at = Date.now(), config) {
  keys(state);
  if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).sort().join('|') !== ['authorizationId','deviceId','gateId','operationId'].sort().join('|') || !UUID.test(request.operationId || '') || !UUID.test(request.authorizationId || '') || !UUID.test(request.deviceId || '') || !/^[A-Z][A-Z0-9-]*$/.test(request.gateId || '') || !Number.isSafeInteger(at) || !privateKey) return { accepted: false, errorCode: 'MALFORMED_RECOVERY_HANDOFF' };
  const digest = opDigest(request), prior = state.recoveryHandoffOperations[request.operationId];
  if (prior) {
    if (prior.requestDigest !== digest || prior.authorizationId !== request.authorizationId || !prior.result) return { accepted: false, errorCode: 'RECOVERY_HANDOFF_OPERATION_ID_CONFLICT' };
    if (prior.result.handoffs.some(item => state.recoveryHandoffs[item.payload.handoffId]?.grant?.signature !== item.signature || !verifyRecoveryHandoffGrant(item, { [item.payload.issuerKeyId]: issuerPublicKey }).authentic)) return { accepted: false, errorCode: 'RECOVERY_HANDOFF_STATE_INCONSISTENT' };
    return { ...structuredClone(prior.result), retry: true };
  }
  const authResult = getPassengerRecoveryAuthorization(state, request.authorizationId);
  if (!authResult) return { accepted: false, errorCode: 'AUTHORIZATION_NOT_FOUND' };
  if (!authResult.accepted) return { accepted: false, errorCode: 'AUTHORIZATION_STATE_INCONSISTENT' };
  const authorization = state.passengerRecoveryAuthorizations[request.authorizationId];
  if (authorization.status !== 'AUTHORIZED_CAPACITY_COMMITTED' || authorization.passStatus !== 'ISSUED' || authorization.recoveryDepartureId !== 'DEMO-RECOVERY-001') return { accepted: false, errorCode: 'RECOVERY_AUTHORIZATION_NOT_HANDOFF_READY' };
  const commitmentId = `CAPACITYCOMMIT#${authorization.authorizationId}`;
  if (authorization.capacity?.owner !== 'CENTRAL_RECOVERY' || authorization.capacity?.departureId !== authorization.recoveryDepartureId || authorization.capacity?.seats !== authorization.passengers.length || !authorization.commitRevision) return { accepted: false, errorCode: 'RECOVERY_CAPACITY_COMMITMENT_INVALID' };
  const passes = getRecoveryPassIssuance(state, authorization.authorizationId, issuerPublicKey);
  if (!passes?.accepted || passes.passStatus !== 'ISSUED' || passes.passes.length !== authorization.passengers.length) return { accepted: false, errorCode: 'RECOVERY_PASS_ISSUANCE_INVALID' };
  const passByPassenger = new Map(passes.passes.map(envelope => [envelope.payload.passengerId, envelope]));
  if (authorization.passengers.some(person => { const p = passByPassenger.get(person.passengerId)?.payload; return !p || p.authorizationId !== authorization.authorizationId || p.originalPassId !== person.passId || p.capacityCommitmentId !== commitmentId || p.recoveryDepartureId !== authorization.recoveryDepartureId || !verifyRecoveryPass(passByPassenger.get(person.passengerId), { [p.issuerKeyId]: issuerPublicKey }, at).authentic; })) return { accepted: false, errorCode: 'RECOVERY_PASS_BINDING_INVALID' };
  if (authorization.passengers.some(person => state.recoveryHandoffBindings[person.passId] || state.recoveryAdmissions && Object.values(state.recoveryAdmissions).some(row => row.event?.recoveryPassId === passByPassenger.get(person.passengerId)?.payload.recoveryPassId))) return { accepted: false, errorCode: 'RECOVERY_RIGHT_ALREADY_HANDED_OFF' };
  const device = state.devices?.[request.deviceId];
  if (!device) return { accepted: false, errorCode: 'UNKNOWN_RECOVERY_DESTINATION_DEVICE' };
  if (device.status !== 'ACTIVE' || device.departureId !== authorization.recoveryDepartureId || device.gateId !== request.gateId || !Number.isSafeInteger(device.enrollmentRevision) || device.enrollmentRevision < 1 || device.enrollmentRevision > 1 && !device.ownershipId || existingClosure(state, device.deviceId)) return { accepted: false, errorCode: 'RECOVERY_DESTINATION_NOT_ELIGIBLE' };
  const pool = recoveryPoolAvailability(state, config, authorization.recoveryDepartureId);
  if (!pool.eligible || !pool.conserved || pool.committed < authorization.capacity.seats) return { accepted: false, errorCode: 'RECOVERY_CAPACITY_OWNERSHIP_INCONSISTENT' };
  const originalEnvelopes = authorization.passengers.map(person => ({ passengerId: person.passengerId, envelope: person.originalEnvelope }));
  if (originalEnvelopes.some(x => !x.envelope)) return { accepted: false, errorCode: 'ORIGINAL_ENTITLEMENT_EVIDENCE_MISSING' };
  const eligible = evaluatePassengerRecoveryEligibility(state, { entitlements: originalEnvelopes }, issuerPublicKey, { config, now: at });
  if (!eligible.accepted || eligible.entitlements.length !== originalEnvelopes.length || eligible.entitlements.some(x => x.status !== 'PROVABLY_INACTIVE')) return { accepted: false, errorCode: 'ORIGINAL_ENTITLEMENT_NOT_PROVABLY_INACTIVE' };
  const ownershipRevision = recoveryOwnershipRevision(state, config), keyId = recoveryIssuerKeyIdFor(privateKey), grantRows = [];
  for (const person of authorization.passengers) {
    const pass = passByPassenger.get(person.passengerId), handoffId = randomUUID(), ownershipId = randomUUID();
    const payload = { protocol: RECOVERY_HANDOFF_PROTOCOL, version: 1, domain: RECOVERY_HANDOFF_DOMAIN, handoffId, operationId: request.operationId, authorizationId: authorization.authorizationId, recoveryPassId: pass.payload.recoveryPassId, originalPassId: person.passId, originalDepartureId: person.originalDepartureId, recoveryDepartureId: authorization.recoveryDepartureId, capacityCommitmentId: commitmentId, passengerId: person.passengerId, gateId: device.gateId, deviceId: device.deviceId, enrollmentEpoch: device.enrollmentRevision, ownershipId, quantity: 1, authorizationCommitRevision: authorization.commitRevision, ownershipRevision, issuerKeyId: keyId, issuedAt: at };
    const grant = { payload, signature: sign(null, signedBytes(payload), privateKey).toString('base64') };
    if (!validateRecoveryHandoffGrant(grant) || !verifyRecoveryHandoffGrant(grant, { [keyId]: createPublicKey(privateKey) }).authentic) return { accepted: false, errorCode: 'RECOVERY_HANDOFF_GRANT_INVALID' };
    grantRows.push({ handoffId, authorizationId: authorization.authorizationId, operationId: request.operationId, requestDigest: digest, recoveryPassId: pass.payload.recoveryPassId, originalPassId: person.passId, passengerId: person.passengerId, capacityCommitmentId: commitmentId, gateId: device.gateId, deviceId: device.deviceId, enrollmentEpoch: device.enrollmentRevision, ownershipId, status: 'HANDOFF_COMMITTED', grant, committedAt: new Date(at).toISOString(), activationEventId: null, admissionEventId: null });
  }
  const result = { accepted: true, operationId: request.operationId, authorizationId: authorization.authorizationId, status: 'HANDOFF_COMMITTED_AWAITING_ACTIVATION', handoffs: grantRows.map(row => row.grant) };
  for (const row of grantRows) { state.recoveryHandoffs[row.handoffId] = row; state.recoveryHandoffBindings[row.originalPassId] = { authorizationId: row.authorizationId, handoffId: row.handoffId, recoveryPassId: row.recoveryPassId, ownershipId: row.ownershipId }; }
  state.recoveryHandoffOperations[request.operationId] = { operationId: request.operationId, authorizationId: request.authorizationId, requestDigest: digest, result };
  return structuredClone(result);
}

export function recoveryHandoffsForDevice(state, deviceId) {
  if (!UUID.test(deviceId || '')) return { accepted: false, errorCode: 'MALFORMED_DEVICE_ID' };
  const device = state.devices?.[deviceId];
  if (!device) return { accepted: false, errorCode: 'UNKNOWN_RECOVERY_DESTINATION_DEVICE' };
  return { accepted: true, deviceId, grants: Object.values(state.recoveryHandoffs || {}).filter(row => row.deviceId === deviceId).map(row => { const pass = state.recoveryPasses?.[row.recoveryPassId]; return { handoffId: row.handoffId, status: row.status, grant: row.grant, pass: pass ? { payload: pass.payload, signature: pass.signature } : null }; }) };
}

export function recoveryHandoffStatus(state, authorizationId) {
  if (!UUID.test(authorizationId || '')) return null;
  const rows = Object.values(state.recoveryHandoffs || {}).filter(row => row.authorizationId === authorizationId);
  return rows.length ? { authorizationId, status: rows.every(row => row.status === 'RECONCILED') ? 'RECONCILED' : rows.some(row => row.status === 'GATE_ACTIVATED') ? 'PARTIALLY_OR_FULLY_ACTIVATED' : 'HANDOFF_COMMITTED_AWAITING_ACTIVATION', members: rows.map(row => ({ passengerId: row.passengerId, recoveryPassId: row.recoveryPassId, handoffId: row.handoffId, gateId: row.gateId, deviceId: row.deviceId, enrollmentEpoch: row.enrollmentEpoch, status: row.status, activationEventId: row.activationEventId, admissionEventId: row.admissionEventId })) } : null;
}
