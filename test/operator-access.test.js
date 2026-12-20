import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generateKeyPairSync } from 'node:crypto';
import { createApplication } from '../application.js';

const keys = generateKeyPairSync('ed25519');
const operator = 'ys-local-operator-test-credential-32chars';
const gate = 'ys-local-gate-test-credential-32chars';
const appFor = (mode = 'local', auth = {}, repository = {}) => createApplication({ repository: { getSummary: async () => ({}), ...repository }, privateKey: keys.privateKey, mode, auth });
const call = (app, path, headers = {}, method = 'GET', body = '') => app({ method, path, headers, body });

test('A01/A13 missing local operator configuration fails closed while advisory configuration remains public', async () => {
  const app = appFor();
  assert.equal((await call(app, '/api/operator/access')).status, 503);
  assert.equal((await call(app, '/api/passenger-recovery/eligibility', {}, 'POST', '{}')).status, 403);
  assert.equal((await call(app, '/api/config')).status, 200);
  const config = await call(app, '/api/backend-config'); assert.equal(config.body.operatorConfigured, false); assert.equal(config.body.gateConfigured, false);
});

test('A02/A03 valid configured operator token is checked without returning credential material', async () => {
  const app = appFor('local', { operator });
  assert.equal((await call(app, '/api/operator/access', { 'x-demo-operator-token': 'invalid-credential-value-000000' })).status, 403);
  const result = await call(app, '/api/operator/access', { 'x-demo-operator-token': operator });
  assert.equal(result.status, 200); assert.deepEqual(result.body, { authenticated: true, role: 'OPERATOR', mode: 'local', capabilities: { passengerRecoveryAuthorization: true, recoveryPassIssuance: true, recoveryCapacityHandoff: true, recoveryBoardingReconciliation: true } });
  assert.equal(JSON.stringify(result.body).includes(operator), false);
});

test('A04 role credentials are distinct in local and AWS mode; missing gate access fails closed', async () => {
  const local = appFor('local', { operator, gate });
  assert.equal((await call(local, '/api/operator/access', { 'x-demo-gate-token': gate })).status, 403);
  assert.equal((await call(local, '/api/sync', { 'x-demo-operator-token': operator }, 'POST', '{"events":[]}')).status, 403);
  assert.equal((await call(local, '/api/sync', {}, 'POST', '{"events":[]}')).status, 403);
  assert.equal((await call(local, '/api/sync', { 'x-demo-gate-token': gate }, 'POST', '{"events":[]}')).status, 400);
  const aws = appFor('aws', { operator, gate });
  assert.equal((await call(aws, '/api/sync', { 'x-demo-operator-token': operator }, 'POST', '{"events":[]}')).status, 403);
});

test('A05 public advisory/config route remains available without operator access', async () => {
  const app = appFor();
  const config = await call(app, '/api/config');
  assert.equal(config.status, 200); assert.ok(Array.isArray(config.body.departures));
});

test('A06 protected recovery assurance and status reject unauthenticated requests before repository reads', async () => {
  let reads = 0; const app = appFor('local', { operator }, { getAssuranceData: async () => { reads++; return {}; }, getPassengerRecoveryAuthorization: async () => { reads++; return null; } });
  assert.equal((await call(app, '/api/assurance/recovery')).status, 403);
  assert.equal((await call(app, '/api/passenger-recovery/authorizations/00000000-0000-4000-8000-000000000001')).status, 403);
  assert.equal(reads, 0);
});

test('A07 authentication does not turn uncertain entitlement evidence into eligibility', async () => {
  const app = appFor('local', { operator }, { getRecoveryCaseSnapshot: async () => ({ status:'INCOMPLETE' }), validateRecoveryCaseSnapshot: async () => ({ status:'INCOMPLETE' }), evaluatePassengerRecoveryEligibility: async () => ({ accepted: true, entitlements: [{ passengerId: 'PAX-SYN-001', status: 'UNCERTAIN', reasonCodes: ['MISSING_CHECKPOINT'] }], capacity: { eligible: true, available: 3 } }) });
  const result = await call(app, '/api/passenger-recovery/eligibility', { 'x-demo-operator-token': operator }, 'POST', JSON.stringify({ entitlements: [] }));
  assert.equal(result.status, 200); assert.equal(result.body.entitlements[0].status, 'UNCERTAIN');
});

test('operator eligibility fails closed without a supported current case snapshot', async () => {
  const headers={ 'x-demo-operator-token':operator }, body=JSON.stringify({ entitlements:[] });
  const missing=appFor('local',{operator},{ evaluatePassengerRecoveryEligibility:async()=>({accepted:true}) });
  assert.equal((await call(missing,'/api/passenger-recovery/eligibility',headers,'POST',body)).status,503);
  const changed=appFor('local',{operator},{ getRecoveryCaseSnapshot:async()=>({status:'CURRENT'}), validateRecoveryCaseSnapshot:async()=>({status:'STALE',reasonCode:'REPOSITORY_REVISION_CHANGED'}), evaluatePassengerRecoveryEligibility:async()=>({accepted:true}) });
  const stale=await call(changed,'/api/passenger-recovery/eligibility',headers,'POST',body);
  assert.equal(stale.status,409);assert.equal(stale.body.errorCode,'REPOSITORY_REVISION_CHANGED');
});

test('A14 AWS recovery capability remains disabled even for an authenticated operator', async () => {
  const app = appFor('aws', { operator });
  const config = await call(app, '/api/backend-config');
  assert.equal(config.body.capabilities.passengerRecoveryAuthorization, false);
  const result = await call(app, '/api/passenger-recovery/eligibility', { 'x-demo-operator-token': operator }, 'POST', JSON.stringify({ entitlements: [] }));
  assert.equal(result.status, 501); assert.equal(result.body.errorCode, 'UNSUPPORTED_BACKEND_CAPABILITY');
});

test('A10/A11/A12 operator credential stays in page module memory while the operation journal stores only identifiers and fingerprints', async () => {
  const backend = await readFile(new URL('../web/backend.js', import.meta.url), 'utf8');
  const ui = await readFile(new URL('../web/passenger-recovery-ops.js', import.meta.url), 'utf8');
  assert.match(backend, /export function setOperatorCredential/); assert.match(backend, /export function clearOperatorCredential/);
  assert.doesNotMatch(backend, /localStorage|sessionStorage|indexedDB/i);
  assert.match(ui, /\{version:1,kind,operationId,digest\}/);assert.match(ui, /sessionStorage\.setItem\(journalPrefix\+kind,JSON\.stringify\(record\)\)/);
  assert.doesNotMatch(ui, /(?:localStorage|sessionStorage|indexedDB)[^\n]*(?:credential|operatorToken)/i);
  assert.match(ui, /clearOperatorCredential\(\)/); assert.match(backend, /pagehide/); assert.match(backend, /clearGateCredential/);
});
