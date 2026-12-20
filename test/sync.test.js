import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { LocalRepository } from '../local-repository.js';
import { validateEvent } from '../sync-core.js';
import { canonical, DEPARTURE } from '../shared.js';

const { privateKey } = generateKeyPairSync('ed25519');
function event(gateId, passId = 'YS-TEST-1234') {
  const payload = { version: 1, keyId: 'demo-1', passId, departureId: DEPARTURE, allowedGates: ['A', 'B'], expiresAt: Date.now() + 60000 };
  return { eventId: randomUUID(), passId, departureId: DEPARTURE, gateId, kind: 'VERIFIED', occurredAt: new Date().toISOString(), envelope: { payload, signature: sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64') } };
}
test('first upload, retry, second gate conflict, and durable restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'yatraseal-'));
  try {
    const path = join(dir, 'state.json'); const repo = new LocalRepository(path);
    const a = event('A'), b = event('B');
    assert.equal(validateEvent(a, privateKey), null);
    assert.equal((await repo.applyBatch([a])).results[0].status, 'SYNCED_OK');
    assert.equal((await repo.applyBatch([a])).results[0].retry, true);
    assert.equal((await repo.getSummary()).uniqueVerified, 1);
    assert.equal((await repo.applyBatch([b])).results[0].status, 'DUPLICATE_AFTER_SYNC');
    assert.equal((await repo.applyBatch([b])).results[0].retry, true);
    const recorded = await repo.getAssuranceData();
    assert.equal(recorded.events.length, 2);
    assert.equal(recorded.events.find(row => row.eventId === a.eventId).syncResult, 'SYNCED_OK');
    assert.equal(recorded.events.find(row => row.eventId === b.eventId).syncResult, 'DUPLICATE_AFTER_SYNC');
    assert.ok(recorded.events.every(row => Number.isFinite(Date.parse(row.reconciledAt))));
    assert.deepEqual(await new LocalRepository(path).getSummary(), { uniqueVerified: 1, conflicts: 1, manual: 0, observations: 0, physical: 2 });
    const sameGate = event('A');
    assert.equal((await repo.applyBatch([sameGate])).results[0].status, 'SYNCED_OK');
    assert.equal((await repo.getSummary()).uniqueVerified, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('malformed event is rejected before repository mutation', async () => {
  const good = event('A');
  const bad = { ...event('B'), envelope: null };
  assert.equal(validateEvent(good, privateKey), null);
  assert.equal(validateEvent(bad, privateKey), 'Malformed verified event');
  const dir = await mkdtemp(join(tmpdir(), 'yatraseal-'));
  try { const repo = new LocalRepository(join(dir, 'state.json')); if ([good, bad].every(e => validateEvent(e, privateKey) === null)) await repo.applyBatch([good, bad]); assert.equal((await repo.getSummary()).uniqueVerified, 0); }
  finally { await rm(dir, { recursive: true, force: true }); }
});
