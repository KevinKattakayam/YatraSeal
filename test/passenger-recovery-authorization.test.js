import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalRepository } from '../local-repository.js';
import { CONFIG, RECOVERY_DEMO_CONFIG } from '../config.js';
import { canonical, validPayload } from '../shared.js';
import { signHistoryEvent, createGateKeys, proveEnrollment } from '../gate-identity.js';
import { planPassengerRecovery } from '../passenger-recovery.js';
import { createApplication } from '../application.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { capacityUncertainty } from '../recovery.js';
import { verifyRecoveryPass, recoveryIssuerKeyIdFor } from '../recovery-pass.js';
import { encodePass, decodePass, qrSvg } from '../web/qr.js';
import { loadOrCreateLocalIssuerKey } from '../issuer-key.js';

const NOW = Date.parse('2026-12-19T12:00:00.000Z'), AT = new Date(NOW).toISOString();
const issuer = generateKeyPairSync('ed25519');
const publicKey = issuer.publicKey.export({ type: 'spki', format: 'pem' });
const operator = 'synthetic-operator-token-0123456789';
const pid = n => `PAX-SYN-${String(n).padStart(3, '0')}`;
const pass = (passengerId, gates = ['A'], departureId = 'DEMO-WINTER-001') => {
  const payload = { version: 1, keyId: 'demo-1', passId: `YS-${randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase()}`, departureId, allocationVersion: 1, allowedGates: gates, expiresAt: NOW + 86400000, recoveryPassengerId: passengerId };
  return { payload, signature: sign(null, Buffer.from(canonical(payload)), issuer.privateKey).toString('base64') };
};

async function fixture({ persistState } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ys-m11b1b-'));
  const path = join(dir, 'state.json');
  const repo = new LocalRepository(path, CONFIG, persistState ? { persistState } : {});
  return { dir, path, repo, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function closeGate(repo, gate = 'A', departureId = 'DEMO-WINTER-001') {
  const keys = await createGateKeys(), challenge = await repo.createDeviceChallenge({ deviceId: randomUUID(), gateId: gate, departureId }, NOW);
  const device = await repo.enrollDevice(challenge.challengeId, keys.publicKey, await proveEnrollment(challenge, keys.privateKey), NOW + 1);
  const closure = await signHistoryEvent(device, keys.privateKey, 1, null, 'GATE_CLOSURE', { eventId: randomUUID(), closed: true });
  assert.equal((await repo.applySignedBatch([closure], publicKey)).results[0].verification, 'VALID_EVENT');
  const allocation = CONFIG.departures.find(d => d.id === departureId).gates.find(g => g.id === gate).allocation;
  const cp = { gateId: gate, departureId, allocationVersion: 1, allocationRevision: 0, assigned: allocation, revision: 1, closed: true, physical: 0, verified: 0, manual: 0, observations: 0, pending: 0, pendingEventIds: [], eventIds: [], at: AT };
  const checkpoint = await signHistoryEvent(device, keys.privateKey, 2, closure.digest, 'CHECKPOINT', { eventId: randomUUID(), checkpoint: cp });
  assert.equal((await repo.applySignedBatch([checkpoint], publicKey)).results[0].verification, 'VALID_EVENT');
  assert.equal((await repo.putCheckpoint({ ...cp, deviceId: device.deviceId, enrollmentRevision: 1, historyEventId: checkpoint.body.eventId, historySequence: 2, historyDigest: checkpoint.digest })).status, 'CHECKPOINT_STORED');
  return { keys, device: await repo.getDevice(device.deviceId), checkpoint };
}

function network(capacity = 3) { return { departures: [{ id: 'DEMO-RECOVERY-001', locationId: 'KEDARNATH', departureAt: 500, deadline: 700, status: 'CONFIRMED', capacity, confirmed: capacity, reserved: 0, used: 0, assistance: ['WHEELCHAIR', 'MEDICAL'], walkMinutes: 0, travelMinutes: 30, risk: 1 }] }; }
function requests(ids, groupPolicy = 'KEEP_TOGETHER') { return [{ id: 'REQ-SYN-001', passengerIds: ids, origin: 'KEDARNATH', originalDepartureId: 'DEMO-WINTER-001', readyAt: 100, maxWait: 1000, maxWalk: 0, maxTransferWait: 1000, reason: 'CANCELLED', groupPolicy, requiredAssistance: [] }]; }
async function makeBundle(repo, ids = [pid(1)], { policy = 'KEEP_TOGETHER', suppliedPasses, edit } = {}) {
  const allEntitlements = suppliedPasses || ids.map(id => ({ passengerId: id, envelope: pass(id) }));
  const evaluation = await repo.evaluatePassengerRecoveryEligibility({ entitlements: allEntitlements }, publicKey, NOW);
  const net = network(evaluation.capacity.available), reqs = requests(ids, policy), plan = planPassengerRecovery(net, reqs);
  if (edit) edit(plan, reqs, net);
  const assigned = new Set(Object.entries(plan.memberAssignments || {}).filter(([, departureId]) => departureId).map(([id]) => id));
  const entitlements = allEntitlements.filter(item => assigned.has(item.passengerId));
  return { input: { operationId: randomUUID(), expectedCapacityRevision: evaluation.capacity.revision, proposal: { network: net, requests: reqs, plan, evidenceRevisions: Object.fromEntries(evaluation.entitlements.filter(e => assigned.has(e.passengerId)).map(e => [e.passengerId, e.evidenceRevision])) }, entitlements }, evaluation };
}
async function ready({ ids = [pid(1)], policy = 'KEEP_TOGETHER', close = true, repo: suppliedRepo, suppliedPasses, edit } = {}) {
  const f = suppliedRepo ? null : await fixture(), repo = suppliedRepo || f.repo;
  const gateEvidence = close ? await closeGate(repo) : null;
  const bundle = await makeBundle(repo, ids, { policy, suppliedPasses, edit });
  return { ...f, repo, ...bundle, gateEvidence };
}
const authorize = (repo, input) => repo.authorizePassengerRecovery(input, publicKey, AT);
const issue = (repo, authorizationId, operationId = randomUUID()) => repo.issuePassengerRecoveryPasses({ operationId, authorizationId }, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW);
const changed = async (repo, fn) => repo.mutate(fn);

test('B01 provably inactive signed entitlement commits authorized capacity', async t => { const f = await ready(); t.after(f.cleanup); assert.equal(f.evaluation.entitlements[0].status, 'PROVABLY_INACTIVE'); const r = await authorize(f.repo, f.input); assert.equal(r.accepted, true); assert.equal(r.status, 'AUTHORIZED_CAPACITY_COMMITTED'); assert.equal(r.passStatus, 'NOT_ISSUED'); });
test('B02 consumed original entitlement rejects without commitment', async t => { const f = await ready({ close: false }); t.after(f.cleanup); const e = { eventId: randomUUID(), passId: f.input.entitlements[0].envelope.payload.passId, departureId: 'DEMO-WINTER-001', gateId: 'A', kind: 'VERIFIED', occurredAt: AT, envelope: f.input.entitlements[0].envelope }; const keys = await createGateKeys(), c = await f.repo.createDeviceChallenge({ deviceId: randomUUID(), gateId: 'A', departureId: e.departureId }, NOW), d = await f.repo.enrollDevice(c.challengeId, keys.publicKey, await proveEnrollment(c, keys.privateKey), NOW + 1); await f.repo.applySignedBatch([await signHistoryEvent(d, keys.privateKey, 1, null, 'VERIFIED', e)], publicKey); const bundle = await makeBundle(f.repo, [pid(1)], { suppliedPasses: f.input.entitlements }); const result = await authorize(f.repo, { ...bundle.input, operationId: randomUUID() }); assert.equal(result.errorCode, 'ORIGINAL_ENTITLEMENT_CONSUMED'); });
test('B03 active original entitlement rejects', async t => { const f = await ready({ close: false }); t.after(f.cleanup); const r = await authorize(f.repo, f.input); assert.equal(r.errorCode, 'ORIGINAL_ENTITLEMENT_ACTIVE'); });
test('B04 uncertain original entitlement rejects', async t => { const f = await ready(); t.after(f.cleanup); await changed(f.repo, s => { s.integrityAlerts.x = { departureId: 'DEMO-WINTER-001' }; }); const fresh = await makeBundle(f.repo, [pid(1)], { suppliedPasses: f.input.entitlements }); const r = await authorize(f.repo, { ...fresh.input, operationId: randomUUID() }); assert.equal(r.errorCode, 'ORIGINAL_ENTITLEMENT_UNCERTAIN'); });
test('B05 unverifiable original entitlement rejects', async t => { const f = await ready(); t.after(f.cleanup); const bad = { ...f.input.entitlements[0].envelope, signature: 'not-a-signature' }; const b = await makeBundle(f.repo, [pid(1)], { suppliedPasses: [{ passengerId: pid(1), envelope: bad }] }); const r = await authorize(f.repo, { ...b.input, operationId: randomUUID() }); assert.equal(r.errorCode, 'ORIGINAL_ENTITLEMENT_UNVERIFIABLE'); });
test('B06 missing signed closure rejects', async t => { const f = await ready({ close: false }); t.after(f.cleanup); const result = await authorize(f.repo, f.input); assert.equal(result.errorCode, 'ORIGINAL_ENTITLEMENT_ACTIVE'); assert.deepEqual(result.reasonCodes, ['AUTHORIZED_SCOPE_UNACCOUNTED']); });
test('B07 missing or stale checkpoint rejects', async t => { const f = await ready(); t.after(f.cleanup); await changed(f.repo, s => { delete s.checkpoints['DEMO-WINTER-001#A']; }); const b = await makeBundle(f.repo, [pid(1)], { suppliedPasses: f.input.entitlements }); const r = await authorize(f.repo, { ...b.input, operationId: randomUUID() }); assert.equal(r.errorCode, 'ORIGINAL_ENTITLEMENT_UNCERTAIN'); });
test('B08 incomplete multi-gate evidence rejects', async t => { const f = await ready(); t.after(f.cleanup); const envelope = pass(pid(1), ['A', 'B']); const b = await makeBundle(f.repo, [pid(1)], { suppliedPasses: [{ passengerId: pid(1), envelope }] }); const r = await authorize(f.repo, { ...b.input, operationId: randomUUID() }); assert.equal(r.errorCode, 'ORIGINAL_ENTITLEMENT_ACTIVE'); });
test('B09 invalid original signature rejects', async t => { const f = await ready(); t.after(f.cleanup); const envelope = { ...f.input.entitlements[0].envelope, signature: 'bad' }; const b = await makeBundle(f.repo, [pid(1)], { suppliedPasses: [{ passengerId: pid(1), envelope }] }); assert.equal((await authorize(f.repo, { ...b.input, operationId: randomUUID() })).errorCode, 'ORIGINAL_ENTITLEMENT_UNVERIFIABLE'); });
test('B10 cancellation without offline resolution does not authorize', async t => { const f = await ready({ close: false }); t.after(f.cleanup); await changed(f.repo, s => { s.cancelledPasses = { [f.input.entitlements[0].envelope.payload.passId]: true }; }); const b = await makeBundle(f.repo, [pid(1)], { suppliedPasses: f.input.entitlements }); assert.equal((await authorize(f.repo, { ...b.input, operationId: randomUUID() })).errorCode, 'ORIGINAL_ENTITLEMENT_ACTIVE'); });
test('B11 confirmed recovery capacity commits once', async t => { const f = await ready(); t.after(f.cleanup); const r = await authorize(f.repo, f.input); assert.equal(r.accepted, true); assert.equal(recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig).available, 2); });
test('B12 insufficient capacity rejects without entitlement transition', async t => { const f = await ready({ ids: [pid(1), pid(2), pid(3), pid(4)] }); t.after(f.cleanup); const before = await f.repo.read(); f.input.proposal.plan.memberAssignments = Object.fromEntries(f.input.proposal.requests[0].passengerIds.map(id => [id, 'DEMO-RECOVERY-001'])); const r = await authorize(f.repo, f.input); assert.equal(r.errorCode, 'INSUFFICIENT_CONFIRMED_CAPACITY'); assert.equal(Object.keys((await f.repo.read()).passengerRecoveryAuthorizations).length, 0); assert.equal((await f.repo.read()).events && canonical((await f.repo.read()).events), canonical(before.events)); });
test('B13 uncertain gate-owned original capacity cannot increase the recovery pool', async t => { const f = await ready({ ids: [pid(1), pid(2), pid(3), pid(4)] }); t.after(f.cleanup); const bounds = capacityUncertainty({ config: f.repo.capacityConfig, departureId: 'DEMO-RECOVERY-001' }); const pool = recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig); assert.equal(bounds.uncertain, 17); assert.equal(pool.available, 3); f.input.proposal.plan.memberAssignments = Object.fromEntries(f.input.proposal.requests[0].passengerIds.map(id => [id, 'DEMO-RECOVERY-001'])); assert.equal((await authorize(f.repo, f.input)).errorCode, 'INSUFFICIENT_CONFIRMED_CAPACITY'); });
test('B14 replacement-owned capacity is excluded from the recovery pool', async t => { const f = await ready(); t.after(f.cleanup); const bad = { payload: { departureId: 'DEMO-RECOVERY-001', amount: 1 }, status: 'COMMITTED_UNACTIVATED' }; await changed(f.repo, s => { s.replacementGrants.x = bad; }); assert.equal(recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig).eligible, false); assert.equal((await import('../replacement.js')).unallocatedBalance(f.repo.capacityConfig, 'DEMO-RECOVERY-001').available, 0); });
test('B15 transfer-owned seats are excluded from passenger recovery commitment', async t => { const f = await ready({ ids: [pid(1), pid(2), pid(3), pid(4)] }); t.after(f.cleanup); await changed(f.repo, s => { s.transfers.x = { departureId: 'DEMO-RECOVERY-001', sourceGateId: 'A', targetGateId: 'B', amount: 1, state: 'GRANT_COMMITTED' }; }); const pool = recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig); assert.equal(pool.available, 3); assert.equal(pool.ownership.inTransfer, 1); assert.equal(pool.conserved, true); f.input.proposal.plan.memberAssignments = Object.fromEntries(f.input.proposal.requests[0].passengerIds.map(id => [id, 'DEMO-RECOVERY-001'])); const r = await authorize(f.repo, f.input); assert.equal(r.errorCode, 'INSUFFICIENT_CONFIRMED_CAPACITY'); });
test('B16 replacement ownership cannot be consumed a second time', async t => { const f = await ready(); t.after(f.cleanup); await changed(f.repo, s => { s.replacementGrants.x = { payload: { departureId: 'DEMO-RECOVERY-001', amount: 1 }, status: 'ACTIVATION_CONFIRMED' }; }); assert.equal(recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig).eligible, false); });
test('B17 ownership conservation holds around commitment', async t => { const f = await ready(); t.after(f.cleanup); assert.equal(recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig).conserved, true); assert.equal((await authorize(f.repo, f.input)).accepted, true); const p = recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig); assert.equal(p.conserved, true); assert.equal(p.available + p.committed, p.capacity); });
test('B18 default 20-seat departures remain unchanged', () => { assert.deepEqual(CONFIG.departures.map(d => [d.capacity, d.gates.map(g => g.allocation), d.recoveryPool]), [[20, [12, 8], undefined], [20, [10, 7], undefined]]); });
test('B19 KEEP_TOGETHER commits every group member atomically', async t => { const f = await ready({ ids: [pid(1), pid(2)] }); t.after(f.cleanup); const r = await authorize(f.repo, f.input); assert.equal(r.accepted, true); assert.equal(r.passengers.length, 2); });
test('B20 one invalid KEEP_TOGETHER member rejects whole group', async t => { const f = await ready({ ids: [pid(1), pid(2)] }); t.after(f.cleanup); const b = { ...f.input, entitlements: f.input.entitlements.map((x, i) => i ? { ...x, envelope: { ...x.envelope, signature: 'invalid' } } : x), operationId: randomUUID() }; const fresh = await makeBundle(f.repo, [pid(1), pid(2)], { suppliedPasses: b.entitlements }); const r = await authorize(f.repo, { ...fresh.input, operationId: b.operationId }); assert.equal(r.accepted, false); assert.equal(Object.keys((await f.repo.read()).passengerRecoveryAuthorizations).length, 0); });
test('B21 insufficient KEEP_TOGETHER capacity leaves no partial reservation', async t => { const f = await ready({ ids: [pid(1), pid(2), pid(3), pid(4)] }); t.after(f.cleanup); f.input.proposal.plan.memberAssignments = Object.fromEntries(f.input.proposal.requests[0].passengerIds.map(id => [id, 'DEMO-RECOVERY-001'])); assert.equal((await authorize(f.repo, f.input)).errorCode, 'INSUFFICIENT_CONFIRMED_CAPACITY'); assert.equal(Object.keys((await f.repo.read()).passengerRecoveryAuthorizations).length, 0); });
test('B22 SPLIT_ALLOWED records exact explicitly assigned members and unassigned remainder', async t => { const f = await fixture(); t.after(f.cleanup); await closeGate(f.repo); for (const id of [pid(1), pid(2)]) { const b = await makeBundle(f.repo, [id]); assert.equal((await authorize(f.repo, b.input)).accepted, true); } const b = await makeBundle(f.repo, [pid(3), pid(4)], { policy: 'SPLIT_ALLOWED' }); assert.equal(Object.values(b.input.proposal.plan.memberAssignments).filter(Boolean).length, 1); const r = await authorize(f.repo, b.input); assert.equal(r.accepted, true, JSON.stringify(r)); assert.equal(r.passengers.length, 1); assert.equal(r.groups[0].authorizedPassengerIds.length, 1); assert.equal(r.groups[0].unassignedPassengerIds.length, 1); assert.equal(r.groups[0].groupPolicy, 'SPLIT_ALLOWED'); });
test('B23 duplicate group membership rejects', async t => { const f = await ready(); t.after(f.cleanup); f.input.proposal.requests[0].passengerIds.push(pid(1)); assert.equal((await authorize(f.repo, f.input)).errorCode, 'DUPLICATE_GROUP_MEMBER'); });
test('B24 overlapping group requests cannot authorize an entitlement twice', async t => { const f = await ready(); t.after(f.cleanup); f.input.proposal.requests.push({ ...f.input.proposal.requests[0], id: 'REQ-SYN-002' }); assert.equal((await authorize(f.repo, f.input)).errorCode, 'DUPLICATE_GROUP_MEMBER'); });
test('B25 exact retry returns the original durable authorization', async t => { const f = await ready(); t.after(f.cleanup); const first = await authorize(f.repo, f.input), retry = await authorize(f.repo, f.input); assert.equal(retry.authorizationId, first.authorizationId); assert.equal(retry.retry, true); assert.equal(recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig).committed, 1); });
test('B26 reused operation identity with changed request rejects', async t => { const f = await ready(); t.after(f.cleanup); await authorize(f.repo, f.input); assert.equal((await authorize(f.repo, { ...f.input, proposal: { ...f.input.proposal, weights: { wait: 2 } } })).errorCode, 'OPERATION_ID_CONFLICT'); });
test('durable rejected operation receipt is replayed and binds the operation ID', async t => { const f = await ready({ close: false }); t.after(f.cleanup); const first = await authorize(f.repo, f.input); assert.equal(first.errorCode, 'ORIGINAL_ENTITLEMENT_ACTIVE'); const rebuilt = new LocalRepository(f.path); const retry = await authorize(rebuilt, f.input); assert.equal(retry.errorCode, 'ORIGINAL_ENTITLEMENT_ACTIVE'); assert.equal(retry.retry, true); const changedRequest = { ...f.input, proposal: { ...f.input.proposal, weights: { wait: 2 } } }; assert.equal((await authorize(rebuilt, changedRequest)).errorCode, 'OPERATION_ID_CONFLICT'); assert.equal(Object.keys((await rebuilt.read()).passengerRecoveryAuthorizations).length, 0); });
test('B27 distinct operation IDs cannot authorize the same entitlement twice', async t => { const f = await ready(); t.after(f.cleanup); assert.equal((await authorize(f.repo, f.input)).accepted, true); const b = await makeBundle(f.repo, [pid(1)], { suppliedPasses: f.input.entitlements }); assert.equal((await authorize(f.repo, { ...b.input, operationId: randomUUID() })).errorCode, 'ENTITLEMENT_ALREADY_AUTHORIZED'); });
test('B28 concurrent operations for final seat have one winner', async t => { const f = await ready(); t.after(f.cleanup); const first = await authorize(f.repo, f.input); assert.equal(first.accepted, true); await authorize(f.repo, (await makeBundle(f.repo, [pid(2)])).input); const b1 = await makeBundle(f.repo, [pid(3)]), b2 = await makeBundle(f.repo, [pid(4)]); const outcomes = await Promise.all([authorize(f.repo, b1.input), authorize(f.repo, b2.input)]); assert.equal(outcomes.filter(x => x.accepted).length, 1); assert.equal(recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig).available, 0); });
test('B29 concurrent exact retries commit one result', async t => { const f = await ready(); t.after(f.cleanup); const results = await Promise.all([authorize(f.repo, f.input), authorize(f.repo, f.input)]); assert.equal(results[0].authorizationId, results[1].authorizationId); assert.equal(Object.keys((await f.repo.read()).passengerRecoveryAuthorizations).length, 1); });
test('B30 stale capacity proposal rejects safely', async t => { const f = await ready(); t.after(f.cleanup); const other = await makeBundle(f.repo, [pid(2)]); await authorize(f.repo, other.input); assert.equal((await authorize(f.repo, f.input)).errorCode, 'STALE_CAPACITY_REVISION'); });
test('B31 concurrent evidence update and authorization resolve to serialized safe ordering', async t => { const f = await ready(); t.after(f.cleanup); const [update, result] = await Promise.all([changed(f.repo, s => { s.integrityAlerts.race = { departureId: 'DEMO-WINTER-001' }; }), authorize(f.repo, f.input)]); assert.equal(result.errorCode, 'STALE_ENTITLEMENT_EVIDENCE'); assert.equal(Object.keys((await f.repo.read()).passengerRecoveryAuthorizations).length, 0); });
test('B32 competing recovery ownership mutation serializes and preserves conservation', async t => { const f = await ready(); t.after(f.cleanup); const a = f.input, b = (await makeBundle(f.repo, [pid(2)])).input; const results = await Promise.all([authorize(f.repo, a), authorize(f.repo, b)]); assert.equal(results.filter(x => x.accepted).length, 1); assert.ok(results.some(x => x.errorCode === 'STALE_CAPACITY_REVISION')); assert.equal(recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig).conserved, true); });
test('B33 failure before validation does not commit state', async t => { const f = await ready(); t.after(f.cleanup); const before = await readFile(f.path, 'utf8'); const result = await authorize(f.repo, { operationId: 'bad', malformed: true }); assert.equal(result.accepted, false); assert.equal(await readFile(f.path, 'utf8'), before); });
test('B34 persistence failure leaves no partial authorization', async t => { const f = await ready(); t.after(f.cleanup); const failing = new LocalRepository(f.path, CONFIG, { persistState: async () => { throw Error('INJECTED_PRE_RENAME_FAILURE'); } }); await assert.rejects(() => authorize(failing, f.input), /INJECTED_PRE_RENAME_FAILURE/); assert.equal(Object.keys((await f.repo.read()).passengerRecoveryAuthorizations).length, 0); });
test('B35 commit with lost acknowledgement recovers original result', async t => { const f = await ready(); t.after(f.cleanup); const commit = f.repo.authorizePassengerRecovery.bind(f.repo); let drop = true; f.repo.authorizePassengerRecovery = async (...args) => { const result = await commit(...args); if (drop) { drop = false; throw Error('INJECTED_ACK_LOSS_AFTER_COMMIT'); } return result; }; await assert.rejects(() => authorize(f.repo, f.input), /INJECTED_ACK_LOSS_AFTER_COMMIT/); const retry = await authorize(f.repo, f.input); assert.equal(retry.retry, true); assert.equal(recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig).committed, 1); });
test('B36 repository reconstruction preserves committed authorization', async t => { const f = await ready(); t.after(f.cleanup); const first = await authorize(f.repo, f.input); const rebuilt = new LocalRepository(f.path); assert.equal((await rebuilt.getPassengerRecoveryAuthorization(first.authorizationId)).authorizationId, first.authorizationId); });
test('B37 retry after reconstruction does not reserve twice', async t => { const f = await ready(); t.after(f.cleanup); const first = await authorize(f.repo, f.input); const rebuilt = new LocalRepository(f.path), retry = await authorize(rebuilt, f.input); assert.equal(retry.authorizationId, first.authorizationId); assert.equal(recoveryPoolAvailability(await rebuilt.read(), rebuilt.capacityConfig).committed, 1); });
test('B38 corrupt persisted JSON fails closed', async t => { const f = await ready(); t.after(f.cleanup); await writeFile(f.path, '{'); await assert.rejects(() => f.repo.authorizePassengerRecovery(f.input, publicKey, AT)); });
test('B39 inconsistent ownership state blocks authorization', async t => { const f = await ready(); t.after(f.cleanup); await changed(f.repo, s => { s.passengerRecoveryAuthorizations.bad = { authorizationId: 'bad' }; }); assert.equal((await authorize(f.repo, f.input)).errorCode, 'AUTHORIZATION_STATE_INCONSISTENT'); });
test('B40 failed uncommitted operation may retry after persistence recovers', async t => { const f = await ready(); t.after(f.cleanup); let fail = true; const retryRepo = new LocalRepository(f.path, CONFIG, { persistState: async state => { if (fail) { fail = false; throw Error('INJECTED_PRECOMMIT'); } const { writeFile: wf, rename: rn, mkdir: md } = await import('node:fs/promises'); await md(join(f.dir, 'sub'), { recursive: true }); const tmp = `${f.path}.retry`; await wf(tmp, JSON.stringify(state)); await rn(tmp, f.path); } }); await assert.rejects(() => authorize(retryRepo, f.input), /INJECTED_PRECOMMIT/); assert.equal((await authorize(retryRepo, f.input)).accepted, true); });
test('B41 unauthenticated authorization API rejects', async () => { const app = createApplication({ repository: {}, privateKey: issuer.privateKey, mode: 'local', auth: { operator } }); const r = await app({ method: 'POST', path: '/api/passenger-recovery/authorizations', body: '{}' }); assert.equal(r.status, 403); });
test('B42 gate-only token cannot authorize passenger recovery', async () => { const app = createApplication({ repository: {}, privateKey: issuer.privateKey, mode: 'local', auth: { operator, gate: 'synthetic-gate-token-0123456789' } }); const r = await app({ method: 'POST', path: '/api/passenger-recovery/authorizations', headers: { 'x-demo-gate-token': 'synthetic-gate-token-0123456789' }, body: '{}' }); assert.equal(r.status, 403); });
test('B43 malformed API request rejects before repository mutation', async () => { let calls = 0; const app = createApplication({ repository: { authorizePassengerRecovery: async () => { calls++; } }, privateKey: issuer.privateKey, mode: 'local', auth: { operator } }); const r = await app({ method: 'POST', path: '/api/passenger-recovery/authorizations', headers: { 'x-demo-operator-token': operator }, body: '{' }); assert.equal(r.status, 400); assert.equal(calls, 0); });
test('B44 caller eligibility assertion cannot bypass server evidence evaluation', async t => { const f = await ready({ close: false }); t.after(f.cleanup); f.input.eligibilityStatus = 'PROVABLY_INACTIVE'; const r = await authorize(f.repo, f.input); assert.equal(r.errorCode, 'ORIGINAL_ENTITLEMENT_ACTIVE'); });
test('B45 committed status retrieval is operator-protected and available', async t => { const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input); const app = createApplication({ repository: f.repo, privateKey: issuer.privateKey, mode: 'local', auth: { operator } }); const result = await app({ method: 'GET', path: `/api/passenger-recovery/authorizations/${committed.authorizationId}`, headers: { 'x-demo-operator-token': operator } }); assert.equal(result.status, 200); assert.equal(result.body.authorizationId, committed.authorizationId); });

test('local protected eligibility and authorization endpoints use repository evidence and revision checks', async t => { const f = await ready(); t.after(f.cleanup); const app = createApplication({ repository: f.repo, privateKey: issuer.privateKey, mode: 'local', auth: { operator }, now: () => AT }), headers = { 'x-demo-operator-token': operator, 'content-type': 'application/json' }; const eligibility = await app({ method: 'POST', path: '/api/passenger-recovery/eligibility', headers, body: JSON.stringify({ entitlements: f.input.entitlements }) }); assert.equal(eligibility.status, 200); assert.equal(eligibility.body.entitlements[0].status, 'PROVABLY_INACTIVE'); assert.equal(eligibility.body.capacity.revision, f.input.expectedCapacityRevision); const committed = await app({ method: 'POST', path: '/api/passenger-recovery/authorizations', headers, body: JSON.stringify(f.input) }); assert.equal(committed.status, 200); assert.equal(committed.body.status, 'AUTHORIZED_CAPACITY_COMMITTED'); assert.equal(committed.body.passStatus, 'NOT_ISSUED'); });
test('B46 AWS mode fails closed without transactional parity', async () => { const app = createApplication({ repository: {}, privateKey: issuer.privateKey, mode: 'aws', auth: { operator } }); const r = await app({ method: 'POST', path: '/api/passenger-recovery/authorizations', headers: { 'x-demo-operator-token': operator }, body: '{}' }); assert.equal(r.status, 501); assert.equal(r.body.errorCode, 'UNSUPPORTED_BACKEND_CAPABILITY'); });
test('B47 authorization does not issue a replacement passenger pass', async t => { const f = await ready(); t.after(f.cleanup); const r = await authorize(f.repo, f.input); assert.equal(r.passStatus, 'NOT_ISSUED'); assert.equal('envelope' in r, false); });
test('B48 authorization does not claim boarding or completed travel', async t => { const f = await ready(); t.after(f.cleanup); const r = await authorize(f.repo, f.input); assert.equal('boarded' in r, false); assert.equal('transported' in r, false); assert.equal('rescued' in r, false); });
test('B49 original admission and transfer histories remain unchanged', async t => { const f = await ready(); t.after(f.cleanup); const before = await f.repo.read(); await authorize(f.repo, f.input); const after = await f.repo.read(); assert.equal(canonical(before.events), canonical(after.events)); assert.equal(canonical(before.transfers), canonical(after.transfers)); });
test('B50 existing admission, transfer and recovery behavior remains callable', async t => { const f = await fixture(); t.after(f.cleanup); assert.equal(typeof f.repo.applyBatch, 'function'); assert.equal(typeof f.repo.requestTransfer, 'function'); assert.equal(typeof f.repo.openRecovery, 'function'); assert.equal(CONFIG.departures[0].capacity, 20); });

test('original synthetic passenger reference is included in the existing signed pass format', async () => { const app = createApplication({ repository: {}, privateKey: issuer.privateKey, mode: 'local', auth: { operator } }); const issued = await app({ method: 'POST', path: '/api/issue', headers: { 'x-demo-operator-token': operator }, body: JSON.stringify({ departureId: 'DEMO-WINTER-001', allowedGates: ['A'], recoveryPassengerId: pid(20) }) }); assert.equal(issued.status, 200); assert.equal(issued.body.payload.recoveryPassengerId, pid(20)); assert.equal(verify(null, Buffer.from(canonical(issued.body.payload)), issuer.publicKey, Buffer.from(issued.body.signature, 'base64')), true); });

test('invalid authority evaluation time fails closed', async t => { const f = await ready(); t.after(f.cleanup); assert.equal((await f.repo.authorizePassengerRecovery(f.input, publicKey, 'not-a-time')).errorCode, 'INVALID_AUTHORIZATION_TIME'); });

test('B28/B29 competing retries across repository handles use the shared process queue', async t => { const f = await ready(); t.after(f.cleanup); const other = new LocalRepository(f.path); const rs = await Promise.all([authorize(f.repo, f.input), authorize(other, f.input)]); assert.equal(rs[0].authorizationId, rs[1].authorizationId); assert.equal(Object.keys((await f.repo.read()).passengerRecoveryAuthorizations).length, 1); });

test('recovery authorization ledger rejects duplicate/corrupt operation links', async t => { const f = await ready(); t.after(f.cleanup); const r = await authorize(f.repo, f.input); await changed(f.repo, s => { s.passengerRecoveryOperations[f.input.operationId].authorizationId = randomUUID(); }); assert.equal((await f.repo.getPassengerRecoveryAuthorization(r.authorizationId)).errorCode, 'AUTHORIZATION_STATE_INCONSISTENT'); });

test('central recovery pool is unavailable when replacement ownership overlaps its reserved pool', () => { const state = { replacementGrants: { x: { payload: { departureId: 'DEMO-RECOVERY-001', amount: 1 }, status: 'ACTIVATION_CONFIRMED' } } }; assert.equal(recoveryPoolAvailability(state, RECOVERY_DEMO_CONFIG).available, 0); });

test('P01 committed authorization issues a domain-separated Ed25519 recovery pass without reserving capacity again', async t => {
  const f = await ready(); t.after(f.cleanup); const authorization = await authorize(f.repo, f.input), before = recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig);
  const issued = await issue(f.repo, authorization.authorizationId);
  assert.equal(issued.accepted, true); assert.equal(issued.status, 'RECOVERY_PASSES_ISSUED_NOT_BOARDING'); assert.equal(issued.passStatus, 'ISSUED'); assert.equal(issued.passes.length, 1);
  const p = issued.passes[0].payload;
  assert.equal(p.authorizationId, authorization.authorizationId); assert.equal(p.passengerId, pid(1)); assert.equal(p.originalPassId, f.input.entitlements[0].envelope.payload.passId); assert.equal(p.recoveryDepartureId, 'DEMO-RECOVERY-001');
  assert.equal(p.capacityCommitmentId, `CAPACITYCOMMIT#${authorization.authorizationId}`); assert.equal(p.authorizationCommitRevision, authorization.commitRevision); assert.equal(p.domain, 'YATRASEAL:PASSENGER-RECOVERY:V1');
  const after = recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig); assert.equal(after.committed, before.committed); assert.equal(after.available, before.available);
  assert.equal((await f.repo.getPassengerRecoveryAuthorization(authorization.authorizationId)).passStatus, 'ISSUED');
});

test('P02/P03 advisory or unknown authorization cannot issue a recovery pass', async t => {
  const f = await ready(); t.after(f.cleanup);
  assert.equal((await f.repo.issuePassengerRecoveryPasses({ operationId: randomUUID(), authorizationId: randomUUID() }, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW)).errorCode, 'AUTHORIZATION_NOT_FOUND');
  const result = await issue(f.repo, randomUUID()); assert.equal(result.errorCode, 'AUTHORIZATION_NOT_FOUND');
});

test('P04/P05 corrupt capacity or original entitlement binding fails closed', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input);
  await changed(f.repo, state => { state.passengerRecoveryAuthorizations[committed.authorizationId].capacity.seats++; });
  assert.equal((await issue(f.repo, committed.authorizationId)).errorCode, 'AUTHORIZATION_STATE_INCONSISTENT');
});

test('P05 corrupted original entitlement binding cannot issue', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input);
  await changed(f.repo, state => { state.passengerRecoveryAuthorizations[committed.authorizationId].passengers[0].passId = 'YS-FORGED-0001'; });
  assert.equal((await issue(f.repo, committed.authorizationId)).errorCode, 'AUTHORIZATION_STATE_INCONSISTENT');
});

test('P08/P09 server derives departure and member data; caller substitution is rejected', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), id = randomUUID();
  assert.equal((await f.repo.issuePassengerRecoveryPasses({ operationId: id, authorizationId: committed.authorizationId, recoveryDepartureId: 'DEMO-WINTER-001' }, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW)).errorCode, 'MALFORMED_RECOVERY_PASS_ISSUANCE');
  const issued = await issue(f.repo, committed.authorizationId); assert.equal(issued.passes[0].payload.recoveryDepartureId, committed.recoveryDepartureId);
});

test('P06/P07 caller cannot add a nonmember or an unassigned split member to issuance', async t => {
  const split = await ready({ ids: [pid(31), pid(32), pid(33), pid(34)], policy: 'SPLIT_ALLOWED' });
  t.after(split.cleanup);
  const committed = await authorize(split.repo, split.input), row = (await split.repo.read()).passengerRecoveryAuthorizations[committed.authorizationId];
  const unassigned = row.groups[0].unassignedPassengerIds[0];
  const forged = await split.repo.issuePassengerRecoveryPasses({ operationId: randomUUID(), authorizationId: committed.authorizationId, passengerIds: [unassigned, pid(99)] }, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW);
  assert.equal(forged.errorCode, 'MALFORMED_RECOVERY_PASS_ISSUANCE');
  assert.equal(Object.keys((await split.repo.read()).recoveryPasses).length, 0);
  const issued = await issue(split.repo, committed.authorizationId);
  assert.ok(row.groups[0].unassignedPassengerIds.every(id => !issued.passes.some(pass => pass.payload.passengerId === id)));
});

test('issuance revalidates original entitlement against current accepted evidence', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input);
  const invalidHistory = await signHistoryEvent(f.gateEvidence.device, f.gateEvidence.keys.privateKey, 3, '0'.repeat(64), 'GATE_CLOSURE', { eventId: randomUUID(), closed: true });
  const sync = await f.repo.applySignedBatch([invalidHistory], publicKey);
  assert.equal(sync.results[0].verification, 'HISTORY_DIVERGENCE');
  const result = await issue(f.repo, committed.authorizationId);
  assert.equal(result.accepted, false); assert.equal(result.errorCode, 'ORIGINAL_ENTITLEMENT_NOT_PROVABLY_INACTIVE');
  assert.equal(Object.keys((await f.repo.read()).recoveryPasses).length, 0);
  assert.equal(recoveryPoolAvailability(await f.repo.read(), f.repo.capacityConfig).committed, 1);
});

test('P10-P20 verifier authenticates signatures and rejects payload tampering and cross-protocol reuse', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), issued = await issue(f.repo, committed.authorizationId), envelope = issued.passes[0];
  const keyId = recoveryIssuerKeyIdFor(issuer.privateKey), keys = { [keyId]: publicKey };
  const valid = verifyRecoveryPass(envelope, keys, NOW); assert.equal(valid.authentic, true); assert.equal(valid.currentlyValid, true); assert.equal(valid.admissionEligible, false);
  for (const [name, value] of [['passengerId', pid(2)], ['authorizationId', randomUUID()], ['originalPassId', 'YS-OTHER-0001'], ['recoveryDepartureId', 'DEMO-WINTER-001'], ['capacityCommitmentId', 'CAPACITYCOMMIT#00000000-0000-0000-0000-000000000000'], ['expiresAt', envelope.payload.expiresAt + 1000], ['version', 2], ['issuerKeyId', 'unknown']]) {
    const altered = { ...envelope, payload: { ...envelope.payload, [name]: value } };
    assert.equal(verifyRecoveryPass(altered, keys, NOW).authentic, false, name);
  }
  assert.equal(verifyRecoveryPass(envelope, {}, NOW).errorCode, 'UNKNOWN_RECOVERY_ISSUER');
  assert.equal(verifyRecoveryPass({ ...envelope, signature: 'A'.repeat(20) }, keys, NOW).errorCode, 'MALFORMED_RECOVERY_PASS');
  assert.equal(verifyRecoveryPass(envelope, keys, envelope.payload.expiresAt).errorCode, 'RECOVERY_PASS_EXPIRED');
  assert.equal(verifyRecoveryPass(envelope, keys, envelope.payload.notBefore - 1).errorCode, 'RECOVERY_PASS_NOT_YET_VALID');
  const ordinary = { payload: pass(pid(8)).payload, signature: pass(pid(9)).signature };
  assert.equal(verifyRecoveryPass(ordinary, keys, NOW).authentic, false);
  assert.equal(verifyRecoveryPass({ ...envelope, payload: { ...envelope.payload, gateScope: ['A'] } }, keys, NOW).errorCode, 'MALFORMED_RECOVERY_PASS');
});

test('P21/P22 exact issuance replay is stable and changed operation identity conflicts', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), first = await issue(f.repo, committed.authorizationId);
  const retry = await f.repo.issuePassengerRecoveryPasses({ operationId: first.operationId, authorizationId: committed.authorizationId }, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW);
  assert.equal(retry.retry, true); assert.deepEqual(retry.passes, first.passes);
  const conflict = await f.repo.issuePassengerRecoveryPasses({ operationId: first.operationId, authorizationId: randomUUID() }, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW);
  assert.equal(conflict.errorCode, 'RECOVERY_PASS_OPERATION_ID_CONFLICT');
  assert.equal((await issue(f.repo, committed.authorizationId)).errorCode, 'RECOVERY_PASSES_ALREADY_ISSUED');
});

test('P23 concurrent issuance contenders create one durable pass set', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), operationId = randomUUID(), request = { operationId, authorizationId: committed.authorizationId };
  const results = await Promise.all(Array.from({ length: 12 }, () => f.repo.issuePassengerRecoveryPasses(request, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW)));
  assert.equal(results.filter(x => x.accepted).length, 12); assert.equal(new Set(results.map(x => x.passes[0].payload.recoveryPassId)).size, 1);
  const state = await f.repo.read(); assert.equal(Object.keys(state.recoveryPasses).length, 1); assert.equal(Object.keys(state.recoveryPassBindings).length, 1);
});

test('P24/P25 lost response and repository reconstruction return the original signed pass', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), original = f.repo.issuePassengerRecoveryPasses.bind(f.repo); let drop = true;
  f.repo.issuePassengerRecoveryPasses = async (...args) => { const result = await original(...args); if (drop) { drop = false; throw Error('INJECTED_ISSUANCE_ACK_LOSS'); } return result; };
  const operationId = randomUUID(), request = { operationId, authorizationId: committed.authorizationId };
  await assert.rejects(() => f.repo.issuePassengerRecoveryPasses(request, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW), /INJECTED_ISSUANCE_ACK_LOSS/);
  const rebuilt = new LocalRepository(f.path), recovered = await rebuilt.issuePassengerRecoveryPasses(request, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW);
  assert.equal(recovered.retry, true); assert.equal((await rebuilt.getRecoveryPassIssuance(committed.authorizationId, publicKey)).passes[0].signature, recovered.passes[0].signature);
});

test('P26 precommit persistence failure does not expose or persist a signed pass', async t => {
  const f = await ready({ ids: [pid(40), pid(41)] }); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), failing = new LocalRepository(f.path, CONFIG, { persistState: async () => { throw Error('INJECTED_BEFORE_RENAME'); } });
  await assert.rejects(() => issue(failing, committed.authorizationId), /INJECTED_BEFORE_RENAME/);
  const state = await f.repo.read(); assert.equal(Object.keys(state.recoveryPasses).length, 0); assert.equal((await f.repo.getPassengerRecoveryAuthorization(committed.authorizationId)).passStatus, 'NOT_ISSUED');
});

test('P27 corrupt issuance records fail closed on retrieval and retry', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), issued = await issue(f.repo, committed.authorizationId);
  await changed(f.repo, state => { state.recoveryPasses[issued.passes[0].payload.recoveryPassId].signature = 'corrupt'; });
  assert.equal((await f.repo.getRecoveryPassIssuance(committed.authorizationId, publicKey)).errorCode, 'RECOVERY_PASS_STATE_INCONSISTENT');
  assert.equal((await f.repo.issuePassengerRecoveryPasses({ operationId: issued.operationId, authorizationId: committed.authorizationId }, issuer.privateKey, recoveryIssuerKeyIdFor(issuer.privateKey), publicKey, NOW)).errorCode, 'RECOVERY_PASS_STATE_INCONSISTENT');
});

test('P29/P30 group issuance is atomic for KEEP_TOGETHER and excludes unassigned SPLIT_ALLOWED members', async t => {
  const together = await ready({ ids: [pid(11), pid(12)], policy: 'KEEP_TOGETHER' });
  try { const committed = await authorize(together.repo, together.input), issued = await issue(together.repo, committed.authorizationId); assert.equal(issued.passes.length, 2); assert.equal((await together.repo.getPassengerRecoveryAuthorization(committed.authorizationId)).passStatus, 'ISSUED'); }
  finally { await together.cleanup(); }
  const split = await ready({ ids: [pid(21), pid(22), pid(23), pid(24)], policy: 'SPLIT_ALLOWED' });
  try { const committed = await authorize(split.repo, split.input), row = (await split.repo.read()).passengerRecoveryAuthorizations[committed.authorizationId], issued = await issue(split.repo, committed.authorizationId); assert.equal(issued.passes.length, row.passengers.length); assert.ok(row.groups[0].unassignedPassengerIds.every(id => !issued.passes.some(p => p.payload.passengerId === id))); }
  finally { await split.cleanup(); }
});

test('P31/P32 QR JSON representation round-trips exact signature and rejects malformed payload', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), envelope = (await issue(f.repo, committed.authorizationId)).passes[0];
  assert.deepEqual(decodePass(encodePass(envelope)), envelope); assert.match(qrSvg(envelope), /<svg/);
  assert.throws(() => decodePass('{broken'), SyntaxError); assert.throws(() => decodePass('{"payload":{}}'), /signed pass/);
});

test('P33/P34 recovery authenticity is not ordinary boarding eligibility', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), envelope = (await issue(f.repo, committed.authorizationId)).passes[0];
  assert.equal(validPayload(envelope.payload, 'A', NOW, 'DEMO-RECOVERY-001'), 'Malformed pass');
  assert.equal(verifyRecoveryPass(envelope, { [recoveryIssuerKeyIdFor(issuer.privateKey)]: publicKey }, NOW).admissionEligible, false);
});

test('P35/P36/P37 operator API protects issuance and retrieval; P38 AWS issuance remains unsupported', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), app = createApplication({ repository: f.repo, privateKey: issuer.privateKey, mode: 'local', auth: { operator }, now: () => AT });
  const path = '/api/passenger-recovery/passes', body = JSON.stringify({ operationId: randomUUID(), authorizationId: committed.authorizationId });
  assert.equal((await app({ method: 'POST', path, body })).status, 403);
  assert.equal((await app({ method: 'POST', path, headers: { 'x-demo-gate-token': operator }, body })).status, 403);
  const headers = { 'x-demo-operator-token': operator }, issued = await app({ method: 'POST', path, headers, body }); assert.equal(issued.status, 200);
  const retrieved = await app({ method: 'GET', path: `${path}/${committed.authorizationId}`, headers }); assert.deepEqual(retrieved.body.passes, issued.body.passes);
  assert.equal((await app({ method: 'GET', path: `${path}/${committed.authorizationId}` })).status, 403);
  const aws = createApplication({ repository: {}, privateKey: issuer.privateKey, mode: 'aws', auth: { operator } });
  assert.equal((await aws({ method: 'POST', path, headers, body })).status, 501);
});

test('P39 issuance changes no admission or travel history', async t => {
  const f = await ready(); t.after(f.cleanup); const committed = await authorize(f.repo, f.input), before = await f.repo.read();
  const issued = await issue(f.repo, committed.authorizationId), after = await f.repo.read();
  assert.equal(issued.status, 'RECOVERY_PASSES_ISSUED_NOT_BOARDING'); assert.equal(canonical(after.events), canonical(before.events)); assert.equal(Object.values(after.events).some(e => e.event?.passId === issued.passes[0].payload.recoveryPassId), false);
});

test('P40 ordinary passenger, transfer, replacement, and assurance repository APIs remain available', async t => {
  const f = await fixture(); t.after(f.cleanup); assert.equal(typeof f.repo.applyBatch, 'function'); assert.equal(typeof f.repo.requestTransfer, 'function'); assert.equal(typeof f.repo.commitReplacement, 'function'); assert.equal(typeof f.repo.getAssuranceData, 'function');
});

test('local issuer key is created once with restrictive permissions and remains stable across reload', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-issuer-key-')), path = join(dir, 'issuer.pem');
  try {
    const first = await loadOrCreateLocalIssuerKey(path), second = await loadOrCreateLocalIssuerKey(path);
    assert.equal(createPublicKey(first).export({ type: 'spki', format: 'der' }).toString('base64'), createPublicKey(second).export({ type: 'spki', format: 'der' }).toString('base64'));
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
