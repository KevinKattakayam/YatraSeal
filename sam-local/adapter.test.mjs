import test from 'node:test';
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { handler } from './adapter.mjs';

test('local fixture issues, reconciles a cross-gate conflict and restores socket behavior', async () => {
  const connect = Socket.prototype.connect;
  const r = await handler({ scenario: 'ordinary-conflict' });
  assert.deepEqual([r.first, r.second, r.retry], ['SYNCED_OK', 'DUPLICATE_AFTER_SYNC', true]);
  assert.deepEqual([r.eventCount, r.claimCount, r.conflictCount, r.firstGate], [2, 1, 1, 'A']);
  assert.equal(r.networkBlocked, true);
  assert.equal(r.awsCloud, false);
  assert.equal(Socket.prototype.connect, connect);
});
test('unsupported fixture scenario fails closed', async () => {
  await assert.rejects(handler({ scenario: 'other' }), /UNSUPPORTED_SYNTHETIC_SCENARIO/);
});
