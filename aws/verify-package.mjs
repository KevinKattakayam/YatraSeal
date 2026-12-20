import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(new URL('..', import.meta.url).pathname);
const bundle = join(root, '.aws-build');
const entry = 'lambda.js';
const seen = new Set();
const localSpecifier = /(?:from\s*|import\s*)['"](\.{1,2}\/[^'"]+)['"]/g;

async function exists(path) { try { await access(path); return true; } catch { return false; } }
async function visit(relative) {
  if (seen.has(relative)) return;
  seen.add(relative);
  const sourcePath = join(root, relative), bundledPath = join(bundle, relative);
  if (!(await exists(sourcePath)) || !(await exists(bundledPath))) throw Error(`Missing runtime module in bundle: ${relative}`);
  const [source, bundled] = await Promise.all([readFile(sourcePath, 'utf8'), readFile(bundledPath, 'utf8')]);
  if (source !== bundled) throw Error(`Stale runtime module in bundle: ${relative}`);
  for (const match of source.matchAll(localSpecifier)) {
    const next = resolve(dirname(sourcePath), match[1]);
    await visit(next.slice(root.length + 1));
  }
}

await visit(entry);
const manifest = JSON.parse(await readFile(join(bundle, 'package.json'), 'utf8'));
if (JSON.stringify(manifest.dependencies) !== JSON.stringify(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).dependencies)) throw Error('AWS bundle dependency manifest differs from the application manifest');
const requireFromBundle = createRequire(join(bundle, entry));
for (const name of Object.keys(manifest.dependencies || {})) {
  const resolved = requireFromBundle.resolve(name);
  if (!resolved.startsWith(join(bundle, 'node_modules') + '/')) throw Error(`Dependency resolves outside package tree: ${name}`);
  await import(pathToFileURL(resolved).href);
}
await import(pathToFileURL(join(bundle, entry)).href);
console.log(JSON.stringify({ result: 'PASS', entry, localRuntimeModules: seen.size, dependencies: Object.keys(manifest.dependencies || {}).length, dependencyImportsVerified: true, selfContained: true }));
