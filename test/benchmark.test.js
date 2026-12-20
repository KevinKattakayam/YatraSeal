import test from 'node:test';
import assert from 'node:assert/strict';
import { measure } from '../benchmark/stats.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
test('benchmark summary reports measured samples and only exposes p95 with sufficient observations', () => {
  const short = measure([4, 2, 3], 3, 0);
  assert.equal(short.medianMs, 3); assert.equal(short.p95Ms, null); assert.equal(short.durationMs, 9);
  const long = measure(Array.from({ length: 20 }, (_, i) => i + 1), 20, 1);
  assert.equal(long.p95Ms, 19); assert.equal(long.failures, 1); assert.equal(long.completed, 20);
});
test('bounded benchmark runner performs real local operations and reports failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ys-bench-test-'));
  try {
    const path = join(dir, 'result.json');
    const env = { ...process.env, YATRASEAL_BENCH_SIZES: '1', YATRASEAL_BENCH_REPORT: path }; delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ['benchmark/runner.mjs'], { cwd: new URL('..', import.meta.url).pathname, env, encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(result.workloads[0].workload, 1);
    assert.ok(Object.values(result.workloads[0].operations).every(x => x.failures === 0 && x.completed >= 1));
    assert.equal(result.workloads[0].operations.allocationOptimization.completed, 20);
    assert.equal(result.workloads[0].optimizerWorkload.searchComplete, true);
    assert.ok(result.workloads[0].optimizerWorkload.candidateCount > 0);
    assert.match(result.kind, /not browser IndexedDB or AWS/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
import { runCounterfactualBenchmark } from '../benchmark/counterfactual.js';
test('bounded counterfactual benchmark measures completed engine runs', () => { const r=runCounterfactualBenchmark({workloads:[20],repetitions:[2]});const w=r.workloads[0];assert.equal(w.completed,6);assert.equal(w.failed,0);assert.equal(w.incomplete,0);assert.equal(w.conservationViolations,0);assert.ok(w.conservationChecks>0);assert.ok(w.externalEvents>0);assert.ok(w.processedEvents>=w.externalEvents);assert.ok(Number.isFinite(w.timings.simulation.medianMs));assert.equal(w.timings.simulation.p95Ms,null); });
