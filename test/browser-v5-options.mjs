import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';

const root=resolve('.'), temporary=await mkdtemp(join(tmpdir(),'ys-v5-options-')), output=join(root,'evidence/v5-c');
const port=38000+Math.floor(Math.random()*1000),base=`http://127.0.0.1:${port}`;
const operator=randomBytes(32).toString('hex'),gateToken=randomBytes(32).toString('hex');
const sourceFiles=['server.js','application.js','local-repository.js','web/passenger-recovery.html','web/passenger-recovery-ops.js','web/disruption-journey.js','web/recovery-control.js','web/ui07.css','web/backend.js','web/app.js','web/recovery-protocol.js','web/owned-store.js','web/sw.js','entitlement-resolution.js','recovery-pool.js','passenger-recovery/authorization.js','recovery-pass.js','recovery-handoff.js','signed-reconciliation.js','v4/evidence-search.js','v4/evidence-search-service.js','v5/journey-graph.js','v5/journey-snapshot.js','v5/recovery-options.js','test/browser-v5-options.mjs'];
const sourceHashes=Object.fromEntries(await Promise.all(sourceFiles.map(async p=>[p,createHash('sha256').update(await readFile(join(root,p))).digest('hex')])));
await mkdir(output,{recursive:true});let server,browser,context,serverOutput='';const pageErrors=[],consoleErrors=[],networkFailures=[],steps=[];
function watch(page){page.on('dialog',d=>d.type()==='prompt'?d.accept(d.message().toLowerCase().includes('gate')?gateToken:operator):d.accept());page.on('pageerror',e=>pageErrors.push(e.message));page.on('console',m=>{if(m.type()==='error')consoleErrors.push(m.text());});page.on('requestfailed',r=>networkFailures.push(`${r.url()} ${r.failure()?.errorText}`));}
async function api(path,data,role='operator'){const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',[role==='gate'?'x-demo-gate-token':'x-demo-operator-token']:role==='gate'?gateToken:operator},body:JSON.stringify(data)});const result=await response.json();assert.equal(response.ok,true,`${path}: ${JSON.stringify(result)}`);return result;}
async function enrolOriginal(gateId){const keys=await createGateKeys(),challenge=await api('/api/devices/challenge',{deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'}),device=await api('/api/devices/enroll',{challengeId:challenge.challengeId,publicKey:keys.publicKey,proof:await proveEnrollment(challenge,keys.privateKey)});return {gateId,keys,device};}
async function signed(scope,sequence,previousDigest,type,payload){const record=await signHistoryEvent(scope.device,scope.keys.privateKey,sequence,previousDigest,type,payload),result=await api('/api/sync/signed',{records:[record]},'gate');assert.equal(result.results[0].verification,'VALID_EVENT');return record;}
async function closeOriginal(scope){const closure=await signed(scope,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});const cp={gateId:scope.gateId,departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned:scope.gateId==='A'?12:8,revision:1,closed:true,physical:0,verified:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:[],at:new Date().toISOString()};const anchor=await signed(scope,2,closure.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});const stored=await api('/api/checkpoint',{...cp,deviceId:scope.device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:2,historyDigest:anchor.digest},'gate');assert.equal(stored.status,'CHECKPOINT_STORED');}
async function waitText(page,selector,pattern){await page.waitForFunction(({selector,source})=>new RegExp(source).test(document.querySelector(selector)?.textContent||''),{selector,source:pattern.source}, {timeout:15000});return page.locator(selector).textContent();}
async function readLocal(page){return page.evaluate(async()=>{const db=await new Promise((resolve,reject)=>{const request=indexedDB.open('yatraseal-prototype',4);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});const all=name=>new Promise((resolve,reject)=>{const request=db.transaction(name).objectStore(name).getAll();request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});return {rights:await all('recoveryRights'),admissions:await all('recoveryAdmissions'),history:await all('history'),ordinaryEvents:await all('events')};});}
try {
  server=spawn(process.execPath,['server.js'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{...process.env,PORT:String(port),YATRASEAL_SYNC_FILE:join(temporary,'state.json'),YATRASEAL_PRIVATE_KEY_FILE:join(temporary,'issuer.pem'),YATRASEAL_OPERATOR_TOKEN:operator,YATRASEAL_GATE_TOKEN:gateToken}});
  for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{serverOutput=(serverOutput+chunk.toString()).slice(-10000);});
  let ready=false;for(let i=0;i<100;i++){try{ready=(await fetch(base+'/api/health')).ok;if(ready)break;}catch{}await delay(100);}assert.equal(ready,true,`server: ${serverOutput}`);
  const A=await enrolOriginal('A'),B=await enrolOriginal('B');
  const ids=['PAX-FAMILY-CONTROL-A','PAX-FAMILY-CONTROL-B'];
  const passes=await Promise.all(ids.map((recoveryPassengerId,index)=>api('/api/issue',{departureId:'DEMO-WINTER-001',allowedGates:[index?'B':'A'],recoveryPassengerId,validityMinutes:120})));
  const entitlements=ids.map((passengerId,index)=>({passengerId,envelope:passes[index]}));
  const {chromium}=await import(pathToFileURL(join(process.env.HOME,'.local/yatraseal-browser-tools/node_modules/playwright/index.mjs')).href);
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});context=await browser.newContext({viewport:{width:1440,height:900}});
  const page=await context.newPage();watch(page);await page.goto(base+'/passenger-recovery');await page.locator('#operatorCredential').fill(operator);await page.getByRole('button',{name:'Validate operator access'}).click();await waitText(page,'#operatorAccessStatus',/Authenticated as/);
  await page.locator('#recoveryEntitlements').fill(JSON.stringify(entitlements));await page.locator('#opsGroupId').fill('FAMILY-CONTROL');await page.locator('#opsOrigin').fill('SYN-ORIGIN');
  for(const [id,value] of Object.entries({opsReadyAt:'0',opsDepartureAt:'60',opsDeadline:'100',opsMaxWait:'100',opsTravel:'10'}))await page.locator('#'+id).fill(value);
  await page.locator('#analyzeConnectedJourney').click();await waitText(page,'#journeyStatus',/INCOMPLETE/);
  let journeyText=await page.locator('#journeyView').textContent();
  assert.match(journeyText,/DEMO-WINTER-001 → DEMO-RECOVERY-001 · GUARANTEED/);
  assert.match(journeyText,/DEMO-WINTER-001 → DEMO-LATER-UNCONFIGURED · GUARANTEED/);
  assert.match(journeyText,/recovery pool 3; committed 0; centrally available 3/);
  assert.match(journeyText,/Central recovery capacity UNKNOWN/);
  steps.push({stage:'JOURNEY_MISSING_EVIDENCE',freshness:'INCOMPLETE',connection:'GUARANTEED',recoveryPool:3});
  await page.locator('#compareRecoveryOptions').click();await waitText(page,'#optionStatus',/search INCOMPLETE/);
  assert.match(await page.locator('#optionView').textContent(),/Option 1 · DEMO-RECOVERY-001 · CONDITIONAL/);
  assert.match(await page.locator('#optionView').textContent(),/Assumed shared cost 5/);
  steps.push({stage:'OPTIONS_COMPLEMENTARY_MISSING',status:'CONDITIONAL',declaredSharedCost:5});
  await page.locator('#optionView').screenshot({path:join(output,'options-conditional-desktop.png')});
  await page.locator('#journeyView').screenshot({path:join(output,'journey-deferred-desktop.png')});
  await page.setViewportSize({width:390,height:844});await page.locator('#journeyView').screenshot({path:join(output,'journey-deferred-mobile.png')});await page.setViewportSize({width:1440,height:900});
  await page.locator('#prepareEvidenceCandidate').click();await page.locator('#searchRecoveryEvidence').click();await waitText(page,'#evidenceSearchStatus',/Conditional evidence options/);await page.locator('#pinRecoveryCase').click();
  assert.match(await page.locator('#caseQueue').textContent(),/FAMILY-CONTROL.*READY FOR INDEPENDENT VERIFICATION/s);assert.equal(await page.locator('#disruptionOutcome').textContent(),'DEFERRED');
  steps.push({stage:'MISSING_EVIDENCE',outcome:'DEFERRED',pool:(await api('/api/passenger-recovery/eligibility',{entitlements:[]})).capacity});await page.locator('.control-center').first().screenshot({path:join(output,'case-deferred-desktop.png')});
  await closeOriginal(A);await closeOriginal(B);
  await page.locator('#compareRecoveryOptions').click();await waitText(page,'#optionStatus',/search COMPLETE/);
  assert.match(await page.locator('#optionView').textContent(),/Option 1 · DEMO-RECOVERY-001 · VERIFIED_ADVISORY/);
  steps.push({stage:'OPTIONS_INDEPENDENT_VERIFICATION',status:'VERIFIED_ADVISORY'});
  await page.locator('#optionView').screenshot({path:join(output,'options-verified-desktop.png')});
  await page.setViewportSize({width:390,height:844});await page.locator('#optionView').screenshot({path:join(output,'options-verified-mobile.png')});await page.setViewportSize({width:1440,height:900});
  await page.locator('#analyzeConnectedJourney').click();await waitText(page,'#journeyStatus',/CURRENT/);
  journeyText=await page.locator('#journeyView').textContent();assert.match(journeyText,/FAMILY-CONTROL on DEMO-RECOVERY-001 · ADVISORY_CANDIDATE/);
  steps.push({stage:'JOURNEY_SIGNED_EVIDENCE',freshness:'CURRENT',candidate:'ADVISORY_CANDIDATE'});
  await page.locator('#journeyView').screenshot({path:join(output,'journey-current-desktop.png')});
  await page.locator('#verifyRecoveryEvidence').click();await waitText(page,'#evidenceSearchStatus',/^VERIFIED/);assert.match(await page.locator('#disruptionOutcome').textContent(),/VERIFIED ADVISORY/);assert.match(await page.locator('#caseTimeline').textContent(),/INDEPENDENT RECHECK/);
  steps.push({stage:'ACCEPTED_A_B_EVIDENCE',outcome:'VERIFIED_ADVISORY'});await page.locator('.control-center').first().screenshot({path:join(output,'case-verified-desktop.png')});
  await api('/api/devices/challenge',{deviceId:randomUUID(),gateId:'B',departureId:'DEMO-RECOVERY-001'});
  await waitText(page,'#evidenceSearchStatus',/^DEFERRED · REPOSITORY_REVISION_CHANGED/);
  await waitText(page,'#journeyStatus',/STALE/);assert.match(await page.locator('#journeyView').textContent(),/· STALE/);await waitText(page,'#optionStatus',/STALE/);assert.doesNotMatch(await page.locator('#optionView').textContent(),/VERIFIED_ADVISORY/);steps.push({stage:'JOURNEY_REVISION_INVALIDATED',freshness:'STALE'});
  assert.equal(await page.locator('#disruptionOutcome').textContent(),'DEFERRED');
  assert.match(await page.locator('#caseFacts').textContent(),/Snapshot freshnessSTALE/);
  steps.push({stage:'REVISION_INVALIDATION',outcome:'STALE_PRIOR_VERIFICATION_HIDDEN'});await page.locator('.control-center').first().screenshot({path:join(output,'case-stale-desktop.png')});
  await page.locator('#verifyRecoveryEvidence').click();await waitText(page,'#evidenceSearchStatus',/^VERIFIED/);assert.match(await page.locator('#disruptionOutcome').textContent(),/VERIFIED ADVISORY/);
  steps.push({stage:'FRESH_REVERIFICATION',outcome:'VERIFIED_ADVISORY'});
  await page.locator('#analyzeConnectedJourney').click();await waitText(page,'#journeyStatus',/CURRENT/);steps.push({stage:'JOURNEY_RECOMPUTED',freshness:'CURRENT'});
  await page.locator('#checkRecoveryEligibility').click();await waitText(page,'#recoveryEligibilityStatus',/PROVABLY_INACTIVE/);assert.match(await page.locator('#caseNextAction').textContent(),/ELIGIBLE FOR AUTHORIZATION CHECK/);assert.match(await page.locator('#caseTimeline').textContent(),/ACCEPTED REPOSITORY EVALUATION/);
  await page.locator('#prepareRecoveryPlan').click();assert.equal(await page.locator('#authorizeRecoveryPlan').isDisabled(),false);
  await page.locator('#authorizeRecoveryPlan').click();await waitText(page,'#recoveryAuthorizationStatus',/AUTHORIZED_CAPACITY_COMMITTED/);const authorizationId=await page.locator('#opsAuthorizationId').inputValue();assert.ok(authorizationId);
  await waitText(page,'#journeyStatus',/STALE/);steps.push({stage:'JOURNEY_COMMITMENT_INVALIDATED',freshness:'STALE'});
  const afterAuthorization=await api('/api/passenger-recovery/eligibility',{entitlements:[]});assert.equal(afterAuthorization.capacity.committed,2);assert.equal(afterAuthorization.capacity.available,1);steps.push({stage:'AUTHORIZATION',authorizationId,committed:2,available:1});
  await page.locator('#issueRecoveryPasses').click();await waitText(page,'#recoveryAuthorizationStatus',/signed pass\(es\) durably issued/);const recoveryPasses=JSON.parse(await page.locator('#opsPassOutput').inputValue());assert.equal(recoveryPasses.length,2);
  assert.deepEqual(recoveryPasses.map(x=>x.payload.passengerId).sort(),ids.slice().sort());steps.push({stage:'ISSUANCE',passCount:2});
  const terminal=await context.newPage();watch(terminal);await terminal.goto(base+'/recovery-original/A');await terminal.getByRole('button',{name:'Initialize this gate online'}).click();await terminal.getByRole('button',{name:'Enroll this gate device'}).click();await waitText(terminal,'#deviceStatus',/ACTIVE · signed history/);
  await page.locator('#loadRecoveryDevices').click();await page.waitForFunction(()=>document.querySelector('#opsDevice')?.options.length>1);await page.locator('#opsDevice').selectOption({index:1});await page.locator('#handoffRecoveryPasses').click();await waitText(page,'#recoveryHandoffStatus',/HANDOFF_COMMITTED_AWAITING_ACTIVATION/);steps.push({stage:'HANDOFF',count:2});
  await terminal.getByRole('button',{name:'Load signed handoffs'}).click();await terminal.waitForFunction(()=>document.querySelectorAll('.recovery-handoff-row').length===2);
  for(let n=1;n<=2;n++){await terminal.getByRole('button',{name:'Verify and activate'}).first().click();await terminal.waitForFunction(n=>[...document.querySelectorAll('.recovery-handoff-row button')].filter(x=>['Activated','Already activated'].includes(x.textContent)).length>=n,n,{timeout:15000});}
  let local=await readLocal(terminal);assert.equal(local.rights.length,2);assert.equal(local.history.filter(x=>x.record?.body?.type==='RECOVERY_ACTIVATION').length,2);steps.push({stage:'ACTIVATION',rights:2});
  await terminal.locator('.scanner-fallback summary').click();await context.setOffline(true);
  for(const pass of recoveryPasses){await terminal.locator('#gatePass').fill(JSON.stringify(pass));await terminal.getByRole('button',{name:'Verify pasted pass'}).click();await waitText(terminal,'#result',/RECOVERY_ADMITTED_LOCALLY/);}
  await terminal.locator('#gatePass').fill(JSON.stringify(recoveryPasses[0]));await terminal.getByRole('button',{name:'Verify pasted pass'}).click();await waitText(terminal,'#result',/Recovery boarding rejected:/);
  local=await readLocal(terminal);assert.equal(local.admissions.length,2);assert.equal(local.rights.filter(x=>x.status==='LOCALLY_ADMITTED_PENDING_RECONCILIATION').length,2);assert.equal(local.ordinaryEvents.length,0);steps.push({stage:'OFFLINE_BOARDING',admissions:2,duplicate:'REJECTED'});await terminal.screenshot({path:join(output,'gate-offline-admitted.png'),fullPage:true});
  await context.setOffline(false);await terminal.getByRole('button',{name:'Sync queued events'}).click();await waitText(terminal,'#syncState',/Signed history and checkpoint anchored/);
  await page.locator('#refreshRecoveryHandoff').click();await waitText(page,'#recoveryHandoffStatus',/RECONCILED/);await page.locator('#refreshRecoveryAssurance').click();await page.waitForFunction(()=>document.querySelector('#recoveryAssuranceResult')?.textContent.trim().startsWith('{'));const assurance=JSON.parse(await page.locator('#recoveryAssuranceResult').textContent());assert.equal(assurance.recovery.centrallyReconciledAdmissions,2);assert.equal(assurance.recovery.pendingEvidence,0);assert.equal(assurance.capacity.committedRecovery,2);assert.equal(assurance.capacity.availableRecovery,1);assert.equal(assurance.capacity.conserved,true);
  assert.match(await page.locator('#caseQueue').textContent(),/CENTRALLY RECONCILED/);const timeline=await page.locator('#caseTimeline').textContent();for(const marker of ['CONDITIONAL OBLIGATION','CAPACITY COMMITMENT','SIGNED PASS ISSUANCE','DEVICE HANDOFF','CENTRAL ASSURANCE'])assert.match(timeline,new RegExp(marker));assert.doesNotMatch(timeline,/INDEPENDENT RECHECK/);steps.push({stage:'CENTRAL_RECONCILIATION',admissions:2,pending:0,committed:2,available:1,priorAdvisory:'STALE_AFTER_COMMITMENT'});await page.locator('.control-center').first().screenshot({path:join(output,'case-reconciled-desktop.png')});
  await page.setViewportSize({width:390,height:844});await page.locator('.control-center').first().screenshot({path:join(output,'case-reconciled-mobile.png')});
  await page.locator('#opsGroupId').fill('FAMILY-ALTERED');assert.equal(await page.locator('#disruptionOperation').textContent(),'No authorization committed');assert.doesNotMatch(await page.locator('#caseTimeline').textContent(),/CAPACITY COMMITMENT/);
  await page.locator('#opsAssistance').fill('ASSISTED');await page.locator('#opsDeadline').fill('50');await page.locator('#pinRecoveryCase').click();await page.locator('#caseQueueSort').selectOption('ASSISTANCE');const queue=await page.locator('#caseQueue').textContent();assert.match(queue,/FAMILY-ALTERED.*FAMILY-CONTROL/s);steps.push({stage:'CHANGED_DECLARATION',outcome:'OLD_CASE_OPERATION_NOT_PROJECTED',queueCases:2});
  await page.locator('#opsGroupId').fill('FAMILY-CONTROL');assert.match(await page.locator('#caseNextAction').textContent(),/CASE ID CONFLICT/);await page.locator('#opsAssistance').fill('');await page.locator('#opsDeadline').fill('100');const changed=structuredClone(entitlements);changed[0].envelope.payload.passId='YS-ALTERED-UNSIGNED';await page.locator('#recoveryEntitlements').fill(JSON.stringify(changed));assert.match(await page.locator('#caseNextAction').textContent(),/CASE ID CONFLICT/);await page.locator('#pinRecoveryCase').click();assert.match(await page.locator('#caseQueue').textContent(),/FAMILY-CONTROL.*CENTRALLY RECONCILED/s);steps.push({stage:'CASE_ID_REUSE',outcome:'DECLARED_BINDING_CONFLICT_REJECTED'});
  assert.deepEqual(pageErrors,[]);assert.deepEqual(consoleErrors,[]);assert.deepEqual(networkFailures.filter(x=>!x.includes('ERR_INTERNET_DISCONNECTED')),[]);
  const result={status:'PASS',scope:'ONE_TWO_MEMBER_SYNTHETIC_FAMILY_ONE_LOCAL_REPOSITORY',caseId:'FAMILY-CONTROL',passengerIds:ids,steps,assurance:assurance.recovery,sourceHashes,browser:{desktop:{width:1440,height:900},mobile:{width:390,height:844},pageErrors,consoleErrors,expectedOfflineNetworkFailures:networkFailures.filter(x=>x.includes('ERR_INTERNET_DISCONNECTED'))}};
  await writeFile(join(output,'options-browser-acceptance.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify({status:result.status,stages:steps.map(x=>x.stage),evidence:join(output,'options-browser-acceptance.json')}));
} catch(error){const diagnostic={status:'FAIL',error:error.stack,steps,pageErrors,consoleErrors,networkFailures,serverOutput:serverOutput.replaceAll(operator,'[REDACTED]').replaceAll(gateToken,'[REDACTED]'),sourceHashes};await writeFile(join(output,'options-browser-failure.json'),JSON.stringify(diagnostic,null,2)+'\n');console.error(`Same-family browser run failed: ${error.message}; see ${join(output,'options-browser-failure.json')}`);process.exitCode=1;}
finally{await context?.close().catch(()=>{});await browser?.close().catch(()=>{});server?.kill('SIGTERM');await rm(temporary,{recursive:true,force:true});}
