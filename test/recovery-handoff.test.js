import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalRepository } from '../local-repository.js';
import { CONFIG } from '../config.js';
import { canonical } from '../shared.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { planPassengerRecovery } from '../passenger-recovery.js';
import { recoveryIssuerKeyIdFor, verifyRecoveryPass } from '../recovery-pass.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { verifyRecoveryHandoffGrant } from '../recovery-handoff.js';
import { recoveryRightMatchesPass } from '../web/recovery-protocol.js';
import { capacityUncertainty } from '../recovery.js';
import { encodePass, decodePass, qrSvg } from '../web/qr.js';

const NOW = Date.parse('2026-12-19T12:00:00.000Z'), AT = new Date(NOW).toISOString();
const issuer = generateKeyPairSync('ed25519'), publicKey = issuer.publicKey.export({ type: 'spki', format: 'pem' });
const pid = 'PAX-SYN-HANDOFF-001';
const passengerPass = () => {
  const payload = { version: 1, keyId: 'demo-1', passId: `YS-${randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase()}`, departureId: 'DEMO-WINTER-001', allocationVersion: 1, allowedGates: ['A'], expiresAt: NOW + 86400000, recoveryPassengerId: pid };
  return { payload, signature: sign(null, Buffer.from(canonical(payload)), issuer.privateKey).toString('base64') };
};
async function fixture({ issuePass = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ys-m11c1-')), path = join(dir, 'state.json'), repo = new LocalRepository(path, CONFIG);
  const close = await closeGate(repo, 'A');
  const destination = await enroll(repo, 'A', 'DEMO-RECOVERY-001');
  const envelope = passengerPass();
  const evaluation = await repo.evaluatePassengerRecoveryEligibility({ entitlements: [{ passengerId: pid, envelope }] }, publicKey, NOW);
  const net = { departures: [{ id: 'DEMO-RECOVERY-001', locationId: 'KEDARNATH', departureAt: 500, deadline: 700, status: 'CONFIRMED', capacity: evaluation.capacity.available, confirmed: evaluation.capacity.available, reserved: 0, used: 0, assistance: ['WHEELCHAIR', 'MEDICAL'], walkMinutes: 0, travelMinutes: 30, risk: 1 }] };
  const requests = [{ id: 'REQ-SYN-HANDOFF-001', passengerIds: [pid], origin: 'KEDARNATH', originalDepartureId: 'DEMO-WINTER-001', readyAt: 100, maxWait: 1000, maxWalk: 0, maxTransferWait: 1000, reason: 'CANCELLED', groupPolicy: 'KEEP_TOGETHER', requiredAssistance: [] }];
  const plan = planPassengerRecovery(net, requests);
  const input = { operationId: randomUUID(), expectedCapacityRevision: evaluation.capacity.revision, proposal: { network: net, requests, plan, evidenceRevisions: { [pid]: evaluation.entitlements[0].evidenceRevision } }, entitlements: [{ passengerId: pid, envelope }] };
  const authorization = await repo.authorizePassengerRecovery(input, publicKey, AT);
  assert.equal(authorization.accepted, true, JSON.stringify(authorization));
  const issued = issuePass ? await repo.issuePassengerRecoveryPasses({ operationId: randomUUID(), authorizationId: authorization.authorizationId }, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW) : null;
  if (issuePass) assert.equal(issued.accepted, true, JSON.stringify(issued));
  return { dir, path, repo, close, destination, authorization, issued, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
async function enroll(repo, gateId, departureId) {
  const keys = await createGateKeys(), challenge = await repo.createDeviceChallenge({ deviceId: randomUUID(), gateId, departureId }, NOW);
  await repo.enrollDevice(challenge.challengeId, keys.publicKey, await proveEnrollment(challenge, keys.privateKey), NOW + 1);
  return { keys, device: await repo.getDevice(challenge.deviceId) };
}
async function closeGate(repo, gateId) {
  const keys = await createGateKeys(), challenge = await repo.createDeviceChallenge({ deviceId: randomUUID(), gateId, departureId: 'DEMO-WINTER-001' }, NOW);
  const device = await repo.enrollDevice(challenge.challengeId, keys.publicKey, await proveEnrollment(challenge, keys.privateKey), NOW + 1);
  const closed = await signHistoryEvent(device, keys.privateKey, 1, null, 'GATE_CLOSURE', { eventId: randomUUID(), closed: true });
  assert.equal((await repo.applySignedBatch([closed], publicKey)).results[0].verification, 'VALID_EVENT');
  const allocation = CONFIG.departures[0].gates.find(g => g.id === gateId).allocation;
  const cp = { gateId, departureId: 'DEMO-WINTER-001', allocationVersion: 1, allocationRevision: 0, assigned: allocation, revision: 1, closed: true, physical: 0, verified: 0, manual: 0, observations: 0, pending: 0, pendingEventIds: [], eventIds: [], at: AT };
  const checkpoint = await signHistoryEvent(device, keys.privateKey, 2, closed.digest, 'CHECKPOINT', { eventId: randomUUID(), checkpoint: cp });
  assert.equal((await repo.applySignedBatch([checkpoint], publicKey)).results[0].verification, 'VALID_EVENT');
  assert.equal((await repo.putCheckpoint({ ...cp, deviceId: device.deviceId, enrollmentRevision: 1, historyEventId: checkpoint.body.eventId, historySequence: 2, historyDigest: checkpoint.digest })).status, 'CHECKPOINT_STORED');
  return { device: await repo.getDevice(device.deviceId), keys };
}
async function handoff(f, override = {}) {
  return f.repo.commitRecoveryCapacityHandoff({ operationId: randomUUID(), authorizationId: f.authorization.authorizationId, gateId: 'A', deviceId: f.destination.device.deviceId, ...override }, issuer.privateKey, publicKey, NOW + 1000);
}

test('H01/H11 valid issued authorization gets signed entitlement-specific handoff without changing recovery-pool conservation', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const before = recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig);
  const result = await handoff(f); assert.equal(result.accepted, true, JSON.stringify(result));
  const after = recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig);
  assert.equal(after.capacity, before.capacity); assert.equal(after.committed, before.committed); assert.equal(after.available, before.available);
  const grant = result.handoffs[0]; assert.equal(verifyRecoveryHandoffGrant(grant, { [grant.payload.issuerKeyId]: publicKey }).authentic, true);
  assert.equal(verifyRecoveryPass(f.issued.passes[0], { [f.issued.passes[0].payload.issuerKeyId]: publicKey }, NOW).admissionEligible, false);
  assert.deepEqual(decodePass(encodePass(f.issued.passes[0])), f.issued.passes[0]); assert.match(qrSvg(f.issued.passes[0]), /<svg/);
});
test('H13/H18 exact retry after repository reconstruction returns the same signed grant', async t => {
  const f = await fixture(); t.after(f.cleanup); const request = { operationId: randomUUID(), authorizationId: f.authorization.authorizationId, gateId: 'A', deviceId: f.destination.device.deviceId };
  const first = await f.repo.commitRecoveryCapacityHandoff(request, issuer.privateKey, publicKey, NOW + 1000);
  const rebuilt = new LocalRepository(f.path), retry = await rebuilt.commitRecoveryCapacityHandoff(request, issuer.privateKey, publicKey, NOW + 9000);
  assert.equal(retry.accepted, true, JSON.stringify(retry)); assert.equal(retry.retry, true); assert.deepEqual(retry.handoffs, first.handoffs);
});
test('H14 operation identity reuse with a changed request is rejected', async t => {
  const f = await fixture(); t.after(f.cleanup); const request = { operationId: randomUUID(), authorizationId: f.authorization.authorizationId, gateId: 'A', deviceId: f.destination.device.deviceId };
  assert.equal((await f.repo.commitRecoveryCapacityHandoff(request, issuer.privateKey, publicKey, NOW + 1000)).accepted, true);
  assert.equal((await f.repo.commitRecoveryCapacityHandoff({ ...request, gateId: 'B' }, issuer.privateKey, publicKey, NOW + 1000)).errorCode, 'RECOVERY_HANDOFF_OPERATION_ID_CONFLICT');
});
test('H03/H04/H07 unissued, unknown authorization and unknown device fail closed', async t => {
  const f = await fixture({ issuePass: false }); t.after(f.cleanup);
  assert.equal((await f.repo.commitRecoveryCapacityHandoff({ operationId: randomUUID(), authorizationId: f.authorization.authorizationId, gateId: 'A', deviceId: f.destination.device.deviceId }, issuer.privateKey, publicKey, NOW + 1000)).errorCode, 'RECOVERY_AUTHORIZATION_NOT_HANDOFF_READY');
  assert.equal((await f.repo.commitRecoveryCapacityHandoff({ operationId: randomUUID(), authorizationId: randomUUID(), gateId: 'A', deviceId: f.destination.device.deviceId }, issuer.privateKey, publicKey, NOW + 1000)).errorCode, 'AUTHORIZATION_NOT_FOUND');
  const issued = await fixture(); t.after(issued.cleanup);
  assert.equal((await issued.repo.commitRecoveryCapacityHandoff({ operationId: randomUUID(), authorizationId: issued.authorization.authorizationId, gateId: 'A', deviceId: randomUUID() }, issuer.privateKey, publicKey, NOW + 1000)).errorCode, 'UNKNOWN_RECOVERY_DESTINATION_DEVICE');
});
test('H08/H09 incorrect destination scope and closed recovery device reject', async t => {
  const f = await fixture(); t.after(f.cleanup);
  assert.equal((await handoff(f, { gateId: 'B' })).errorCode, 'RECOVERY_DESTINATION_NOT_ELIGIBLE');
  const close = await signHistoryEvent(f.destination.device, f.destination.keys.privateKey, 1, null, 'GATE_CLOSURE', { eventId: randomUUID(), closed: true });
  assert.equal((await f.repo.applySignedBatch([close], publicKey)).results[0].verification, 'VALID_EVENT');
  assert.equal((await handoff(f)).errorCode, 'RECOVERY_DESTINATION_NOT_ELIGIBLE');
});
test('handoff rechecks current departure, device status and closure evidence', async t => {
  const stale = await fixture(); t.after(stale.cleanup);
  await stale.repo.mutate(state => { state.checkpoints = {}; });
  assert.equal((await handoff(stale)).errorCode, 'ORIGINAL_ENTITLEMENT_NOT_PROVABLY_INACTIVE');

  const wrongScope = await fixture(); t.after(wrongScope.cleanup);
  await wrongScope.repo.mutate(state => { state.devices[wrongScope.destination.device.deviceId].departureId = 'DEMO-WINTER-001'; });
  assert.equal((await handoff(wrongScope)).errorCode, 'RECOVERY_DESTINATION_NOT_ELIGIBLE');

  const retired = await fixture(); t.after(retired.cleanup);
  await retired.repo.mutate(state => { state.devices[retired.destination.device.deviceId].status = 'RETIRED'; });
  assert.equal((await handoff(retired)).errorCode, 'RECOVERY_DESTINATION_NOT_ELIGIBLE');

  const mismatched = await fixture(); t.after(mismatched.cleanup);
  await mismatched.repo.mutate(state => { state.passengerRecoveryAuthorizations[mismatched.authorization.authorizationId].recoveryDepartureId = 'DEMO-WINTER-001'; });
  assert.notEqual((await handoff(mismatched)).accepted, true);
});
test('H15 competing destinations cannot receive the same entitlement right', async t => {
  const f = await fixture(); t.after(f.cleanup); const other = await enroll(f.repo, 'B', 'DEMO-RECOVERY-001'), request = { authorizationId: f.authorization.authorizationId, gateId: 'A', deviceId: f.destination.device.deviceId };
  const a = f.repo.commitRecoveryCapacityHandoff({ ...request, operationId: randomUUID() }, issuer.privateKey, publicKey, NOW + 1000);
  const b = f.repo.commitRecoveryCapacityHandoff({ ...request, gateId: 'B', deviceId: other.device.deviceId, operationId: randomUUID() }, issuer.privateKey, publicKey, NOW + 1000);
  const results = await Promise.all([a, b]); assert.equal(results.filter(x => x.accepted).length, 1); assert.ok(results.some(x => x.errorCode === 'RECOVERY_RIGHT_ALREADY_HANDED_OFF'));
});
test('H17 persistence failure commits neither handoff nor operation receipt', async t => {
  let reject = true; const f = await fixture(); t.after(f.cleanup);
  const failed = new LocalRepository(f.path, CONFIG, { persistState: async () => { if (reject) { reject = false; throw Error('INJECTED_HANDOFF_PERSISTENCE_FAILURE'); } const { writeFile, rename, mkdir } = await import('node:fs/promises'); await mkdir(f.dir, { recursive: true }); await writeFile(`${f.path}.tmp`, JSON.stringify(await f.repo.read())); await rename(`${f.path}.tmp`, f.path); } });
  const request = { operationId: randomUUID(), authorizationId: f.authorization.authorizationId, gateId: 'A', deviceId: f.destination.device.deviceId };
  await assert.rejects(() => failed.commitRecoveryCapacityHandoff(request, issuer.privateKey, publicKey, NOW + 1000), /INJECTED_HANDOFF_PERSISTENCE_FAILURE/);
  assert.equal((await f.repo.read()).recoveryHandoffs && Object.keys((await f.repo.read()).recoveryHandoffs).length, 0);
});
test('H58/H59 handoff API requires operator and AWS capability stays disabled', async t => {
  const f = await fixture(); t.after(f.cleanup); const { createApplication } = await import('../application.js');
  const app = createApplication({ repository: f.repo, privateKey: issuer.privateKey, mode: 'local', auth: { operator: 'synthetic-operator-token-0123456789', gate: 'synthetic-gate-token-0123456789' } });
  const req = { operationId: randomUUID(), authorizationId: f.authorization.authorizationId, gateId: 'A', deviceId: f.destination.device.deviceId };
  assert.equal((await app({ method: 'POST', path: '/api/passenger-recovery/handoffs', headers: { 'x-demo-gate-token': 'synthetic-gate-token-0123456789' }, body: JSON.stringify(req) })).status, 403);
  const aws = createApplication({ repository: {}, privateKey: issuer.privateKey, mode: 'aws', auth: { operator: 'synthetic-operator-token-0123456789' } });
  assert.equal((await aws({ method: 'POST', path: '/api/passenger-recovery/handoffs', headers: { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' }, body: JSON.stringify(req) })).status, 501);
});
test('H56 recovery pool ownership is not reclaimed for issued or handed-off rights', async t => {
  const f = await fixture(); t.after(f.cleanup); const before = recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig); await handoff(f); const after = recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig); assert.equal(after.available, before.available); assert.equal(capacityUncertainty({ config: f.repo.capacityConfig, departureId: 'DEMO-RECOVERY-001' }).uncertain, 17);
});
test('H41-H54 activation and recovery admission reconcile once without ordinary admission or claim duplication', async t => {
  const f = await fixture(); t.after(f.cleanup); const grantResult = await handoff(f), grant = grantResult.handoffs[0], p = grant.payload, repo = f.repo;
  const activationPayload = { eventId: randomUUID(), kind: 'RECOVERY_ACTIVATION', departureId: p.recoveryDepartureId, gateId: p.gateId, deviceId: p.deviceId, enrollmentRevision: p.enrollmentEpoch, handoffId: p.handoffId, recoveryPassId: p.recoveryPassId, authorizationId: p.authorizationId, capacityCommitmentId: p.capacityCommitmentId, ownershipId: p.ownershipId, occurredAt: new Date(NOW + 2000).toISOString() };
  const activation = await signHistoryEvent(f.destination.device, f.destination.keys.privateKey, 1, null, 'RECOVERY_ACTIVATION', activationPayload, 0);
  const first = await repo.applySignedBatch([activation], publicKey); assert.equal(first.results[0].status, 'SYNCED_OK');
  const auth = f.issued.passes[0], admissionPayload = { eventId: randomUUID(), kind: 'RECOVERY_VERIFIED', departureId: p.recoveryDepartureId, gateId: p.gateId, deviceId: p.deviceId, enrollmentRevision: p.enrollmentEpoch, recoveryPassId: p.recoveryPassId, passId: p.recoveryPassId, authorizationId: p.authorizationId, handoffId: p.handoffId, capacityCommitmentId: p.capacityCommitmentId, ownershipId: p.ownershipId, envelope: auth, occurredAt: new Date(NOW + 3000).toISOString() };
  const admission = await signHistoryEvent(f.destination.device, f.destination.keys.privateKey, 2, activation.digest, 'RECOVERY_VERIFIED', admissionPayload, 0);
  const before = await repo.read(); const result = await repo.applySignedBatch([admission], publicKey); assert.equal(result.results[0].status, 'SYNCED_OK');
  const after = await repo.read(); assert.equal(Object.keys(after.recoveryAdmissions).length, 1); assert.equal(Object.keys(after.events).length, Object.keys(before.events).length); assert.equal(Object.keys(after.claims).length, Object.keys(before.claims).length); assert.equal(after.recoveryHandoffs[p.handoffId].status, 'RECONCILED');
  assert.equal((await repo.applySignedBatch([admission], publicKey)).results[0].verification, 'EXACT_RETRY');
  const duplicatePayload = { ...admissionPayload, eventId: randomUUID() }, duplicate = await signHistoryEvent(f.destination.device, f.destination.keys.privateKey, 3, admission.digest, 'RECOVERY_VERIFIED', duplicatePayload, 0);
  assert.equal((await repo.applySignedBatch([duplicate], publicKey)).results[0].verification, 'RECOVERY_PASS_ALREADY_RECONCILED');
});
test('recovery assurance distinguishes handoff from physical boarding and blocks unresolved rights', async t => {
  const f = await fixture(); t.after(f.cleanup); const { departureAssurance } = await import('../assurance.js');
  const data = await f.repo.getAssuranceData(), report = departureAssurance({ departureId: 'DEMO-RECOVERY-001', ...data, now: AT });
  assert.equal(report.recovery.authorizationsCommitted, 1); assert.equal(report.recovery.passesIssued, 1); assert.ok(report.discrepancies.some(row => row.code === 'RECOVERY_HANDOFF_UNRESOLVED')); assert.notEqual(report.verdict, 'RECONCILED');
  await handoff(f); const after = await f.repo.getAssuranceData(), next = departureAssurance({ departureId: 'DEMO-RECOVERY-001', ...after, now: AT });
  assert.equal(next.recovery.rightsHandedOff, 1); assert.equal(next.recovery.locallyRecordedAdmissions, 0); assert.equal(next.recovery.centrallyReconciledAdmissions, 0);
});
test('H10 different operation cannot repeat a committed handoff for the entitlement', async t => {
  const f = await fixture(); t.after(f.cleanup); const first = await handoff(f); assert.equal(first.accepted, true);
  const second = await handoff(f); assert.equal(second.errorCode, 'RECOVERY_RIGHT_ALREADY_HANDED_OFF');
});
test('H16 lost acknowledgement retries the original durable grant', async t => {
  const f = await fixture(); t.after(f.cleanup); const request = { operationId: randomUUID(), authorizationId: f.authorization.authorizationId, gateId: 'A', deviceId: f.destination.device.deviceId };
  const commit = f.repo.commitRecoveryCapacityHandoff.bind(f.repo); let lose = true;
  f.repo.commitRecoveryCapacityHandoff = async (...args) => { const result = await commit(...args); if (lose) { lose = false; throw Error('INJECTED_HANDOFF_ACK_LOSS'); } return result; };
  await assert.rejects(() => f.repo.commitRecoveryCapacityHandoff(request, issuer.privateKey, publicKey, NOW + 1000), /INJECTED_HANDOFF_ACK_LOSS/);
  const retry = await f.repo.commitRecoveryCapacityHandoff(request, issuer.privateKey, publicKey, NOW + 9000); assert.equal(retry.retry, true);
});
test('H04/H05 missing or corrupted authorization and pass commitment records fail closed', async t => {
  const f = await fixture(); t.after(f.cleanup); const first = await f.repo.read(); first.passengerRecoveryAuthorizations[f.authorization.authorizationId].capacity.seats = 0;
  assert.equal((await import('../recovery-handoff.js')).commitRecoveryCapacityHandoff(first, { operationId: randomUUID(), authorizationId: f.authorization.authorizationId, gateId: 'A', deviceId: f.destination.device.deviceId }, issuer.privateKey, publicKey, NOW + 1000, f.repo.capacityConfig).errorCode, 'AUTHORIZATION_STATE_INCONSISTENT');
  await f.repo.mutate(state => { const row = Object.values(state.recoveryPasses)[0]; row.signature = 'bad'; });
  assert.equal((await handoff(f)).errorCode, 'RECOVERY_PASS_ISSUANCE_INVALID');
});
test('H19-H21 grant signature rejects modified bindings and protocol substitution', async t => {
  const f = await fixture(); t.after(f.cleanup); const result = await handoff(f), grant = result.handoffs[0];
  assert.equal(verifyRecoveryHandoffGrant(grant, { [grant.payload.issuerKeyId]: publicKey }).authentic, true);
  assert.equal(verifyRecoveryHandoffGrant({ ...grant, payload: { ...grant.payload, gateId: 'B' } }, { [grant.payload.issuerKeyId]: publicKey }).authentic, false);
  assert.equal(verifyRecoveryHandoffGrant({ ...grant, payload: { ...grant.payload, protocol: 'YATRASEAL_CAPACITY_TRANSFER_GRANT' } }, { [grant.payload.issuerKeyId]: publicKey }).authentic, false);
});
test('activated recovery right must match persisted pass and every signed ownership binding', async t => {
  const f = await fixture(); t.after(f.cleanup); const grant = (await handoff(f)).handoffs[0], pass = f.issued.passes[0], p = grant.payload;
  const right = { recoveryPassId: p.recoveryPassId, authorizationId: p.authorizationId, capacityCommitmentId: p.capacityCommitmentId, handoffId: p.handoffId, ownershipId: p.ownershipId, grant, pass, status: 'ACTIVATED', consumedEventId: null };
  const device = { gateId: p.gateId, departureId: p.recoveryDepartureId, deviceId: p.deviceId, enrollmentRevision: p.enrollmentEpoch };
  assert.equal(recoveryRightMatchesPass(right, pass, device), true);
  assert.equal(recoveryRightMatchesPass({ ...right, ownershipId: randomUUID() }, pass, device), false);
  assert.equal(recoveryRightMatchesPass({ ...right, authorizationId: randomUUID() }, pass, device), false);
  assert.equal(recoveryRightMatchesPass({ ...right, capacityCommitmentId: `CAPACITYCOMMIT#${randomUUID()}` }, pass, device), false);
  assert.equal(recoveryRightMatchesPass({ ...right, pass: { ...pass, signature: 'tampered' } }, pass, device), false);
  assert.equal(recoveryRightMatchesPass({ ...right, grant: { ...grant, payload: { ...p, deviceId: randomUUID() } } }, pass, device), false);
});
test('AWS recovery signed-event synchronization fails closed without calling the AWS repository', async () => {
  const { createApplication } = await import('../application.js'); let calls = 0;
  const app = createApplication({ repository: { applySignedBatch: async () => { calls++; } }, privateKey: issuer.privateKey, mode: 'aws', auth: { gate: 'synthetic-gate-token-0123456789' } });
  const record = { body: { type: 'RECOVERY_VERIFIED' } }, result = await app({ method: 'POST', path: '/api/sync/signed', headers: { 'x-demo-gate-token': 'synthetic-gate-token-0123456789' }, body: JSON.stringify({ records: [record] }) });
  assert.equal(result.status, 501); assert.equal(result.body.capability, 'RECOVERY_BOARDING_RECONCILIATION'); assert.equal(calls, 0);
});
test('activation reconciliation fails closed if the stored recovery pass is corrupted', async t => {
  const f = await fixture(); t.after(f.cleanup); const grant = (await handoff(f)).handoffs[0], p = grant.payload;
  await f.repo.mutate(state => { state.recoveryPasses[p.recoveryPassId].signature = 'corrupt'; });
  const payload = { eventId: randomUUID(), kind: 'RECOVERY_ACTIVATION', departureId: p.recoveryDepartureId, gateId: p.gateId, deviceId: p.deviceId, enrollmentRevision: p.enrollmentEpoch, handoffId: p.handoffId, recoveryPassId: p.recoveryPassId, authorizationId: p.authorizationId, capacityCommitmentId: p.capacityCommitmentId, ownershipId: p.ownershipId, occurredAt: new Date(NOW + 2000).toISOString() };
  const record = await signHistoryEvent(f.destination.device, f.destination.keys.privateKey, 1, null, 'RECOVERY_ACTIVATION', payload, 0), result = await f.repo.applySignedBatch([record], publicKey);
  assert.equal(result.results[0].verification, 'RECOVERY_ACTIVATION_INVALID'); assert.equal((await f.repo.read()).recoveryHandoffs[p.handoffId].status, 'HANDOFF_COMMITTED');
});
