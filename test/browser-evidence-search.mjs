import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';

const root=resolve('.'),dir=await mkdtemp(join(tmpdir(),'ys-evidence-browser-')),out=join(root,process.env.YATRASEAL_BROWSER_EVIDENCE_OUTPUT||'.local/ui-review/EVIDENCE-SEARCH');
const port=37000+Math.floor(Math.random()*1000),base=`http://127.0.0.1:${port}`;
const operator=randomBytes(32).toString('hex'),gate=randomBytes(32).toString('hex');
const sourceFiles=['server.js','web/passenger-recovery.html','web/passenger-recovery-ops.js','web/disruption-journey.js','web/recovery-control.js','web/backend.js','web/ui07.css','web/sw.js','v4/evidence-search.js','v4/evidence-search-service.js','v4/evidence-state.js','entitlement-resolution.js','v4/certificate-verifier.js','test/browser-evidence-search.mjs'];
const hashes=Object.fromEntries(await Promise.all(sourceFiles.map(async x=>[x,createHash('sha256').update(await readFile(join(root,x))).digest('hex')])));
await mkdir(out,{recursive:true});
let server,browser,desktop,mobile,serverOutput='';const errors=[],consoleErrors=[],networkFailures=[],checks={};
const watch=page=>{page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')consoleErrors.push(m.text());});page.on('requestfailed',r=>networkFailures.push(`${r.url()} ${r.failure()?.errorText}`));};
async function api(path,data,role='operator'){
  const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',[role==='gate'?'x-demo-gate-token':'x-demo-operator-token']:role==='gate'?gate:operator},body:JSON.stringify(data)});
  const body=await response.json();assert.equal(response.ok,true,`${path}: ${JSON.stringify(body)}`);return body;
}
async function enrol(gateId){const keys=await createGateKeys(),challenge=await api('/api/devices/challenge',{deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'});const device=await api('/api/devices/enroll',{challengeId:challenge.challengeId,publicKey:keys.publicKey,proof:await proveEnrollment(challenge,keys.privateKey)});return {keys,device,gateId};}
async function signed(device,keys,sequence,head,type,payload){const record=await signHistoryEvent(device,keys.privateKey,sequence,head,type,payload);const result=await api('/api/sync/signed',{records:[record]},'gate');assert.equal(result.results[0].verification,'VALID_EVENT',JSON.stringify(result));return record;}
async function finish(scope,admission){let sequence=1,head=null,eventIds=[];
  if(admission){const eventId=randomUUID(),event={eventId,departureId:'DEMO-WINTER-001',gateId:scope.gateId,kind:'VERIFIED',passId:admission.payload.passId,occurredAt:new Date().toISOString(),envelope:admission};const row=await signed(scope.device,scope.keys,sequence++,head,'VERIFIED',event);head=row.digest;eventIds=[eventId];}
  const close=await signed(scope.device,scope.keys,sequence++,head,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});
  const cp={gateId:scope.gateId,departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned:scope.gateId==='A'?12:8,revision:1,closed:true,physical:eventIds.length,verified:eventIds.length,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds,at:new Date().toISOString()};
  const anchor=await signed(scope.device,scope.keys,sequence,close.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});
  const persisted=await api('/api/checkpoint',{...cp,deviceId:scope.device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:sequence,historyDigest:anchor.digest},'gate');assert.equal(persisted.status,'CHECKPOINT_STORED');
}
async function prepare(page,entitlements,groupId){await page.goto(base+'/passenger-recovery');await page.locator('#operatorCredential').fill(operator);await page.getByRole('button',{name:'Validate operator access'}).click();await page.waitForFunction(()=>document.querySelector('#operatorAccessStatus')?.textContent.includes('Authenticated as'));
  await page.locator('#recoveryEntitlements').fill(JSON.stringify(entitlements));await page.locator('#opsGroupId').fill(groupId);for(const [id,value] of Object.entries({opsReadyAt:'0',opsDepartureAt:'10',opsDeadline:'100',opsMaxWait:'100'}))await page.locator('#'+id).fill(value);
  await page.locator('#prepareEvidenceCandidate').click();await page.locator('#searchRecoveryEvidence').click();await page.waitForFunction(()=>document.querySelector('#evidenceSearchStatus')?.textContent.includes('Conditional evidence options'));
  const result=await page.locator('#evidenceSearchResult').textContent();assert.match(result,/Gate A|Gate B/);assert.match(result,/CONDITIONAL option/);return result;
}
try {
  server=spawn(process.execPath,['server.js'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{...process.env,PORT:String(port),YATRASEAL_SYNC_FILE:join(dir,'state.json'),YATRASEAL_PRIVATE_KEY_FILE:join(dir,'issuer.pem'),YATRASEAL_OPERATOR_TOKEN:operator,YATRASEAL_GATE_TOKEN:gate}});
  for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{serverOutput=(serverOutput+chunk.toString()).slice(-10000);});
  let ready=false;for(let i=0;i<100;i++){try{ready=(await fetch(base+'/api/health')).ok;if(ready)break;}catch{}await delay(100);}assert.equal(ready,true,`server start: ${serverOutput}`);
  const A=await enrol('A'),B=await enrol('B');checks.enrolled={A:A.device.deviceId,B:B.device.deviceId};
  const issue=(passengerId,allowedGates)=>api('/api/issue',{departureId:'DEMO-WINTER-001',allowedGates,recoveryPassengerId:passengerId,validityMinutes:120});
  const passA=await issue('PAX-BROWSER-SEARCH-A',['A']),passB=await issue('PAX-BROWSER-SEARCH-B',['B']),consumed=await issue('PAX-BROWSER-CONSUMED',['B']);
  const {chromium}=await import(pathToFileURL(join(process.env.HOME,'.local/yatraseal-browser-tools/node_modules/playwright/index.mjs')).href);
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});
  desktop=await browser.newContext({viewport:{width:1440,height:900}});mobile=await browser.newContext({viewport:{width:390,height:844}});
  const page=await desktop.newPage(),small=await mobile.newPage();watch(page);watch(small);
  checks.desktopBefore=await prepare(page,[{passengerId:'PAX-BROWSER-SEARCH-A',envelope:passA},{passengerId:'PAX-BROWSER-SEARCH-B',envelope:passB}],'GROUP-BROWSER-SEARCH');
  checks.mobileBefore=await prepare(small,[{passengerId:'PAX-BROWSER-CONSUMED',envelope:consumed}],'GROUP-BROWSER-CONSUMED');
  await page.locator('#evidenceGateACost').fill('8');assert.equal(await page.locator('#evidenceSearchResult').isHidden(),true);assert.equal(await page.locator('#verifyRecoveryEvidence').isDisabled(),true);assert.match(await page.locator('#evidenceSearchStatus').textContent(),/STALE/);await page.locator('#evidenceGateACost').fill('2');assert.equal(await page.locator('#evidenceSearchResult').isVisible(),true);checks.changedDeclaredCost='stale recommendation hidden; exact original assumptions restored';
  await page.locator('#pinRecoveryCase').click();await small.locator('#pinRecoveryCase').click();
  assert.match(await page.locator('#caseQueue').textContent(),/GROUP-BROWSER-SEARCH.*READY FOR INDEPENDENT VERIFICATION/s);
  assert.match(await page.locator('#caseTimeline').textContent(),/device.*epoch 1.*revision/s);
  assert.match(await small.locator('#caseQueue').textContent(),/GROUP-BROWSER-CONSUMED/);
  await page.waitForFunction(()=>document.querySelector('#disruptionCapacity')?.textContent.includes('3 dedicated recovery'));
  assert.match(await page.locator('#disruptionOriginal').textContent(),/DEMO-WINTER-001/);
  assert.match(await page.locator('#disruptionRecovery').textContent(),/DEMO-RECOVERY-001/);
  assert.equal(await page.locator('#disruptionOutcome').textContent(),'DEFERRED');
  for(const view of [page,small])assert.equal(await view.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),true,'evidence center must fit the viewport without horizontal overflow');
  checks.disruptionBefore={original:await page.locator('#disruptionOriginal').textContent(),recovery:await page.locator('#disruptionRecovery').textContent(),capacity:await page.locator('#disruptionCapacity').textContent(),outcome:await page.locator('#disruptionOutcome').textContent()};
  await page.screenshot({path:join(out,'desktop-conditional.png'),fullPage:true});await small.screenshot({path:join(out,'mobile-conditional.png'),fullPage:true});await page.locator('.evidence-search-panel').screenshot({path:join(out,'desktop-panel-conditional.png')});await small.locator('.evidence-search-panel').screenshot({path:join(out,'mobile-panel-conditional.png')});
  await page.locator('.disruption-board').screenshot({path:join(out,'desktop-disruption-conditional.png')});await small.locator('.disruption-board').screenshot({path:join(out,'mobile-disruption-conditional.png')});
  const wrong=await signHistoryEvent(B.device,(await createGateKeys()).privateKey,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});
  const wrongResponse=await fetch(base+'/api/sync/signed',{method:'POST',headers:{'content-type':'application/json','x-demo-gate-token':gate},body:JSON.stringify({records:[wrong]})});
  const wrongResult=await wrongResponse.json();assert.notEqual(wrongResult.results?.[0]?.verification,'VALID_EVENT');checks.wrongKeyRejected=wrongResult.results?.[0]?.verification;
  await page.locator('#verifyRecoveryEvidence').click();await page.waitForFunction(()=>document.querySelector('#evidenceSearchStatus')?.textContent.startsWith('DEFERRED'));checks.missing=await page.locator('#evidenceSearchStatus').textContent();
  await finish(A);await finish(B,consumed);
  await page.locator('#verifyRecoveryEvidence').click();await page.waitForFunction(()=>document.querySelector('#evidenceSearchStatus')?.textContent.startsWith('VERIFIED'));checks.favorable=await page.locator('#evidenceSearchStatus').textContent();
  await small.locator('#verifyRecoveryEvidence').click();await small.waitForFunction(()=>document.querySelector('#evidenceSearchStatus')?.textContent.startsWith('DEFERRED'));checks.consumed=await small.locator('#evidenceSearchStatus').textContent();assert.match(checks.consumed,/CONSUMED/);assert.match(await small.locator('#evidenceSearchResult').textContent(),/CONSUMED/);
  assert.match(await page.locator('#disruptionOutcome').textContent(),/VERIFIED ADVISORY/);assert.equal(await small.locator('#disruptionOutcome').textContent(),'CONSUMED');assert.match(await page.locator('#disruptionOperation').textContent(),/No authorization committed/);
  checks.disruptionAfter={favorable:await page.locator('#disruptionOutcome').textContent(),consumed:await small.locator('#disruptionOutcome').textContent(),authorization:await page.locator('#disruptionOperation').textContent()};
  assert.match(await page.locator('#caseQueue').textContent(),/ELIGIBLE FOR AUTHORIZATION CHECK/);
  assert.match(await small.locator('#caseQueue').textContent(),/CONSUMED OR BLOCKED/);
  await page.screenshot({path:join(out,'desktop-verified.png'),fullPage:true});await small.screenshot({path:join(out,'mobile-consumed.png'),fullPage:true});await page.locator('.evidence-search-panel').screenshot({path:join(out,'desktop-panel-verified.png')});await small.locator('.evidence-search-panel').screenshot({path:join(out,'mobile-panel-consumed.png')});
  await page.locator('.disruption-board').screenshot({path:join(out,'desktop-disruption-verified.png')});await small.locator('.disruption-board').screenshot({path:join(out,'mobile-disruption-consumed.png')});
  await page.locator('#evidenceCandidateAdvanced').evaluate(node=>{node.open=true;});await page.locator('#evidenceCandidate').fill((await page.locator('#evidenceCandidate').inputValue()).replace('GROUP-BROWSER-SEARCH','GROUP-ALTERED'));
  checks.changedGroup=await page.locator('#evidenceSearchStatus').textContent();assert.match(checks.changedGroup,/STALE/);assert.equal(await page.locator('#verifyRecoveryEvidence').isDisabled(),true);assert.equal(await page.locator('#evidenceSearchResult').isHidden(),true);
  const beforeOfflineFailures=networkFailures.length,beforeOfflineConsoleErrors=consoleErrors.length;await mobile.setOffline(true);await small.locator('#verifyRecoveryEvidence').click();await small.waitForFunction(()=>/fetch failed|Failed to fetch/i.test(document.querySelector('#evidenceSearchStatus')?.textContent));checks.offline=await small.locator('#evidenceSearchStatus').textContent();assert.match(checks.offline,/fetch failed|Failed to fetch/i);await mobile.setOffline(false);checks.expectedOfflineNetworkFailures=networkFailures.splice(beforeOfflineFailures);checks.expectedOfflineConsoleErrors=consoleErrors.splice(beforeOfflineConsoleErrors);assert.ok(checks.expectedOfflineNetworkFailures.length>0);
  await page.reload();checks.refresh=await page.locator('#operatorAccessStatus').textContent();assert.equal(await page.locator('#searchRecoveryEvidence').isDisabled(),true);await page.locator('.disruption-links').getByRole('link',{name:/Inspect missing gate evidence/}).click();assert.equal(new URL(page.url()).hash,'#evidenceSearchTitle');checks.navigation='evidence anchor reached after refresh';
  const capacity=await api('/api/passenger-recovery/eligibility',{entitlements:[]});checks.recoveryPool=capacity.capacity;
  assert.equal(capacity.capacity.available,3);assert.equal(errors.length,0);assert.equal(consoleErrors.length,0);assert.equal(networkFailures.length,0);
  checks.browser={desktop:{width:1440,height:900},mobile:{width:390,height:844},pageErrors:errors,consoleErrors,networkFailures};
  const evidence={status:'PASS_WITH_NOT_RUN_CASES',checks,sourceHashes:hashes,notRun:['stale checkpoint browser fixture','accepted contradictory history browser fixture']};
  await writeFile(join(out,'acceptance.json'),JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify({status:evidence.status,checks:Object.keys(checks),notRun:evidence.notRun,evidence:join(out,'acceptance.json')}));
} catch(error){
  const pages=[...(desktop?.pages()??[]),...(mobile?.pages()??[])];
  const pageStates=[];for(let i=0;i<pages.length;i++){const target=pages[i];try{pageStates.push({url:target.url(),operator:await target.locator('#operatorAccessStatus').textContent().catch(()=>null),search:await target.locator('#evidenceSearchStatus').textContent().catch(()=>null),result:await target.locator('#evidenceSearchResult').textContent().catch(()=>null)});await target.screenshot({path:join(out,`failure-page-${i}.png`),fullPage:true});}catch{}}
  const diagnostic={status:'FAIL',error:error.stack,checks,pageStates,sourceHashes:hashes,pageErrors:errors,consoleErrors,networkFailures,serverOutput:serverOutput.replaceAll(operator,'[REDACTED]').replaceAll(gate,'[REDACTED]')};await writeFile(join(out,'failure.json'),JSON.stringify(diagnostic,null,2)+'\n');console.error(`Browser evidence search failed: ${error.message}; see ${join(out,'failure.json')}`);process.exitCode=1;}
finally{await desktop?.close().catch(()=>{});await mobile?.close().catch(()=>{});await browser?.close().catch(()=>{});server?.kill('SIGTERM');await rm(dir,{recursive:true,force:true});}
