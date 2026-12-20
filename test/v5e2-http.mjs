import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID, createPrivateKey, createPublicKey, createHash, sign } from 'node:crypto';
import { createSqliteLocalStore, SqliteLocalRepository } from '../v5/sqlite-repository.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { canonical } from '../shared.js';

const dir=await mkdtemp(join(tmpdir(),'ys-v5e2-http-'));
const port=await new Promise((resolve,reject)=>{const socket=createServer();socket.once('error',reject);socket.listen(0,'127.0.0.1',()=>{const value=socket.address().port;socket.close(()=>resolve(value));});});
const db=join(dir,'state.db'),token='gate-test-credential-01234567890123456789',operator='operator-test-credential-012345678901234';
createSqliteLocalStore(db,{versionedConfig:JSON.parse(await readFile('config/v5d-two-recovery.json','utf8'))});
const launchServer=()=>spawn(process.execPath,['server.js'],{env:{...process.env,PORT:String(port),YATRASEAL_REPOSITORY:'sqlite',YATRASEAL_SQLITE_FILE:db,YATRASEAL_PRIVATE_KEY_FILE:join(dir,'key.pem'),YATRASEAL_GATE_TOKEN:token,YATRASEAL_OPERATOR_TOKEN:operator},stdio:'ignore'});
let server=launchServer();
const base=`http://127.0.0.1:${port}`;
async function waitForAdmission(page,synced){for(let i=0;i<150;i++){const matches=await page.evaluate(async expected=>{const db=await new Promise(resolve=>{const r=indexedDB.open('yatraseal-prototype',4);r.onsuccess=()=>resolve(r.result)});const rows=await new Promise(resolve=>{const r=db.transaction('recoveryAdmissions').objectStore('recoveryAdmissions').getAll();r.onsuccess=()=>resolve(r.result)});db.close();return rows.length===1&&rows[0].synced===expected;},synced);if(matches)return;await new Promise(resolve=>setTimeout(resolve,100));}throw Error(`Timed out waiting for admission synced=${synced}`);}

try {
  let ready=false;
  for(let i=0;i<100;i++){try{ready=(await fetch(base+'/api/health')).ok;if(ready)break;}catch{}await new Promise(resolve=>setTimeout(resolve,50));}
  assert.equal(ready,true,'SQLite server did not start');
  const request=(path,body,credential)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...(credential?{'x-demo-gate-token':credential}:{})},body:JSON.stringify(body)});
  const body={deviceId:randomUUID(),handoffId:randomUUID()};
  assert.equal((await request('/api/v2/gate-context/challenge',body)).status,403);
  const unknown=await request('/api/v2/gate-context/challenge',body,token);
  assert.equal(unknown.status,409);assert.equal((await unknown.json()).errorCode,'V2_GATE_DELIVERY_UNAVAILABLE');
  assert.equal((await request('/api/passenger-recovery/handoffs',{},token)).status,403);
  const lookupPath=`/api/v2/recovery/operations/authorization/${randomUUID()}`;
  assert.equal((await fetch(base+lookupPath)).status,403);
  const missingOperation=await fetch(base+lookupPath,{headers:{'x-demo-operator-token':operator}});assert.equal(missingOperation.status,200);assert.equal((await missingOperation.json()).status,'NOT_FOUND');
  console.log('PASS SQLite HTTP route authorization and fail-closed unknown handoff');
  if(process.env.YATRASEAL_CHROME_CONTEXT==='1'){
    const {chromium}=await import(pathToFileURL(join(homedir(),'.local/yatraseal-browser-tools/node_modules/playwright/index.mjs')).href);
    const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});
    try{
      const context=await browser.newContext(),page=await context.newPage(),errors=[],networkErrors=[];
      page.on('pageerror',error=>errors.push(error.message));page.on('requestfailed',request=>networkErrors.push(`${request.url()}: ${request.failure()?.errorText}`));page.on('response',response=>{if(response.status()>=400)networkErrors.push(`${response.status()} ${response.url()}`);});page.on('dialog',dialog=>dialog.accept(dialog.message().includes('gate access') ? token : operator));
      await page.goto(base+'/recovery-original/A');
      await page.locator('#initialize').click();
      await page.locator('#enrollDevice').click();
      await page.waitForFunction(()=>document.querySelector('#deviceStatus')?.textContent.includes('ACTIVE'),null,{timeout:10000});
      await page.reload();
      await page.waitForFunction(()=>document.querySelector('#deviceStatus')?.textContent.includes('ACTIVE'),null,{timeout:10000});
      const stored=await page.evaluate(async()=>{const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('yatraseal-prototype',4);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});const value=await new Promise((resolve,reject)=>{const r=db.transaction('settings').objectStore('settings').get('device:workspace:DEMO-RECOVERY-001:A:v1');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});db.close();return {storeId:value?.storeId,revision:value?.configurationIdentity?.revision};});
      assert.equal(typeof stored.storeId,'string');assert.equal(stored.revision,1);assert.deepEqual(errors,[]);
      console.log('PASS production gate UI enrollment and persisted SQLite context after reload');
      const repo=new SqliteLocalRepository(db),now=Date.now(),at=new Date(now).toISOString(),issuer=createPrivateKey(await readFile(join(dir,'key.pem'))),pub=createPublicKey(issuer).export({type:'spki',format:'pem'});
      try {
        const originalKeys=await createGateKeys(),challenge=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-WINTER-001'},now),original=await repo.enrollDevice(challenge.challengeId,originalKeys.publicKey,await proveEnrollment(challenge,originalKeys.privateKey),now+1);
        const close=await signHistoryEvent(original,originalKeys.privateKey,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});assert.equal((await repo.applySignedBatch([close],pub)).results[0].verification,'VALID_EVENT');
        const cp={gateId:'A',departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned:12,revision:1,closed:true,physical:0,verified:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:[],at};
        const anchor=await signHistoryEvent(original,originalKeys.privateKey,2,close.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});assert.equal((await repo.applySignedBatch([anchor],pub)).results[0].verification,'VALID_EVENT');assert.equal((await repo.putCheckpoint({...cp,deviceId:original.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:2,historyDigest:anchor.digest})).status,'CHECKPOINT_STORED');
        const passengerId='PAX-V5E2-UI',payload={version:1,keyId:'demo-1',passId:'YS-V5E2-UI-001',departureId:'DEMO-WINTER-001',allocationVersion:1,allowedGates:['A'],expiresAt:now+86400000,recoveryPassengerId:passengerId},entitlements=[{passengerId,envelope:{payload,signature:sign(null,Buffer.from(canonical(payload)),issuer).toString('base64')}}];
        // The original gate's signed closure and checkpoint above are fixture
        // setup. Eligibility and all recovery mutations below use the UI/API.
        let workbench=await context.newPage(),intentionalAbortCount=0;const intentionallyAborted=new Set();const monitorWorkbench=p=>{p.on('pageerror',error=>errors.push(error.message));p.on('requestfailed',request=>{if(intentionallyAborted.has(new URL(request.url()).pathname)){intentionalAbortCount++;return;}networkErrors.push(`${request.url()}: ${request.failure()?.errorText}`);});p.on('response',response=>{if(response.status()>=400)networkErrors.push(`${response.status()} ${response.url()}`);});p.on('dialog',dialog=>dialog.accept());};monitorWorkbench(workbench);
        await workbench.goto(base+'/passenger-recovery');await workbench.locator('#operatorCredential').fill(operator);await workbench.locator('#operatorAccessForm button[type=submit]').click();
        await workbench.waitForFunction(()=>document.querySelector('#operatorAccessStatus')?.textContent.includes('Authenticated'));
        assert.match(await workbench.locator('#recoveryCapability').textContent(),/V2 OFFLINE BOARDING BLOCKED WITHOUT TRUSTED TIME/);
        await workbench.locator('#recoveryEntitlements').fill(JSON.stringify(entitlements));
        for(const [id,value] of Object.entries({opsOrigin:'KEDARNATH',opsReadyAt:'100',opsDepartureAt:'500',opsDeadline:'700',opsMaxWait:'1000',opsTravel:'30'}))await workbench.locator('#'+id).fill(value);
        await workbench.locator('#checkRecoveryEligibility').click();await workbench.waitForFunction(()=>!document.querySelector('#prepareRecoveryPlan').disabled,null,{timeout:10000});
        await workbench.locator('#prepareRecoveryPlan').click();await workbench.waitForFunction(()=>!document.querySelector('#authorizeRecoveryPlan').disabled,null,{timeout:10000});
        await workbench.evaluate(()=>{window.__journalSetItem=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key.startsWith('yatraseal:v2:pending:'))throw Error('injected storage failure');return window.__journalSetItem.call(this,key,value);};});
        await workbench.locator('#authorizeRecoveryPlan').click();await workbench.waitForFunction(()=>document.querySelector('#recoveryAuthorizationStatus')?.textContent.includes('OPERATION_JOURNAL_UNAVAILABLE'));assert.equal(Object.keys((await repo.read()).passengerRecoveryAuthorizations).length,0);
        await workbench.evaluate(()=>{Storage.prototype.setItem=window.__journalSetItem;delete window.__journalSetItem;});
        async function loseAcknowledgement(kind,path,button){
          intentionallyAborted.add(path);let resolveResult,rejectResult;const result=new Promise((resolve,reject)=>{resolveResult=resolve;rejectResult=reject;});
          await workbench.route('**'+path,async route=>{try{const sent=route.request().postDataJSON(),response=await route.fetch(),body=await response.json();assert.equal(response.status(),200,JSON.stringify(body));await route.abort('failed');resolveResult({sent,body});}catch(error){rejectResult(error);}});
          await workbench.locator(button).click();const captured=await result;await workbench.unroute('**'+path);
          await workbench.waitForFunction(k=>sessionStorage.getItem('yatraseal:v2:pending:'+k)!==null,kind);
          const storedJournal=await workbench.evaluate(()=>JSON.stringify(sessionStorage));assert.equal(storedJournal.includes('PAX-V5E2-UI'),false);assert.equal(storedJournal.includes(operator),false);
          if(kind==='handoff'){
            await workbench.locator('details').filter({has:workbench.locator('#exportOperationCode')}).locator('summary').click();await workbench.locator('#exportOperationCode').click();const recoveryCode=await workbench.locator('#operatorRecoveryCode').inputValue();assert.ok(recoveryCode.includes(captured.sent.operationId));assert.equal(recoveryCode.includes('PAX-V5E2-UI'),false);assert.equal(recoveryCode.includes(operator),false);
            await workbench.close();workbench=await context.newPage();monitorWorkbench(workbench);await workbench.goto(base+'/passenger-recovery');await workbench.locator('#operatorCredential').fill(operator);await workbench.locator('#operatorAccessForm button[type=submit]').click();await workbench.waitForFunction(()=>document.querySelector('#operatorAccessStatus')?.textContent.includes('Authenticated'));
            await workbench.locator('details').filter({has:workbench.locator('#exportOperationCode')}).locator('summary').click();await workbench.locator('#operatorRecoveryCode').fill('{"invalid":true}');await workbench.locator('#importOperationCode').click();await workbench.waitForFunction(()=>document.querySelector('#operatorPendingStatus')?.textContent.includes('INVALID_RECOVERY_CODE'));
            await workbench.locator('#operatorRecoveryCode').fill(recoveryCode);await workbench.locator('#importOperationCode').click();await workbench.waitForFunction(k=>document.querySelector('#operatorPendingStatus')?.textContent.includes(k)&&document.querySelector('#operatorPendingStatus')?.textContent.includes('COMMITTED'),kind,{timeout:10000});assert.equal(await workbench.evaluate(k=>sessionStorage.getItem('yatraseal:v2:pending:'+k),kind),null);return captured;
          }
          if(kind==='authorization'){await workbench.locator('#operatorLogout').click();assert.notEqual(await workbench.evaluate(k=>sessionStorage.getItem('yatraseal:v2:pending:'+k),kind),null);}
          await workbench.reload();await workbench.locator('#operatorCredential').fill(operator);await workbench.locator('#operatorAccessForm button[type=submit]').click();
          await workbench.waitForFunction(k=>document.querySelector('#operatorPendingStatus')?.textContent.includes(k)&&document.querySelector('#operatorPendingStatus')?.textContent.includes('COMMITTED'),kind,{timeout:10000});
          assert.equal(await workbench.evaluate(k=>sessionStorage.getItem('yatraseal:v2:pending:'+k),kind),null);return captured;
        }
        const authLost=await loseAcknowledgement('authorization','/api/passenger-recovery/authorizations','#authorizeRecoveryPlan'),auth=authLost.body,authRequest=authLost.sent;
        const {operationId:authOperationId,...authContent}=authRequest,lookup=`${base}/api/v2/recovery/operations/authorization/${authOperationId}`,proof=createHash('sha256').update(JSON.stringify(authContent)).digest('hex');
        const deniedProof=await fetch(lookup,{headers:{'x-demo-operator-token':operator,'x-yatraseal-operation-proof':'0'.repeat(64)}});assert.equal((await deniedProof.json()).status,'NOT_FOUND');
        const acceptedProof=await fetch(lookup,{headers:{'x-demo-operator-token':operator,'x-yatraseal-operation-proof':proof}});assert.equal((await acceptedProof.json()).status,'COMMITTED');
        const passPath='/api/passenger-recovery/passes';intentionallyAborted.add(passPath);let preSendOperation;
        await workbench.route('**'+passPath,async route=>{preSendOperation=route.request().postDataJSON().operationId;await route.abort('failed');});await workbench.locator('#issueRecoveryPasses').click();await workbench.waitForFunction(()=>document.querySelector('#recoveryAuthorizationStatus')?.textContent.includes('not confirmed'));await workbench.unroute('**'+passPath);
        await workbench.locator('#opsAuthorizationId').fill(randomUUID());await workbench.locator('#issueRecoveryPasses').click();await workbench.waitForFunction(()=>document.querySelector('#recoveryAuthorizationStatus')?.textContent.includes('PENDING_OPERATION_CONTENT_CHANGED'));await workbench.locator('#opsAuthorizationId').fill(auth.authorizationId);
        const issueLost=await loseAcknowledgement('issuance','/api/passenger-recovery/passes','#issueRecoveryPasses'),issued=issueLost.body,issueRequest=issueLost.sent;
        assert.equal(issueRequest.operationId,preSendOperation);
        assert.deepEqual(JSON.parse(await workbench.locator('#opsPassOutput').inputValue()),issued.passes);
        const deviceResponse=await fetch(base+'/api/devices',{headers:{'x-demo-operator-token':operator}});assert.equal(deviceResponse.status,200);const gate=(await deviceResponse.json()).devices.find(d=>d.departureId==='DEMO-RECOVERY-001'&&d.gateId==='A');
        await workbench.locator('#loadRecoveryDevices').click();await workbench.waitForFunction(id=>[...document.querySelector('#opsDevice').options].some(x=>x.value===id),gate.deviceId);await workbench.locator('#opsDevice').selectOption(gate.deviceId);
        const handoffLost=await loseAcknowledgement('handoff','/api/passenger-recovery/handoffs','#handoffRecoveryPasses'),handoff=handoffLost.body,handoffRequest=handoffLost.sent;assert.equal(intentionalAbortCount,4);
        const opPost=(path,body)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json','x-demo-operator-token':operator},body:JSON.stringify(body)});
        assert.equal((await opPost('/api/passenger-recovery/authorizations',{...authRequest,expectedCapacityRevision:'0'.repeat(64)})).status,409);
        assert.equal((await opPost('/api/passenger-recovery/passes',{...issueRequest,authorizationId:randomUUID()})).status,409);
        assert.equal((await opPost('/api/passenger-recovery/handoffs',{...handoffRequest,deviceId:randomUUID()})).status,409);
        server.kill('SIGTERM');await new Promise(resolve=>server.once('close',resolve));server=launchServer();let restarted=false;for(let i=0;i<100;i++){try{restarted=(await fetch(base+'/api/health')).ok;if(restarted)break;}catch{}await new Promise(resolve=>setTimeout(resolve,50));}assert.equal(restarted,true,'SQLite server restart failed');
        const retryAuth=await opPost('/api/passenger-recovery/authorizations',authRequest);assert.equal(retryAuth.status,200);assert.equal((await retryAuth.json()).authorizationId,auth.authorizationId);
        const retryIssue=await opPost('/api/passenger-recovery/passes',issueRequest);assert.equal(retryIssue.status,200);assert.deepEqual((await retryIssue.json()).passes,issued.passes);
        const retryHandoff=await opPost('/api/passenger-recovery/handoffs',handoffRequest);assert.equal(retryHandoff.status,200);assert.deepEqual((await retryHandoff.json()).handoffs,handoff.handoffs);
        console.log('PASS workbench authorization, V2 issuance and handoff via SQLite HTTP routes, lost-tab recovery, conflicts and retries after server restart',JSON.stringify({authorization:200,issuance:200,handoff:200,lostAcknowledgements:3,preSendFailure:1,lostTabRecovery:true}));await workbench.close();
        await page.locator('#loadRecoveryHandoffs').click();await page.getByRole('button',{name:'Verify and retain context'}).click();
        await page.waitForFunction(()=>document.querySelector('#recoveryHandoffState')?.textContent.includes('trusted offline time is unavailable'),null,{timeout:10000});
        const retained=await page.evaluate(async()=>{const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('yatraseal-v2-gate-context',1);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});const rows=await new Promise(resolve=>{const r=db.transaction('contexts').objectStore('contexts').getAll();r.onsuccess=()=>resolve(r.result)});db.close();return rows;});assert.equal(retained.length,1);assert.equal(retained[0].grant.payload.handoffId,handoff.handoffs[0].payload.handoffId);
        await page.locator('.scanner-fallback summary').click();await page.locator('#gatePass').fill(JSON.stringify(issued.passes[0]));await context.setOffline(true);await page.locator('#scan').click();await page.waitForFunction(()=>document.querySelector('#result')?.textContent.includes('V2_TRUSTED_TIME_UNAVAILABLE'),null,{timeout:10000});
        await page.evaluate(()=>{Date.now=()=>1});await page.locator('#scan').click();await page.waitForFunction(()=>document.querySelector('#result')?.textContent.includes('V2_TRUSTED_TIME_UNAVAILABLE'),null,{timeout:10000});
        await page.evaluate(()=>{Date.now=()=>Number.MAX_SAFE_INTEGER});await page.locator('#scan').click();await page.waitForFunction(()=>document.querySelector('#result')?.textContent.includes('V2_TRUSTED_TIME_UNAVAILABLE'),null,{timeout:10000});
        await page.reload();await page.locator('.scanner-fallback summary').click();await page.locator('#gatePass').fill(JSON.stringify(issued.passes[0]));await page.locator('#scan').click();await page.waitForFunction(()=>document.querySelector('#result')?.textContent.includes('V2_TRUSTED_TIME_UNAVAILABLE'),null,{timeout:10000});await context.setOffline(false);
        const counts=await page.evaluate(async()=>{const db=await new Promise(resolve=>{const r=indexedDB.open('yatraseal-prototype',4);r.onsuccess=()=>resolve(r.result)});const get=name=>new Promise(resolve=>{const r=db.transaction(name).objectStore(name).getAll();r.onsuccess=()=>resolve(r.result)});const rights=await get('recoveryRights'),admissions=await get('recoveryAdmissions'),history=await get('history');db.close();return {rights:rights.length,admissions:admissions.length,v2Events:history.filter(x=>x.record.body.domain==='YATRASEAL:V2_RECOVERY_HISTORY:V1').length};});assert.deepEqual(counts,{rights:0,admissions:0,v2Events:0});
        const assurance=await repo.getV2RecoveryAssurance(auth.authorizationId);assert.equal(assurance.unresolvedTimeEvidence,true);assert.equal(assurance.unresolvedOfflineEvidence,true);assert.equal(assurance.capacity.committed,1);assert.equal(assurance.capacity.available,2);assert.equal(assurance.capacity.conserved,true);const ledger=await repo.read();assert.equal(Object.keys(ledger.passengerRecoveryAuthorizations).length,1);assert.equal(Object.keys(ledger.recoveryPasses).length,1);assert.equal(Object.keys(ledger.recoveryHandoffs).length,1);assert.equal(Object.keys(ledger.v2RecoveryAdmissions||{}).length,0);assert.deepEqual(errors,[]);assert.deepEqual(networkErrors,[]);
        console.log('PASS V2 gate fails closed without trusted time across offline rollback and reload',JSON.stringify({committed:1,available:2,rights:0,localAdmissions:0,centralAdmissions:0,unresolvedTime:true}));
        console.log('NOT RUN full V2 admission and synchronization: trusted offline time unavailable');
      } finally {repo.close();}

      await context.close();
    }finally{await browser.close();}
  }

} finally {
  server.kill('SIGTERM');await new Promise(resolve=>server.once('close',resolve));
  await rm(dir,{recursive:true,force:true});
}
