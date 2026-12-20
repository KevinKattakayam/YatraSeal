import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { adaptLambda, validateIssuerSecret } from '../lambda.js';

const http = (method, path, body = '', origin = 'https://demo.example') => ({ requestContext: { http: { method }, requestId: 'req-1' }, rawPath: path, headers: { origin }, body });
test('Lambda adapter applies origin allowlist, request size bound, and shared API contract', async () => {
  const calls = [];
  const app = async input => { calls.push(input); return { status: 200, body: { mode: 'aws' } }; };
  const workflow = { recover: async limit => ({ attempted: 0, limit }), task: async action => ({ action }) };
  const good = await adaptLambda(http('GET', '/api/health'), {}, app, workflow, 'https://demo.example');
  assert.equal(good.statusCode, 200);
  assert.equal(good.headers['access-control-allow-origin'], 'https://demo.example');
  assert.deepEqual(JSON.parse(good.body), { mode: 'aws' });
  assert.equal(calls[0].path, '/api/health');
  assert.equal(calls[0].requestId, 'req-1');
  const denied = await adaptLambda(http('OPTIONS', '/api/sync', '', 'https://other.example'), {}, app, workflow, 'https://demo.example');
  assert.equal(denied.statusCode, 403);
  const tooBig = await adaptLambda(http('POST', '/api/sync', 'x'.repeat(65537)), {}, app, workflow, 'https://demo.example');
  assert.equal(tooBig.statusCode, 413);
  assert.equal(calls.length, 1);
  assert.deepEqual(await adaptLambda({ action: 'recover' }, {}, app, workflow), { attempted: 0, limit: 10 });
});
test('Lambda signing secret requires stable Ed25519 key and distinct substantial tokens', () => {
  const ed = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const data = { privateKeyPem: ed, operatorToken: 'o'.repeat(32), gateToken: 'g'.repeat(32) };
  assert.equal(validateIssuerSecret(data).asymmetricKeyType, 'ed25519');
  assert.throws(() => validateIssuerSecret({ ...data, gateToken: data.operatorToken }));
  assert.throws(() => validateIssuerSecret({ ...data, privateKeyPem: rsa }));
  assert.throws(() => validateIssuerSecret({ ...data, operatorToken: '' }));
});
