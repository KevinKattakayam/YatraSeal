import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { canonical, validPayload, DEPARTURE } from '../shared.js';

test('canonical bytes verify independently of object property order and reject tampering', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const payload = { version: 1, keyId: 'demo-1', passId: 'YS-TEST-1234', departureId: DEPARTURE, allowedGates: ['A', 'B'], expiresAt: Date.now() + 10000 };
  const signature = sign(null, Buffer.from(canonical(payload)), privateKey);
  const reordered = Object.fromEntries(Object.entries(payload).reverse());
  assert.equal(verify(null, Buffer.from(canonical(reordered)), publicKey, signature), true);
  assert.equal(verify(null, Buffer.from(canonical({ ...payload, departureId: 'OTHER' })), publicKey, signature), false);
});
test('gate, departure and expiry checks', () => {
  const p = { version: 1, keyId: 'demo-1', passId: 'YS-TEST-1234', departureId: DEPARTURE, allowedGates: ['A'], expiresAt: 2000 };
  assert.equal(validPayload(p, 'A', 1000), null);
  assert.equal(validPayload(p, 'B', 1000), 'Wrong gate');
  assert.equal(validPayload({ ...p, departureId: 'OTHER' }, 'A', 1000), 'Wrong departure');
  assert.equal(validPayload(p, 'A', 2000), 'Expired pass');
});
