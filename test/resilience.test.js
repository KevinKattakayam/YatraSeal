import test from 'node:test';
import assert from 'node:assert/strict';
import { SCENARIOS, createLab, runScenario } from '../resilience/lab.js';

test('all deterministic scenarios pass, including reconciliation and recovery', async () => {
  for (const name of SCENARIOS) { const result = await runScenario(name, 4171); assert.equal(result.status, 'PASS', `${name}: ${JSON.stringify(result.checks.filter(c => c.status === 'FAIL'))}`); }
});
test('replay produces identical accounting and event sequence', async () => {
  const x = await runScenario('mixed', 731), y = await runScenario('mixed', 731);
  assert.deepEqual(x.report, y.report);
  assert.deepEqual(x.timeline, y.timeline);
  const a = await runScenario('assurance_one_gate_offline', 731), b = await runScenario('assurance_one_gate_offline', 731);
  assert.deepEqual(a.checks, b.checks);
  assert.deepEqual(a.timeline, b.timeline);
});
test('gate storage is isolated; invalid transition and unavailable storage fail safely', () => {
  const lab = createLab();
  lab.a.admit('MANUAL');
  assert.equal(lab.a.counts().physical, 1);
  assert.equal(lab.b.counts().physical, 0);
  assert.throws(() => lab.a.move('UNINITIALIZED'), /Invalid gate transition/);
  lab.storage.set('B', null);
  assert.throws(() => lab.b.admit('MANUAL'), /Gate storage unavailable/);
});
