import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

// Execute the production signed-sync function with controlled storage I/O.
// Browser coverage additionally exercises the reconnect/challenge race.
const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
const start=source.indexOf('async function syncSigned() {'),end=source.indexOf('\nasync function sync() {',start);
assert.ok(start>=0&&end>start,'production signed sync function is present');
const syncFunction=source.slice(start,end);
async function execute(failRead){
  const harness=`(async () => {
    let workspace={checkpointPending:false}, syncing=false, syncStatus='', result='Recovery outcome unknown: ONLINE_RECOVERY_SERVER_UNAVAILABLE';
    const gateId='A', DEPARTURE='D', offline=()=>false, refresh=async()=>{}, store=()=>({getAll:()=>null}),
      request=async()=>{if(failRead)throw Error('storage failure');return [];},
      setting=async()=>workspace, metaKey=()=>'', status=value=>{result=value;},
      $=()=>({dataset:{}});
    ${syncFunction}
    await syncSigned(); return {result,syncStatus,syncing};
  })()`;
  return runInNewContext(harness,{failRead});
}
test('successful background signed sync preserves an admission warning',async()=>{
  const actual=await execute(false);assert.equal(actual.result,'Recovery outcome unknown: ONLINE_RECOVERY_SERVER_UNAVAILABLE');assert.equal(actual.syncStatus,'Signed history and checkpoint anchored');assert.equal(actual.syncing,false);
});
test('failed background signed sync preserves an admission warning',async()=>{
  const actual=await execute(true);assert.equal(actual.result,'Recovery outcome unknown: ONLINE_RECOVERY_SERVER_UNAVAILABLE');assert.match(actual.syncStatus,/Signed sync failed: storage failure/);assert.equal(actual.syncing,false);
});
