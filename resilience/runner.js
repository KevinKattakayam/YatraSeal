import { writeFile } from 'node:fs/promises';
import { SCENARIOS, runScenario } from './lab.js';
const seed = Number(process.env.YATRASEAL_LAB_SEED || 4171);
const results = [];
for (const name of SCENARIOS) {
  try { const result = await runScenario(name, seed); results.push(result); console.log(`${result.status} ${name}: ${result.checks.filter(c => c.status === 'PASS').length}/${result.checks.length} checks, ${result.durationMs} ms`); }
  catch (error) { results.push({ scenario: name, status: 'FAIL', error: error.message }); console.error(`FAIL ${name}: ${error.message}`); }
}
const evidence = { kind: 'deterministic simulation, not browser or AWS verification', seed, results };
if (process.env.YATRASEAL_LAB_REPORT) await writeFile(process.env.YATRASEAL_LAB_REPORT, JSON.stringify(evidence, null, 2));
if (results.some(r => r.status !== 'PASS')) process.exitCode = 1;
