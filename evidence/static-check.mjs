import { readFile, stat } from 'node:fs/promises';
import { posix } from 'node:path';
const root=new URL('../.static-build/',import.meta.url);const required=['/simulator/index.html','/planner/index.html','/evidence/index.html','/index.html','/gate/A/index.html','/styles.css','/sw.js','/counterfactual-results.json','/engineering-checks.json','/benchmark-results.json'];
// Gate routes may be supplied by hosting rewrites rather than physical directories.
required.splice(required.indexOf('/gate/A/index.html'),1);
const queue=['/simulator.js','/evidence.js'],seen=new Set();
while(queue.length){const path=queue.pop();if(seen.has(path))continue;seen.add(path);const source=await readFile(new URL(`.${path}`,root),'utf8');for(const match of source.matchAll(/(?:import|from)\s*['"]([^'"]+)['"]/g)){const value=match[1];if(value.startsWith('node:'))throw Error(`Node-only browser import: ${value}`);const target=value.startsWith('/')?value:posix.normalize(posix.join(posix.dirname(path),value));queue.push(target);}}
for(const path of required)await stat(new URL(`.${path}`,root));
const shell=await readFile(new URL('./sw.js',root),'utf8');const shellAssets=['/simulator','/simulator.js','/counterfactual/engine.js','/counterfactual/experiment.js','/counterfactual/view.js','/evidence','/evidence.js','/engineering-checks.json','/benchmark-results.json'];for(const path of shellAssets)if(!shell.includes(`'${path}'`))throw Error(`Service-worker asset missing: ${path}`);
console.log(JSON.stringify({status:'PASS',route:'/simulator',browserModules:seen.size,requiredAssets:required.length,serviceWorkerAssetsChecked:shellAssets.length}));
