import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CONFIG, validateConfig } from '../config.js';
import { admissionDecision, gateAccounting, departureAccounting } from '../accounting.js';
import { validPayload, DEPARTURE } from '../shared.js';

const event = (kind, gateId, passId = null) => ({ eventId: randomUUID(), departureId: DEPARTURE, gateId, kind, passId, synced: false });
test('configuration rejects duplicate gates, negative seats, and over-allocation', () => {
  assert.equal(validateConfig(structuredClone(CONFIG)).departures[0].capacity, 20);
  for (const change of [d => d.gates.push({ id: 'A', allocation: 1 }), d => d.gates[0].allocation = -1, d => d.gates[0].allocation = 13]) {
    const config = structuredClone(CONFIG); change(config.departures[0]); assert.throws(() => validateConfig(config));
  }
});
test('physical admission conserves gate capacity; observation and retries consume none', () => {
  const rows = [];
  const first = event('VERIFIED', 'A', 'YS-TEST-1');
  assert.equal(admissionDecision(rows, first), null); rows.push(first);
  assert.equal(admissionDecision(rows, event('VERIFIED', 'A', 'YS-TEST-1')), 'Already accepted at this gate');
  rows.push(event('OBSERVATION', 'A'));
  rows.push(event('MANUAL', 'A'));
  for (let i = 0; i < 10; i++) { const next = event('VERIFIED', 'A', `YS-TEST-${i + 2}`); assert.equal(admissionDecision(rows, next), null); rows.push(next); }
  assert.equal(gateAccounting(rows, 'A').physical, 12);
  assert.equal(gateAccounting(rows, 'A').observations, 1);
  assert.equal(gateAccounting(rows, 'A').remaining, 0);
  assert.equal(admissionDecision(rows, event('MANUAL', 'A')), 'Allocation full');
  assert.equal(admissionDecision(rows, event('OBSERVATION', 'A')), null);
  const report = departureAccounting(rows, { uniqueVerified: 10, manual: 1, conflicts: 1 });
  assert.equal(report.localPhysical, 12);
  assert.equal(report.centralUniqueVerified, 10);
  assert.equal(report.pending, 13);
});
test('single-gate pass is rejected elsewhere; multi-gate pass is authorized', () => {
  const base = { version: 1, keyId: 'demo-1', passId: 'YS-TEST-1234', departureId: DEPARTURE, allocationVersion: 1, expiresAt: 2000 };
  assert.equal(validPayload({ ...base, allowedGates: ['A'] }, 'B', 1000), 'Wrong gate');
  assert.equal(validPayload({ ...base, allowedGates: ['A', 'B'] }, 'B', 1000), null);
});
test('deterministic mixed admissions never exceed either allocation', () => {
  let seed = 4171; const next = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) % 100);
  const rows = [];
  for (let i = 0; i < 400; i++) {
    const gate = next() < 50 ? 'A' : 'B';
    const kind = next() < 15 ? 'OBSERVATION' : next() < 35 ? 'MANUAL' : 'VERIFIED';
    const candidate = event(kind, gate, kind === 'VERIFIED' ? `YS-TEST-${next()}` : null);
    if (!admissionDecision(rows, candidate)) rows.push(candidate);
    for (const id of ['A', 'B']) { const tally = gateAccounting(rows, id); assert.ok(tally.physical <= tally.assigned); assert.equal(tally.physical + tally.remaining, tally.assigned); }
  }
});
