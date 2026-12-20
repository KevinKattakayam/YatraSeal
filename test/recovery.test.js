import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { capacityUncertainty, openRecovery, recordRecoveryEvidence, authorizeRecovery, completeRecovery, continuityPlan } from '../recovery.js';
import { departureAssurance } from '../assurance.js';
import { LocalRepository } from '../local-repository.js';
import { AwsRepository } from '../aws-repository.js';
import { createEvidence, verifyEvidence } from '../evidence.js';
import { CONFIG } from '../config.js';
import { createApplication } from '../application.js';

const at = '2026-12-17T00:00:00.000Z';
const departureId = 'DEMO-WINTER-001';
const device = { deviceId: randomUUID(), gateId: 'A', departureId, enrollmentRevision: 1, sequence: 0, digest: null, status: 'ACTIVE', lastCheckpoint: null };
const evidence = () => ({ events: [], transfers: [], checkpoints: [], devices: [device], signedHistory: [] });
const input = (recoveryId = randomUUID()) => ({ recoveryId, deviceId: device.deviceId, gateId: 'A', departureId, failureClass: 'DEVICE_UNAVAILABLE', source: 'OPERATOR_REPORTED' });

test('central uncertainty is bounded by allocated capacity and never inferred from a heartbeat', () => {
  const data = evidence();
  const before = capacityUncertainty(data);
  assert.equal(before.capacity, 20); assert.equal(before.minimumPhysical, 0); assert.equal(before.maximumPhysical, 20);
  assert.equal(before.uncertain, 20); assert.equal(before.safelyRecoverable, 0); assert.equal(before.conserved, true);
  data.events.push({ eventId: randomUUID(), departureId, gateId: 'A', kind: 'MANUAL' });
  const after = capacityUncertainty(data);
  assert.equal(after.minimumPhysical, 1); assert.equal(after.maximumPhysical, 20); assert.equal(after.uncertain, 19);
  assert.equal(after.gates[0].centrallyKnownSpendable, 0);
});

test('case retries are exact and a second operation cannot create spendable capacity', () => {
  const state = { recoveryCases: {} }, data = evidence(), request = input();
  const first = openRecovery(state, request, data, at), retry = openRecovery(state, request, data, at);
  assert.equal(first.status, 'EVIDENCE_REQUIRED'); assert.equal(retry.retry, true);
  assert.equal(first.uncertainCapacity, 12);
  assert.throws(() => openRecovery(state, { ...request, failureClass: 'SIGNING_KEY_UNAVAILABLE' }, data, at), /RECOVERY_ID_CONFLICT/);
  assert.throws(() => authorizeRecovery(state, request.recoveryId, { operationId: randomUUID(), action: 'AUTHORIZE_REVIEWED_RECOVERY' }, data, at), /RECOVERY_EVIDENCE_INCOMPLETE/);
  const lost = recordRecoveryEvidence(state, request.recoveryId, { operationId: randomUUID(), kind: 'KEY_LOST', referenceId: 'operator-report' }, data, at);
  assert.equal(lost.status, 'RECOVERY_BLOCKED');
  assert.equal(capacityUncertainty({ ...data, recoveryCases: [lost] }).stranded, 12);
  assert.equal(continuityPlan(capacityUncertainty({ ...data, recoveryCases: [lost] }), [lost], data.devices)[0].action, 'WAIT_FOR_ORIGINAL_RECONCILIATION');
});

test('only a matching signed final checkpoint permits review authorization; it releases zero units', () => {
  const state = { recoveryCases: {} }, data = evidence(), request = input();
  openRecovery(state, request, data, at);
  data.devices[0] = { ...device, sequence: 2, digest: 'a'.repeat(64) };
  data.checkpoints.push({ deviceId: device.deviceId, enrollmentRevision: 1, departureId, gateId: 'A', closed: true, pending: 0, eventIds: [], historyEventId: randomUUID(), historySequence: 2, historyDigest: 'a'.repeat(64) });
  data.devices[0].lastCheckpoint = { eventId: data.checkpoints[0].historyEventId, sequence: 2, digest: 'a'.repeat(64) };
  const operationId = randomUUID(), evidenceInput = { operationId, kind: 'SIGNED_CLOSURE_RECONCILED', referenceId: data.checkpoints[0].historyEventId, token: 'DO_NOT_STORE' };
  recordRecoveryEvidence(state, request.recoveryId, evidenceInput, data, at);
  assert.equal(JSON.stringify(state).includes('DO_NOT_STORE'), false);
  const action = { operationId: randomUUID(), action: 'AUTHORIZE_REVIEWED_RECOVERY' };
  const row = authorizeRecovery(state, request.recoveryId, action, data, at);
  assert.equal(row.status, 'RECOVERY_AUTHORIZED'); assert.equal(row.history.at(-1).releasedCapacity, 0);
  assert.equal(authorizeRecovery(state, request.recoveryId, action, data, at).retry, true);
  const completed = completeRecovery(state, request.recoveryId, { operationId: randomUUID(), action: 'COMPLETE_ORIGINAL_RECONCILIATION' }, data, at);
  assert.equal(completed.status, 'RECOVERED'); assert.equal(completed.history.at(-1).releasedCapacity, 0);
  assert.equal(capacityUncertainty({ ...data, recoveryCases: [row] }).safelyRecoverable, 0);
});

test('local repository persists recovery and assurance blocks false reconciliation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-recovery-'));
  try {
    const path = join(dir, 'state.json'), repo = new LocalRepository(path);
    await repo.mutate(state => { state.devices[device.deviceId] = device; });
    const request = input(), opened = await repo.openRecovery(request, at);
    assert.equal(opened.status, 'EVIDENCE_REQUIRED');
    const reopened = new LocalRepository(path), cases = await reopened.listRecoveryCases();
    assert.equal(cases.length, 1); assert.equal((await reopened.openRecovery(request, at)).retry, true);
    const data = await reopened.getAssuranceData();
    const report = departureAssurance({ ...data, now: at });
    assert.equal(report.verdict, 'ACCOUNTING_INCOMPLETE');
    assert.ok(report.discrepancies.some(d => d.code === 'RECOVERY_UNRESOLVED'));
    const bundle = createEvidence({ config: CONFIG, data, report, generatedAt: at });
    assert.equal(verifyEvidence(bundle, bundle.sha256), true);
    assert.equal(bundle.content.recoveryCases[0].uncertainCapacity, 12);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('mock DynamoDB uses a conditional per-device recovery binding and preserves failed writes', async () => {
  const rows = new Map([[`DEVICE#${device.deviceId}`, { claimKey: `DEVICE#${device.deviceId}`, ...device, digest: 'GENESIS' }]]);
  const conditionalError = () => Object.assign(Error('condition'), { name: 'TransactionCanceledException' });
  let fail = false;
  const db = {
    async get({ Key }) { return { Item: rows.get(Key.claimKey) }; },
    async scan({ TableName }) { return { Items: TableName === 'claims' ? [...rows.values()] : [] }; },
    async transactWrite({ TransactItems }) {
      if (fail) throw Error('synthetic write failure');
      const next = new Map(rows);
      for (const action of TransactItems) {
        if (action.Put) { const item = action.Put.Item; if (next.has(item.claimKey)) throw conditionalError(); next.set(item.claimKey, structuredClone(item)); }
        else if (action.Update?.Key.claimKey.startsWith('EVIDENCE#')) { const key = action.Update.Key.claimKey, old = next.get(key), v = action.Update.ExpressionAttributeValues; next.set(key, { ...old, claimKey: key, schemaVersion: old?.schemaVersion ?? v[':schema'], ready: old?.ready ?? v[':false'], revision: (old?.revision ?? v[':zero']) + v[':one'] }); }
        else throw Error('unsupported recovery mock action');
      }
      rows.clear(); for (const [key, value] of next) rows.set(key, value);
    },
    async put({ Item, ExpressionAttributeValues }) { if (fail) throw Error('synthetic write failure'); const prior = rows.get(Item.claimKey); if (ExpressionAttributeValues && prior.revision !== ExpressionAttributeValues[':prior']) throw conditionalError(); rows.set(Item.claimKey, structuredClone(Item)); }
  };
  const repo = new AwsRepository(db, 'events', 'claims'), request = input();
  fail = true; await assert.rejects(repo.openRecovery(request, at), /synthetic write failure/);
  assert.equal(rows.has(`RECOVERY#${request.recoveryId}`), false);
  fail = false; const opened = await repo.openRecovery(request, at);
  assert.equal(opened.status, 'EVIDENCE_REQUIRED'); assert.equal((await repo.openRecovery(request, at)).retry, true);
  const second = { ...request, recoveryId: randomUUID() };
  await assert.rejects(repo.openRecovery(second, at), /RECOVERY_ALREADY_OPEN/);
  assert.equal((await repo.getSummary()).uniqueVerified, 0);
  assert.equal((await repo.listRecoveryCases()).length, 1);
});

test('protected recovery API rejects unauthenticated actions and returns explicit evidence errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-recovery-api-'));
  try {
    const repo = new LocalRepository(join(dir, 'state.json'));
    await repo.mutate(state => { state.devices[device.deviceId] = device; });
    const app = createApplication({ repository: repo, privateKey: generateKeyPairSync('ed25519').privateKey, mode: 'aws', auth: { operator: 'synthetic-operator-secret', gate: 'synthetic-gate-token-0123456789' }, now: () => at });
    const request = input(), args = { method: 'POST', path: '/api/recovery-cases', body: JSON.stringify(request) };
    assert.equal((await app(args)).status, 403);
    const headers = { 'x-demo-operator-token': 'synthetic-operator-secret' };
    const opened = await app({ ...args, headers }); assert.equal(opened.status, 200);
    assert.equal((await app({ method: 'GET', path: '/api/recovery-cases', headers })).body.cases.length, 1);
    const denied = await app({ method: 'POST', path: `/api/recovery-cases/${request.recoveryId}/authorize`, headers, body: JSON.stringify({ operationId: randomUUID(), action: 'AUTHORIZE_REVIEWED_RECOVERY' }) });
    assert.equal(denied.status, 409); assert.equal(denied.body.error, 'RECOVERY_EVIDENCE_INCOMPLETE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
