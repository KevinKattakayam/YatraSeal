import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const result = JSON.parse(await readFile(process.argv[2], 'utf8'));
assert.deepEqual(result, { fixture: 'LOCAL_SYNTHETIC', storage: 'LOCAL_JSON', first: 'SYNCED_OK', second: 'DUPLICATE_AFTER_SYNC', retry: true, eventCount: 2, claimCount: 1, conflictCount: 1, firstGate: 'A', networkBlocked: true, awsCloud: false });
console.log('PASS independent assertions: one claim, two events, one conflict and exact retry');
