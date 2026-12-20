import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { LocalRepository } from '../local-repository.js';
import { createApplication } from '../application.js';
import { ConflictWorkflow } from '../workflow.js';
import { canonical, DEPARTURE } from '../shared.js';
import { makeCheckpoint } from '../assurance.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { localSurrender, localActivate, verifyGrant } from '../capacity-transfer.js';

const keys = generateKeyPairSync('ed25519');
const event = (gateId, passId = 'YS-APP-1234') => { const payload = { version: 1, keyId: 'demo-1', passId, departureId: DEPARTURE, allocationVersion: 1, allowedGates: ['A', 'B'], expiresAt: Date.now() + 60000 }; return { eventId: randomUUID(), passId, gateId, departureId: DEPARTURE, allocationVersion: 1, kind: 'VERIFIED', occurredAt: new Date().toISOString(), envelope: { payload, signature: sign(null, Buffer.from(canonical(payload)), keys.privateKey).toString('base64') } }; };
test('eligibility API protects and exposes actual missing device checkpoint scope without mutation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ys-evidence-api-'));t.after(()=>rm(dir,{recursive:true,force:true}));const repo=new LocalRepository(join(dir,'state.json')),operator='synthetic-operator-token-0123456789',app=createApplication({repository:repo,privateKey:keys.privateKey,mode:'local',auth:{operator,gate:'synthetic-gate-token-0123456789'}}),headers={'x-demo-operator-token':operator};
  const challenge=await app({method:'POST',path:'/api/devices/challenge',headers,body:JSON.stringify({deviceId:randomUUID(),gateId:'A',departureId:DEPARTURE})});assert.equal(challenge.status,200);const deviceKeys=await createGateKeys(),enrollment=await app({method:'POST',path:'/api/devices/enroll',headers,body:JSON.stringify({challengeId:challenge.body.challengeId,publicKey:deviceKeys.publicKey,proof:await proveEnrollment(challenge.body,deviceKeys.privateKey)})});assert.equal(enrollment.status,200);
  const payload={version:1,keyId:'demo-1',passId:'YS-CASE-API-1234',departureId:DEPARTURE,allocationVersion:1,allowedGates:['A'],expiresAt:Date.now()+60000,recoveryPassengerId:'PAX-CASE-API'},entitlements=[{passengerId:'PAX-CASE-API',envelope:{payload,signature:sign(null,Buffer.from(canonical(payload)),keys.privateKey).toString('base64')}}],body=JSON.stringify({entitlements}),before=canonical(await repo.read());
  assert.equal((await app({method:'POST',path:'/api/passenger-recovery/eligibility',body})).status,403);const result=await app({method:'POST',path:'/api/passenger-recovery/eligibility',headers,body});assert.equal(result.status,200);const scope=result.body.entitlements[0].scopeResults[0];assert.equal(scope.gateId,'A');assert.equal(scope.devices[0].deviceId,enrollment.body.deviceId);assert.equal(scope.devices[0].checkpoint.status,'MISSING');assert.equal(canonical(await repo.read()),before);
});
test('shared API enforces roles, validates batches, preserves retries and durable review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-app-'));
  try {
    const repo = new LocalRepository(join(dir, 'state.json'));
    const app = createApplication({ repository: repo, privateKey: keys.privateKey, mode: 'aws', auth: { operator: 'synthetic-operator-token-0123456789', gate: 'synthetic-gate-token-0123456789' } });
    const call = (method, path, body = '', headers = {}) => app({ method, path, body, headers });
    assert.equal((await call('POST', '/api/issue', '{}')).status, 403);
    assert.equal((await call('POST', '/api/issue', '{}', { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' })).status, 200);
    assert.equal((await call('POST', '/api/issue', JSON.stringify({ validityMinutes: 121 }), { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' })).status, 400);
    assert.equal((await call('POST', '/api/sync', '{}')).status, 403);
    const a = event('A'), b = event('B'); const gate = { 'x-demo-gate-token': 'synthetic-gate-token-0123456789' };
    assert.equal((await call('POST', '/api/sync', JSON.stringify({ events: [a, { ...b, envelope: null }] }), gate)).status, 400);
    assert.equal((await repo.getSummary()).physical, 0);
    assert.equal((await call('POST', '/api/sync', JSON.stringify({ events: [a] }), gate)).body.results[0].status, 'SYNCED_OK');
    assert.equal((await call('POST', '/api/sync', JSON.stringify({ events: [a] }), gate)).body.results[0].retry, true);
    const altered = event('A', 'YS-OTHER-1234'); altered.eventId = a.eventId;
    assert.equal((await call('POST', '/api/sync', JSON.stringify({ events: [altered] }), gate)).body.results[0].status, 'PERMANENT_ERROR');
    assert.equal((await repo.getAssuranceData()).integrityAlerts.length, 1);
    assert.equal((await call('POST', '/api/sync', JSON.stringify({ events: [b] }), gate)).body.results[0].status, 'DUPLICATE_AFTER_SYNC');
    const conflict = (await repo.listConflicts())[0]; assert.equal(conflict.reviewStatus, 'UNREVIEWED');
    const review = await call('POST', `/api/conflicts/${conflict.conflictId}/review`, JSON.stringify({ action: 'ACKNOWLEDGED', reason: 'DUPLICATE_PRESENTATION' }), { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' });
    assert.equal(review.status, 200); assert.equal(review.body.reviewStatus, 'ACKNOWLEDGED');
    assert.equal((await call('POST', `/api/conflicts/${conflict.conflictId}/review`, JSON.stringify({ action: 'ACKNOWLEDGED', reason: 'DUPLICATE_PRESENTATION' }), { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' })).status, 409);
    assert.equal((await call('POST', `/api/conflicts/${conflict.conflictId}/review`, JSON.stringify({ action: 'REVIEWED', reason: 'GATE_PROCESS_REVIEW' }), { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' })).status, 200);
    assert.equal((await repo.getConflict(conflict.conflictId)).history.length, 2);
    assert.equal((await repo.getSummary()).physical, 2);
    assert.equal((await call('GET', '/api/health')).body.repository, 'REACHABLE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('operator-authorized enrollment and signed sync reject unsigned downgrade', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-identity-api-')); try {
    const repo = new LocalRepository(join(dir, 'state.json'));
    const app = createApplication({ repository: repo, privateKey: keys.privateKey, mode: 'aws', auth: { operator: 'synthetic-operator-token-0123456789', gate: 'synthetic-gate-token-0123456789' } });
    const call = (method, path, payload = {}, headers = {}) => app({ method, path, body: JSON.stringify(payload), headers });
    const operator = { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' }, gate = { 'x-demo-gate-token': 'synthetic-gate-token-0123456789' };
    const scope = { deviceId: randomUUID(), gateId: 'A', departureId: DEPARTURE };
    assert.equal((await call('POST', '/api/devices/challenge', scope)).status, 403);
    const challenge = (await call('POST', '/api/devices/challenge', scope, operator)).body;
    const deviceKeys = await createGateKeys(), proof = await proveEnrollment(challenge, deviceKeys.privateKey);
    assert.equal((await call('POST', '/api/devices/enroll', { challengeId: challenge.challengeId, publicKey: deviceKeys.publicKey, proof })).status, 403);
    const device = (await call('POST', '/api/devices/enroll', { challengeId: challenge.challengeId, publicKey: deviceKeys.publicKey, proof }, operator)).body;
    assert.equal(device.status, 'ACTIVE'); assert.equal(device.privateKey, undefined);
    const original = { eventId: randomUUID(), passId: null, departureId: DEPARTURE, gateId: 'A', allocationVersion: 1, kind: 'MANUAL', occurredAt: new Date().toISOString(), envelope: null, reason: 'DEMO_SCENARIO' };
    assert.equal((await call('POST', '/api/sync', { events: [original] }, gate)).body.results[0].status, 'PERMANENT_ERROR');
    const record = await signHistoryEvent(device, deviceKeys.privateKey, 1, null, 'MANUAL', original);
    assert.equal((await call('POST', '/api/sync/signed', { records: [record] })).status, 403);
    assert.equal((await call('POST', '/api/sync/signed', { records: [record] }, gate)).body.results[0].verification, 'VALID_EVENT');
    assert.equal((await call('POST', '/api/sync/signed', { records: [record] }, gate)).body.results[0].verification, 'EXACT_RETRY');
    assert.equal((await repo.getSummary()).physical, 1);
    const assurance = (await call('GET', '/api/assurance', {}, operator)).body.report;
    assert.notEqual(assurance.verdict, 'RECONCILED'); assert.equal(assurance.deviceIntegrity[0].historyContinuous, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('enrolled transfer requires accepted signed source and destination history references', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-signed-transfer-api-')); try {
    const repo = new LocalRepository(join(dir, 'state.json'));
    const app = createApplication({ repository: repo, privateKey: keys.privateKey, mode: 'aws', auth: { operator: 'synthetic-operator-token-0123456789', gate: 'synthetic-gate-token-0123456789' } });
    const call = (method, path, payload = {}, headers = {}) => app({ method, path, body: JSON.stringify(payload), headers });
    const operator = { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' }, gate = { 'x-demo-gate-token': 'synthetic-gate-token-0123456789' };
    const enroll = async gateId => { const keys = await createGateKeys(); const challenge = (await call('POST', '/api/devices/challenge', { deviceId: randomUUID(), gateId, departureId: DEPARTURE }, operator)).body; const device = (await call('POST', '/api/devices/enroll', { challengeId: challenge.challengeId, publicKey: keys.publicKey, proof: await proveEnrollment(challenge, keys.privateKey) }, operator)).body; return { keys, device }; };
    const source = await enroll('A'), target = await enroll('B');
    const transfer = { transferId: randomUUID(), departureId: DEPARTURE, sourceGateId: 'A', targetGateId: 'B', amount: 2, allocationVersion: 1 };
    assert.equal((await call('POST', '/api/transfers', transfer, operator)).status, 200);
    const sourceWorkspace = { workspaceId: randomUUID(), gateId: 'A', departureId: DEPARTURE, allocationVersion: 1, assigned: 12, revision: 0 };
    const surrendered = localSurrender(sourceWorkspace, [], transfer);
    assert.equal((await call('POST', `/api/gate-transfers/${transfer.transferId}/surrender`, surrendered.receipt, gate)).status, 409);
    const sourceHistoryId = randomUUID(), sourceRecord = await signHistoryEvent(source.device, source.keys.privateKey, 1, null, 'CAPACITY_SURRENDER', { eventId: sourceHistoryId, transferId: transfer.transferId, receipt: surrendered.receipt }, 1);
    assert.equal((await call('POST', '/api/sync/signed', { records: [sourceRecord] }, gate)).body.results[0].verification, 'VALID_EVENT');
    const committed = (await call('POST', `/api/gate-transfers/${transfer.transferId}/surrender`, { receipt: surrendered.receipt, historyEventId: sourceHistoryId }, gate)).body;
    assert.equal(committed.state, 'GRANT_COMMITTED');
    assert.equal(await verifyGrant(committed.grant, { keyId: 'demo-1', spki: (await call('GET', '/api/public-key')).body.spki }), true);
    const targetWorkspace = { workspaceId: randomUUID(), gateId: 'B', departureId: DEPARTURE, allocationVersion: 1, assigned: 8, revision: 0 };
    const activated = localActivate(targetWorkspace, [], committed.grant, true);
    assert.equal((await call('POST', `/api/gate-transfers/${transfer.transferId}/activate`, activated.acknowledgement, gate)).status, 409);
    const targetHistoryId = randomUUID(), targetRecord = await signHistoryEvent(target.device, target.keys.privateKey, 1, null, 'GRANT_ACTIVATION', { eventId: targetHistoryId, transferId: transfer.transferId, acknowledgement: activated.acknowledgement }, 1);
    assert.equal((await call('POST', '/api/sync/signed', { records: [targetRecord] }, gate)).body.results[0].verification, 'VALID_EVENT');
    assert.equal((await call('POST', `/api/gate-transfers/${transfer.transferId}/activate`, { acknowledgement: activated.acknowledgement, historyEventId: targetHistoryId }, gate)).body.state, 'COMPLETED');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('workflow start failure leaves durable recoverable outbox', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-workflow-'));
  try {
    const repo = new LocalRepository(join(dir, 'state.json')); const a = event('A'), b = event('B'); await repo.applyBatch([a, b]);
    let fail = true, starts = 0;
    const sfn = { startExecution: async () => { starts++; if (fail) throw Error('network'); return { executionArn: 'synthetic-execution' }; }, sendTaskSuccess: async () => {} };
    const flow = new ConflictWorkflow(repo, sfn, 'synthetic-machine');
    await assert.rejects(flow.start(b.eventId));
    assert.equal((await repo.getConflict(b.eventId)).workflowStatus, 'START_FAILED');
    fail = false; assert.deepEqual(await flow.recover(10), { attempted: 1, started: 1, completed: 0, failed: 0 });
    assert.equal((await repo.getConflict(b.eventId)).workflowStatus, 'STARTED');
    await flow.start(b.eventId); assert.equal(starts, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('lost Step Functions callback acknowledgement can be recovered without losing review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-callback-'));
  try {
    const repo = new LocalRepository(join(dir, 'state.json')); const a = event('A'), b = event('B'); await repo.applyBatch([a, b]);
    let fail = true, sent = 0;
    const flow = new ConflictWorkflow(repo, { startExecution: async () => ({ executionArn: 'synthetic' }), sendTaskSuccess: async () => { sent++; if (fail) throw Error('lost response'); } }, 'synthetic-machine');
    await flow.start(b.eventId);
    await flow.task('wait', b.eventId, 'server-side-token');
    const row = await repo.reviewConflict(b.eventId, 'ACKNOWLEDGED', 'DEMO_EXCEPTION', '2026-01-01T00:00:00.000Z');
    await assert.rejects(flow.complete(row), /lost response/);
    assert.equal((await repo.getConflict(b.eventId)).reviewStatus, 'ACKNOWLEDGED');
    assert.equal((await repo.getConflict(b.eventId)).taskToken, 'server-side-token');
    fail = false;
    assert.deepEqual(await flow.recover(10), { attempted: 1, started: 0, completed: 1, failed: 0 });
    assert.equal((await repo.getConflict(b.eventId)).taskToken, 'USED');
    assert.equal(sent, 2);
    assert.equal((await repo.getSummary()).physical, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('late workflow initiation acknowledgement cannot rewind review state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-race-'));
  try {
    const repo = new LocalRepository(join(dir, 'state.json')); const a = event('A'), b = event('B'); await repo.applyBatch([a, b]);
    await repo.updateConflict(b.eventId, { workflowStatus: 'REVIEW_REQUIRED' });
    await repo.markWorkflowStarted(b.eventId, 'synthetic-execution', '2026-01-01T00:00:00.000Z');
    await repo.markWorkflowStartFailed(b.eventId, '2026-01-01T00:00:01.000Z');
    const row = await repo.getConflict(b.eventId);
    assert.equal(row.workflowStatus, 'REVIEW_REQUIRED');
    assert.equal(row.executionArn, 'synthetic-execution');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('checkpoint API is authorized, retry safe, and assurance requires both closed gate reports', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-checkpoint-'));
  try {
    const repo = new LocalRepository(join(dir, 'state.json'));
    const app = createApplication({ repository: repo, privateKey: keys.privateKey, mode: 'aws', auth: { operator: 'synthetic-operator-token-0123456789', gate: 'synthetic-gate-token-0123456789' }, now: () => '2026-12-17T00:00:00.000Z' });
    const call = (method, path, body = '', headers = {}) => app({ method, path, body, headers });
    const operator = { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' }, gate = { 'x-demo-gate-token': 'synthetic-gate-token-0123456789' };
    assert.equal((await call('GET', '/api/assurance')).status, 403);
    assert.equal((await call('GET', '/api/assurance', '', operator)).body.report.verdict, 'ACCOUNTING_INCOMPLETE');
    const checkpoint = id => makeCheckpoint({ gateId: id, departureId: DEPARTURE, assigned: id === 'A' ? 12 : 8, allocationVersion: 1, revision: 0, closed: true }, [], '2026-12-17T00:00:00.000Z');
    assert.equal((await call('POST', '/api/checkpoint', JSON.stringify(checkpoint('A')))).status, 403);
    assert.equal((await call('POST', '/api/checkpoint', JSON.stringify({ ...checkpoint('A'), eventIds: ['not-a-uuid'] }), gate)).status, 400);
    assert.equal((await call('POST', '/api/checkpoint', JSON.stringify(checkpoint('A')), gate)).body.status, 'CHECKPOINT_STORED');
    assert.equal((await call('POST', '/api/checkpoint', JSON.stringify(checkpoint('A')), gate)).body.retry, true);
    assert.equal((await call('POST', '/api/checkpoint', JSON.stringify({ ...checkpoint('A'), assigned: 99 }), gate)).status, 409);
    assert.equal((await call('POST', '/api/checkpoint', JSON.stringify(checkpoint('B')), gate)).status, 200);
    assert.equal((await call('GET', '/api/assurance', '', operator)).body.report.verdict, 'RECONCILED');
    const bundle = (await call('GET', '/api/evidence', '', operator)).body;
    assert.match(bundle.sha256, /^[0-9a-f]{64}$/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('transfer API requires operator request and gate surrender before signed grant and activation', async () => {
  const { localSurrender, localActivate, verifyGrant } = await import('../capacity-transfer.js');
  const { createPublicKey } = await import('node:crypto');
  const dir = await mkdtemp(join(tmpdir(), 'ys-transfer-api-'));
  try {
    const repo = new LocalRepository(join(dir, 'state.json'));
    const app = createApplication({ repository: repo, privateKey: keys.privateKey, mode: 'aws', auth: { operator: 'synthetic-operator-token-0123456789', gate: 'synthetic-gate-token-0123456789' } });
    const call = (method, path, data, headers = {}) => app({ method, path, body: data === undefined ? '' : JSON.stringify(data), headers });
    const operator = { 'x-demo-operator-token': 'synthetic-operator-token-0123456789' }, gate = { 'x-demo-gate-token': 'synthetic-gate-token-0123456789' };
    const request = { transferId: randomUUID(), departureId: DEPARTURE, sourceGateId: 'A', targetGateId: 'B', amount: 2, allocationVersion: 1 };
    assert.equal((await call('POST', '/api/transfers', request)).status, 403);
    assert.equal((await call('POST', '/api/transfers', { ...request, amount: -1 }, operator)).status, 400);
    assert.equal((await call('POST', '/api/transfers', request, operator)).body.state, 'REQUESTED');
    assert.equal((await call('POST', '/api/transfers', request, operator)).body.retry, true);
    assert.equal((await call('POST', '/api/transfers', { ...request, amount: 3 }, operator)).status, 409);
    assert.equal((await call('GET', '/api/gate-transfers/A')).status, 403);
    const a = { workspaceId: randomUUID(), departureId: DEPARTURE, gateId: 'A', allocationVersion: 1, assigned: 12, revision: 0 };
    const b = { workspaceId: randomUUID(), departureId: DEPARTURE, gateId: 'B', allocationVersion: 1, assigned: 8, revision: 0 };
    const receipt = localSurrender(a, [], request).receipt;
    const result = await call('POST', `/api/gate-transfers/${request.transferId}/surrender`, receipt, gate);
    assert.equal(result.status, 200); assert.equal(result.body.state, 'GRANT_COMMITTED');
    const publicKey = { keyId: 'demo-1', spki: createPublicKey(keys.privateKey).export({ type: 'spki', format: 'der' }).toString('base64') };
    assert.equal(await verifyGrant(result.body.grant, publicKey), true);
    assert.equal((await call('POST', `/api/gate-transfers/${request.transferId}/surrender`, receipt, gate)).body.retry, true);
    assert.equal((await repo.getSummary()).uniqueVerified, 0);
    const acknowledgement = localActivate(b, [], result.body.grant, true).acknowledgement;
    assert.equal((await call('POST', `/api/gate-transfers/${request.transferId}/activate`, acknowledgement, gate)).body.state, 'COMPLETED');
    assert.equal((await call('POST', `/api/gate-transfers/${request.transferId}/activate`, acknowledgement, gate)).body.retry, true);
    assert.equal((await call('GET', '/api/transfers', undefined, operator)).body.transfers[0].state, 'COMPLETED');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
