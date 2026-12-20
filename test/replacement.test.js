import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync, createPublicKey } from 'node:crypto';
import { CONFIG } from '../config.js';
import { newReplacementChallenge, enrollDevice, deviceKeyId } from '../device-registry.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { applySignedRecord } from '../signed-reconciliation.js';
import { commitReplacement, replacementPayload, unallocatedBalance, verifyReplacementGrant } from '../replacement.js';
import { capacityUncertainty } from '../recovery.js';
import { departureAssurance } from '../assurance.js';
import { AwsRepository } from '../aws-repository.js';
import { LocalRepository } from '../local-repository.js';
import { createApplication } from '../application.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const at = '2026-12-17T00:00:00.000Z', now = Date.parse(at), departureId = 'DEMO-WINTER-001';
const config = { departures: [{ ...CONFIG.departures[0], capacity: 22 }] };
const setup = async () => {
  const originalId = randomUUID(), recoveryId = randomUUID(), ownershipId = randomUUID(), deviceId = randomUUID();
  const state = { devices: { [originalId]: { deviceId: originalId, gateId: 'A', departureId, enrollmentRevision: 1, status: 'QUARANTINED' } }, recoveryCases: { [recoveryId]: { recoveryId, gateId: 'A', departureId, deviceId: originalId, status: 'RECOVERY_BLOCKED' } }, challenges: {}, replacementGrants: {} };
  const challenge = newReplacementChallenge(state, { deviceId, gateId: 'A', departureId, recoveryId, ownershipId }, now); state.challenges[challenge.challengeId] = challenge;
  const keys = await createGateKeys(), proof = await proveEnrollment(challenge, keys.privateKey);
  const device = await enrollDevice(state, challenge.challengeId, keys.publicKey, proof, now + 1);
  return { state, device, recoveryId, ownershipId, originalId };
};

test('replacement proof binds epoch, recovery case and zero-capacity device', async () => {
  const { state, device, recoveryId, ownershipId } = await setup();
  assert.equal(device.enrollmentRevision, 2); assert.equal(device.baseAllocation, 0);
  assert.equal(device.status, 'PENDING_REPLACEMENT'); assert.equal(device.recoveryId, recoveryId);
  assert.equal(device.ownershipId, ownershipId);
  assert.equal(state.devices[device.deviceId].privateKey, undefined);
  assert.equal(Object.values(state.devices).length, 2);
});

test('versioned domain-separated reservation consumes only independent unallocated capacity', async () => {
  const { state, device, recoveryId, ownershipId } = await setup(), issuer = generateKeyPairSync('ed25519');
  const request = { grantId: randomUUID(), ownershipId, deviceId: device.deviceId, recoveryId, departureId, gateId: 'A', source: { kind: 'UNALLOCATED' }, amount: 2, allocationRevision: 1 };
  assert.equal(unallocatedBalance(config).available, 2);
  const grant = commitReplacement(state, request, device, state.recoveryCases[recoveryId], issuer.privateKey, at, config);
  assert.equal(grant.status, 'COMMITTED_UNACTIVATED');
  assert.equal((await verifyReplacementGrant(grant, await crypto.subtle.importKey('spki', createPublicKey(issuer.privateKey).export({ type: 'spki', format: 'der' }), 'Ed25519', false, ['verify']))), true);
  assert.equal(commitReplacement(state, request, device, state.recoveryCases[recoveryId], issuer.privateKey, at, config).retry, true);
  assert.equal(unallocatedBalance(config, departureId, Object.values(state.replacementGrants)).available, 0);
  const bounds = capacityUncertainty({ config, replacementGrants: Object.values(state.replacementGrants) });
  assert.equal(bounds.conserved, true); assert.equal(bounds.pendingReplacementGrants, 2); assert.equal(bounds.unallocated, 0);
  assert.equal(bounds.maximumPhysical, 20); // Reserved seats are not spendable or physically admitted.
  const report = departureAssurance({ config, replacementGrants: Object.values(state.replacementGrants), now: at });
  assert.equal(report.verdict, 'ACCOUNTING_INCOMPLETE'); assert.ok(report.discrepancies.some(d => d.code === 'REPLACEMENT_GRANT_UNACTIVATED'));
  assert.throws(() => commitReplacement(state, { ...request, grantId: randomUUID() }, device, state.recoveryCases[recoveryId], issuer.privateKey, at, config), /INVALID_REPLACEMENT_REQUEST/);
});

test('default fully allocated departure and uncertain source cannot fund replacement', async () => {
  const { state, device, recoveryId, ownershipId } = await setup(), issuer = generateKeyPairSync('ed25519');
  const request = { grantId: randomUUID(), ownershipId, deviceId: device.deviceId, recoveryId, departureId, gateId: 'A', source: { kind: 'UNALLOCATED' }, amount: 1, allocationRevision: 1 };
  assert.throws(() => commitReplacement(state, request, device, state.recoveryCases[recoveryId], issuer.privateKey, at), /INDEPENDENT_CAPACITY_UNAVAILABLE/);
  assert.throws(() => replacementPayload({ ...request, source: { kind: 'UNCERTAIN', deviceId: state.recoveryCases[recoveryId].deviceId } }, device, state.recoveryCases[recoveryId], config), /INVALID_REPLACEMENT_REQUEST/);
});

test('local JSON repository retains a committed grant across reconstruction and exact retry', async () => {
  const { state, device, recoveryId, ownershipId } = await setup(), issuer = generateKeyPairSync('ed25519');
  const dir = await mkdtemp(join(tmpdir(), 'ys-replacement-'));
  try {
    const path = join(dir, 'state.json'), repo = new LocalRepository(path, config);
    await repo.mutate(s => { s.devices = state.devices; s.recoveryCases = state.recoveryCases; });
    const request = { grantId: randomUUID(), ownershipId, deviceId: device.deviceId, recoveryId, departureId, gateId: 'A', source: { kind: 'UNALLOCATED' }, amount: 2, allocationRevision: 1 };
    const first = await repo.commitReplacement(request, issuer.privateKey, at), reopened = new LocalRepository(path, config);
    assert.equal(first.status, 'COMMITTED_UNACTIVATED');
    assert.equal((await reopened.commitReplacement(request, issuer.privateKey, at)).retry, true);
    assert.equal((await reopened.listReplacementGrants()).length, 1);
    assert.equal((await reopened.getAssuranceData()).replacementGrants[0].payload.amount, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('mock DynamoDB conditional pool permits one of two concurrent grants for the same two seats', async () => {
  const a = await setup(), b = await setup(), issuer = generateKeyPairSync('ed25519');
  const rows = new Map();
  for (const fixture of [a, b]) {
    rows.set(`DEVICE#${fixture.device.deviceId}`, { claimKey: `DEVICE#${fixture.device.deviceId}`, ...fixture.device, digest: 'GENESIS' });
    rows.set(`RECOVERY#${fixture.recoveryId}`, { claimKey: `RECOVERY#${fixture.recoveryId}`, ...fixture.state.recoveryCases[fixture.recoveryId] });
  }
  const rejected = () => Object.assign(Error('conditional'), { name: 'TransactionCanceledException' });
  const db = {
    async get({ Key }) { return { Item: rows.get(Key.claimKey) }; },
    async scan({ TableName }) { return { Items: TableName === 'claims' ? [...rows.values()] : [] }; },
    async transactWrite({ TransactItems }) {
      const [pool, grant, binding, recovery] = TransactItems, key = pool.Update.Key.claimKey, previous = rows.get(key)?.reserved ?? 0;
      if (previous > pool.Update.ExpressionAttributeValues[':maxBefore'] || rows.has(grant.Put.Item.claimKey) || rows.has(binding.Put.Item.claimKey)) throw rejected();
      rows.set(key, { claimKey: key, reserved: previous + pool.Update.ExpressionAttributeValues[':amount'] });
      rows.set(grant.Put.Item.claimKey, structuredClone(grant.Put.Item)); rows.set(binding.Put.Item.claimKey, structuredClone(binding.Put.Item));
      const caseRow = rows.get(recovery.Update.Key.claimKey); caseRow.replacement = structuredClone(recovery.Update.ExpressionAttributeValues[':replacement']);
    }
  };
  const repo = new AwsRepository(db, 'events', 'claims', config);
  const request = f => ({ grantId: randomUUID(), ownershipId: f.ownershipId, deviceId: f.device.deviceId, recoveryId: f.recoveryId, departureId, gateId: 'A', source: { kind: 'UNALLOCATED' }, amount: 2, allocationRevision: 1 });
  const [first, second] = await Promise.allSettled([repo.commitReplacement(request(a), issuer.privateKey, at), repo.commitReplacement(request(b), issuer.privateKey, at)]);
  assert.deepEqual([first.status, second.status].sort(), ['fulfilled', 'rejected']);
  assert.equal(rows.get(`REPLACEMENTPOOL#${departureId}`).reserved, 2);
  assert.equal((await repo.listReplacementGrants()).length, 1);
});

test('replacement API is operator-protected and the default departure cannot reserve already allocated seats', async () => {
  const { state, device, recoveryId, ownershipId } = await setup(), issuer = generateKeyPairSync('ed25519');
  const dir = await mkdtemp(join(tmpdir(), 'ys-replacement-api-'));
  try {
    const repo = new LocalRepository(join(dir, 'state.json'));
    await repo.mutate(s => { s.devices = state.devices; s.recoveryCases = state.recoveryCases; });
    const app = createApplication({ repository: repo, privateKey: issuer.privateKey, mode: 'aws', auth: { operator: 'synthetic-operator-secret', gate: 'synthetic-gate-token-0123456789' }, now: () => at });
    const request = { grantId: randomUUID(), ownershipId, deviceId: device.deviceId, recoveryId, departureId, gateId: 'A', source: { kind: 'UNALLOCATED' }, amount: 1, allocationRevision: 1 };
    const args = { method: 'POST', path: '/api/replacement/grants', body: JSON.stringify(request) };
    assert.equal((await app(args)).status, 403);
    const denied = await app({ ...args, headers: { 'x-demo-operator-token': 'synthetic-operator-secret' } });
    assert.equal(denied.status, 409); assert.equal(denied.body.error, 'INDEPENDENT_CAPACITY_UNAVAILABLE');
    assert.equal((await repo.listReplacementGrants()).length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('valid late signed historical evidence creates a review alert without a central admission', async () => {
  const keys = await createGateKeys(), originalId = randomUUID(), replacementId = randomUUID(), recoveryId = randomUUID();
  const original = { deviceId: originalId, gateId: 'A', departureId, enrollmentRevision: 1, keyId: deviceKeyId(keys.publicKey), publicKey: keys.publicKey, status: 'QUARANTINED', sequence: 0, digest: null, allocationRevision: 0 };
  const state = { devices: { [originalId]: original }, recoveryCases: { [recoveryId]: { recoveryId, deviceId: originalId, gateId: 'A', departureId, replacement: { deviceId: replacementId, status: 'ENROLLED_ZERO_ALLOCATION' } } }, signedRecords: {}, integrityAlerts: {}, events: {}, claims: {}, conflicts: {} };
  const event = { eventId: randomUUID(), departureId, gateId: 'A', allocationVersion: 1, kind: 'MANUAL', passId: null, occurredAt: at, envelope: null, reason: 'DEMO_SCENARIO' };
  const signed = await signHistoryEvent(original, keys.privateKey, 1, null, 'MANUAL', event);
  const result = await applySignedRecord(state, signed, generateKeyPairSync('ed25519').privateKey, at);
  assert.equal(result.verification, 'HISTORICAL_EVIDENCE_REVIEW_REQUIRED');
  assert.equal(Object.keys(state.events).length, 0); assert.equal(original.sequence, 0);
  assert.equal(Object.values(state.integrityAlerts)[0].reason, 'HISTORICAL_EVIDENCE_REVIEW_REQUIRED');
});
