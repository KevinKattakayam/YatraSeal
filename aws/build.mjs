import { cp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
const root = resolve(new URL('..', import.meta.url).pathname);
const output = resolve(root, '.aws-build');
const reuseInstalled = process.argv.includes('--reuse-installed');
if (!reuseInstalled) await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
if (reuseInstalled) {
  // Offline refresh of an existing local package. Package verification still
  // checks every reachable runtime module and that imports resolve inside it.
  await readFile(resolve(output, 'node_modules/@aws-sdk/client-dynamodb/package.json'), 'utf8');
}
for (const file of ['lambda.js', 'application.js', 'recovery-pass.js', 'capacity-transfer.js', 'transfer-ledger.js', 'gate-identity.js', 'device-registry.js', 'signed-reconciliation.js', 'workflow.js', 'aws-repository.js', 'aws-recovery-authorization.js', 'sync-core.js', 'recovery.js', 'replacement.js', 'replacement-format.js', 'assurance.js', 'evidence.js', 'shared.js', 'config.js', 'passenger-recovery.js', 'entitlement-resolution.js', 'recovery-pool.js', 'passenger-recovery/authorization.js', 'passenger-recovery/verify.js', 'v5/configuration-identity.js', 'v5/versioned-config.js', 'v5/journey-graph.js']) {
  const destination = resolve(output, file);
  await mkdir(resolve(destination, '..'), { recursive: true });
  await cp(resolve(root, file), destination);
}
const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
await writeFile(resolve(output, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: pkg.dependencies }, null, 2));
await cp(resolve(root, 'package-lock.json'), resolve(output, 'package-lock.json'));
if (!reuseInstalled) await new Promise((resolveDone, reject) => { const child = spawn('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: output, stdio: 'inherit' }); child.on('error', reject); child.on('exit', code => code === 0 ? resolveDone() : reject(Error(`npm ci exited ${code}`))); });
console.log(`Lambda bundle ${reuseInstalled ? 'refreshed from existing installed dependencies' : 'ready'} at ${output}`);
