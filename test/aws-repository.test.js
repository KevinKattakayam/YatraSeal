import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AwsRepository } from '../aws-repository.js';
import { DEPARTURE } from '../shared.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { buildAuthorizationTransaction } from '../aws-recovery-authorization.js';

export class FakeDynamo {
  constructor() { this.tables = { events: new Map(), claims: new Map() }; this.lock = Promise.resolve(); this.fail = false; this.failAfterCommit = false; this.transactionHook = null; this.trace = []; }
  key(table, item) { return table === 'events' ? item.eventId : item.claimKey; }
  async get(input) { return { Item: this.tables[input.TableName].get(this.key(input.TableName, input.Key)) }; }
  async transactWrite(input) {
    const task = this.lock.then(() => {
      this.trace.push({ type: 'transaction-attempt', actionCount: input.TransactItems.length });
      if (this.fail) throw Error('write failed');
      const copies = { events: new Map(this.tables.events), claims: new Map(this.tables.claims) };
      const reject = () => { const e = Error('conditional'); e.name = 'TransactionCanceledException'; throw e; };
      const touched = new Set();
      for (const action of input.TransactItems) {
        const type = ['Put', 'Update', 'Delete', 'ConditionCheck'].find(k => action[k]);
        if (!type || Object.keys(action).length !== 1) throw Error('unsupported mock transaction action');
        const op = action[type], key = this.key(op.TableName, op.Item || op.Key), table = copies[op.TableName], prior = table.get(key), v = op.ExpressionAttributeValues || {}, expr = op.ConditionExpression || '';
        const identity = `${op.TableName}#${key}`;
        if (touched.has(identity)) throw Error('duplicate transaction item is unsupported by DynamoDB');
        touched.add(identity);
        if (type === 'ConditionCheck') {
          if (expr.includes('attribute_not_exists')) { if (prior) reject(); }
          else if (expr.includes('ready = :ready')) { if (!prior || prior.schemaVersion !== v[':schema'] || prior.ready !== v[':ready'] || prior.revision !== v[':revision']) reject(); }
          else if (expr.includes('#available = :available')) { const names = op.ExpressionAttributeNames; if (!prior || prior.schemaVersion !== v[':schema'] || prior[names['#status']] !== v[':ready'] || prior.revision !== v[':revision'] || prior[names['#available']] !== v[':available'] || prior[names['#committed']] !== v[':committed']) reject(); }
          else if (expr.includes('#available >= :seats')) { const names = op.ExpressionAttributeNames; if (!prior || prior.schemaVersion !== v[':schema'] || prior[names['#status']] !== v[':ready'] || prior.revision !== v[':revision'] || prior[names['#available']] < v[':seats'] || prior[names['#committed']] !== v[':committed'] || prior[names['#capacity']] !== v[':capacity']) reject(); }
          else throw Error(`unsupported mock condition: ${expr}`);
          continue;
        }
        if (type === 'Put') {
          if (expr.includes('revision <')) { if (prior && !(prior.revision < v[':revision'])) reject(); }
          else if (expr.includes('attribute_not_exists')) { if (prior) reject(); }
          else if (expr.includes('revision = :prior')) { if (!prior || prior.revision !== v[':prior']) reject(); }
          else if (expr) throw Error(`unsupported mock put condition: ${expr}`);
          table.set(key, op.Item); continue;
        }
        if (type === 'Update') {
          if (key.startsWith('EVIDENCE#')) {
            if (expr.includes('attribute_not_exists(claimKey)')) { if (prior) reject(); }
            else if (expr.includes('ready = :false')) { if (!prior || prior.schemaVersion !== v[':schema'] || prior.revision !== v[':revision'] || prior.ready !== false) reject(); }
            else if (expr && !(expr.includes('attribute_not_exists(schemaVersion)') || prior?.schemaVersion === v[':schema'])) reject();
            table.set(key, { ...prior, claimKey: key, schemaVersion: prior?.schemaVersion ?? v[':schema'], ready: v[':true'] !== undefined ? v[':true'] : prior?.ready ?? v[':false'], revision: (prior?.revision ?? v[':zero']) + (op.UpdateExpression.includes('+ :one') ? v[':one'] : 0) }); continue;
          }
          if (key.startsWith('RECOVERYPOOL#')) {
            const names = op.ExpressionAttributeNames;
            if (!prior || prior.schemaVersion !== v[':schema'] || prior[names['#status']] !== v[':ready'] || prior.revision !== v[':revision'] || prior.available < v[':seats'] || prior.committed !== v[':committed'] || prior.capacity !== v[':capacity']) reject();
            table.set(key, { ...prior, available: prior.available - v[':seats'], committed: prior.committed + v[':seats'], revision: prior.revision + v[':one'] }); continue;
          }
          if (expr === '#state = :expected') {
            if (!prior || prior.state !== v[':expected']) reject();
            table.set(key, { ...prior, state: v[':state'], history: v[':history'], ...(v[':receipt'] ? { receipt: v[':receipt'], grant: v[':grant'], grantedAt: v[':at'] } : { acknowledgement: v[':ack'], completedAt: v[':at'] }) }); continue;
          }
          if (expr === '#status = :issued AND expiresEpoch > :now') {
            if (!prior || prior.status !== v[':issued'] || prior.expiresEpoch <= v[':now']) reject();
            table.set(key, { ...prior, status: v[':consumed'] }); continue;
          }
          if (v[':oldSequence'] === undefined || !expr.includes('#sequence = :oldSequence AND #digest = :oldDigest AND #status = :active')) throw Error(`unsupported mock update condition: ${expr}`);
          if (!prior || prior.sequence !== v[':oldSequence'] || prior.digest !== v[':oldDigest'] || prior.status !== v[':active']) reject();
          table.set(key, { ...prior, sequence: v[':sequence'], digest: v[':digest'], allocationRevision: v[':allocationRevision'], lastSync: v[':at'], ...(v[':checkpoint'] ? { lastCheckpoint: v[':checkpoint'] } : {}), ...(v[':closed'] === true ? { closed: true } : {}) });
        }
      }
      this.tables = copies;
      if (this.failAfterCommit) { this.failAfterCommit = false; const error = Error('response lost after commit'); error.name = 'TimeoutError'; throw error; }
    }); this.lock = task.catch(() => {}); return task;
  }
  put(input) { return this.transactWrite({ TransactItems: [{ Put: input }] }); }
  async scan(input) { return { Items: [...this.tables[input.TableName].values()] }; }
  async update(input) {
    if (this.fail) throw Error('write failed');
    const key = this.key(input.TableName, input.Key), row = this.tables[input.TableName].get(key);
    if (!row) { const error = Error('missing'); error.name = 'ConditionalCheckFailedException'; throw error; }
    if (input.ConditionExpression === '#state = :expected') {
      if (row.state !== input.ExpressionAttributeValues[':expected']) { const error = Error('transfer transition'); error.name = 'ConditionalCheckFailedException'; throw error; }
      const values = input.ExpressionAttributeValues;
      const next = { ...row, state: values[':state'], history: values[':history'], ...(values[':receipt'] ? { receipt: values[':receipt'], grant: values[':grant'], grantedAt: values[':at'] } : { acknowledgement: values[':ack'], completedAt: values[':at'] }) };
      this.tables[input.TableName].set(key, next); return { Attributes: next };
    }
    if (input.ExpressionAttributeValues[':expected'] && row.reviewStatus !== input.ExpressionAttributeValues[':expected']) { const error = Error('review transition'); error.name = 'ConditionalCheckFailedException'; throw error; }
    const next = { ...row };
    if (input.UpdateExpression.includes('list_append')) {
      next.reviewStatus = input.ExpressionAttributeValues[':action'];
      next.history = [...(row.history || []), ...input.ExpressionAttributeValues[':entry']];
    } else for (const [placeholder, field] of Object.entries(input.ExpressionAttributeNames)) {
      const index = placeholder.slice(2);
      next[field] = input.ExpressionAttributeValues[`:v${index}`];
    }
    this.tables[input.TableName].set(key, next);
    return { Attributes: next };
  }
}
const event = gateId => ({ eventId: randomUUID(), passId: 'YS-CONCURRENT-1', departureId: DEPARTURE, gateId, kind: 'VERIFIED', occurredAt: new Date().toISOString(), envelope: null });

async function signedRecoveryFixture(db, passengerCount = 1) {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { canonical } = await import('../shared.js');
  const { planPassengerRecovery } = await import('../passenger-recovery.js');
  const repo = new AwsRepository(db, 'events', 'claims'), issuer = generateKeyPairSync('ed25519'), gate = await createGateKeys();
  const now = Date.parse('2026-12-19T12:00:00.000Z'), at = new Date(now).toISOString();
  const scope = { deviceId: randomUUID(), gateId: 'A', departureId: DEPARTURE };
  const challenge = await repo.createDeviceChallenge(scope, now);
  let device = await repo.enrollDevice(challenge.challengeId, gate.publicKey, await proveEnrollment(challenge, gate.privateKey), now + 1);
  const closure = await signHistoryEvent(device, gate.privateKey, 1, null, 'GATE_CLOSURE', { eventId: randomUUID(), closed: true });
  assert.equal((await repo.applySignedOne(closure, issuer.publicKey)).verification, 'VALID_EVENT');
  device = await repo.getDevice(scope.deviceId);
  const checkpoint = { gateId: 'A', departureId: DEPARTURE, allocationVersion: 1, allocationRevision: 0, assigned: 12, revision: 1, closed: true, physical: 0, verified: 0, manual: 0, observations: 0, pending: 0, pendingEventIds: [], eventIds: [], at };
  const checkpointRecord = await signHistoryEvent(device, gate.privateKey, 2, closure.digest, 'CHECKPOINT', { eventId: randomUUID(), checkpoint });
  assert.equal((await repo.applySignedOne(checkpointRecord, issuer.publicKey)).verification, 'VALID_EVENT');
  assert.equal((await repo.putCheckpoint({ ...checkpoint, deviceId: scope.deviceId, enrollmentRevision: 1, historyEventId: checkpointRecord.body.eventId, historySequence: 2, historyDigest: checkpointRecord.digest })).status, 'CHECKPOINT_STORED');
  device = await repo.getDevice(scope.deviceId);
  assert.equal((await repo.initializePassengerRecoveryAuthorizationReadiness(true)).ready, true);
  const issuerPem = issuer.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const entitlements = Array.from({ length: passengerCount }, (_, index) => {
    const passengerId = `PAX-SYN-RACE-${String(index + 1).padStart(3, '0')}`;
    const payload = { version: 1, keyId: 'demo-1', passId: `YS-${randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase()}`, departureId: DEPARTURE, allocationVersion: 1, allowedGates: ['A'], expiresAt: now + 86400000, recoveryPassengerId: passengerId };
    return { passengerId, envelope: { payload, signature: sign(null, Buffer.from(canonical(payload)), issuer.privateKey).toString('base64') } };
  });
  const makeInput = async (entitlement, operationId = randomUUID()) => {
    const eligibility = await repo.evaluatePassengerRecoveryEligibility({ entitlements: [entitlement] }, issuerPem, now);
    assert.equal(eligibility.entitlements?.[0]?.status, 'PROVABLY_INACTIVE', JSON.stringify(eligibility));
    const passengerId = entitlement.passengerId;
    const network = { departures: [{ id: 'DEMO-RECOVERY-001', locationId: 'KEDARNATH', departureAt: 500, deadline: 700, status: 'CONFIRMED', capacity: 3, confirmed: 3, reserved: 0, used: 0, assistance: [], walkMinutes: 0, travelMinutes: 30, risk: 1 }] };
    const requests = [{ id: `REQ-${passengerId}`, passengerIds: [passengerId], origin: 'KEDARNATH', originalDepartureId: DEPARTURE, readyAt: 100, maxWait: 1000, maxWalk: 0, maxTransferWait: 1000, reason: 'CANCELLED', groupPolicy: 'KEEP_TOGETHER', requiredAssistance: [] }];
    return { operationId, expectedCapacityRevision: eligibility.capacity.revision, proposal: { network, requests, plan: planPassengerRecovery(network, requests), evidenceRevisions: { [passengerId]: eligibility.entitlements[0].evidenceRevision } }, entitlements: [entitlement] };
  };
  return { repo, issuerPem, entitlements, at, gate, device, checkpoint, checkpointRecord, makeInput };
}
test('concurrent first claims have one winner, exact retries preserve counts', async () => {
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims');
  const a = event('A'), b = event('B');
  const results = await Promise.all([repo.applyOne(a), repo.applyOne(b)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['DUPLICATE_AFTER_SYNC', 'SYNCED_OK']);
  assert.equal((await repo.applyOne(a)).retry, true);
  assert.equal((await repo.applyOne(b)).retry, true);
  assert.equal((await repo.applyOne({ ...a, passId: 'YS-CHANGED-1' })).status, 'PERMANENT_ERROR');
  assert.equal((await repo.getAssuranceData()).integrityAlerts.length, 1);
  assert.deepEqual(await repo.getSummary(), { uniqueVerified: 1, conflicts: 1, manual: 0, observations: 0, physical: 2 });
  const conflict = (await repo.listConflicts())[0];
  assert.equal(conflict.conflictId, results[0].status === 'DUPLICATE_AFTER_SYNC' ? a.eventId : b.eventId);
  assert.equal(conflict.reviewStatus, 'UNREVIEWED');
  await repo.reviewConflict(conflict.conflictId, 'ACKNOWLEDGED', 'DEMO_EXCEPTION', '2026-01-01T00:00:00.000Z');
  assert.equal(await repo.reviewConflict(conflict.conflictId, 'ACKNOWLEDGED', 'DEMO_EXCEPTION', '2026-01-01T00:00:01.000Z'), false);
  await repo.reviewConflict(conflict.conflictId, 'REVIEWED', 'GATE_PROCESS_REVIEW', '2026-01-01T00:00:02.000Z');
  assert.equal((await repo.getConflict(conflict.conflictId)).history.length, 2);
  assert.equal((await repo.getSummary()).physical, 2);
});
test('failed write leaves no event or claim, so upload can retry', async () => {
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims'), a = event('A');
  db.fail = true;
  await assert.rejects(repo.applyOne(a), /write failed/);
  assert.equal(db.tables.events.size, 0);
  assert.equal(db.tables.claims.size, 0);
  db.fail = false;
  assert.equal((await repo.applyOne(a)).status, 'SYNCED_OK');
});
test('mock Dynamo enrolled history advances with admission in one conditional transaction', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims'), keys = await createGateKeys(), issuer = generateKeyPairSync('ed25519');
  const scope = { deviceId: randomUUID(), gateId: 'A', departureId: DEPARTURE }, now = Date.parse('2026-12-17T00:00:00.000Z');
  const challenge = await repo.createDeviceChallenge(scope, now);
  const device = await repo.enrollDevice(challenge.challengeId, keys.publicKey, await proveEnrollment(challenge, keys.privateKey), now + 1);
  assert.equal(device.sequence, 0); assert.equal((await repo.listDevices()).length, 1);
  const admission = { eventId: randomUUID(), passId: null, departureId: DEPARTURE, gateId: 'A', allocationVersion: 1, kind: 'MANUAL', occurredAt: new Date(now).toISOString(), envelope: null, reason: 'DEMO_SCENARIO' };
  const signed = await signHistoryEvent(device, keys.privateKey, 1, null, 'MANUAL', admission);
  const [first, race] = await Promise.all([repo.applySignedOne(signed, issuer.privateKey), repo.applySignedOne(signed, issuer.privateKey)]);
  assert.equal(first.status, 'SYNCED_OK', JSON.stringify({ first, race })); assert.equal(race.status, 'SYNCED_OK', JSON.stringify({ first, race }));
  assert.equal((await repo.getSummary()).physical, 1); assert.equal((await repo.getDevice(device.deviceId)).sequence, 1);
  assert.equal((await repo.applyOne({ ...admission, eventId: randomUUID() })).error, 'ENROLLED_DEVICE_REQUIRES_SIGNED_HISTORY');
  db.fail = true;
  const second = await signHistoryEvent(device, keys.privateKey, 2, signed.digest, 'MANUAL', { ...admission, eventId: randomUUID() });
  await assert.rejects(repo.applySignedOne(second, issuer.privateKey), /write failed/);
  db.fail = false; assert.equal((await repo.getDevice(device.deviceId)).sequence, 1); assert.equal((await repo.getSummary()).physical, 1);
  assert.equal((await repo.applySignedOne(second, issuer.privateKey)).verification, 'VALID_EVENT');
  const { makeCheckpoint } = await import('../assurance.js');
  const received = (await repo.getAssuranceData()).events.map(e => ({ ...e, synced: true }));
  const cp = makeCheckpoint({ gateId: 'A', departureId: DEPARTURE, allocationVersion: 1, assigned: 12, revision: 2, closed: true }, received, new Date(now).toISOString());
  const anchorId = randomUUID(), anchor = await signHistoryEvent(device, keys.privateKey, 3, second.digest, 'CHECKPOINT', { eventId: anchorId, checkpoint: cp });
  assert.equal((await repo.applySignedOne(anchor, issuer.privateKey)).verification, 'VALID_EVENT');
  const anchored = { ...cp, deviceId: device.deviceId, enrollmentRevision: 1, historyEventId: anchorId, historySequence: 3, historyDigest: anchor.digest };
  assert.equal((await repo.putCheckpoint(anchored)).status, 'CHECKPOINT_STORED');
  assert.equal((await repo.putCheckpoint({ ...anchored, historyDigest: '0'.repeat(64) })).status, 'CHECKPOINT_MISMATCH');
});
test('DynamoDB checkpoint revisions are monotonic and excluded from unique claims', async () => {
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims');
  const cp = { gateId: 'A', departureId: DEPARTURE, revision: 1, assigned: 12, allocationVersion: 1, closed: false, physical: 0, verified: 0, manual: 0, observations: 0, pending: 0, pendingEventIds: [], eventIds: [], at: '2026-12-17T00:00:00.000Z' };
  assert.equal((await repo.putCheckpoint(cp)).status, 'CHECKPOINT_STORED');
  assert.equal((await repo.putCheckpoint(cp)).retry, true);
  assert.equal((await repo.putCheckpoint({ ...cp, closed: true })).status, 'CHECKPOINT_MISMATCH');
  assert.equal((await repo.putCheckpoint({ ...cp, revision: 2, closed: true })).status, 'CHECKPOINT_STORED');
  assert.equal((await repo.putCheckpoint(cp)).status, 'STALE_CHECKPOINT');
  assert.equal((await repo.getSummary()).uniqueVerified, 0);
  assert.equal((await repo.getAssuranceData()).checkpoints[0].closed, true);
});
test('mock Dynamo transfer transitions are conditional, retryable and excluded from first claims', async () => {
  const { grantPayload, localSurrender, localActivate } = await import('../capacity-transfer.js');
  const { generateKeyPairSync, sign, verify } = await import('node:crypto');
  const { canonical } = await import('../shared.js');
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims');
  const request = { transferId: randomUUID(), departureId: DEPARTURE, sourceGateId: 'A', targetGateId: 'B', amount: 2, allocationVersion: 1 };
  const a = { workspaceId: randomUUID(), departureId: DEPARTURE, gateId: 'A', allocationVersion: 1, assigned: 12, revision: 0 };
  const b = { workspaceId: randomUUID(), departureId: DEPARTURE, gateId: 'B', allocationVersion: 1, assigned: 8, revision: 0 };
  const receipt = localSurrender(a, [], request).receipt;
  const key = generateKeyPairSync('ed25519').privateKey, payload = grantPayload(request, receipt);
  const grant = { payload, signature: sign(null, Buffer.from(canonical(payload)), key).toString('base64') };
  assert.equal((await repo.requestTransfer(request, '2026-12-17T00:00:00Z')).state, 'REQUESTED');
  assert.equal((await repo.requestTransfer(request, '2026-12-17T00:00:01Z')).retry, true);
  db.fail = true;
  await assert.rejects(repo.commitSurrender(request.transferId, receipt, grant, '2026-12-17T00:00:02Z'), /write failed/);
  assert.equal((await repo.getTransfer(request.transferId)).state, 'REQUESTED');
  db.fail = false;
  assert.equal((await repo.commitSurrender(request.transferId, receipt, grant, '2026-12-17T00:00:03Z')).state, 'GRANT_COMMITTED');
  assert.equal((await repo.commitSurrender(request.transferId, receipt, grant, '2026-12-17T00:00:04Z')).retry, true);
  const ack = localActivate(b, [], grant, true).acknowledgement;
  assert.equal((await repo.completeTransfer(request.transferId, ack, '2026-12-17T00:00:05Z')).state, 'COMPLETED');
  assert.equal((await repo.completeTransfer(request.transferId, ack, '2026-12-17T00:00:06Z')).retry, true);
  assert.equal((await repo.getSummary()).uniqueVerified, 0);
  assert.equal((await repo.getAssuranceData()).transfers[0].state, 'COMPLETED');
});

test('AWS recovery readiness fails closed unless explicit fenced-writer cutover is asserted', async () => {
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims');
  assert.equal((await repo.initializePassengerRecoveryAuthorizationReadiness()).errorCode, 'FENCED_WRITER_CUTOVER_REQUIRED');
  assert.equal(db.tables.claims.size, 0);
  const initialized = await repo.initializePassengerRecoveryAuthorizationReadiness(true);
  assert.equal(initialized.ready, true);
  assert.equal((await repo.recoveryReadiness()).ready, true, JSON.stringify(await repo.recoveryReadiness()));
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').capacity, 3);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, 3);
});

test('AWS replacement reserve excludes the dedicated three-seat recovery pool', async () => {
  const { unallocatedBalance } = await import('../replacement.js');
  const repo = new AwsRepository(new FakeDynamo(), 'events', 'claims');
  const reserve = unallocatedBalance(repo.authorizationConfig, 'DEMO-RECOVERY-001', []);
  assert.equal(reserve.recoveryPool, 3);
  assert.equal(reserve.available, 0);
  assert.equal(reserve.conserved, true);
});

test('modeled recovery transaction atomically commits capacity, unique entitlement, authorization and operation receipt', async () => {
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims');
  const authorizationId = randomUUID(), operationId = randomUUID(), passId = 'YS-SYNTHETIC-0001';
  const passenger = { passengerId: 'PAX-SYN-001', originalDepartureId: DEPARTURE, passId, recoveryDepartureId: 'DEMO-RECOVERY-001', groupId: 'REQ-SYN-001', groupPolicy: 'KEEP_TOGETHER', entitlementStatus: 'PROVABLY_INACTIVE', evidenceReferences: ['closure', 'checkpoint'], evidenceRevision: 'revision-1' };
  const row = { schemaVersion: 1, authorizationId, operationId, requestDigest: 'a'.repeat(64), status: 'AUTHORIZED_CAPACITY_COMMITTED', passStatus: 'NOT_ISSUED', recoveryDepartureId: 'DEMO-RECOVERY-001', passengers: [passenger], groups: [], capacity: { owner: 'CENTRAL_RECOVERY', departureId: 'DEMO-RECOVERY-001', seats: 1 }, evidence: {}, commitRevision: 'commit-1', committedAt: '2026-12-19T00:00:00.000Z' };
  const result = { accepted: true, authorizationId, operationId, requestDigest: row.requestDigest, status: row.status, passStatus: row.passStatus, recoveryDepartureId: row.recoveryDepartureId, passengers: [passenger], groups: [], capacity: row.capacity, evidence: {}, commitRevision: row.commitRevision, committedAt: row.committedAt };
  const snapshot = { state: { passengerRecoveryAuthorizations: { [authorizationId]: row } }, fences: new Map([[DEPARTURE, 4], ['DEMO-RECOVERY-001', 0]]), pool: { departureId: 'DEMO-RECOVERY-001', capacity: 3, available: 3, committed: 0, revision: 0, status: 'READY' } };
  for (const [departureId, revision] of snapshot.fences) db.tables.claims.set(`EVIDENCE#${departureId}`, { claimKey: `EVIDENCE#${departureId}`, schemaVersion: 1, ready: true, revision });
  db.tables.claims.set('RECOVERYPOOL#DEMO-RECOVERY-001', { claimKey: 'RECOVERYPOOL#DEMO-RECOVERY-001', schemaVersion: 1, departureId: 'DEMO-RECOVERY-001', owner: 'CENTRAL_RECOVERY', capacity: 3, available: 3, committed: 0, revision: 0, status: 'READY' });
  const actions = buildAuthorizationTransaction(repo, { operationId }, result, snapshot, row.requestDigest);
  assert.equal(repo.validateRecoveryTransaction(actions).actionCount, 7);
  const duplicates = new Set(actions.map(a => { const o = Object.values(a)[0]; return `${o.TableName}#${o.Key?.claimKey ?? o.Item?.claimKey}`; }));
  assert.equal(duplicates.size, actions.length);
  const outcomes = await Promise.allSettled([db.transactWrite({ TransactItems: actions }), db.transactWrite({ TransactItems: actions })]);
  assert.equal(outcomes.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, 2);
  assert.equal(db.tables.claims.get(`AUTHZ#${authorizationId}`).authorizationId, authorizationId);
  assert.equal(db.tables.claims.get(`ENTITLEMENTAUTH#${DEPARTURE}#${passId}`).authorizationId, authorizationId);
  assert.equal(db.tables.claims.get(`RECOVERYOP#${operationId}`).result.authorizationId, authorizationId);
});

test('modeled transaction failure before commit leaves every authorization record absent', async () => {
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims');
  const authorizationId = randomUUID(), operationId = randomUUID();
  const person = { passengerId: 'PAX-SYN-002', originalDepartureId: DEPARTURE, passId: 'YS-SYNTHETIC-0002' };
  const row = { authorizationId, operationId, passengers: [person], capacity: { seats: 1 } };
  const snapshot = { state: { passengerRecoveryAuthorizations: { [authorizationId]: row } }, fences: new Map([[DEPARTURE, 2], ['DEMO-RECOVERY-001', 0]]), pool: { departureId: 'DEMO-RECOVERY-001', capacity: 3, available: 3, committed: 0, revision: 0, status: 'READY' } };
  const actions = buildAuthorizationTransaction(repo, { operationId }, { accepted: true, authorizationId }, snapshot, 'b'.repeat(64));
  db.fail = true;
  await assert.rejects(db.transactWrite({ TransactItems: actions }), /write failed/);
  assert.equal(db.tables.claims.size, 0);
});

test('late conditional failure rolls back staged pool and authorization writes in the transaction model', async () => {
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims');
  const authorizationId = randomUUID(), operationId = randomUUID(), person = { passengerId: 'PAX-SYN-003', originalDepartureId: DEPARTURE, passId: 'YS-SYNTHETIC-0003' };
  const row = { authorizationId, operationId, requestDigest: 'c'.repeat(64), passengers: [person], groups: [], capacity: { owner: 'CENTRAL_RECOVERY', departureId: 'DEMO-RECOVERY-001', seats: 1 }, recoveryDepartureId: 'DEMO-RECOVERY-001' };
  const snapshot = { state: { passengerRecoveryAuthorizations: { [authorizationId]: row } }, fences: new Map([[DEPARTURE, 2], ['DEMO-RECOVERY-001', 0]]), pool: { departureId: 'DEMO-RECOVERY-001', capacity: 3, available: 3, committed: 0, revision: 0, status: 'READY' } };
  for (const [departureId, revision] of snapshot.fences) db.tables.claims.set(`EVIDENCE#${departureId}`, { claimKey: `EVIDENCE#${departureId}`, schemaVersion: 1, ready: true, revision });
  db.tables.claims.set('RECOVERYPOOL#DEMO-RECOVERY-001', { claimKey: 'RECOVERYPOOL#DEMO-RECOVERY-001', schemaVersion: 1, departureId: 'DEMO-RECOVERY-001', owner: 'CENTRAL_RECOVERY', capacity: 3, available: 3, committed: 0, revision: 0, status: 'READY' });
  db.tables.claims.set(`ENTITLEMENTAUTH#${DEPARTURE}#${person.passId}`, { claimKey: `ENTITLEMENTAUTH#${DEPARTURE}#${person.passId}`, departureId: DEPARTURE, passId: person.passId, authorizationId: randomUUID(), operationId: randomUUID() });
  const actions = buildAuthorizationTransaction(repo, { operationId }, { accepted: true, authorizationId }, snapshot, row.requestDigest);
  await assert.rejects(db.transactWrite({ TransactItems: actions }), /conditional/);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, 3);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').committed, 0);
  assert.equal(db.tables.claims.has(`AUTHZ#${authorizationId}`), false);
  assert.equal(db.tables.claims.has(`CAPACITYCOMMIT#${authorizationId}`), false);
  assert.equal(db.tables.claims.has(`RECOVERYOP#${operationId}`), false);
});

test('shared authorization path commits against a fully signed synthetic fixture in the Dynamo transaction model', async () => {
  const { generateKeyPairSync, sign, verify } = await import('node:crypto');
  const { canonical } = await import('../shared.js');
  const { planPassengerRecovery } = await import('../passenger-recovery.js');
  const { readRecoveryAuthorizationSnapshot } = await import('../aws-recovery-authorization.js');
  const { resolveEntitlement } = await import('../entitlement-resolution.js');
  const db = new FakeDynamo(), repo = new AwsRepository(db, 'events', 'claims');
  const issuer = generateKeyPairSync('ed25519'), gate = await createGateKeys(), now = Date.parse('2026-12-19T12:00:00.000Z'), at = new Date(now).toISOString();
  const scope = { deviceId: randomUUID(), gateId: 'A', departureId: DEPARTURE };
  const challenge = await repo.createDeviceChallenge(scope, now);
  let device = await repo.enrollDevice(challenge.challengeId, gate.publicKey, await proveEnrollment(challenge, gate.privateKey), now + 1);
  const closure = await signHistoryEvent(device, gate.privateKey, 1, null, 'GATE_CLOSURE', { eventId: randomUUID(), closed: true });
  assert.equal((await repo.applySignedOne(closure, issuer.publicKey)).verification, 'VALID_EVENT');
  device = await repo.getDevice(scope.deviceId);
  const checkpoint = { gateId: 'A', departureId: DEPARTURE, allocationVersion: 1, allocationRevision: 0, assigned: 12, revision: 1, closed: true, physical: 0, verified: 0, manual: 0, observations: 0, pending: 0, pendingEventIds: [], eventIds: [], at };
  const cpRecord = await signHistoryEvent(device, gate.privateKey, 2, closure.digest, 'CHECKPOINT', { eventId: randomUUID(), checkpoint });
  assert.equal((await repo.applySignedOne(cpRecord, issuer.publicKey)).verification, 'VALID_EVENT');
  assert.equal((await repo.putCheckpoint({ ...checkpoint, deviceId: scope.deviceId, enrollmentRevision: 1, historyEventId: cpRecord.body.eventId, historySequence: 2, historyDigest: cpRecord.digest })).status, 'CHECKPOINT_STORED');
  assert.equal((await repo.initializePassengerRecoveryAuthorizationReadiness(true)).ready, true);
  const passengerId = 'PAX-SYN-009', payload = { version: 1, keyId: 'demo-1', passId: `YS-${randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase()}`, departureId: DEPARTURE, allocationVersion: 1, allowedGates: ['A'], expiresAt: now + 86400000, recoveryPassengerId: passengerId };
  const envelope = { payload, signature: sign(null, Buffer.from(canonical(payload)), issuer.privateKey).toString('base64') };
  assert.equal(verify(null, Buffer.from(canonical(payload)), issuer.publicKey, Buffer.from(envelope.signature, 'base64')), true);
  const entitlements = [{ passengerId, envelope }], issuerPem = issuer.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.equal(verify(null, Buffer.from(canonical(payload)), (await import('node:crypto')).createPublicKey(issuerPem), Buffer.from(envelope.signature, 'base64')), true);
  const snapshot = await readRecoveryAuthorizationSnapshot(repo, entitlements);
  assert.equal(resolveEntitlement(envelope, issuerPem, snapshot.state, { config: repo.authorizationConfig, now }).status, 'PROVABLY_INACTIVE');
  const eligibility = await repo.evaluatePassengerRecoveryEligibility({ entitlements }, issuerPem, now);
  assert.equal(eligibility.entitlements?.[0]?.status, 'PROVABLY_INACTIVE', JSON.stringify(eligibility));
  const network = { departures: [{ id: 'DEMO-RECOVERY-001', locationId: 'KEDARNATH', departureAt: 500, deadline: 700, status: 'CONFIRMED', capacity: 3, confirmed: 3, reserved: 0, used: 0, assistance: [], walkMinutes: 0, travelMinutes: 30, risk: 1 }] };
  const requests = [{ id: 'REQ-SYN-009', passengerIds: [passengerId], origin: 'KEDARNATH', originalDepartureId: DEPARTURE, readyAt: 100, maxWait: 1000, maxWalk: 0, maxTransferWait: 1000, reason: 'CANCELLED', groupPolicy: 'KEEP_TOGETHER', requiredAssistance: [] }];
  const plan = planPassengerRecovery(network, requests);
  const input = { operationId: randomUUID(), expectedCapacityRevision: eligibility.capacity.revision, proposal: { network, requests, plan, evidenceRevisions: { [passengerId]: eligibility.entitlements[0].evidenceRevision } }, entitlements };
  const committed = await repo.authorizePassengerRecovery(input, issuerPem, at);
  assert.equal(committed.accepted, true, JSON.stringify(committed));
  assert.equal(committed.passStatus, 'NOT_ISSUED');
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, 2);
  assert.equal((await repo.getPassengerRecoveryAuthorization(committed.authorizationId)).accepted, true);
  const retry = await repo.authorizePassengerRecovery(input, issuerPem, at);
  assert.equal(retry.authorizationId, committed.authorizationId);
  assert.equal(retry.retry, true);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, 2);
});

test('25 independent AWS repository instances contend at one modeled transaction boundary for the final recovery seat', async () => {
  const db = new FakeDynamo(), fixture = await signedRecoveryFixture(db, 27);
  for (let i = 0; i < 2; i++) {
    const input = await fixture.makeInput(fixture.entitlements[i]);
    assert.equal((await new AwsRepository(db, 'events', 'claims').authorizePassengerRecovery(input, fixture.issuerPem, fixture.at)).accepted, true);
  }
  assert.deepEqual([db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').committed], [1, 2]);
  const inputs = await Promise.all(fixture.entitlements.slice(2).map(entitlement => fixture.makeInput(entitlement)));
  const transact = db.transactWrite.bind(db), parties = inputs.length;
  let arrived = 0, release;
  const allAtBoundary = new Promise(resolve => { release = resolve; });
  db.transactWrite = async request => {
    if (!db.barrierReleased && request.TransactItems.some(action => action.Put?.Item?.claimKey?.startsWith('RECOVERYOP#'))) {
      arrived++;
      if (arrived === parties) { db.barrierReleased = true; release(); }
      await allAtBoundary;
    }
    return transact(request);
  };
  const repositories = inputs.map(() => new AwsRepository(db, 'events', 'claims'));
  const outcomes = await Promise.all(inputs.map((input, index) => repositories[index].authorizePassengerRecovery(input, fixture.issuerPem, fixture.at)));
  assert.equal(arrived, 25, 'all contenders reached the transaction boundary before any contender committed');
  assert.equal(outcomes.filter(result => result.accepted).length, 1, JSON.stringify(outcomes.map(result => result.errorCode || result.authorizationId)));
  assert.deepEqual([db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').committed], [0, 3]);
  const receipts = [...db.tables.claims.values()].filter(row => row.claimKey.startsWith('RECOVERYOP#'));
  assert.equal(receipts.length, 27);
  const authorizations = [...db.tables.claims.values()].filter(row => row.claimKey.startsWith('AUTHZ#'));
  const commitments = [...db.tables.claims.values()].filter(row => row.claimKey.startsWith('CAPACITYCOMMIT#'));
  assert.equal(authorizations.length, 3);
  assert.equal(commitments.length, 3);
  assert.equal([...db.tables.claims.values()].filter(row => row.claimKey.startsWith('ENTITLEMENTAUTH#')).length, 3);
  assert.equal([...db.tables.claims.values()].filter(row => row.claimKey.startsWith('AUTHZ#')).reduce((sum, row) => sum + row.capacity.seats, 0), 3);
});

test('ambiguous post-commit acknowledgement is resolved by the durable operation receipt', async () => {
  const db = new FakeDynamo(), fixture = await signedRecoveryFixture(db), input = await fixture.makeInput(fixture.entitlements[0]);
  db.failAfterCommit = true;
  const result = await new AwsRepository(db, 'events', 'claims').authorizePassengerRecovery(input, fixture.issuerPem, fixture.at);
  assert.equal(result.accepted, true, JSON.stringify(result));
  assert.equal(result.retry, true);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, 2);
  const restarted = new AwsRepository(db, 'events', 'claims');
  const retry = await restarted.authorizePassengerRecovery(input, fixture.issuerPem, fixture.at);
  assert.equal(retry.accepted, true);
  assert.equal(retry.authorizationId, result.authorizationId);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, 2);
});

test('25 concurrent exact retries from independent repositories converge on one durable authorization', async () => {
  const db = new FakeDynamo(), fixture = await signedRecoveryFixture(db), input = await fixture.makeInput(fixture.entitlements[0]);
  const transact = db.transactWrite.bind(db), parties = 25;
  let arrived = 0, release;
  const allAtBoundary = new Promise(resolve => { release = resolve; });
  db.transactWrite = async request => {
    if (!db.barrierReleased && request.TransactItems.some(action => action.Put?.Item?.claimKey === `RECOVERYOP#${input.operationId}`)) {
      arrived++;
      if (arrived === parties) { db.barrierReleased = true; release(); }
      await allAtBoundary;
    }
    return transact(request);
  };
  const results = await Promise.all(Array.from({ length: parties }, () => new AwsRepository(db, 'events', 'claims').authorizePassengerRecovery(structuredClone(input), fixture.issuerPem, fixture.at)));
  assert.equal(arrived, parties);
  assert.equal(new Set(results.map(result => result.authorizationId)).size, 1);
  assert.equal(results.filter(result => result.accepted).length, parties);
  assert.equal([...db.tables.claims.values()].filter(row => row.claimKey.startsWith('AUTHZ#')).length, 1);
  assert.equal([...db.tables.claims.values()].filter(row => row.claimKey.startsWith('RECOVERYOP#')).length, 1);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, 2);
});

test('different operations racing for the same original entitlement create one entitlement binding', async () => {
  const db = new FakeDynamo(), fixture = await signedRecoveryFixture(db), entitlement = fixture.entitlements[0];
  const inputs = await Promise.all([fixture.makeInput(entitlement), fixture.makeInput(entitlement)]);
  const transact = db.transactWrite.bind(db);
  let arrived = 0, release;
  const bothAtBoundary = new Promise(resolve => { release = resolve; });
  db.transactWrite = async request => {
    if (!db.barrierReleased && request.TransactItems.some(action => action.Put?.Item?.claimKey?.startsWith('RECOVERYOP#'))) {
      arrived++;
      if (arrived === 2) { db.barrierReleased = true; release(); }
      await bothAtBoundary;
    }
    return transact(request);
  };
  const results = await Promise.all(inputs.map(input => new AwsRepository(db, 'events', 'claims').authorizePassengerRecovery(input, fixture.issuerPem, fixture.at)));
  assert.equal(arrived, 2);
  assert.equal(results.filter(result => result.accepted).length, 1, JSON.stringify(results));
  assert.equal([...db.tables.claims.values()].filter(row => row.claimKey.startsWith('ENTITLEMENTAUTH#')).length, 1);
  assert.equal([...db.tables.claims.values()].filter(row => row.claimKey.startsWith('AUTHZ#')).length, 1);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').committed, 1);
});

test('a durable business rejection and a success racing on one operation ID leave one canonical outcome', async () => {
  const db = new FakeDynamo(), fixture = await signedRecoveryFixture(db), valid = await fixture.makeInput(fixture.entitlements[0]);
  const invalid = structuredClone(valid); invalid.proposal.requests[0].passengerIds = [];
  const transact = db.transactWrite.bind(db);
  let arrived = 0, release;
  const bothAtBoundary = new Promise(resolve => { release = resolve; });
  db.transactWrite = async request => {
    if (!db.barrierReleased && request.TransactItems.some(action => action.Put?.Item?.claimKey === `RECOVERYOP#${valid.operationId}`)) {
      arrived++;
      if (arrived === 2) { db.barrierReleased = true; release(); }
      await bothAtBoundary;
    }
    return transact(request);
  };
  const [a, b] = await Promise.all([
    new AwsRepository(db, 'events', 'claims').authorizePassengerRecovery(valid, fixture.issuerPem, fixture.at),
    new AwsRepository(db, 'events', 'claims').authorizePassengerRecovery(invalid, fixture.issuerPem, fixture.at)
  ]);
  assert.equal(arrived, 2);
  const receipt = db.tables.claims.get(`RECOVERYOP#${valid.operationId}`);
  assert.ok(receipt);
  assert.equal(receipt.requestDigest, receipt.result.requestDigest);
  assert.equal([a, b].filter(result => result.errorCode === 'OPERATION_ID_CONFLICT').length, 1);
  const authCount = [...db.tables.claims.values()].filter(row => row.claimKey.startsWith('AUTHZ#')).length;
  assert.ok(authCount === 0 || authCount === 1);
  assert.equal([...db.tables.claims.values()].filter(row => row.claimKey.startsWith('CAPACITYCOMMIT#')).length, authCount);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').committed, authCount);
});

test('a later accepted checkpoint between snapshot and transaction fences the stale recommendation', async () => {
  const db = new FakeDynamo(), fixture = await signedRecoveryFixture(db), input = await fixture.makeInput(fixture.entitlements[0]);
  const checkpoint = { ...fixture.checkpoint, revision: 2, at: new Date(Date.parse(fixture.at) + 1000).toISOString() };
  const revisedRecord = await signHistoryEvent(fixture.device, fixture.gate.privateKey, 3, fixture.checkpointRecord.digest, 'CHECKPOINT', { eventId: randomUUID(), checkpoint });
  const transact = db.transactWrite.bind(db);
  let inserted = false;
  db.transactWrite = async request => {
    if (!inserted && request.TransactItems.some(action => action.Put?.Item?.claimKey === `RECOVERYOP#${input.operationId}`)) {
      inserted = true;
      const persisted = await fixture.repo.applySignedOne(revisedRecord, fixture.issuerPem);
      assert.equal(persisted.verification, 'VALID_EVENT', JSON.stringify(persisted));
      assert.equal((await fixture.repo.putCheckpoint({ ...checkpoint, deviceId: fixture.device.deviceId, enrollmentRevision: 1, historyEventId: revisedRecord.body.eventId, historySequence: 3, historyDigest: revisedRecord.digest })).status, 'CHECKPOINT_STORED');
    }
    return transact(request);
  };
  const result = await new AwsRepository(db, 'events', 'claims').authorizePassengerRecovery(input, fixture.issuerPem, fixture.at);
  assert.equal(inserted, true);
  assert.equal(result.accepted, false);
  assert.equal(result.errorCode, 'STALE_ENTITLEMENT_EVIDENCE', JSON.stringify(result));
  assert.equal([...db.tables.claims.values()].filter(row => row.claimKey.startsWith('AUTHZ#')).length, 0);
  assert.equal([...db.tables.claims.values()].filter(row => row.claimKey.startsWith('CAPACITYCOMMIT#')).length, 0);
  assert.equal(db.tables.claims.get('RECOVERYPOOL#DEMO-RECOVERY-001').available, 3);
  assert.equal(db.tables.claims.get(`RECOVERYOP#${input.operationId}`).result.accepted, false);
});

test('production signed-history writer refuses boarding-like events after its signed closure', async () => {
  const db = new FakeDynamo(), fixture = await signedRecoveryFixture(db);
  const admission = { eventId: randomUUID(), passId: fixture.entitlements[0].envelope.payload.passId, departureId: DEPARTURE, allocationVersion: 1, gateId: 'A', kind: 'VERIFIED', occurredAt: fixture.at, envelope: fixture.entitlements[0].envelope };
  const signed = await signHistoryEvent(fixture.device, fixture.gate.privateKey, 3, fixture.checkpointRecord.digest, 'VERIFIED', admission);
  const result = await fixture.repo.applySignedOne(signed, fixture.issuerPem);
  assert.equal(result.verification, 'GATE_CLOSED');
  assert.equal(db.tables.events.has(admission.eventId), false);
  assert.equal((await fixture.repo.getDevice(fixture.device.deviceId)).closed, true);
});
