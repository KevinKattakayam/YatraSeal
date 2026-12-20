import test from 'node:test';
import assert from 'node:assert/strict';
import { selectCentralEvents } from '../web/console-data.js';
test('central event table filters real outcomes without counting or changing source records', () => {
  const rows = [{ eventId: 'b', kind: 'VERIFIED', syncResult: 'DUPLICATE_AFTER_SYNC', occurredAt: '2026-12-17T00:00:02Z' }, { eventId: 'a', kind: 'MANUAL', syncResult: 'SYNCED_OK', occurredAt: '2026-12-17T00:00:01Z' }];
  assert.deepEqual(selectCentralEvents(rows, 'CONFLICT').map(x => x.eventId), ['b']);
  assert.deepEqual(selectCentralEvents(rows, 'ALL', 'oldest').map(x => x.eventId), ['a', 'b']);
  assert.equal(rows[0].eventId, 'b');
});
