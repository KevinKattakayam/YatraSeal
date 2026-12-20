import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFile, readdir, mkdtemp, readFile, rm, open, copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { SCENARIOS } from '../resilience/lab.js';
const root = resolve(new URL('..', import.meta.url).pathname);
const execute = async (args, label, executable = process.execPath) => {
  const dir = await mkdtemp(resolve(tmpdir(), 'yatraseal-check-'));
  const path = resolve(dir, 'output.txt');
  const file = await open(path, 'w');
  try {
    const started=performance.now();
    const exitCode = await new Promise((done, fail) => {
      const child = spawn(executable, args, { cwd: root, env: process.env, stdio: ['ignore', file.fd, file.fd] });
      child.on('error', fail);
      child.on('close', done);
    });
    return { command: label, exitCode, durationMs:Number((performance.now()-started).toFixed(3)), output: await readFile(path, 'utf8') };
  } finally { await file.close(); await rm(dir, { recursive: true, force: true }); }
};
const generatedAt = new Date().toISOString();
const testNames = (await readdir(resolve(root, 'test'))).filter(name => name.endsWith('.test.js')).map(name => `test/${name}`);
const [tests, check, resilience, optimization, counterfactual, benchmark, passengerRecovery] = await Promise.all([execute(['--test', ...testNames], 'npm test (node --test test/*.test.js)'), execute(['run', 'check'], 'npm run check', 'npm'), execute(['resilience/runner.js'], 'npm run test:resilience (node resilience/runner.js)'), execute(['run','test:optimization'],'npm run test:optimization','npm'), execute(['run','test:counterfactual'],'npm run test:counterfactual','npm'), execute(['run','benchmark'],'npm run benchmark','npm'),execute(['run','test:passenger-recovery'],'npm run test:passenger-recovery','npm')]);
const staticBuild=await execute(['run','build:static'],'npm run build:static','npm');
const staticCheck=staticBuild.exitCode===0?await execute(['evidence/static-check.mjs'],'node evidence/static-check.mjs'):null;
const testFiles = (await readdir(resolve(root, 'test'))).filter(name => name.endsWith('.test.js')).length;
const pass = Number(/# pass (\d+)/.exec(tests.output)?.[1] ?? 0), fail = Number(/# fail (\d+)/.exec(tests.output)?.[1] ?? 0);
const scenarios = [...resilience.output.matchAll(/^(PASS|FAIL) ([a-z_]+): (\d+)\/(\d+) checks, ([\d.]+) ms$/gm)].map(([, status, name, passed, total, duration]) => ({ name, status, passed: Number(passed), total: Number(total), durationMs: Number(duration) }));
const checked=async (entry,path)=>entry.exitCode===0?JSON.parse(await readFile(resolve(root,path),'utf8')):null;
const sha256=async (entry,path)=>entry.exitCode===0?createHash('sha256').update(await readFile(resolve(root,path))).digest('hex'):null;
const optimizationReport=await checked(optimization,'evidence/optimization-results.json'),counterfactualReport=await checked(counterfactual,'evidence/counterfactual-results.json'),benchmarkReport=await checked(benchmark,'evidence/local-benchmark.json'),passengerReport=await checked(passengerRecovery,'evidence/passenger-recovery-results.json');
const summary=entry=>({command:entry.command,exitCode:entry.exitCode,durationMs:entry.durationMs});
const artifact = { schemaVersion: 2, kind: 'retained local checks; not a live browser or AWS claim', generatedAt, runtime: { node: process.version, platform: process.platform, arch: process.arch }, unitAndMockTests: { ...summary(tests), testFiles, passed: pass, failed: fail, note: 'Includes local and mock-backed AWS adapter tests; no live AWS service.' }, syntaxCheck: summary(check), deterministicSimulation: { ...summary(resilience), scenarios }, optimization: { ...summary(optimization), artifact:'evidence/optimization-results.json',sha256:await sha256(optimization,'evidence/optimization-results.json'),cases:optimizationReport?.experiments?.length??null,generatedAt:optimizationReport?.generatedAt??null },counterfactual:{...summary(counterfactual),artifact:'evidence/counterfactual-results.json',sha256:await sha256(counterfactual,'evidence/counterfactual-results.json'),counts:counterfactualReport?.counts??null,conservation:counterfactualReport?.conservation??null,generatedAt:counterfactualReport?.generatedAt??null},passengerRecovery:{...summary(passengerRecovery),artifact:'evidence/passenger-recovery-results.json',sha256:await sha256(passengerRecovery,'evidence/passenger-recovery-results.json'),runs:passengerReport?.runs?.length??null,failures:passengerReport?.failures?.length??null,generatedAt:passengerReport?.generatedAt??null},benchmark:{...summary(benchmark),artifact:'evidence/local-benchmark.json',sha256:await sha256(benchmark,'evidence/local-benchmark.json'),workloads:benchmarkReport?.counterfactual?.workloads?.length??null,generatedAt:benchmarkReport?.generatedAt??null},staticFrontend:{build:summary(staticBuild),check:staticCheck?summary(staticCheck):{command:'node evidence/static-check.mjs',exitCode:null,status:'NOT RUN'}},browser:{status:'NOT RUN'},liveAws:{status:'NOT RUN'} };
await writeFile(resolve(root, 'evidence/engineering-checks.json'), JSON.stringify(artifact, null, 2));
if(staticBuild.exitCode===0)await copyFile(resolve(root,'evidence/engineering-checks.json'),resolve(root,'.static-build/engineering-checks.json'));
console.log(`Retained local evidence: ${testFiles} test files, ${pass} passed, ${fail} failed; ${scenarios.length} scenarios. Generated ${generatedAt}.`);
if (tests.exitCode || check.exitCode || resilience.exitCode || optimization.exitCode || counterfactual.exitCode || benchmark.exitCode || passengerRecovery.exitCode || staticBuild.exitCode || staticCheck?.exitCode || fail || pass !== testFiles || scenarios.length !== SCENARIOS.length || scenarios.some(x => x.status !== 'PASS') || !optimizationReport || !counterfactualReport || !benchmarkReport || !passengerReport) process.exitCode = 1;
