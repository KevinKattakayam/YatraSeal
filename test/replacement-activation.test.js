import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { newReplacementChallenge, enrollDevice } from '../device-registry.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { applySignedRecord } from '../signed-reconciliation.js';
import { commitReplacement, unallocatedBalance } from '../replacement.js';
import { ownershipKey, replacementWorkspace, ownedAdmissionDecision, ownedAccounting, replacementGrantDecision } from '../ownership.js';
import { capacityUncertainty } from '../recovery.js';
import { departureAssurance, makeCheckpoint, validateCheckpoint } from '../assurance.js';
import { AwsRepository } from '../aws-repository.js';
import { createApplication } from '../application.js';
import { validPayload } from '../shared.js';
import { reconcile, summary } from '../sync-core.js';

const at = '2026-12-17T00:00:00.000Z', departureId = 'DEMO-RECOVERY-001';
async function fixture() {
  const originalId = randomUUID(), recoveryId = randomUUID(), deviceId = randomUUID(), ownershipId = randomUUID(), keys = await createGateKeys(), issuer = generateKeyPairSync('ed25519');
  const state = { devices: { [originalId]: { deviceId: originalId, gateId: 'A', departureId, enrollmentRevision: 1, status: 'QUARANTINED', sequence: 0, digest: null } }, recoveryCases: { [recoveryId]: { recoveryId, departureId, gateId: 'A', deviceId: originalId, status: 'RECOVERY_BLOCKED' } }, challenges: {}, replacementGrants: {}, signedRecords: {}, events: {}, claims: {}, conflicts: {} };
  const challenge = newReplacementChallenge(state, { deviceId, ownershipId, gateId: 'A', departureId, recoveryId }, Date.parse(at)); state.challenges[challenge.challengeId] = challenge;
  const enrolled = await enrollDevice(state, challenge.challengeId, keys.publicKey, await proveEnrollment(challenge, keys.privateKey), Date.parse(at) + 1);
  const identity = { ...enrolled, privateKey: keys.privateKey, status: 'ACTIVE' }, scope = { departureId, gateId: 'A', deviceId, enrollmentEpoch: enrolled.enrollmentRevision, ownershipId };
  const workspace = replacementWorkspace(scope, identity, { keyId: 'demo-1', spki: 'synthetic-key' });
  const request = { grantId: randomUUID(), deviceId, ownershipId, recoveryId, departureId, gateId: 'A', source: { kind: 'UNALLOCATED' }, amount: 3, allocationRevision: 1 };
  return { state, originalId, recoveryId, identity, scope, workspace, request, issuer };
}

test('reserve funded activation and boarding preserve historical uncertainty and exact retries', async () => {
  const f = await fixture(), { state, identity, workspace, request, issuer } = f;
  assert.equal(workspace.assigned, 0); assert.equal(workspace.historySequence, 0);
  const initial = { eventId: randomUUID(), ownershipKey: ownershipKey(f.scope), deviceId: identity.deviceId, departureId, gateId: 'A', kind: 'MANUAL' };
  assert.equal(ownedAdmissionDecision([], workspace, initial), 'ZERO_ALLOCATION');
  const grant = commitReplacement(state, request, state.devices[identity.deviceId], state.recoveryCases[f.recoveryId], issuer.privateKey, at);
  assert.equal(unallocatedBalance(undefined, departureId, Object.values(state.replacementGrants)).available, 0);
  assert.equal(replacementGrantDecision(workspace, identity, grant), null);
  assert.equal(replacementGrantDecision(workspace, { ...identity, deviceId: randomUUID() }, grant), 'WORKSPACE_IDENTITY_MISMATCH');
  assert.equal(replacementGrantDecision(workspace, identity, { ...grant, payload: { ...grant.payload, enrollmentEpoch: 3 } }), 'GRANT_SCOPE_MISMATCH');
  const activation = await signHistoryEvent(identity, identity.privateKey, 1, null, 'REPLACEMENT_ACTIVATION', { eventId: randomUUID(), grantId: request.grantId, ownershipId: request.ownershipId, amount: 3, allocationRevision: 1 }, 1);
  const first = await applySignedRecord(state, activation, issuer.privateKey, at);
  assert.equal(first.status, 'SYNCED_OK'); assert.equal(first.verification, 'VALID_EVENT');
  assert.equal((await applySignedRecord(state, activation, issuer.privateKey, at)).verification, 'EXACT_RETRY');
  assert.equal(state.replacementGrants[request.grantId].status, 'ACTIVATION_CONFIRMED');
  assert.equal(state.devices[identity.deviceId].sequence, 1);
  const activeWorkspace = { ...workspace, assigned: 3, allocationRevision: 1, grantId: request.grantId, historySequence: 1, historyDigest: activation.digest, revision: 1 };
  assert.equal(replacementGrantDecision(activeWorkspace, identity, grant), 'EXACT_RETRY');
  const rows = [];
  for (let sequence = 2; sequence <= 4; sequence++) {
    const event = { eventId: randomUUID(), ownershipKey: workspace.ownershipKey, ownershipId: request.ownershipId, deviceId: identity.deviceId, departureId, gateId: 'A', allocationVersion: 1, kind: 'MANUAL', passId: null, occurredAt: at, envelope: null, reason: 'DEMO_SCENARIO' };
    assert.equal(ownedAdmissionDecision(rows, activeWorkspace, event), null); rows.push(event);
    const signed = await signHistoryEvent(identity, identity.privateKey, sequence, state.devices[identity.deviceId].digest, 'MANUAL', event, 1);
    assert.equal((await applySignedRecord(state, signed, issuer.privateKey, at)).status, 'SYNCED_OK');
  }
  assert.equal(ownedAccounting(rows, activeWorkspace).remaining, 0);
  assert.equal(ownedAdmissionDecision(rows, activeWorkspace, { ...initial, ownershipId: request.ownershipId }), 'ALLOCATION_EXHAUSTED');
  const extra = { ...rows[0], eventId: randomUUID() }, extraRecord = await signHistoryEvent(identity, identity.privateKey, 5, state.devices[identity.deviceId].digest, 'MANUAL', extra, 1);
  assert.equal((await applySignedRecord(state, extraRecord, issuer.privateKey, at)).verification, 'REPLACEMENT_ALLOCATION_EXHAUSTED');
  const data = { departureId, events: Object.values(state.events).map(r => r.event), devices: Object.values(state.devices), recoveryCases: Object.values(state.recoveryCases), replacementGrants: Object.values(state.replacementGrants) };
  const bounds = capacityUncertainty(data);
  assert.equal(bounds.invariant, 'PASS'); assert.equal(bounds.confirmedPhysical, 3); assert.equal(bounds.replacementAssigned, 3); assert.equal(bounds.unallocated, 0); assert.equal(bounds.stranded, 10);
  assert.equal(departureAssurance({ ...data, now: at }).verdict === 'RECONCILED', false);
});

test('ownership key isolates epochs and a repeated grant cannot create more capacity', async () => {
  const f = await fixture(); const original = { ...f.scope, deviceId: randomUUID(), enrollmentEpoch: 3, ownershipId: randomUUID() };
  assert.notEqual(ownershipKey(f.scope), ownershipKey(original));
  const event = { eventId: randomUUID(), ownershipKey: ownershipKey(f.scope), ownershipId: f.scope.ownershipId, deviceId: f.identity.deviceId, departureId, gateId: 'A', kind: 'VERIFIED', passId: 'YS-SYNTHETIC-0001' };
  const active = { ...f.workspace, assigned: 3, grantId: randomUUID() };
  assert.equal(ownedAdmissionDecision([event], active, { ...event, eventId: randomUUID() }), 'DUPLICATE_LOCAL');
  assert.equal(ownedAccounting([event, { ...event, eventId: randomUUID(), ownershipKey: ownershipKey(original) }], active).physical, 1);
  const checkpoint = makeCheckpoint({ ...active, revision: 1, closed: true, allocationRevision: 1 }, [event, { ...event, eventId: randomUUID(), ownershipId: original.ownershipId }], at);
  assert.deepEqual(checkpoint.eventIds, [event.eventId]); assert.equal(checkpoint.ownershipId, f.scope.ownershipId);
  assert.equal(validateCheckpoint(checkpoint), null);
});

test('issuer can sign a recovery departure pass without changing the default departure', async () => {
  const issuer = generateKeyPairSync('ed25519');
  const token = 'synthetic-operator-token-0123456789';
  const app = createApplication({ repository: { getSummary: async () => ({}), getAssuranceData: async () => ({ events: [], transfers: [], checkpoints: [], devices: [], recoveryCases: [{ recoveryId: randomUUID(), departureId, gateId: 'A' }, { recoveryId: randomUUID(), departureId: 'DEMO-WINTER-001', gateId: 'B' }], replacementGrants: [] }) }, privateKey: issuer.privateKey, auth: { operator: token }, now: () => at });
  const headers = { 'x-demo-operator-token': token };
  const result = await app({ method: 'POST', path: '/api/issue', headers, body: JSON.stringify({ departureId, allowedGates: ['A'], validityMinutes: 60 }) });
  assert.equal(result.status, 200); assert.equal(result.body.payload.departureId, departureId);
  assert.equal(validPayload(result.body.payload, 'A', Date.parse(at), departureId), null);
  assert.equal(validPayload(result.body.payload, 'A', Date.parse(at)), 'Wrong departure');
  const recovery = await app({ method: 'GET', path: '/api/recovery-cases/recovery', headers });
  assert.equal(recovery.status, 200); assert.equal(recovery.body.capacity.departureId, departureId); assert.equal(recovery.body.cases.length, 1);
});

test('one synthetic pass used by original and replacement epochs is a preserved conflict', () => {
  const state = { events: {}, claims: {}, conflicts: {} }, first = { eventId: randomUUID(), departureId, gateId: 'A', allocationVersion: 1, kind: 'VERIFIED', passId: 'YS-SYNTHETIC-0001', occurredAt: at };
  const second = { ...first, eventId: randomUUID(), deviceId: randomUUID(), ownershipId: randomUUID() };
  assert.equal(reconcile(state, first).status, 'SYNCED_OK');
  assert.equal(reconcile(state, second).status, 'DUPLICATE_AFTER_SYNC');
  assert.equal(reconcile(state, second).retry, true);
  assert.equal(summary(state).physical, 2); assert.equal(summary(state).uniqueVerified, 1);
  assert.equal(Object.values(state.conflicts)[0].secondOwnershipId, second.ownershipId);
});

test('mock DynamoDB activation uses conditional transaction and exact retry', async () => {
  const f = await fixture();
  const grant = commitReplacement(f.state, f.request, f.state.devices[f.identity.deviceId], f.state.recoveryCases[f.recoveryId], f.issuer.privateKey, at);
  const rows = new Map([
    [`DEVICE#${f.identity.deviceId}`, { claimKey: `DEVICE#${f.identity.deviceId}`, ...f.state.devices[f.identity.deviceId], digest: 'GENESIS' }],
    [`REPLACEMENT#${f.request.grantId}`, { claimKey: `REPLACEMENT#${f.request.grantId}`, ...grant }],
    [`RECOVERY#${f.recoveryId}`, { claimKey: `RECOVERY#${f.recoveryId}`, ...f.state.recoveryCases[f.recoveryId] }]
  ]);
  let transactions = 0;
  const db = { async get({ Key }) { return { Item: rows.get(Key.claimKey) }; }, async scan() { return { Items: [...rows.values()] }; }, async transactWrite({ TransactItems }) {
    transactions++; assert.equal(TransactItems.length, 5);
    const [device, allocation, history, recovery, fence] = TransactItems;
    assert.equal(device.Update.Key.claimKey, `DEVICE#${f.identity.deviceId}`);
    assert.equal(allocation.Update.Key.claimKey, `REPLACEMENT#${f.request.grantId}`);
    assert.equal(history.Put.Item.type, 'REPLACEMENT_ACTIVATION');
    assert.equal(recovery.Update.Key.claimKey, `RECOVERY#${f.recoveryId}`);
    assert.equal(fence.Update.Key.claimKey, `EVIDENCE#${f.request.departureId}`);
    if (rows.get(device.Update.Key.claimKey).status !== 'PENDING_REPLACEMENT' || rows.get(allocation.Update.Key.claimKey).status !== 'COMMITTED_UNACTIVATED' || rows.has(history.Put.Item.claimKey)) throw Object.assign(Error('condition'), { name: 'TransactionCanceledException' });
    Object.assign(rows.get(device.Update.Key.claimKey), { status: 'ACTIVE', sequence: 1, digest: history.Put.Item.digest, allocationRevision: 1, baseAllocation: 3 });
    Object.assign(rows.get(allocation.Update.Key.claimKey), { status: 'ACTIVATION_CONFIRMED', activation: allocation.Update.ExpressionAttributeValues[':activation'] });
    rows.set(history.Put.Item.claimKey, history.Put.Item);
    rows.get(recovery.Update.Key.claimKey).replacement.status = 'OPERATIONAL_CONTINUITY_RESTORED';
    const fv = fence.Update.ExpressionAttributeValues, oldFence = rows.get(fence.Update.Key.claimKey), key = fence.Update.Key.claimKey;
    rows.set(key, { ...oldFence, claimKey: key, schemaVersion: oldFence?.schemaVersion ?? fv[':schema'], ready: oldFence?.ready ?? fv[':false'], revision: (oldFence?.revision ?? fv[':zero']) + fv[':one'] });
  } };
  const repo = new AwsRepository(db, 'events', 'claims');
  const record = await signHistoryEvent(f.identity, f.identity.privateKey, 1, null, 'REPLACEMENT_ACTIVATION', { eventId: randomUUID(), grantId: f.request.grantId, ownershipId: f.request.ownershipId, amount: 3, allocationRevision: 1 }, 1);
  const results = await Promise.all([repo.applySignedOne(record, f.issuer.privateKey), repo.applySignedOne(record, f.issuer.privateKey)]);
  assert.deepEqual(results.map(r => r.verification).sort(), ['EXACT_RETRY', 'VALID_EVENT']);
  assert.equal(transactions, 1); assert.equal(rows.get(`REPLACEMENT#${f.request.grantId}`).status, 'ACTIVATION_CONFIRMED');
});
