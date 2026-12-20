import test from 'node:test';
import assert from 'node:assert/strict';
import { syncPending } from '../web/sync-client.js';

test('failed upload leaves queued event unchanged; success marks only acknowledged event', async () => {
  const rows = [{ eventId: 'one', synced: false }, { eventId: 'two', synced: false }];
  const load = async () => rows;
  const save = async event => { rows[rows.findIndex(r => r.eventId === event.eventId)] = event; };
  await assert.rejects(syncPending(load, save, async () => { throw Error('network down'); }));
  assert.equal(rows.every(r => !r.synced), true);
  await syncPending(load, save, async () => ({ results: [{ eventId: 'one', status: 'SYNCED_OK' }, { eventId: 'two', status: 'PERMANENT_ERROR' }] }));
  assert.equal(rows[0].synced, true);
  assert.equal(rows[1].synced, false);
});
