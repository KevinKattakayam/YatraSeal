import { generateKeyPairSync } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { CONFIG } from '../config.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { newReplacementChallenge, enrollDevice, deviceKeyId } from '../device-registry.js';
import { commitReplacement, replacementPayload, unallocatedBalance, verifyReplacementGrant } from '../replacement.js';
import { capacityUncertainty, openRecovery } from '../recovery.js';
import { departureAssurance } from '../assurance.js';
import { applySignedRecord } from '../signed-reconciliation.js';
import { ownershipKey, replacementWorkspace, ownedAdmissionDecision, ownedAccounting } from '../ownership.js';

export const REPLACEMENT_SCENARIOS = Object.freeze(['replacement_zero_enrollment', 'replacement_unallocated_reserved', 'replacement_default_no_capacity', 'replacement_uncertain_source_rejected', 'replacement_wrong_device', 'replacement_wrong_epoch', 'replacement_exact_grant_retry', 'replacement_double_funding_blocked', 'replacement_historical_owner_preserved', 'replacement_assurance_incomplete', 'replacement_signature_tamper', 'replacement_reservation_conserved', 'replacement_reserve_recovery_end_to_end']);
async function runReserveRecoveryScenario(seed) {
  const started = performance.now(), at = '2026-12-17T00:00:00.000Z', departureId = 'DEMO-RECOVERY-001', checks = [], timeline = []; let serial = seed;
  const id = () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`;
  const check = (id, pass) => checks.push({ id, status: pass ? 'PASS' : 'FAIL' });
  const log = (type, accounting) => timeline.push({ sequence: timeline.length + 1, at, gateId: 'A', departureId, type, reason: null, accounting });
  const issuer = generateKeyPairSync('ed25519'), originalKeys = await createGateKeys(), originalId = id(), recoveryId = id(), deviceId = id(), ownershipId = id();
  const original = { deviceId: originalId, gateId: 'A', departureId, enrollmentRevision: 1, publicKey: originalKeys.publicKey, keyId: deviceKeyId(originalKeys.publicKey), status: 'ACTIVE', sequence: 0, digest: null, allocationRevision: 0 };
  const state = { devices: { [originalId]: original }, events: {}, claims: {}, conflicts: {}, signedRecords: {}, recoveryCases: {}, replacementGrants: {}, challenges: {} };
  const originalEvent = { eventId: id(), departureId, gateId: 'A', allocationVersion: 1, kind: 'MANUAL', passId: null, occurredAt: at, envelope: null, reason: 'DEMO_SCENARIO' };
  const originalRecord = await signHistoryEvent(original, originalKeys.privateKey, 1, null, 'MANUAL', originalEvent, 0);
  check('ORIGINAL_ADMISSION', (await applySignedRecord(state, originalRecord, issuer.privateKey, at)).status === 'SYNCED_OK'); original.status = 'QUARANTINED';
  log('ORIGINAL_DEVICE_UNAVAILABLE', { confirmedPhysical: 1, originalUncertain: 9 });
  const recovery = openRecovery(state, { recoveryId, deviceId: originalId, departureId, gateId: 'A', failureClass: 'DEVICE_UNAVAILABLE', source: 'OPERATOR_REPORTED' }, { events: Object.values(state.events).map(r => r.event), transfers: [], checkpoints: [], devices: Object.values(state.devices), signedHistory: Object.values(state.signedRecords).map(r => ({ deviceId: r.record.body.deviceId, eventId: r.record.body.eventId })) }, at);
  const challenge = newReplacementChallenge(state, { deviceId, ownershipId, recoveryId, departureId, gateId: 'A' }, Date.parse(at)); state.challenges[challenge.challengeId] = challenge;
  const keys = await createGateKeys(), enrolled = await enrollDevice(state, challenge.challengeId, keys.publicKey, await proveEnrollment(challenge, keys.privateKey), Date.parse(at) + 1);
  const identity = { ...enrolled, privateKey: keys.privateKey, status: 'ACTIVE' }, scope = { departureId, gateId: 'A', deviceId, enrollmentEpoch: enrolled.enrollmentRevision, ownershipId };
  const workspace = replacementWorkspace(scope, identity, { spki: 'synthetic-key' });
  check('ZERO_ALLOCATION', workspace.assigned === 0 && ownedAdmissionDecision([], workspace, { ownershipKey: ownershipKey(scope), deviceId, gateId: 'A', departureId, kind: 'MANUAL' }) === 'ZERO_ALLOCATION');
  const request = { grantId: id(), departureId, gateId: 'A', deviceId, ownershipId, recoveryId, source: { kind: 'UNALLOCATED' }, amount: 3, allocationRevision: 1 };
  const grant = commitReplacement(state, request, state.devices[deviceId], recovery, issuer.privateKey, at);
  check('RESERVE_COMMITTED_ONCE', grant.status === 'COMMITTED_UNACTIVATED' && commitReplacement(state, request, state.devices[deviceId], recovery, issuer.privateKey, at).retry === true);
  const activation = await signHistoryEvent(identity, keys.privateKey, 1, null, 'REPLACEMENT_ACTIVATION', { eventId: id(), grantId: request.grantId, ownershipId, amount: 3, allocationRevision: 1 }, 1);
  check('ACTIVATION_CONFIRMED', (await applySignedRecord(state, activation, issuer.privateKey, at)).status === 'SYNCED_OK');
  check('ACTIVATION_RETRY_IDEMPOTENT', (await applySignedRecord(state, activation, issuer.privateKey, at)).verification === 'EXACT_RETRY' && state.replacementGrants[request.grantId].payload.amount === 3);
  const active = { ...workspace, assigned: 3, grantId: request.grantId, allocationRevision: 1 }, local = [];
  log('REPLACEMENT_ACTIVATED', { originalUncertain: 9, replacementAssigned: 3 });
  for (let sequence = 2; sequence <= 4; sequence++) { const event = { eventId: id(), ownershipKey: workspace.ownershipKey, ownershipId, deviceId, departureId, gateId: 'A', allocationVersion: 1, kind: 'MANUAL', passId: null, occurredAt: at, envelope: null, reason: 'DEMO_SCENARIO' }; check(`LOCAL_ADMISSION_${sequence}`, ownedAdmissionDecision(local, active, event) === null); local.push(event); const signed = await signHistoryEvent(identity, keys.privateKey, sequence, state.devices[deviceId].digest, 'MANUAL', event, 1); check(`CENTRAL_ADMISSION_${sequence}`, (await applySignedRecord(state, signed, issuer.privateKey, at)).status === 'SYNCED_OK'); log('REPLACEMENT_PHYSICAL_ADMISSION', { replacementPhysical: local.length, replacementRemaining: ownedAccounting(local, active).remaining }); }
  check('ALLOCATION_EXHAUSTED', ownedAdmissionDecision(local, active, { ...local[0], eventId: id() }) === 'ALLOCATION_EXHAUSTED');
  const data = { departureId, events: Object.values(state.events).map(r => r.event), devices: Object.values(state.devices), recoveryCases: Object.values(state.recoveryCases), replacementGrants: Object.values(state.replacementGrants), signedHistory: Object.values(state.signedRecords).map(r => ({ deviceId: r.record.body.deviceId, gateId: r.record.body.gateId, departureId, eventId: r.record.body.eventId, sequence: r.record.body.sequence, digest: r.record.digest, previousDigest: r.record.body.previousDigest, type: r.record.body.type })) };
  const bounds = capacityUncertainty(data), report = departureAssurance({ ...data, now: at });
  check('CROSS_EPOCH_CONSERVATION', bounds.conserved && bounds.confirmedPhysical === 4 && bounds.replacementAssigned === 3 && bounds.unallocated === 0);
  check('ORIGINAL_UNCERTAINTY_PRESERVED', bounds.gates[0].uncertain === 9 && bounds.stranded === 9);
  check('ASSURANCE_NOT_FALSELY_RECONCILED', report.verdict !== 'RECONCILED' && report.discrepancies.some(d => d.code === 'RECOVERY_UNRESOLVED'));
  log('ACCOUNTING_EVALUATED', { verdict: report.verdict, confirmedPhysical: bounds.confirmedPhysical, uncertain: bounds.uncertain });
  return { scenario: 'replacement_reserve_recovery_end_to_end', seed, status: checks.every(c => c.status === 'PASS') ? 'PASS' : 'FAIL', checks, report: { capacity: bounds.capacity, centralPhysical: bounds.confirmedPhysical, uncertain: bounds.uncertain, replacementAssigned: bounds.replacementAssigned, unallocated: bounds.unallocated, verdict: report.verdict }, gates: bounds.gates, timeline, durationMs: Number((performance.now() - started).toFixed(3)), simulation: true };
}
export async function runReplacementScenario(name, seed = 4171) {
  if (!REPLACEMENT_SCENARIOS.includes(name)) throw Error('Unknown replacement scenario');
  if (name === 'replacement_reserve_recovery_end_to_end') return runReserveRecoveryScenario(seed);
  const started = performance.now(), checks = [], timeline = [], at = '2026-12-17T00:00:00.000Z';
  let serial = seed;
  const id = () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`;
  const check = (id, pass) => checks.push({ id, status: pass ? 'PASS' : 'FAIL' });
  const original = { deviceId: id(), gateId: 'A', departureId: 'DEMO-WINTER-001', enrollmentRevision: 1, status: 'QUARANTINED' };
  const recovery = { recoveryId: id(), deviceId: original.deviceId, gateId: 'A', departureId: original.departureId, status: 'RECOVERY_BLOCKED' };
  const state = { devices: { [original.deviceId]: original }, recoveryCases: { [recovery.recoveryId]: recovery }, challenges: {}, replacementGrants: {} };
  const keys = await createGateKeys();
  const scope = { deviceId: id(), ownershipId: id(), recoveryId: recovery.recoveryId, gateId: 'A', departureId: original.departureId };
  const challenge = newReplacementChallenge(state, scope, Date.parse(at)); state.challenges[challenge.challengeId] = challenge;
  const device = await enrollDevice(state, challenge.challengeId, keys.publicKey, await proveEnrollment(challenge, keys.privateKey), Date.parse(at) + 1);
  timeline.push({ sequence: 1, at, gateId: 'A', departureId: original.departureId, type: 'REPLACEMENT_ENROLLED_ZERO_ALLOCATION', reason: null, accounting: { originalAllocation: 12, replacementSpendable: 0 } });
  const config = { departures: [{ ...CONFIG.departures[0], capacity: 22 }] }, issuer = generateKeyPairSync('ed25519');
  const request = { grantId: id(), ownershipId: scope.ownershipId, deviceId: device.deviceId, recoveryId: recovery.recoveryId, departureId: original.departureId, gateId: 'A', source: { kind: 'UNALLOCATED' }, amount: 2, allocationRevision: 1 };
  const grant = () => commitReplacement(state, request, device, recovery, issuer.privateKey, at, config);
  if (name === 'replacement_zero_enrollment') check('ZERO_ALLOCATION', device.status === 'PENDING_REPLACEMENT' && device.baseAllocation === 0 && state.devices[original.deviceId].status === 'QUARANTINED');
  if (name === 'replacement_unallocated_reserved') { const g = grant(); check('RESERVED_NOT_SPENDABLE', g.status === 'COMMITTED_UNACTIVATED' && unallocatedBalance(config, original.departureId, Object.values(state.replacementGrants)).available === 0 && device.baseAllocation === 0); }
  if (name === 'replacement_default_no_capacity') check('DEFAULT_FULLY_ALLOCATED', (() => { try { commitReplacement(state, request, device, recovery, issuer.privateKey, at); return false; } catch (e) { return e.message === 'INDEPENDENT_CAPACITY_UNAVAILABLE'; } })());
  if (name === 'replacement_uncertain_source_rejected') check('UNCERTAIN_SOURCE_REJECTED', (() => { try { replacementPayload({ ...request, source: { kind: 'UNCERTAIN' } }, device, recovery, config); return false; } catch (e) { return e.message === 'INVALID_REPLACEMENT_REQUEST'; } })());
  if (name === 'replacement_wrong_device') check('DEVICE_BINDING', (() => { try { replacementPayload({ ...request, deviceId: id() }, device, recovery, config); return false; } catch (e) { return e.message === 'INVALID_REPLACEMENT_REQUEST'; } })());
  if (name === 'replacement_wrong_epoch') check('EPOCH_BINDING', (() => { try { replacementPayload(request, { ...device, enrollmentRevision: 1 }, recovery, config); return false; } catch (e) { return e.message === 'INVALID_REPLACEMENT_REQUEST'; } })());
  if (name === 'replacement_exact_grant_retry') { grant(); check('EXACT_RETRY_NO_EXTRA_SEATS', grant().retry === true && Object.keys(state.replacementGrants).length === 1); }
  if (name === 'replacement_double_funding_blocked') { grant(); check('SECOND_GRANT_BLOCKED', (() => { try { commitReplacement(state, { ...request, grantId: id() }, device, recovery, issuer.privateKey, at, config); return false; } catch (e) { return e.message === 'INVALID_REPLACEMENT_REQUEST'; } })()); }
  if (name === 'replacement_historical_owner_preserved') { grant(); check('ORIGINAL_UNCERTAINTY_RETAINED', state.devices[original.deviceId].status === 'QUARANTINED' && capacityUncertainty({ config, devices: Object.values(state.devices), replacementGrants: Object.values(state.replacementGrants) }).gates[0].maximumPhysical === 12); }
  if (name === 'replacement_assurance_incomplete') { grant(); const report = departureAssurance({ config, devices: Object.values(state.devices), recoveryCases: [recovery], replacementGrants: Object.values(state.replacementGrants), now: at }); check('NOT_RECONCILED', report.verdict !== 'RECONCILED' && report.discrepancies.some(d => d.code === 'REPLACEMENT_GRANT_UNACTIVATED')); }
  if (name === 'replacement_signature_tamper') { const g = grant(), publicKey = await crypto.subtle.importKey('spki', issuer.publicKey.export({ type: 'spki', format: 'der' }), 'Ed25519', false, ['verify']); check('DOMAIN_SIGNATURE', await verifyReplacementGrant(g, publicKey) && !await verifyReplacementGrant({ ...g, payload: { ...g.payload, amount: 1 } }, publicKey)); }
  if (name === 'replacement_reservation_conserved') { grant(); const b = capacityUncertainty({ config, devices: Object.values(state.devices), replacementGrants: Object.values(state.replacementGrants) }); check('RESERVATION_CONSERVED', b.conserved && b.pendingReplacementGrants === 2 && b.unallocated === 0 && b.uncertain === 20); }
  const b = capacityUncertainty({ config, devices: Object.values(state.devices), replacementGrants: Object.values(state.replacementGrants) });
  check('CAPACITY_CONSERVATION', b.conserved && b.pendingReplacementGrants + b.uncertain + b.unallocated === 22);
  return { scenario: name, seed, status: checks.every(c => c.status === 'PASS') ? 'PASS' : 'FAIL', checks, report: { capacity: b.capacity, centralPhysical: b.confirmedPhysical, uncertain: b.uncertain, pendingReplacementGrants: b.pendingReplacementGrants, unallocated: b.unallocated }, gates: b.gates.map(g => ({ gateId: g.gateId, assigned: g.assigned, physical: g.confirmedPhysical, remaining: g.assigned - g.confirmedPhysical, state: 'SIMULATED' })), timeline, durationMs: Number((performance.now() - started).toFixed(3)), simulation: true };
}
