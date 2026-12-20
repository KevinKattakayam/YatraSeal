import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createSqliteLocalStore, SqliteLocalRepository } from '../v5/sqlite-repository.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';

const root=resolve('.'),temporary=await mkdtemp(join(tmpdir(),'ys-v5d-browser-')),output=join(root,'evidence/v5-d');
const port=39000+Math.floor(Math.random()*1000),base=`http://127.0.0.1:${port}`,operator=randomBytes(32).toString('hex'),gate=randomBytes(32).toString('hex');
const db=join(temporary,'case.db'),configuration=JSON.parse(await readFile('config/v5d-two-recovery.json','utf8'));
createSqliteLocalStore(db,{versionedConfig:configuration});
const sourceFiles=['server.js','local-repository.js','v5/sqlite-repository.js','v5/versioned-config.js','v5/journey-snapshot.js','v5/recovery-options.js','web/passenger-recovery-ops.js','web/backend.js','web/passenger-recovery.html','test/browser-v5d-sqlite.mjs'];
const sourceHashes=Object.fromEntries(await Promise.all(sourceFiles.map(async p=>[p,createHash('sha256').update(await readFile(p)).digest('hex')])));
await mkdir(output,{recursive:true});let server,browser,context,page,serverOutput='';const errors={page:[],console:[],network:[]},steps=[];
async function waitText(page,selector,expression){await page.waitForFunction(({selector,pattern})=>new RegExp(pattern).test(document.querySelector(selector)?.textContent||''),{selector,pattern:expression.source},{timeout:15000});return page.locator(selector).textContent();}
async function api(path,body,role='operator'){const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',[role==='gate'?'x-demo-gate-token':'x-demo-operator-token']:role==='gate'?gate:operator},body:JSON.stringify(body)});const data=await response.json();assert.equal(response.ok,true,`${path}: ${JSON.stringify(data)}`);return data;}
async function closeOriginal(gateId){const keys=await createGateKeys(),challenge=await api('/api/devices/challenge',{deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'}),device=await api('/api/devices/enroll',{challengeId:challenge.challengeId,publicKey:keys.publicKey,proof:await proveEnrollment(challenge,keys.privateKey)});
  const closure=await signHistoryEvent(device,keys.privateKey,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});assert.equal((await api('/api/sync/signed',{records:[closure]},'gate')).results[0].verification,'VALID_EVENT');
  const cp={gateId,departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned:gateId==='A'?12:8,revision:1,closed:true,physical:0,verified:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:[],at:new Date().toISOString()};
  const anchor=await signHistoryEvent(device,keys.privateKey,2,closure.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});assert.equal((await api('/api/sync/signed',{records:[anchor]},'gate')).results[0].verification,'VALID_EVENT');assert.equal((await api('/api/checkpoint',{...cp,deviceId:device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:2,historyDigest:anchor.digest},'gate')).status,'CHECKPOINT_STORED');}
try{
  server=spawn(process.execPath,['server.js'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{...process.env,PORT:String(port),YATRASEAL_REPOSITORY:'sqlite',YATRASEAL_SQLITE_FILE:db,YATRASEAL_PRIVATE_KEY_FILE:join(temporary,'issuer.pem'),YATRASEAL_OPERATOR_TOKEN:operator,YATRASEAL_GATE_TOKEN:gate}});
  for(const stream of [server.stdout,server.stderr])stream.on('data',x=>{serverOutput=(serverOutput+x.toString()).slice(-10000)});
  let ready=false;for(let i=0;i<100;i++){try{ready=(await fetch(base+'/api/health')).ok;if(ready)break;}catch{}await delay(100);}assert.equal(ready,true,`server: ${serverOutput}`);
  const ids=['PAX-V5D-CHROME-A','PAX-V5D-CHROME-B'];
  const passes=await Promise.all(ids.map((recoveryPassengerId,i)=>api('/api/issue',{departureId:'DEMO-WINTER-001',allowedGates:[i?'B':'A'],recoveryPassengerId,validityMinutes:120})));
  const entitlements=ids.map((passengerId,i)=>({passengerId,envelope:passes[i]}));
  const {chromium}=await import(pathToFileURL(join(process.env.HOME,'.local/yatraseal-browser-tools/node_modules/playwright/index.mjs')).href);
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});context=await browser.newContext({viewport:{width:1440,height:900}});
  page=await context.newPage();page.on('dialog',d=>d.type()==='prompt'?d.accept(operator):d.accept());page.on('pageerror',e=>errors.page.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.console.push(m.text())});page.on('requestfailed',r=>errors.network.push(`${r.url()} ${r.failure()?.errorText}`));
  await page.goto(base+'/passenger-recovery');await page.locator('#operatorCredential').fill(operator);await page.getByRole('button',{name:'Validate operator access'}).click();await waitText(page,'#operatorAccessStatus',/Authenticated as/);
  await page.locator('#recoveryEntitlements').fill(JSON.stringify(entitlements));await page.locator('#opsGroupId').fill('FAMILY-V5D');
  for(const [id,value] of Object.entries({opsOrigin:'ORIGIN',opsReadyAt:'0',opsDepartureAt:'60',opsDeadline:'100',opsTravel:'10'}))await page.locator('#'+id).fill(value);
  await page.locator('#analyzeConnectedJourney').click();await waitText(page,'#journeyStatus',/configuration revision 1/);
  const journey=await page.locator('#journeyView').textContent();assert.match(journey,/DEMO-RECOVERY-001/);assert.match(journey,/DEMO-RECOVERY-002/);assert.match(journey,/recovery pool 3; committed 0; centrally available 3/);steps.push({stage:'TWO_CONFIGURED_DEPARTURES',status:await page.locator('#journeyStatus').textContent()});
  await page.locator('#compareRecoveryOptions').click();await waitText(page,'#optionStatus',/configuration revision 1/);const options=await page.locator('#optionView').textContent();assert.match(options,/DEMO-RECOVERY-001/);assert.match(options,/DEMO-RECOVERY-002/);assert.doesNotMatch(options,/VERIFIED_ADVISORY/);steps.push({stage:'READ_ONLY_OPTIONS',status:await page.locator('#optionStatus').textContent()});
  assert.equal(await page.locator('#authorizeRecoveryPlan').isDisabled(),true);assert.equal(await page.locator('#issueRecoveryPasses').isDisabled(),true);
  await page.screenshot({path:join(output,'sqlite-options-desktop.png'),fullPage:true});await page.setViewportSize({width:390,height:844});await page.screenshot({path:join(output,'sqlite-options-mobile.png'),fullPage:true});await page.setViewportSize({width:1440,height:900});
  await closeOriginal('A');await closeOriginal('B');await page.locator('#compareRecoveryOptions').click();await waitText(page,'#optionStatus',/search COMPLETE/);const verified=await page.locator('#optionView').textContent();assert.equal((verified.match(/VERIFIED_ADVISORY/g)||[]).length,2);steps.push({stage:'TWO_INDEPENDENTLY_VERIFIED_ADVISORIES',status:await page.locator('#optionStatus').textContent()});await page.screenshot({path:join(output,'sqlite-options-verified.png'),fullPage:true});
  const repo=new SqliteLocalRepository(db);const next=structuredClone(configuration);next.revision=2;next.departures[2].timetable.departAt=76;next.departures[2].timetable.arrivalMin=101;next.departures[2].timetable.arrivalMax=101;await repo.updateVersionedConfiguration(next,1);repo.close();
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await waitText(page,'#optionStatus',/STALE/);assert.match(await page.locator('#optionView').textContent(),/Prior option results are hidden/);steps.push({stage:'STALE_CONFIGURATION_FENCED',status:await page.locator('#optionStatus').textContent()});await page.screenshot({path:join(output,'sqlite-options-stale.png'),fullPage:true});
  await page.reload();await page.locator('#operatorCredential').fill(operator);await page.getByRole('button',{name:'Validate operator access'}).click();await waitText(page,'#operatorAccessStatus',/Authenticated as/);
  // Reload clears in-memory operator state; the original versioned result is
  // independently fenced in the repository test. Here the UI must show revision 2.
  await page.locator('#recoveryEntitlements').fill(JSON.stringify(entitlements));await page.locator('#opsGroupId').fill('FAMILY-V5D');for(const [id,value] of Object.entries({opsOrigin:'ORIGIN',opsReadyAt:'0',opsDepartureAt:'60',opsDeadline:'100',opsTravel:'10'}))await page.locator('#'+id).fill(value);await page.locator('#analyzeConnectedJourney').click();await waitText(page,'#journeyStatus',/configuration revision 2/);steps.push({stage:'CONFIGURATION_REFRESH',status:await page.locator('#journeyStatus').textContent()});
  assert.deepEqual(errors.page,[]);assert.deepEqual(errors.console,[]);assert.deepEqual(errors.network,[]);
  const result={status:'PASS',scope:'SQLITE_READ_ONLY_TWO_DEPARTURE_UI',steps,sourceHashes,errors};await writeFile(join(output,'sqlite-browser-acceptance.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify({status:result.status,steps:steps.map(x=>x.stage),evidence:join(output,'sqlite-browser-acceptance.json')}));
}catch(error){const ui=page?{operator:await page.locator('#operatorAccessStatus').textContent().catch(()=>null),journey:await page.locator('#journeyStatus').textContent().catch(()=>null),journeyView:await page.locator('#journeyView').textContent().catch(()=>null),options:await page.locator('#optionStatus').textContent().catch(()=>null)}:null;await page?.screenshot({path:join(output,'sqlite-browser-failure.png'),fullPage:true}).catch(()=>{});await writeFile(join(output,'sqlite-browser-failure.json'),JSON.stringify({status:'FAIL',error:error.stack,steps,ui,errors,sourceHashes,serverOutput:serverOutput.replaceAll(operator,'[REDACTED]').replaceAll(gate,'[REDACTED]')},null,2)+'\n');console.error(`SQLite browser test failed: ${error.message}; journey ${ui?.journey}`);process.exitCode=1;}
finally{await context?.close().catch(()=>{});await browser?.close().catch(()=>{});server?.kill('SIGTERM');await rm(temporary,{recursive:true,force:true});}
