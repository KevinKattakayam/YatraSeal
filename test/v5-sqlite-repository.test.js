import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, verify, createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { canonical } from '../shared.js';
import { CONFIG } from '../config.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { planPassengerRecovery } from '../passenger-recovery.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { recoveryCapacityRevision, validateRecoveryAuthorizationLedger } from '../passenger-recovery/authorization.js';
import { createSqliteLocalStore, SqliteLocalRepository, emptyLocalState } from '../v5/sqlite-repository.js';
import { validateVersionedDepartureConfig } from '../v5/versioned-config.js';
import { planRecoveryOptions } from '../v5/recovery-options.js';

const NOW=Date.parse('2026-12-19T12:00:00Z'),AT=new Date(NOW).toISOString();
test('capacity revision isolates configured recovery pools and preserves the default',async t=>{
  const {repo,config}=await fixture(t),state=await repo.read(),first='DEMO-RECOVERY-001',second='DEMO-RECOVERY-002';
  const a=recoveryCapacityRevision(state,config,first),b=recoveryCapacityRevision(state,config,second);
  assert.equal(recoveryCapacityRevision(state,config),a);
  assert.notEqual(a,b);
  const changed=structuredClone(state);
  changed.passengerRecoveryAuthorizations??={};
  changed.passengerRecoveryAuthorizations['synthetic']={recoveryDepartureId:second,status:'AUTHORIZED_CAPACITY_COMMITTED',capacity:{seats:1}};
  assert.equal(recoveryCapacityRevision(changed,config,first),a);
  assert.notEqual(recoveryCapacityRevision(changed,config,second),b);
  assert.equal(recoveryPoolAvailability(changed,config,first).available,3);
  assert.equal(recoveryPoolAvailability(changed,config,second).available,2);
  assert.throws(()=>recoveryCapacityRevision(state,config,'MISSING-DEPARTURE'),/UNKNOWN_DEPARTURE/);
});
test('bound ledger validates each commitment against its own retained configuration revision',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const firstInput=await bundle(f.repo,[envelope(issuer,'PAX-HISTORY-FIRST')],pub),first=await f.repo.authorizeOnlinePassengerRecovery(firstInput,pub,AT);assert.equal(first.accepted,true);
  const next=structuredClone(f.config);next.revision=2;next.departures[2].timetable.departAt=76;next.departures[2].timetable.arrivalMin=101;next.departures[2].timetable.arrivalMax=101;await f.repo.updateVersionedConfiguration(next,1);
  const secondInput=await bundle(f.repo,[envelope(issuer,'PAX-HISTORY-SECOND')],pub),second=await f.repo.authorizeOnlinePassengerRecovery(secondInput,pub,AT);assert.equal(second.accepted,true);assert.equal(first.configurationIdentity.revision,1);assert.equal(second.configurationIdentity.revision,2);
  const state=await f.repo.read();assert.equal(validateRecoveryAuthorizationLedger(state,next),true);for(const revision of [1,2]){const missing=structuredClone(state);delete missing.configurationHistory[revision];assert.equal(validateRecoveryAuthorizationLedger(missing,next),false);const altered=structuredClone(state);altered.configurationHistory[revision].departures[2].timetable.departAt++;assert.equal(validateRecoveryAuthorizationLedger(altered,next),false);}
  // Synthetic ledger-only fixture: the operational second-pool transaction is still disabled.
  const synthetic=structuredClone(state),identity=(await import('../v5/configuration-identity.js')).configurationIdentity(next,'DEMO-RECOVERY-002'),row=synthetic.passengerRecoveryAuthorizations[second.authorizationId],receipt=synthetic.passengerRecoveryOperations[row.operationId];
  for(const record of [row,receipt.result]){record.recoveryDepartureId=identity.departureId;record.configurationIdentity=identity;record.capacity.departureId=identity.departureId;record.capacity.configurationIdentity=identity;for(const passenger of record.passengers){passenger.recoveryDepartureId=identity.departureId;passenger.configurationIdentity=identity;}}receipt.configurationIdentity=identity;
  assert.equal(validateRecoveryAuthorizationLedger(synthetic,next),true);assert.equal(recoveryPoolAvailability(synthetic,next,'DEMO-RECOVERY-001').available,2);assert.equal(recoveryPoolAvailability(synthetic,next,'DEMO-RECOVERY-002').available,2);
  const badScope=structuredClone(synthetic);badScope.passengerRecoveryAuthorizations[second.authorizationId].configurationIdentity.departureId='DEMO-RECOVERY-001';assert.equal(validateRecoveryAuthorizationLedger(badScope,next),false);
  const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());const retry=await reopened.authorizeOnlinePassengerRecovery(firstInput,pub,AT);assert.equal(retry.retry,true);assert.deepEqual(retry.configurationIdentity,first.configurationIdentity);assert.equal(retry.authorizationId,first.authorizationId);
  const old=await reopened.getBoundPassengerRecoveryAuthorization(first.authorizationId);assert.equal(old.accepted,true);assert.equal(old.configurationIdentity.revision,1);
});
const worker='test/support/v5d-worker.mjs';
async function fixture(t){const dir=await mkdtemp(join(tmpdir(),'ys-v5d-'));t.after(()=>rm(dir,{recursive:true,force:true}));const path=join(dir,'state.db'),config=JSON.parse(await readFile('config/v5d-two-recovery.json','utf8'));createSqliteLocalStore(path,{versionedConfig:config});const repo=new SqliteLocalRepository(path);t.after(()=>repo.close());return {dir,path,repo,config};}
function envelope(issuer,passengerId){const payload={version:1,keyId:'demo-1',passId:`YS-${randomUUID().replaceAll('-','').slice(0,20).toUpperCase()}`,departureId:'DEMO-WINTER-001',allocationVersion:1,allowedGates:['A'],expiresAt:NOW+86400000,recoveryPassengerId:passengerId};return {passengerId,envelope:{payload,signature:sign(null,Buffer.from(canonical(payload)),issuer.privateKey).toString('base64')}};}
async function closeA(repo,pub){const keys=await createGateKeys(),challenge=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-WINTER-001'},NOW),device=await repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1),closure=await signHistoryEvent(device,keys.privateKey,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});assert.equal((await repo.applySignedBatch([closure],pub)).results[0].verification,'VALID_EVENT');const cp={gateId:'A',departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned:12,revision:1,closed:true,physical:0,verified:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:[],at:AT};const anchor=await signHistoryEvent(device,keys.privateKey,2,closure.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});assert.equal((await repo.applySignedBatch([anchor],pub)).results[0].verification,'VALID_EVENT');assert.equal((await repo.putCheckpoint({...cp,deviceId:device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:2,historyDigest:anchor.digest})).status,'CHECKPOINT_STORED');}
async function bundle(repo,entitlements,pub,target='DEMO-RECOVERY-001'){const evaluation=await repo.evaluatePassengerRecoveryEligibility({entitlements,recoveryDepartureId:target},pub,NOW);assert.equal(evaluation.entitlements.every(x=>x.status==='PROVABLY_INACTIVE'),true);const ids=entitlements.map(x=>x.passengerId),network={departures:[{id:target,locationId:'KEDARNATH',departureAt:500,deadline:700,status:'CONFIRMED',capacity:evaluation.capacity.available,confirmed:evaluation.capacity.available,reserved:0,used:0,assistance:[],walkMinutes:0,travelMinutes:30,risk:1}]},requests=[{id:'REQ-SYN-001',passengerIds:ids,origin:'KEDARNATH',originalDepartureId:'DEMO-WINTER-001',readyAt:100,maxWait:1000,maxWalk:0,maxTransferWait:1000,reason:'CANCELLED',groupPolicy:'KEEP_TOGETHER',requiredAssistance:[]}],plan=planPassengerRecovery(network,requests);return {...(target==='DEMO-RECOVERY-001'?{}:{recoveryDepartureId:target,expectedConfigurationIdentity:(await import('../v5/configuration-identity.js')).configurationIdentity(repo.capacityConfig,target)}),operationId:randomUUID(),expectedCapacityRevision:evaluation.capacity.revision,proposal:{network,requests,plan,evidenceRevisions:Object.fromEntries(evaluation.entitlements.map(x=>[x.passengerId,x.evidenceRevision]))},entitlements};}
function spawnCaptured(args, file) {
  const stdout = openSync(`${file}.stdout`, 'w', 0o600);
  const stderr = openSync(`${file}.stderr`, 'w', 0o600);
  const p = spawn(process.execPath, args, {cwd:process.cwd(), env:{...process.env,NODE_NO_WARNINGS:'1'}, stdio:['ignore',stdout,stderr]});
  closeSync(stdout);
  closeSync(stderr);
  let spawnError;
  p.once('error', error => { spawnError = error.message; });
  const done = new Promise(resolve => p.once('close', (code, signal) => {
    clearTimeout(timeout);
    resolve({code,signal,out:readFileSync(`${file}.stdout`,'utf8'),err:readFileSync(`${file}.stderr`,'utf8'),spawnError});
  }));
  const timeout = setTimeout(() => p.kill(), 15000);
  return {p,done};
}
function child(mode,path,file) {
  const {p,done} = spawnCaptured([worker,mode,path,file], `${file}.${mode}`);
  const usesBarrier = ['authorize','authorize-online-staged','issue','handoff','config','online-admission'].includes(mode);
  const ready = usesBarrier ? new Promise((resolve,reject)=>{
    const poll = setInterval(()=>{
      if(existsSync(`${file}.ready`)){clearInterval(poll);resolve();}
    },5);
    done.then(result=>{clearInterval(poll);reject(Error(JSON.stringify(result)));});
  }) : Promise.resolve();
  return {p,done,ready,start(){
    writeFileSync(`${file}.release`,'GO');
    renameSync(`${file}.release`,`${file}.start`);
  }};
}

test('versioned config validates ownership, duplicate IDs and temporal graph',async()=>{const config=JSON.parse(await readFile('config/v5d-two-recovery.json','utf8'));assert.equal(validateVersionedDepartureConfig(config).departures.filter(x=>x.recoveryPool>0).length,2);const bad=structuredClone(config);bad.departures[2].gates[0].allocation=11;assert.throws(()=>validateVersionedDepartureConfig(bad));const duplicate=structuredClone(config);duplicate.departures[2].id='DEMO-RECOVERY-001';assert.throws(()=>validateVersionedDepartureConfig(duplicate));const time=structuredClone(config);time.departures[2].timetable.arrivalMax=70;assert.throws(()=>validateVersionedDepartureConfig(time));});

test('configuration revision cannot move ownership rights through a timetable update',async t=>{const f=await fixture(t),next=structuredClone(f.config);next.revision=2;next.departures[2].gates[0].allocation=9;next.departures[2].recoveryPool=4;await assert.rejects(f.repo.updateVersionedConfiguration(next,1),/CONFIGURATION_OWNERSHIP_CHANGE_REQUIRES_MIGRATION/);assert.equal((await f.repo.read(),f.repo.capacityConfig.revision),1);});

test('two configured departures yield read-only independently checked options on current signed evidence',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const entitlements=[envelope(issuer,'PAX-V5D-OPTION-A'),envelope(issuer,'PAX-V5D-OPTION-B')],before=canonical(await f.repo.read());
  const scenario={source:'SYNTHETIC_SCENARIO',originalDepartureId:'DEMO-WINTER-001',departures:f.config.departures.map(d=>({id:d.id,origin:d.origin,destination:d.destination,departAt:d.timetable.departAt,arrivalMin:d.timetable.arrivalMin,arrivalMax:d.timetable.arrivalMax,status:'CONFIRMED',assistance:d.assistance})),connections:f.config.connections,groups:[{id:'FAMILY-V5D',passengerIds:entitlements.map(x=>x.passengerId),policy:'KEEP_TOGETHER',requiredAssistance:[],readyAt:0,deadline:110}]};
  const result=await planRecoveryOptions({repository:f.repo,scenario,entitlements,issuerPublicKey:pub,evaluatedAt:NOW,acquisition:{deadlineAt:NOW+60000,gates:{A:{cost:2,delayMs:1000}}}});
  assert.equal(result.status,'COMPLETE',JSON.stringify(result));assert.deepEqual(result.ranked.map(x=>x.departureId),['DEMO-RECOVERY-001','DEMO-RECOVERY-002']);assert.deepEqual(result.ranked.map(x=>x.status),['VERIFIED_ADVISORY','VERIFIED_ADVISORY']);assert.equal(result.ranked.every(x=>x.verificationStatus==='VERIFIED_FEASIBLE'),true);assert.equal(canonical(await f.repo.read()),before);
});

test('two OS processes contend for the final V3 recovery seat and exact retry survives restart',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const passengers=Array.from({length:4},(_,i)=>envelope(issuer,`PAX-V5D-${i+1}`));
  const first=await bundle(f.repo,passengers.slice(0,2),pub);const committed=await f.repo.authorizePassengerRecovery(first,pub,AT);assert.equal(committed.status,'AUTHORIZED_CAPACITY_COMMITTED');
  const pool=recoveryPoolAvailability(await f.repo.read(),f.repo.capacityConfig,'DEMO-RECOVERY-001');assert.equal(pool.available,1);assert.equal(pool.committed,2);
  const inputs=await Promise.all(passengers.slice(2).map(x=>bundle(f.repo,[x],pub)));
  const payloadFiles=await Promise.all(inputs.map(async(input,i)=>{const file=join(f.dir,`request-${i}.json`);await writeFile(file,JSON.stringify({input,publicKey:pub,at:AT}));return file;}));
  const workers=payloadFiles.map(file=>child('authorize',f.path,file));await Promise.all(workers.map(x=>x.ready));for(const w of workers)w.start();
  const outputs=await Promise.all(workers.map(x=>x.done));assert.equal(outputs.every(x=>x.code===0),true,JSON.stringify(outputs));
  const decisions=outputs.map(x=>JSON.parse(x.out.trim().split('\n').at(-1)).result);assert.equal(decisions.filter(x=>x.accepted).length,1);assert.equal(decisions.filter(x=>!x.accepted).length,1);
  const final=recoveryPoolAvailability(await f.repo.read(),f.repo.capacityConfig,'DEMO-RECOVERY-001');assert.equal(final.available,0);assert.equal(final.committed,3);assert.equal(recoveryPoolAvailability(await f.repo.read(),f.repo.capacityConfig,'DEMO-RECOVERY-002').available,3);
  const win=decisions.findIndex(x=>x.accepted),reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());const retry=await reopened.authorizePassengerRecovery(inputs[win],pub,AT);assert.equal(retry.authorizationId,decisions[win].authorizationId);assert.equal(recoveryPoolAvailability(await reopened.read(),reopened.capacityConfig,'DEMO-RECOVERY-001').committed,3);
  const snapshot=await f.repo.getRecoveryCaseSnapshot({departureId:'DEMO-WINTER-001',recoveryDepartureId:'DEMO-RECOVERY-002',entitlements:[passengers[0]]});const file=join(f.dir,'snapshot.json');await writeFile(file,JSON.stringify({snapshot}));const reader=child('validate',f.path,file),validated=await reader.done;assert.equal(validated.code,0);assert.equal(JSON.parse(validated.out.trim().split('\n').at(-1)).result.status,'CURRENT');
  const writer=child('challenge',f.path,file),written=await writer.done;assert.equal(written.code,0,written.err);const changed=await f.repo.validateRecoveryCaseSnapshot(snapshot);assert.equal(changed.status,'STALE');assert.ok(changed.changedSources.includes('challenges'));
  const next=structuredClone(f.config);next.revision=2;next.departures[2].timetable.departAt=76;next.departures[2].timetable.arrivalMin=101;next.departures[2].timetable.arrivalMax=101;assert.equal((await f.repo.updateVersionedConfiguration(next,1)).status,'CONFIGURATION_UPDATED');assert.equal((await reopened.validateRecoveryCaseSnapshot(snapshot)).status,'STALE');
  const oldIdentity=decisions[win].configurationIdentity;assert.equal(oldIdentity.revision,1);const replay=await reopened.authorizePassengerRecovery(inputs[win],pub,AT);assert.equal(replay.retry,true);assert.deepEqual(replay.configurationIdentity,oldIdentity);assert.deepEqual((await reopened.getBoundPassengerRecoveryAuthorization(replay.authorizationId)).configurationIdentity,oldIdentity);
  const conflicting=structuredClone(inputs[win]);conflicting.expectedCapacityRevision='0'.repeat(64);assert.equal((await reopened.authorizePassengerRecovery(conflicting,pub,AT)).errorCode,'OPERATION_ID_CONFLICT');
});

test('missing or altered historical configuration fails closed after restart',async t=>{const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);const input=await bundle(f.repo,[envelope(issuer,'PAX-V5D-HISTORY')],pub),result=await f.repo.authorizePassengerRecovery(input,pub,AT);assert.equal(result.accepted,true);const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());assert.equal((await reopened.getBoundPassengerRecoveryAuthorization(result.authorizationId)).configurationIdentity.digest,result.configurationIdentity.digest);
  await f.repo.mutate(state=>{delete state.configurationHistory[1]});await assert.rejects(reopened.getBoundPassengerRecoveryAuthorization(result.authorizationId),/HISTORICAL_CONFIGURATION_MISSING/);await assert.rejects(reopened.authorizePassengerRecovery(input,pub,AT),/HISTORICAL_CONFIGURATION_MISSING/);
  await f.repo.mutate(state=>{state.configurationHistory[1]=structuredClone(f.config);state.configurationHistory[1].departures[1].timetable.departAt=61});await assert.rejects(reopened.getBoundPassengerRecoveryAuthorization(result.authorizationId),/HISTORICAL_CONFIGURATION_DIGEST_MISMATCH/);
});

test('failed SQLite persistence rolls back identity, receipt and commitment together',async t=>{const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);const input=await bundle(f.repo,[envelope(issuer,'PAX-V5D-ROLLBACK')],pub),before=canonical(await f.repo.read()),persist=f.repo.persistState;f.repo.persistState=async()=>{throw Error('INJECTED_PRECOMMIT_FAILURE')};await assert.rejects(f.repo.authorizePassengerRecovery(input,pub,AT),/INJECTED_PRECOMMIT_FAILURE/);f.repo.persistState=persist;const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());assert.equal(canonical(await reopened.read()),before);assert.equal(Object.keys((await reopened.read()).passengerRecoveryAuthorizations).length,0);});

test('legacy commitment without identity cannot become a bound SQLite authorization',async t=>{const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);const input=await bundle(f.repo,[envelope(issuer,'PAX-V5D-LEGACY')],pub),result=await f.repo.authorizePassengerRecovery(input,pub,AT);assert.equal(result.accepted,true);await f.repo.mutate(state=>{const row=state.passengerRecoveryAuthorizations[result.authorizationId],receipt=state.passengerRecoveryOperations[input.operationId];delete row.configurationIdentity;delete row.capacity.configurationIdentity;for(const person of row.passengers)delete person.configurationIdentity;delete receipt.configurationIdentity;delete receipt.result.configurationIdentity;delete receipt.result.capacity.configurationIdentity;for(const person of receipt.result.passengers)delete person.configurationIdentity;});await assert.rejects(f.repo.getBoundPassengerRecoveryAuthorization(result.authorizationId),/LEGACY_UNBOUND/);assert.equal((await f.repo.authorizePassengerRecovery(input,pub,AT)).errorCode,'LEGACY_UNBOUND');});

test('uncommitted process exit rolls back; restart retains signed records and pending uncertainty',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);const before=canonical(await f.repo.read());const file=join(f.dir,'unused.json');await writeFile(file,'{}');const workerProcess=child('uncommitted-exit',f.path,file),out=await workerProcess.done;assert.equal(out.code,7);const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());assert.equal(canonical(await reopened.read()),before);assert.equal(Object.keys((await reopened.read()).signedRecords).length,2);const unresolved=envelope(issuer,'PAX-V5D-UNKNOWN');unresolved.envelope.payload.allowedGates=['B'];unresolved.envelope.signature=sign(null,Buffer.from(canonical(unresolved.envelope.payload)),issuer.privateKey).toString('base64');const unknown=await reopened.getRecoveryCaseSnapshot({departureId:'DEMO-WINTER-001',recoveryDepartureId:'DEMO-RECOVERY-002',entitlements:[unresolved]});assert.equal(unknown.status,'INCOMPLETE');
});

test('migration dry run and explicit apply preserve JSON source and reject target overwrite',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ys-v5d-migration-'));t.after(()=>rm(dir,{recursive:true,force:true}));const source=join(dir,'state.json'),target=join(dir,'state.db'),backup=join(dir,'backup.json'),state=emptyLocalState();state.signedRecords.TEST={record:{body:{eventId:'TEST'}},result:{status:'SYNCED_OK'}};await writeFile(source,JSON.stringify(state));const command=['v5/migrate-json-to-sqlite.mjs','--source-json',source,'--target-db',target,'--config','config/v5d-two-recovery.json'];
  const run=extra=>spawnCaptured([...command,...extra],join(dir,`migration-${randomUUID()}`)).done;
  const dry=await run([]);assert.equal(dry.code,0,dry.err);assert.equal(JSON.parse(dry.out || JSON.stringify({error:dry})).mode,'DRY_RUN',JSON.stringify(dry));const applied=await run(['--apply','--backup-json',backup]);assert.equal(applied.code,0,applied.err);assert.equal(await readFile(source,'utf8'),await readFile(backup,'utf8'));const repo=new SqliteLocalRepository(target);t.after(()=>repo.close());assert.equal(canonical(await repo.read()),canonical(state));assert.notEqual((await run(['--apply','--backup-json',join(dir,'second.json')])).code,0);
});

test('V5-E2 signed issuance and handoff bind historical configuration across restart and retries',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const input=await bundle(f.repo,[envelope(issuer,'PAX-V5E2-ONE')],pub),auth=await f.repo.authorizePassengerRecovery(input,pub,AT);assert.equal(auth.accepted,true);
  const passOp={operationId:randomUUID(),authorizationId:auth.authorizationId};
  const {createApplication}=await import('../application.js'),operator='operator-v5e2-api-test-credential-123456';
  const app=createApplication({repository:f.repo,privateKey:issuer.privateKey,auth:{operator},now:()=>AT});
  const issueRequest={method:'POST',path:'/api/passenger-recovery/passes',body:JSON.stringify(passOp)};
  assert.equal((await app(issueRequest)).status,403);
  const issueResponse=await app({...issueRequest,headers:{'x-demo-operator-token':operator}});assert.equal(issueResponse.status,200,JSON.stringify(issueResponse));
  const issued=issueResponse.body;assert.equal(issued.accepted,true,JSON.stringify(issued));assert.equal(issued.passes[0].payload.version,2);
  const issuedRetry=await app({...issueRequest,headers:{'x-demo-operator-token':operator}});assert.equal(issuedRetry.status,200);assert.deepEqual(issuedRetry.body.passes,issued.passes);
  const persisted=await app({method:'GET',path:`/api/passenger-recovery/passes/${auth.authorizationId}`,headers:{'x-demo-operator-token':operator}});assert.equal(persisted.status,200);assert.deepEqual(persisted.body.passes,issued.passes);

  const {verifyBoundRecoveryRecord}=await import('../v5/bound-recovery.js');const keys={[issued.passes[0].payload.issuerKeyId]:pub};assert.equal(verifyBoundRecoveryRecord('pass',issued.passes[0],keys,{configurationIdentity:auth.configurationIdentity}).authentic,true);
  assert.equal(verifyBoundRecoveryRecord('pass',issued.passes[0],keys,{configurationIdentity:{...auth.configurationIdentity,revision:2}}).authentic,false);
  const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());const retry=await reopened.issueRecoveryPasses(passOp,issuer.privateKey,pub,NOW);assert.equal(retry.retry,true);assert.deepEqual(retry.passes,issued.passes);
  assert.equal((await reopened.issueRecoveryPasses({...passOp,authorizationId:randomUUID()},issuer.privateKey,pub,NOW)).errorCode,'RECOVERY_PASS_OPERATION_ID_CONFLICT');
  const next=structuredClone(f.config);next.revision=2;next.departures[2].timetable.departAt=76;next.departures[2].timetable.arrivalMin=101;next.departures[2].timetable.arrivalMax=101;await f.repo.updateVersionedConfiguration(next,1);
  assert.deepEqual((await reopened.issueRecoveryPasses(passOp,issuer.privateKey,pub,NOW)).passes,issued.passes);
});

test('V5-E2 handoff signs device, epoch and historical identity; competing request cannot mint another right',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const input=await bundle(f.repo,[envelope(issuer,'PAX-V5E2-HANDOFF')],pub),auth=await f.repo.authorizePassengerRecovery(input,pub,AT);assert.equal(auth.accepted,true);
  const issued=await f.repo.issueRecoveryPasses({operationId:randomUUID(),authorizationId:auth.authorizationId},issuer.privateKey,pub,NOW);assert.equal(issued.accepted,true);
  const keys=await createGateKeys(),challenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW);const device=await f.repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1);
  const next=structuredClone(f.config);next.revision=2;next.departures[2].timetable.departAt=76;next.departures[2].timetable.arrivalMin=101;next.departures[2].timetable.arrivalMax=101;await f.repo.updateVersionedConfiguration(next,1);const request={operationId:randomUUID(),authorizationId:auth.authorizationId,gateId:'A',deviceId:device.deviceId};const grant=await f.repo.commitRecoveryCapacityHandoff(request,issuer.privateKey,pub,NOW);assert.equal(grant.accepted,true,JSON.stringify(grant));
  const {verifyBoundRecoveryRecord}=await import('../v5/bound-recovery.js');const e=grant.handoffs[0],trust={[e.payload.issuerKeyId]:pub};assert.equal(verifyBoundRecoveryRecord('grant',e,trust,{deviceId:device.deviceId,enrollmentEpoch:1,configurationIdentity:auth.configurationIdentity}).authentic,true);const tampered=structuredClone(e);tampered.payload.enrollmentEpoch=2;assert.equal(verifyBoundRecoveryRecord('grant',tampered,trust).authentic,false);
  for(const expected of [{deviceId:randomUUID()},{enrollmentEpoch:2},{recoveryDepartureId:'DEMO-RECOVERY-002'}])assert.equal(verifyBoundRecoveryRecord('grant',e,trust,expected).authentic,false);
  const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());assert.deepEqual((await reopened.commitRecoveryCapacityHandoff(request,issuer.privateKey,pub,NOW)).handoffs,grant.handoffs);
  assert.equal((await reopened.commitRecoveryCapacityHandoff({...request,deviceId:randomUUID()},issuer.privateKey,pub,NOW)).errorCode,'RECOVERY_HANDOFF_OPERATION_ID_CONFLICT');
  assert.equal((await reopened.commitRecoveryCapacityHandoff({...request,operationId:randomUUID()},issuer.privateKey,pub,NOW)).errorCode,'RECOVERY_RIGHT_ALREADY_HANDED_OFF');
});

test('V5-E2 application handlers authorize, issue and hand off transactionally with operator credentials',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});
  await closeA(f.repo,pub);
  const input=await bundle(f.repo,[envelope(issuer,'PAX-V5E2-API')],pub);
  const {createApplication}=await import('../application.js'),operator='operator-v5e2-application-test-token-12345';
  const app=createApplication({repository:f.repo,privateKey:issuer.privateKey,auth:{operator},now:()=>AT});
  const post=(path,value,credential=operator)=>app({method:'POST',path,body:JSON.stringify(value),headers:credential?{'x-demo-operator-token':credential}:{}});
  const authPath='/api/passenger-recovery/authorizations',passPath='/api/passenger-recovery/passes',handoffPath='/api/passenger-recovery/handoffs';
  const fingerprint=request=>{const {operationId,...content}=request;return createHash('sha256').update(JSON.stringify(content)).digest('hex');};
  assert.equal((await post(authPath,input,null)).status,403);
  assert.equal((await post(passPath,{},null)).status,403);
  assert.equal((await post(handoffPath,{},null)).status,403);
  const authorized=await post(authPath,input);assert.equal(authorized.status,200,JSON.stringify(authorized));
  assert.equal((await f.repo.getRecoveryOperation('authorization',input.operationId,'0'.repeat(64))).status,'NOT_FOUND');
  assert.equal((await f.repo.getRecoveryOperation('authorization',input.operationId,fingerprint(input))).status,'COMMITTED');
  await f.repo.mutate(state=>{delete state.recoveryOperationProofs.authorization[input.operationId];});
  assert.equal((await f.repo.getRecoveryOperation('authorization',input.operationId,fingerprint(input))).status,'NOT_FOUND');
  assert.equal((await post(authPath,input)).status,200);assert.equal((await f.repo.getRecoveryOperation('authorization',input.operationId,fingerprint(input))).status,'COMMITTED');
  const auth=authorized.body;assert.equal((await post(authPath,input)).body.authorizationId,auth.authorizationId);
  const changed={...input,expectedCapacityRevision:'0'.repeat(64)};assert.equal((await post(authPath,changed)).body.errorCode,'OPERATION_ID_CONFLICT');
  const passRequest={operationId:randomUUID(),authorizationId:auth.authorizationId},issued=await post(passPath,passRequest);assert.equal(issued.status,200,JSON.stringify(issued));
  assert.equal((await f.repo.getRecoveryOperation('issuance',passRequest.operationId,fingerprint(passRequest))).authorizationId,auth.authorizationId);
  const keys=await createGateKeys(),challenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW),device=await f.repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1);
  const request={operationId:randomUUID(),authorizationId:auth.authorizationId,gateId:'A',deviceId:device.deviceId};
  assert.equal((await post(handoffPath,{...request,gateId:'B'})).body.errorCode,'RECOVERY_DESTINATION_NOT_ELIGIBLE');
  const grant=await post(handoffPath,request);assert.equal(grant.status,200,JSON.stringify(grant));
  assert.equal((await f.repo.getRecoveryOperation('handoff',request.operationId,fingerprint(request))).authorizationId,auth.authorizationId);
  const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());
  const afterRestart=createApplication({repository:reopened,privateKey:issuer.privateKey,auth:{operator},now:()=>AT});
  const repeat=await afterRestart({method:'POST',path:handoffPath,body:JSON.stringify(request),headers:{'x-demo-operator-token':operator}});
  assert.deepEqual(repeat.body.handoffs,grant.body.handoffs);
  assert.equal((await post(handoffPath,{...request,deviceId:randomUUID()})).body.errorCode,'RECOVERY_HANDOFF_OPERATION_ID_CONFLICT');
  const state=await reopened.read();assert.equal(Object.keys(state.passengerRecoveryAuthorizations).length,1);assert.equal(Object.keys(state.recoveryPasses).length,1);assert.equal(Object.keys(state.recoveryHandoffs).length,1);
  const pool=recoveryPoolAvailability(state,f.config,'DEMO-RECOVERY-001');assert.equal(pool.committed,1);assert.equal(pool.available,2);assert.equal(pool.conserved,true);
});

test('V5-E2 issuance rejects missing history and rolls back on persistence failure',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);const input=await bundle(f.repo,[envelope(issuer,'PAX-V5E2-ROLLBACK')],pub),auth=await f.repo.authorizePassengerRecovery(input,pub,AT),request={operationId:randomUUID(),authorizationId:auth.authorizationId};
  const before=canonical(await f.repo.read()),persist=f.repo.persistState;f.repo.persistState=async()=>{throw Error('INJECTED_PRECOMMIT_FAILURE')};await assert.rejects(f.repo.issueRecoveryPasses(request,issuer.privateKey,pub,NOW),/INJECTED_PRECOMMIT_FAILURE/);f.repo.persistState=persist;assert.equal(canonical(await f.repo.read()),before);
  await f.repo.mutate(state=>{delete state.configurationHistory[1]});await assert.rejects(f.repo.issueRecoveryPasses(request,issuer.privateKey,pub,NOW),/HISTORICAL_CONFIGURATION_MISSING/);
});

test('V5-E2 recovery enrollment rejects wrong gate, key proof and altered history',async t=>{
  const f=await fixture(t);await assert.rejects(f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'Z',departureId:'DEMO-RECOVERY-001'},NOW),/INVALID_ENROLLMENT_SCOPE/);
  const keys=await createGateKeys(),other=await createGateKeys(),c=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW);
  await assert.rejects(f.repo.enrollDevice(c.challengeId,other.publicKey,await proveEnrollment(c,keys.privateKey),NOW+1),/ENROLLMENT_PROOF_INVALID/);
  await f.repo.mutate(state=>{state.configurationHistory[1]=structuredClone(f.config);state.configurationHistory[1].departures[1].timetable.departAt=61});
  await assert.rejects(f.repo.enrollDevice(c.challengeId,keys.publicKey,await proveEnrollment(c,keys.privateKey),NOW+1),/HISTORICAL_CONFIGURATION_DIGEST_MISMATCH/);
});

async function raceWorkers(f, jobs) {
  const workers=await Promise.all(jobs.map(async ({mode,payload})=>{const file=join(f.dir,`${randomUUID()}.json`);await writeFile(file,JSON.stringify(payload),{mode:0o600});return child(mode,f.path,file);}));
  try {await Promise.all(workers.map(w=>w.ready));for(const w of workers)w.start();const outputs=await Promise.all(workers.map(w=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('WORKER_RESULT_TIMEOUT')),15000);w.done.then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});})));return outputs.map(o=>{assert.equal(o.code,0,JSON.stringify(o));const lines=o.out.trim().split('\n');assert.equal(lines[0],'READY',JSON.stringify(o));const parsed=JSON.parse(lines.at(-1));assert.ok(parsed.result,JSON.stringify(o));return parsed.result;});}finally{for(const w of workers)if(w.p.exitCode===null)w.p.kill();}
}

test('V5-E2 cross-process issuance, retry, handoff and configuration races preserve one right',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'}),priv=issuer.privateKey.export({type:'pkcs8',format:'pem'});await closeA(f.repo,pub);
  const entitlement=envelope(issuer,'PAX-V5E2-RACE'),input=await bundle(f.repo,[entitlement],pub),auth=await f.repo.authorizePassengerRecovery(input,pub,AT);assert.equal(auth.accepted,true);
  const keys=await createGateKeys(),challenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW),device=await f.repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1);
  const payload=request=>({input:request,privateKey:priv,publicKey:pub,at:NOW});const op={operationId:randomUUID(),authorizationId:auth.authorizationId};
  const issue=await raceWorkers(f,[{mode:'issue',payload:payload(op)},{mode:'issue',payload:payload({...op,operationId:randomUUID()})}]);assert.equal(issue.filter(x=>x.accepted).length,1);assert.equal(issue.filter(x=>!x.accepted).length,1);const winner=issue.find(x=>x.accepted),winOp=winner.operationId===op.operationId?op:{...op,operationId:winner.operationId};
  const retries=await raceWorkers(f,[{mode:'issue',payload:payload(winOp)},{mode:'issue',payload:payload(winOp)}]);assert.ok(retries.every(x=>x.retry));assert.deepEqual(retries[0].passes,winner.passes);assert.deepEqual(retries[1].passes,winner.passes);
  const request={operationId:randomUUID(),authorizationId:auth.authorizationId,gateId:'A',deviceId:device.deviceId};const handoffs=await raceWorkers(f,[{mode:'handoff',payload:payload(request)},{mode:'handoff',payload:payload({...request,operationId:randomUUID()})}]);assert.equal(handoffs.filter(x=>x.accepted).length,1);assert.equal(handoffs.filter(x=>!x.accepted).length,1);const grant=handoffs.find(x=>x.accepted),grantRequest={...request,operationId:grant.operationId};
  const handoffRetries=await raceWorkers(f,[{mode:'handoff',payload:payload(grantRequest)},{mode:'handoff',payload:payload(grantRequest)}]);assert.ok(handoffRetries.every(x=>x.retry));assert.deepEqual(handoffRetries[0].handoffs,grant.handoffs);assert.deepEqual(handoffRetries[1].handoffs,grant.handoffs);
  const state=await f.repo.read(),pool=recoveryPoolAvailability(state,f.repo.capacityConfig,'DEMO-RECOVERY-001');assert.equal(pool.committed,1);assert.equal(pool.available,2);assert.equal(pool.conserved,true);assert.equal(Object.keys(state.passengerRecoveryAuthorizations).length,1);assert.equal(Object.keys(state.recoveryPasses).length,1);assert.equal(Object.keys(state.recoveryPassOperations).length,1);assert.equal(Object.keys(state.recoveryPassBindings).length,1);assert.equal(Object.keys(state.recoveryHandoffs).length,1);assert.equal(Object.keys(state.recoveryHandoffOperations).length,1);assert.equal(Object.keys(state.recoveryHandoffBindings).length,1);assert.deepEqual(state.recoveryPassOperations[winOp.operationId].result.passes,winner.passes);assert.deepEqual(state.recoveryHandoffOperations[grantRequest.operationId].result.handoffs,grant.handoffs);assert.equal(grant.handoffs[0].payload.originalPassId,entitlement.envelope.payload.passId);
});

test('V5-E2 configuration update races issuance and handoff without changing historical identity',async t=>{
 const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'}),priv=issuer.privateKey.export({type:'pkcs8',format:'pem'});await closeA(f.repo,pub);const entitlement=envelope(issuer,'PAX-V5E2-CONFIG-RACE'),input=await bundle(f.repo,[entitlement],pub),auth=await f.repo.authorizePassengerRecovery(input,pub,AT);assert.equal(auth.accepted,true);
 const keys=await createGateKeys(),challenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW),device=await f.repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1),payload=request=>({input:request,privateKey:priv,publicKey:pub,at:NOW});
 const config2=structuredClone(f.config);config2.revision=2;config2.departures[2].timetable.departAt=76;config2.departures[2].timetable.arrivalMin=101;config2.departures[2].timetable.arrivalMax=101;
 const issueReq={operationId:randomUUID(),authorizationId:auth.authorizationId};const first=await raceWorkers(f,[{mode:'issue',payload:payload(issueReq)},{mode:'config',payload:{config:config2,revision:1}}]);assert.equal(first[0].accepted,true);assert.equal(first[1].status,'CONFIGURATION_UPDATED');assert.deepEqual(first[0].passes[0].payload.configurationIdentity,auth.configurationIdentity);
 const config3=structuredClone(config2);config3.revision=3;config3.departures[2].timetable.departAt=77;const handoffReq={operationId:randomUUID(),authorizationId:auth.authorizationId,gateId:'A',deviceId:device.deviceId};const second=await raceWorkers(f,[{mode:'handoff',payload:payload(handoffReq)},{mode:'config',payload:{config:config3,revision:2}}]);assert.equal(second[0].accepted,true);assert.equal(second[1].status,'CONFIGURATION_UPDATED');assert.deepEqual(second[0].handoffs[0].payload.configurationIdentity,auth.configurationIdentity);
 const state=await f.repo.read();assert.equal(Object.keys(state.passengerRecoveryAuthorizations).length,1);assert.equal(Object.keys(state.recoveryPasses).length,1);assert.equal(Object.keys(state.recoveryPassOperations).length,1);assert.equal(Object.keys(state.recoveryPassBindings).length,1);assert.equal(Object.keys(state.recoveryHandoffs).length,1);assert.equal(Object.keys(state.recoveryHandoffOperations).length,1);assert.equal(Object.keys(state.recoveryHandoffBindings).length,1);assert.equal(recoveryPoolAvailability(state,f.repo.capacityConfig,'DEMO-RECOVERY-001').committed,1);assert.deepEqual(state.recoveryHandoffOperations[handoffReq.operationId].result.handoffs,second[0].handoffs);assert.equal(state.passengerRecoveryOperations[input.operationId].authorizationId,auth.authorizationId);
});

test('V5-E2 two enrolled devices race for one entitlement and winner survives restart',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'}),priv=issuer.privateKey.export({type:'pkcs8',format:'pem'});await closeA(f.repo,pub);
  const entitlement=envelope(issuer,'PAX-V5E2-TWO-DEVICES'),input=await bundle(f.repo,[entitlement],pub),auth=await f.repo.authorizePassengerRecovery(input,pub,AT);assert.equal(auth.accepted,true);
  const passRequest={operationId:randomUUID(),authorizationId:auth.authorizationId},issued=await f.repo.issueRecoveryPasses(passRequest,issuer.privateKey,pub,NOW);assert.equal(issued.accepted,true);
  const devices=[];for(const gateId of ['A','B']){const keys=await createGateKeys(),c=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId,departureId:'DEMO-RECOVERY-001'},NOW);devices.push(await f.repo.enrollDevice(c.challengeId,keys.publicKey,await proveEnrollment(c,keys.privateKey),NOW+1));}
  const requests=devices.map(d=>({operationId:randomUUID(),authorizationId:auth.authorizationId,deviceId:d.deviceId,gateId:d.gateId})),payload=request=>({input:request,privateKey:priv,publicKey:pub,at:NOW});
  const results=await raceWorkers(f,requests.map(request=>({mode:'handoff',payload:payload(request)})));assert.equal(results.filter(r=>r.accepted).length,1,JSON.stringify(results));assert.equal(results.filter(r=>!r.accepted&&r.errorCode==='RECOVERY_RIGHT_ALREADY_HANDED_OFF').length,1,JSON.stringify(results));
  const win=results.findIndex(r=>r.accepted),grant=results[win].handoffs[0],state=await f.repo.read(),pool=recoveryPoolAvailability(state,f.repo.capacityConfig,'DEMO-RECOVERY-001');
  assert.equal(pool.committed,1);assert.equal(pool.available,2);assert.equal(pool.conserved,true);assert.equal(Object.keys(state.passengerRecoveryAuthorizations).length,1);assert.equal(Object.keys(state.recoveryPasses).length,1);assert.equal(Object.keys(state.recoveryPassBindings).length,1);assert.equal(Object.keys(state.recoveryHandoffs).length,1);assert.equal(Object.keys(state.recoveryHandoffBindings).length,1);assert.equal(Object.keys(state.recoveryHandoffOperations).length,1);assert.equal(state.passengerRecoveryOperations[input.operationId].authorizationId,auth.authorizationId);assert.deepEqual(state.recoveryPassOperations[passRequest.operationId].result.passes,issued.passes);assert.deepEqual(state.recoveryHandoffOperations[requests[win].operationId].result.handoffs,results[win].handoffs);assert.equal(grant.payload.originalPassId,entitlement.envelope.payload.passId);assert.equal(grant.payload.recoveryPassId,issued.passes[0].payload.recoveryPassId);assert.equal(grant.payload.deviceId,devices[win].deviceId);assert.deepEqual(grant.payload.configurationIdentity,auth.configurationIdentity);
  const {verifyBoundRecoveryRecord}=await import('../v5/bound-recovery.js');assert.equal(verifyBoundRecoveryRecord('grant',grant,{[grant.payload.issuerKeyId]:pub},{deviceId:devices[win].deviceId,devicePublicKey:devices[win].publicKey,enrollmentEpoch:devices[win].enrollmentRevision,gateId:devices[win].gateId,configurationIdentity:auth.configurationIdentity}).authentic,true);
  const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());const retry=await reopened.commitRecoveryCapacityHandoff(requests[win],issuer.privateKey,pub,NOW);assert.equal(retry.retry,true);assert.deepEqual(retry.handoffs,results[win].handoffs);assert.deepEqual((await reopened.getBoundPassengerRecoveryAuthorization(auth.authorizationId)).configurationIdentity,auth.configurationIdentity);assert.equal((await reopened.commitRecoveryCapacityHandoff({...requests[1-win],operationId:randomUUID()},issuer.privateKey,pub,NOW)).errorCode,'RECOVERY_RIGHT_ALREADY_HANDED_OFF');
  t.diagnostic(JSON.stringify({winnerGate:devices[win].gateId,winnerDeviceId:devices[win].deviceId,
    authorizationId:auth.authorizationId,handoffId:grant.payload.handoffId,
    committed:pool.committed,available:pool.available,retry:retry.retry,grants:Object.keys(state.recoveryHandoffs).length}));

});

test('V5-E2 handoff rejects a pass whose persisted binding was altered',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const input=await bundle(f.repo,[envelope(issuer,'PAX-V5E2-PASS-BINDING')],pub),auth=await f.repo.authorizePassengerRecovery(input,pub,AT),issued=await f.repo.issueRecoveryPasses({operationId:randomUUID(),authorizationId:auth.authorizationId},issuer.privateKey,pub,NOW);assert.equal(issued.accepted,true);
  const keys=await createGateKeys(),challenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW),device=await f.repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1);
  await f.repo.mutate(state=>{state.recoveryPassBindings[`${auth.authorizationId}#${issued.passes[0].payload.passengerId}`].recoveryPassId=randomUUID()});
  const result=await f.repo.commitRecoveryCapacityHandoff({operationId:randomUUID(),authorizationId:auth.authorizationId,deviceId:device.deviceId,gateId:'A'},issuer.privateKey,pub,NOW);assert.equal(result.errorCode,'RECOVERY_PASS_BINDING_INVALID');assert.equal(Object.keys((await f.repo.read()).recoveryHandoffs).length,0);
});

test('V5-E2 gate context attests historical configuration and ownership independently of the scan',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const input=await bundle(f.repo,[envelope(issuer,'PAX-V5E2-GATE-CONTEXT')],pub),auth=await f.repo.authorizePassengerRecovery(input,pub,AT);
  const issued=await f.repo.issueRecoveryPasses({operationId:randomUUID(),authorizationId:auth.authorizationId},issuer.privateKey,pub,NOW);assert.equal(issued.accepted,true);
  const deliveryPair=generateKeyPairSync('ed25519'),privateKeyPkcs8=deliveryPair.privateKey.export({type:'pkcs8',format:'der'}).toString('base64'),keys={publicKey:deliveryPair.publicKey.export({type:'spki',format:'der'}).toString('base64'),privateKey:await crypto.subtle.importKey('pkcs8',Buffer.from(privateKeyPkcs8,'base64'),'Ed25519',false,['sign'])},c=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW),device=await f.repo.enrollDevice(c.challengeId,keys.publicKey,await proveEnrollment(c,keys.privateKey),NOW+1);
  const handoff=await f.repo.commitRecoveryCapacityHandoff({operationId:randomUUID(),authorizationId:auth.authorizationId,deviceId:device.deviceId,gateId:'A'},issuer.privateKey,pub,NOW);assert.equal(handoff.accepted,true);
  const {handoffId,issuerKeyId}=handoff.handoffs[0].payload;
  const provision=()=>f.repo.provisionRecoveryGateContext(device.deviceId,handoffId,issuerKeyId,issuer.privateKey,NOW+2);
  const next=structuredClone(f.config);next.revision=2;await f.repo.updateVersionedConfiguration(next,1);
  const {verifyV2GateContext,proveV2GateDelivery}=await import('../web/v2-gate-context.js');
  const {createGateDeliveryApi}=await import('../v5/gate-delivery-api.js');
  const gateToken='gate-token-for-testing-only-123456';
  const api=createGateDeliveryApi({repository:f.repo,privateKey:issuer.privateKey,issuerKeyId,gateToken,now:()=>NOW+2});
  const challengeBody=JSON.stringify({deviceId:device.deviceId,handoffId});
  assert.equal((await api({method:'POST',path:'/api/v2/gate-context/challenge',body:challengeBody})).status,403);
  const apiChallenge=await api({method:'POST',path:'/api/v2/gate-context/challenge',body:challengeBody,headers:{'x-demo-gate-token':gateToken}});
  assert.equal(apiChallenge.status,200);
  const delivery=apiChallenge.body;
  const wrongKeys=await createGateKeys();
  assert.equal(device.storeId,f.repo.storeId);
  const {verifyEnrollment}=await import('../gate-identity.js');
  const alteredEnrollment={...c,storeId:randomUUID()};
  assert.equal(await verifyEnrollment(alteredEnrollment,await proveEnrollment(c,keys.privateKey),keys.publicKey),false);
  await assert.rejects(f.repo.deliverRecoveryGateContext(delivery.challengeId,await proveV2GateDelivery(delivery,wrongKeys.privateKey),issuerKeyId,issuer.privateKey,NOW+3),/V2_GATE_DELIVERY_PROOF_INVALID/);
  const proof=await proveV2GateDelivery(delivery,keys.privateKey);
  const apiPacket=await api({method:'POST',path:'/api/v2/gate-context/deliver',body:JSON.stringify({challengeId:delivery.challengeId,signature:proof}),headers:{'x-demo-gate-token':gateToken}});
  assert.equal(apiPacket.status,200,JSON.stringify(apiPacket));
  const packet=apiPacket.body;
  const reopenedDelivery=new SqliteLocalRepository(f.path);t.after(()=>reopenedDelivery.close());
  assert.deepEqual(await reopenedDelivery.deliverRecoveryGateContext(delivery.challengeId,proof,issuerKeyId,issuer.privateKey,NOW+4),packet);
  const reopenedApi=createGateDeliveryApi({repository:reopenedDelivery,privateKey:issuer.privateKey,issuerKeyId,gateToken,now:()=>NOW+4});
  const replay=await reopenedApi({method:'POST',path:'/api/v2/gate-context/deliver',body:JSON.stringify({challengeId:delivery.challengeId,signature:proof}),headers:{'x-demo-gate-token':gateToken}});
  assert.equal(replay.status,200);assert.deepEqual(replay.body,packet);
  assert.equal((await reopenedApi({method:'POST',path:'/api/v2/gate-context/deliver',body:JSON.stringify({challengeId:delivery.challengeId,signature:proof}),headers:{'x-demo-gate-token':'wrong'}})).status,403);

  await f.repo.mutate(state=>{state.devices[device.deviceId].gateClosed=true});
  await assert.rejects(reopenedDelivery.deliverRecoveryGateContext(delivery.challengeId,proof,issuerKeyId,issuer.privateKey,NOW+4),/V2_GATE_DELIVERY_UNAVAILABLE/);
  await assert.rejects(provision(),/V2_GATE_CONTEXT_UNAVAILABLE/);
  await f.repo.mutate(state=>{state.devices[device.deviceId].gateClosed=false});

  await assert.rejects(reopenedDelivery.deliverRecoveryGateContext(delivery.challengeId,await proveV2GateDelivery(delivery,wrongKeys.privateKey),issuerKeyId,issuer.privateKey,NOW+4),/V2_GATE_DELIVERY_PROOF_INVALID/);
  await assert.rejects(reopenedDelivery.deliverRecoveryGateContext(delivery.challengeId,proof,'wrong-issuer',issuer.privateKey,NOW+4),/V2_GATE_DELIVERY_UNAVAILABLE/);
  const expired=await f.repo.createRecoveryGateDeliveryChallenge(device.deviceId,handoffId,NOW+4);
  await assert.rejects(f.repo.deliverRecoveryGateContext(expired.challengeId,await proveV2GateDelivery(expired,keys.privateKey),issuerKeyId,issuer.privateKey,NOW+60004),/V2_GATE_DELIVERY_UNAVAILABLE/);
  await assert.rejects(f.repo.createRecoveryGateDeliveryChallenge(randomUUID(),handoffId,NOW+4),/V2_GATE_DELIVERY_UNAVAILABLE/);
  const changed=await f.repo.createRecoveryGateDeliveryChallenge(device.deviceId,handoffId,NOW+5);
  const changedProof=await proveV2GateDelivery(changed,keys.privateKey);
  await f.repo.mutate(state=>{state.devices[device.deviceId].enrollmentRevision=2});
  await assert.rejects(f.repo.deliverRecoveryGateContext(changed.challengeId,changedProof,issuerKeyId,issuer.privateKey,NOW+6),/V2_GATE_DELIVERY_UNAVAILABLE/);
  await f.repo.mutate(state=>{state.devices[device.deviceId].enrollmentRevision=1});


  const trust={device,storeId:f.repo.storeId,issuerKeyId,spki:issuer.publicKey.export({type:'spki',format:'der'}).toString('base64')};
  assert.equal(packet.context.payload.historicalConfiguration.revision,1);
  assert.equal(await verifyV2GateContext(packet,trust,NOW+3),true);
  assert.equal(await verifyV2GateContext(packet,trust,packet.context.payload.issuedAt-1),false);
  assert.equal(await verifyV2GateContext(packet,trust,packet.context.payload.issuedAt),true);
  assert.equal(await verifyV2GateContext(packet,trust,packet.context.payload.expiresAt-1),true);
  assert.equal(await verifyV2GateContext(packet,trust,packet.context.payload.expiresAt),false);
  assert.equal(await verifyV2GateContext(packet,trust,packet.context.payload.expiresAt+60_000),false);
  // A caller that supplies a rolled-back wall clock can make an expired packet
  // appear current, including after a serialization/restart. This is a known
  // limitation, not a rollback-resistant time check.
  const restartedPacket=JSON.parse(JSON.stringify(packet));
  assert.equal(await verifyV2GateContext(restartedPacket,trust,packet.context.payload.issuedAt+1),true);
  if(process.env.YATRASEAL_CHROME_CONTEXT==='1'){
    const {createServer}=await import('node:http');
    const {pathToFileURL}=await import('node:url');
    const {homedir}=await import('node:os');
    const {chromium}=await import(pathToFileURL(join(homedir(),'.local/yatraseal-browser-tools/node_modules/playwright/index.mjs')).href);
    const modules=new Map([['/web/v2-gate-context.js','web/v2-gate-context.js'],['/shared.js','shared.js'],['/config.js','config.js'],['/web/v2-gate-delivery.js','web/v2-gate-delivery.js']]);
    const server=createServer(async(req,res)=>{
      if(req.method==='POST' && req.url.startsWith('/api/v2/gate-context/')) {
        let body='';for await(const chunk of req)body+=chunk;
        const result=await api({method:req.method,path:req.url,headers:req.headers,body});
        res.writeHead(result.status,{'Content-Type':'application/json'});res.end(JSON.stringify(result.body));return;
      }
      const file=modules.get(req.url);
      if(req.url==='/'){res.setHeader('Content-Type','text/html');res.end('<title>Recovery context acceptance</title>');return;}
      if(!file){res.writeHead(404,{'Content-Type':'text/plain'});res.end(`Unknown test route: ${req.url}`);return;}
      try{const source=await readFile(file);res.writeHead(200,{'Content-Type':'text/javascript'});res.end(source);}
      catch(error){res.writeHead(500,{'Content-Type':'text/plain'});res.end(`Unable to read ${file}: ${error.message}`);}
    });
    await new Promise((resolve,reject)=>{
      server.once('error',reject);
      server.listen(0,'127.0.0.1',resolve);
    });
    let browser;
    t.after(async()=>{
      try{await browser?.close();}
      finally{await new Promise(resolve=>server.close(resolve));}
    });
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});
    const browserContext=await browser.newContext();
    const page=await browserContext.newPage(),origin=`http://127.0.0.1:${server.address().port}`;
    const moduleRequests=[];
    page.on('response',response=>{if(response.request().resourceType()==='script' && response.status()>=400)moduleRequests.push(`${response.status()} ${response.url()}`);});
    page.on('requestfailed',request=>{if(request.resourceType()==='script')moduleRequests.push(`request failed ${request.url()}: ${request.failure()?.errorText}`);});
    await page.goto(origin);
    for(const path of modules.keys()){const response=await page.request.get(origin+path);assert.equal(response.status(),200,`Module request ${response.url()} returned ${response.status()}: ${await response.text()}`);assert.match(response.headers()['content-type']||'',/javascript/,`Module request ${response.url()} returned ${response.headers()['content-type']}`);}
    try {
    await page.evaluate(async({trust,now,handoffId,gateToken,privateKeyPkcs8})=>{
      const privateKey=await crypto.subtle.importKey('pkcs8',Uint8Array.from(atob(privateKeyPkcs8),c=>c.charCodeAt(0)),'Ed25519',false,['sign']);
      const {deliverV2GateContext}=await import('/web/v2-gate-delivery.js');
      await deliverV2GateContext({handoffId,trust,privateKey,now,apiFetch:(path,options)=>fetch(path,{...options,headers:{...options.headers,'x-demo-gate-token':gateToken}})});
    },{trust,now:NOW+3,handoffId,gateToken,privateKeyPkcs8});
    await page.reload();
    const checks=await page.evaluate(async({handoffId,trust,now})=>{
      const {loadV2GateContext}=await import('/web/v2-gate-context.js');
      return {
        retained:!!await loadV2GateContext(handoffId,trust,now),
        expired:await loadV2GateContext(handoffId,trust,now+300000)===null,
        wrongScope:await loadV2GateContext(handoffId,{...trust,device:{...trust.device,gateId:'B'}},now)===null
      };
    },{handoffId,trust,now:NOW+3});
    assert.deepEqual(checks,{retained:true,expired:true,wrongScope:true});
    } catch(error) {throw new Error(`Chrome module requests: ${moduleRequests.join('; ') || 'no failed script responses observed'}; ${error.stack || error}`);}
    t.diagnostic('Chrome gate context reload, expiration and scope passed');
  }

  for(const change of [{deviceId:randomUUID()},{publicKey:'invalid'},{gateId:'B'},{enrollmentRevision:2},{departureId:'DEMO-RECOVERY-002'},{configurationIdentity:{...auth.configurationIdentity,revision:2}}]){
    assert.equal(await verifyV2GateContext(packet,{...trust,device:{...device,...change}},NOW+3),false);
  }
  for(const field of ['ownershipId','capacityCommitmentId','passengerId']){
    const altered=structuredClone(packet);altered.grant.payload[field]=randomUUID();
    assert.equal(await verifyV2GateContext(altered,trust,NOW+3),false);
  }
  assert.equal(await verifyV2GateContext({...packet,context:null},trust,NOW+3),false);
  assert.equal(await verifyV2GateContext(packet,{...trust,storeId:randomUUID()},NOW+3),false);
  assert.equal(await verifyV2GateContext(packet,trust,NOW+300_002),false);
  const {V2_HISTORY_DOMAIN}=await import('../v5/v2-reconciliation.js');
  const makeEvent=(type,sequence,previousDigest,activationEventId)=>{
    const body={version:1,domain:V2_HISTORY_DOMAIN,eventId:randomUUID(),type,sequence,previousDigest,occurredAt:NOW+5,activationEventId,deviceId:device.deviceId,gateId:device.gateId,departureId:device.departureId,enrollmentRevision:device.enrollmentRevision,context:packet.context,pass:packet.pass,grant:packet.grant};
    const signature=sign(null,Buffer.from(`${V2_HISTORY_DOMAIN}\n${canonical(body)}`),deliveryPair.privateKey).toString('base64');
    return {body,signature,digest:createHash('sha256').update(canonical({body,signature})).digest('hex')};
  };
  const activation=makeEvent('ACTIVATION',1,null,null),bad=structuredClone(activation);bad.body.context.payload.binding.gateId='B';
  assert.equal((await f.repo.reconcileV2RecoveryHistory(bad,pub)).accepted,false);
  for(const [field,value] of Object.entries({deviceId:randomUUID(),enrollmentEpoch:2,gateId:'B',ownershipId:randomUUID(),recoveryDepartureId:'DEMO-RECOVERY-002',passengerId:'PAX-WRONG',capacityCommitmentId:'CAPACITYCOMMIT#'+randomUUID(),configurationIdentity:{...auth.configurationIdentity,revision:2}})){
    const modified=structuredClone(activation);modified.body.context.payload.binding[field]=value;
    modified.signature=sign(null,Buffer.from(`${V2_HISTORY_DOMAIN}\n${canonical(modified.body)}`),deliveryPair.privateKey).toString('base64');modified.digest=createHash('sha256').update(canonical({body:modified.body,signature:modified.signature})).digest('hex');
    assert.equal((await f.repo.reconcileV2RecoveryHistory(modified,pub)).accepted,false,field);
  }

  const beforeV2=canonical(await f.repo.read()),persistV2=f.repo.persistState;f.repo.persistState=async()=>{throw Error('V2_PRECOMMIT_FAILURE')};
  await assert.rejects(f.repo.reconcileV2RecoveryHistory(activation,pub),/V2_PRECOMMIT_FAILURE/);f.repo.persistState=persistV2;assert.equal(canonical(await f.repo.read()),beforeV2);
  const activationSync=await f.repo.applySignedBatch([activation],pub);assert.equal(activationSync.results[0].status,'RETRYABLE_ERROR');assert.equal(activationSync.results[0].verification,'V2_TRUSTED_TIME_UNAVAILABLE');
  const activationRetry=await reopenedDelivery.applySignedBatch([activation],pub);assert.equal(activationRetry.results[0].status,'RETRYABLE_ERROR');assert.equal(activationRetry.results[0].verification,'V2_TRUSTED_TIME_UNAVAILABLE');
  assert.equal((await reopenedDelivery.reconcileV2RecoveryHistory(activation,generateKeyPairSync('ed25519').publicKey)).accepted,false);
  const conflicting=structuredClone(activation);conflicting.signature=Buffer.alloc(64).toString('base64');assert.equal((await f.repo.reconcileV2RecoveryHistory(conflicting,pub)).accepted,false);
  const admission=makeEvent('ADMISSION',2,activation.digest,activation.body.eventId);
  const admissionSync=await f.repo.applySignedBatch([admission],pub);assert.equal(admissionSync.results[0].status,'RETRYABLE_ERROR');assert.equal(admissionSync.results[0].verification,'V2_TRUSTED_TIME_UNAVAILABLE');
  assert.equal(Object.keys((await f.repo.read()).v2RecoveryAdmissions||{}).length,0);
  const finalAssurance=await f.repo.getV2RecoveryAssurance(auth.authorizationId);assert.equal(finalAssurance.passengers[0].status,'HANDED_OFF');assert.equal(finalAssurance.unresolvedOfflineEvidence,true);assert.equal(finalAssurance.unresolvedTimeEvidence,true);assert.equal(finalAssurance.passengers[0].timeTrust,'UNVERIFIED_DEVICE_CLOCK');assert.equal(finalAssurance.capacity.committed,1);assert.equal(finalAssurance.capacity.available,2);
  const {createApplication}=await import('../application.js'),operator='operator-v2-assurance-credential-123456';
  const gateTokenForSync='gate-sync-credential-1234567890';
  const app=createApplication({repository:f.repo,privateKey:issuer.privateKey,auth:{operator,gate:gateTokenForSync}});
  const assuranceRequest={method:'POST',path:'/api/v2/recovery/assurance',body:JSON.stringify({authorizationId:auth.authorizationId})};
  assert.equal((await app(assuranceRequest)).status,403);
  const assuranceResponse=await app({...assuranceRequest,headers:{'x-demo-operator-token':operator}});
  assert.equal(assuranceResponse.status,200);assert.deepEqual(assuranceResponse.body,finalAssurance);
  const syncRequest={method:'POST',path:'/api/sync/signed',body:JSON.stringify({records:[admission]})};
  assert.equal((await app(syncRequest)).status,403);
  const syncResponse=await app({...syncRequest,headers:{'x-demo-gate-token':gateTokenForSync}});
  assert.equal(syncResponse.status,200);assert.equal(syncResponse.body.results[0].status,'RETRYABLE_ERROR');assert.equal(syncResponse.body.results[0].verification,'V2_TRUSTED_TIME_UNAVAILABLE');
  // Simulate a receipt stored by the previously accepted implementation;
  // the new policy must not rewrite or lose its exact retry result.
  await f.repo.mutate(state=>{state.v2RecoveryEvents[activation.body.eventId]={envelope:structuredClone(activation),digest:activation.digest,result:{accepted:true,eventId:activation.body.eventId,status:'CENTRALLY_ACTIVATED',recoveryPassId:packet.pass.payload.recoveryPassId}};});
  const historicalRetry=await reopenedDelivery.applySignedBatch([activation],pub);assert.equal(historicalRetry.results[0].verification,'EXACT_RETRY');


  const altered=structuredClone(packet);altered.context.payload.historicalConfiguration.revision=2;
  assert.equal(await verifyV2GateContext(altered,trust,NOW+3),false);
  await f.repo.mutate(state=>{delete state.configurationHistory[1]});
  await assert.rejects(provision(),/HISTORICAL_CONFIGURATION_MISSING/);
});

test('V5-E2 gate delivery refuses a challenge for another enrollment before signing',async()=>{
  const {deliverV2GateContext}=await import('../web/v2-gate-delivery.js');
  const device={deviceId:randomUUID(),publicKey:'key',gateId:'A',departureId:'DEMO-RECOVERY-001',enrollmentRevision:1,configurationIdentity:{revision:1}},storeId=randomUUID(),handoffId=randomUUID();
  const trust={device,storeId},challenge={storeId,deviceId:device.deviceId,devicePublicKey:device.publicKey,gateId:'B',departureId:device.departureId,enrollmentEpoch:1,configurationIdentity:device.configurationIdentity,handoffId,expiresAt:NOW+1000};
  let requests=0;const apiFetch=async()=>{requests++;return {ok:true,json:async()=>challenge};};
  await assert.rejects(deliverV2GateContext({handoffId,trust,privateKey:null,apiFetch,now:NOW}),/GATE_DELIVERY_CHALLENGE_SCOPE_MISMATCH/);
  assert.equal(requests,1);
});

test('staged online-only V3 handoff excludes old rights and cannot provision offline context',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const oldInput=await bundle(f.repo,[envelope(issuer,'PAX-ONLINE-OLD')],pub),old=await f.repo.authorizePassengerRecovery(oldInput,pub,AT);assert.equal(old.accepted,true);
  assert.equal((await f.repo.authorizeOnlinePassengerRecovery(oldInput,pub,AT)).errorCode,'ONLINE_ONLY_NEW_COMMITMENT_REQUIRED');
  const oldIssue=await f.repo.issueRecoveryPasses({operationId:randomUUID(),authorizationId:old.authorizationId},issuer.privateKey,pub,NOW);assert.equal(oldIssue.accepted,true);
  const keys=await createGateKeys(),challenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW),device=await f.repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1);
  const oldRequest={operationId:randomUUID(),authorizationId:old.authorizationId,gateId:'A',deviceId:device.deviceId};assert.equal((await f.repo.commitOnlineRecoveryHandoff(oldRequest,issuer.privateKey,pub,NOW)).errorCode,'ONLINE_ONLY_NEW_COMMITMENT_REQUIRED');
  const oldHandoff=await f.repo.commitRecoveryCapacityHandoff(oldRequest,issuer.privateKey,pub,NOW);assert.equal(oldHandoff.accepted,true);assert.equal((await f.repo.commitOnlineRecoveryHandoff({...oldRequest,operationId:randomUUID()},issuer.privateKey,pub,NOW)).errorCode,'ONLINE_ONLY_NEW_COMMITMENT_REQUIRED');
  const input=await bundle(f.repo,[envelope(issuer,'PAX-ONLINE-NEW')],pub),auth=await f.repo.authorizeOnlinePassengerRecovery(input,pub,AT);assert.equal(auth.accepted,true);assert.equal((await f.repo.authorizeOnlinePassengerRecovery(input,pub,AT)).authorizationId,auth.authorizationId);
  const issued=await f.repo.issueRecoveryPasses({operationId:randomUUID(),authorizationId:auth.authorizationId},issuer.privateKey,pub,NOW);assert.equal(issued.accepted,true);
  const request={operationId:randomUUID(),authorizationId:auth.authorizationId,gateId:'A',deviceId:device.deviceId};assert.equal((await f.repo.commitRecoveryCapacityHandoff(request,issuer.privateKey,pub,NOW)).errorCode,'ONLINE_ONLY_HANDOFF_REQUIRED');
  assert.equal((await f.repo.commitOnlineRecoveryHandoff(request,issuer.privateKey,pub,NOW+86400000)).errorCode,'ONLINE_RECOVERY_PASS_EXPIRED');
  const prior=canonical(await f.repo.read()),persist=f.repo.persistState;f.repo.persistState=async()=>{throw Error('ONLINE_RIGHT_PRECOMMIT_FAILURE');};await assert.rejects(f.repo.commitOnlineRecoveryHandoff(request,issuer.privateKey,pub,NOW),/ONLINE_RIGHT_PRECOMMIT_FAILURE/);f.repo.persistState=persist;assert.equal(canonical(await f.repo.read()),prior);
  const issuedRight=await f.repo.commitOnlineRecoveryHandoff(request,issuer.privateKey,pub,NOW);assert.equal(issuedRight.accepted,true,JSON.stringify(issuedRight));const right=issuedRight.handoffs[0],trust={[right.payload.issuerKeyId]:pub};
  const beforeAssurance=await f.repo.getV2RecoveryAssurance(auth.authorizationId);assert.equal(beforeAssurance.passengers[0].status,'ONLINE_ONLY_AWAITING_ADMISSION');assert.equal(beforeAssurance.unresolvedOfflineEvidence,false);
  const {verifyOnlineRecoveryRight,verifyBoundRecoveryRecord}=await import('../v5/bound-recovery.js'),{verifyRecoveryHandoffGrant}=await import('../recovery-handoff.js');
  assert.equal(verifyOnlineRecoveryRight(right,trust,{deviceId:device.deviceId,enrollmentEpoch:1,configurationIdentity:auth.configurationIdentity}).authentic,true);
  assert.equal(verifyOnlineRecoveryRight(right,trust,{enrollmentEpoch:2}).authentic,false);assert.equal(verifyOnlineRecoveryRight({...right,signature:Buffer.alloc(64).toString('base64')},trust).authentic,false);
  assert.equal(verifyRecoveryHandoffGrant(right,trust).authentic,false);assert.equal(verifyBoundRecoveryRecord('grant',right,trust).authentic,false);
  const {verifyRecoveryHandoffGrantWeb}=await import('../web/recovery-protocol.js');assert.equal((await verifyRecoveryHandoffGrantWeb(right,{recoveryKeyId:right.payload.issuerKeyId,spki:issuer.publicKey.export({type:'spki',format:'der'}).toString('base64')})).authentic,false);
  const {verifyV2GateContext,GATE_CONTEXT_DOMAIN}=await import('../web/v2-gate-context.js'),bindingFields=['authorizationId','authorizationCommitRevision','capacityCommitmentId','recoveryPassId','originalPassId','originalDepartureId','passengerId','recoveryDepartureId','configurationIdentity','handoffId','operationId','ownershipId','quantity','deviceId','devicePublicKey','gateId','enrollmentEpoch'],binding=Object.fromEntries(bindingFields.map(field=>[field,right.payload[field]]));
  const contextPayload={version:1,storeId:f.repo.storeId,issuerKeyId:right.payload.issuerKeyId,issuedAt:NOW,expiresAt:NOW+300000,binding,historicalConfiguration:f.config},context={payload:contextPayload,signature:sign(null,Buffer.from(`${GATE_CONTEXT_DOMAIN}\n${canonical(contextPayload)}`),issuer.privateKey).toString('base64')};
  assert.equal(await verifyV2GateContext({context,pass:issued.passes[0],grant:right},{device,storeId:f.repo.storeId,issuerKeyId:right.payload.issuerKeyId,spki:issuer.publicKey.export({type:'spki',format:'der'}).toString('base64')},NOW+1),false);
  await assert.rejects(f.repo.provisionRecoveryGateContext(device.deviceId,right.payload.handoffId,right.payload.issuerKeyId,issuer.privateKey,NOW),/V2_GATE_CONTEXT_UNAVAILABLE/);
  await assert.rejects(f.repo.createRecoveryGateDeliveryChallenge(device.deviceId,right.payload.handoffId,NOW),/V2_GATE_DELIVERY_UNAVAILABLE/);
  const {createGateDeliveryApi}=await import('../v5/gate-delivery-api.js'),gateToken='online-right-delivery-test-gate-token-123';const deliveryApi=createGateDeliveryApi({repository:f.repo,privateKey:issuer.privateKey,issuerKeyId:right.payload.issuerKeyId,gateToken,now:()=>NOW});const delivery=await deliveryApi({method:'POST',path:'/api/v2/gate-context/challenge',headers:{'x-demo-gate-token':gateToken},body:JSON.stringify({deviceId:device.deviceId,handoffId:right.payload.handoffId})});assert.equal(delivery.status,409);assert.equal(delivery.body.errorCode,'V2_GATE_DELIVERY_UNAVAILABLE');
  const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());assert.deepEqual((await reopened.commitOnlineRecoveryHandoff(request,issuer.privateKey,pub,NOW)).handoffs,issuedRight.handoffs);
  assert.equal((await reopened.commitOnlineRecoveryHandoff({...request,deviceId:randomUUID()},issuer.privateKey,pub,NOW)).errorCode,'RECOVERY_HANDOFF_OPERATION_ID_CONFLICT');
  assert.equal((await reopened.commitRecoveryCapacityHandoff(request,issuer.privateKey,pub,NOW)).errorCode,'RECOVERY_HANDOFF_OPERATION_ID_CONFLICT');
  const {ONLINE_CHALLENGE_DOMAIN,ONLINE_RECEIPT_DOMAIN,verifyOnlineAdmissionReceipt}=await import('../v5/online-admission.js');
  const {createOnlineRecoveryApi}=await import('../v5/online-api.js'),operatorToken='online-stage-operator-token-123456',gateTokenForOnline='online-stage-gate-token-123456789';let serverClock=NOW+1;const onlineApi=createOnlineRecoveryApi({repository:reopened,privateKey:issuer.privateKey,operatorToken,gateToken:gateTokenForOnline,now:()=>serverClock});
  assert.equal((await onlineApi({method:'POST',path:'/api/v3/online/authorizations',body:'{}'})).status,403);assert.equal((await onlineApi({method:'POST',path:'/api/v3/online/admissions',body:'{}'})).status,403);assert.equal((await onlineApi({method:'POST',path:'/api/v3/online/handoffs',headers:{'x-demo-operator-token':gateTokenForOnline},body:'{}'})).status,403);
  assert.equal((await onlineApi({method:'POST',path:'/api/v3/online/challenge',headers:{'x-demo-gate-token':gateTokenForOnline},body:'not json'})).status,400);
  assert.equal((await reopened.createOnlineRecoveryAdmissionChallenge({deviceId:randomUUID(),handoffId:right.payload.handoffId},NOW+1)).accepted,false);
  const challengeResult=await reopened.createOnlineRecoveryAdmissionChallenge({deviceId:device.deviceId,handoffId:right.payload.handoffId},NOW+1);assert.equal(challengeResult.accepted,true);
  const c=challengeResult.challenge,operationId=randomUUID(),message=new TextEncoder().encode(`${ONLINE_CHALLENGE_DOMAIN}\n${canonical({challenge:c,operationId,pass:issued.passes[0]})}`),signature=Buffer.from(await crypto.subtle.sign('Ed25519',keys.privateKey,message)).toString('base64'),admission={operationId,challengeId:c.challengeId,pass:issued.passes[0],signature};
  assert.equal((await reopened.createOnlineRecoveryAdmissionChallenge({deviceId:device.deviceId,handoffId:right.payload.handoffId},NOW)).errorCode,'ONLINE_SERVER_CLOCK_ROLLBACK');
  await reopened.mutate(state=>{state.devices[device.deviceId].enrollmentRevision=2;});assert.equal((await reopened.commitOnlineRecoveryAdmission(admission,issuer.privateKey,pub,NOW+2)).errorCode,'ONLINE_ADMISSION_SCOPE_INVALID');await reopened.mutate(state=>{state.devices[device.deviceId].enrollmentRevision=1;});
  await reopened.mutate(state=>{delete state.configurationHistory[1];});assert.equal((await reopened.commitOnlineRecoveryAdmission(admission,issuer.privateKey,pub,NOW+2)).errorCode,'ONLINE_ADMISSION_HISTORY_INVALID');await reopened.mutate(state=>{state.configurationHistory[1]=structuredClone(f.config);});
  assert.equal((await reopened.commitOnlineRecoveryAdmission(admission,issuer.privateKey,pub,NOW+60001)).errorCode,'ONLINE_ADMISSION_SCOPE_INVALID');
  const wrong=structuredClone(admission);wrong.signature=Buffer.alloc(64).toString('base64');assert.equal((await reopened.commitOnlineRecoveryAdmission(wrong,issuer.privateKey,pub,NOW+2)).errorCode,'ONLINE_ADMISSION_PROOF_INVALID');
  const beforeAdmission=canonical(await reopened.read()),save=reopened.persistState;reopened.persistState=async()=>{throw Error('ONLINE_ADMISSION_PRECOMMIT_FAILURE');};await assert.rejects(reopened.commitOnlineRecoveryAdmission(admission,issuer.privateKey,pub,NOW+2),/ONLINE_ADMISSION_PRECOMMIT_FAILURE/);reopened.persistState=save;assert.equal(canonical(await reopened.read()),beforeAdmission);
  const observedTimes=[NOW+2,NOW+60001],delayedApi=createOnlineRecoveryApi({repository:reopened,privateKey:issuer.privateKey,operatorToken,gateToken:gateTokenForOnline,now:()=>observedTimes.shift()});const delayed=await delayedApi({method:'POST',path:'/api/v3/online/admissions',headers:{'x-demo-gate-token':gateTokenForOnline},body:JSON.stringify(admission)});assert.equal(delayed.status,409);assert.equal(delayed.body.errorCode,'ONLINE_ADMISSION_SCOPE_INVALID');assert.equal(Object.keys((await reopened.read()).onlineRecoveryAdmissions||{}).length,0);
  const changedConfig=structuredClone(f.config);changedConfig.revision=2;changedConfig.departures[2].timetable.departAt=76;changedConfig.departures[2].timetable.arrivalMin=101;changedConfig.departures[2].timetable.arrivalMax=101;assert.equal((await reopened.updateVersionedConfiguration(changedConfig,1)).status,'CONFIGURATION_UPDATED');
  serverClock=NOW+2;const apiOutcome=await onlineApi({method:'POST',path:'/api/v3/online/admissions',headers:{'x-demo-gate-token':gateTokenForOnline},body:JSON.stringify(admission)});assert.equal(apiOutcome.status,200,JSON.stringify(apiOutcome));const outcome=apiOutcome.body;assert.equal(outcome.accepted,true,JSON.stringify(outcome));assert.equal(outcome.status,'ADMITTED_ONLINE');assert.deepEqual(outcome.receipt.payload.configurationIdentity,auth.configurationIdentity);assert.equal(verify(null,Buffer.from(`${ONLINE_RECEIPT_DOMAIN}\n${canonical(outcome.receipt.payload)}`),issuer.publicKey,Buffer.from(outcome.receipt.signature,'base64')),true);
  assert.equal(verifyOnlineAdmissionReceipt(outcome.receipt,trust,{deviceId:device.deviceId,configurationIdentity:auth.configurationIdentity}).authentic,true);assert.equal(verifyOnlineAdmissionReceipt(outcome.receipt,trust,{deviceId:randomUUID()}).authentic,false);
  const finalAssurance=await reopened.getV2RecoveryAssurance(auth.authorizationId);assert.equal(finalAssurance.passengers[0].status,'ADMITTED_ONLINE');assert.equal(finalAssurance.passengers[0].timeTrust,'SERVER_CLOCK_ASSUMED');assert.equal(finalAssurance.unresolvedOfflineEvidence,false);assert.equal((await reopened.getRecoveryHandoffStatus(auth.authorizationId)).status,'ADMITTED_ONLINE');
  const restarted=new SqliteLocalRepository(f.path);t.after(()=>restarted.close());assert.deepEqual((await restarted.commitOnlineRecoveryAdmission(admission,issuer.privateKey,pub,NOW+86400000)).receipt,outcome.receipt);
  assert.equal((await restarted.commitOnlineRecoveryAdmission({...admission,signature:wrong.signature},issuer.privateKey,pub,NOW+3)).errorCode,'ONLINE_ADMISSION_OPERATION_CONFLICT');
  const nextChallenge=await restarted.createOnlineRecoveryAdmissionChallenge({deviceId:device.deviceId,handoffId:right.payload.handoffId},NOW+3);assert.equal(nextChallenge.accepted,true);const nextOperation=randomUUID(),nextMessage=new TextEncoder().encode(`${ONLINE_CHALLENGE_DOMAIN}\n${canonical({challenge:nextChallenge.challenge,operationId:nextOperation,pass:issued.passes[0]})}`),nextSignature=Buffer.from(await crypto.subtle.sign('Ed25519',keys.privateKey,nextMessage)).toString('base64');
  assert.equal((await restarted.commitOnlineRecoveryAdmission({operationId:nextOperation,challengeId:nextChallenge.challenge.challengeId,pass:issued.passes[0],signature:nextSignature},issuer.privateKey,pub,NOW+4)).errorCode,'ONLINE_ADMISSION_ALREADY_CONSUMED');
  const state=await reopened.read(),pool=recoveryPoolAvailability(state,f.config,'DEMO-RECOVERY-001');assert.equal(Object.keys(state.recoveryHandoffs).length,2);assert.equal(pool.committed,2);assert.equal(pool.available,1);assert.equal(pool.conserved,true);
});

test('staged online-only admission contenders in separate processes commit one receipt',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'}),priv=issuer.privateKey.export({type:'pkcs8',format:'pem'});await closeA(f.repo,pub);
  const input=await bundle(f.repo,[envelope(issuer,'PAX-ONLINE-RACE')],pub),auth=await f.repo.authorizeOnlinePassengerRecovery(input,pub,AT);assert.equal(auth.accepted,true);
  const passes=await f.repo.issueRecoveryPasses({operationId:randomUUID(),authorizationId:auth.authorizationId},issuer.privateKey,pub,NOW);assert.equal(passes.accepted,true);
  const keys=await createGateKeys(),enrollment=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW),device=await f.repo.enrollDevice(enrollment.challengeId,keys.publicKey,await proveEnrollment(enrollment,keys.privateKey),NOW+1);
  const handoff=await f.repo.commitOnlineRecoveryHandoff({operationId:randomUUID(),authorizationId:auth.authorizationId,deviceId:device.deviceId,gateId:'A'},issuer.privateKey,pub,NOW);assert.equal(handoff.accepted,true);
  const {ONLINE_CHALLENGE_DOMAIN}=await import('../v5/online-admission.js'),requests=[];
  for(let i=0;i<2;i++){const result=await f.repo.createOnlineRecoveryAdmissionChallenge({deviceId:device.deviceId,handoffId:handoff.handoffs[0].payload.handoffId},NOW+1);assert.equal(result.accepted,true);const challenge=result.challenge,operationId=randomUUID(),pass=passes.passes[0],bytes=new TextEncoder().encode(`${ONLINE_CHALLENGE_DOMAIN}\n${canonical({challenge,operationId,pass})}`),signature=Buffer.from(await crypto.subtle.sign('Ed25519',keys.privateKey,bytes)).toString('base64');requests.push({operationId,challengeId:challenge.challengeId,pass,signature});}
  const outcomes=await raceWorkers(f,requests.map(input=>({mode:'online-admission',payload:{input,privateKey:priv,publicKey:pub,at:NOW+2}})));assert.equal(outcomes.filter(x=>x.accepted).length,1,JSON.stringify(outcomes));assert.equal(outcomes.filter(x=>x.errorCode==='ONLINE_ADMISSION_ALREADY_CONSUMED').length,1,JSON.stringify(outcomes));
  const winner=outcomes.findIndex(x=>x.accepted),reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());const retry=await reopened.commitOnlineRecoveryAdmission(requests[winner],issuer.privateKey,pub,NOW+100000);assert.deepEqual(retry.receipt,outcomes[winner].receipt);
  const state=await reopened.read(),pool=recoveryPoolAvailability(state,f.config,'DEMO-RECOVERY-001');assert.equal(Object.keys(state.onlineRecoveryAdmissions).length,1);assert.equal(Object.keys(state.onlineRecoveryAdmissionOperations).length,1);assert.equal(Object.keys(state.recoveryHandoffs).length,1);assert.equal(pool.committed,1);assert.equal(pool.available,2);assert.equal(pool.conserved,true);t.diagnostic(JSON.stringify({accepted:1,rejected:1,admissions:1,receipts:1,committed:pool.committed,available:pool.available}));
});

test('active WAL snapshot restores bound online receipt and unresolved V2 right without overwriting',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});f.repo.db.exec('PRAGMA wal_autocheckpoint=0');await closeA(f.repo,pub);
  const oldInput=await bundle(f.repo,[envelope(issuer,'PAX-BACKUP-V2')],pub),old=await f.repo.authorizePassengerRecovery(oldInput,pub,AT);assert.equal(old.accepted,true);
  const oldPass=await f.repo.issueRecoveryPasses({operationId:randomUUID(),authorizationId:old.authorizationId},issuer.privateKey,pub,NOW);assert.equal(oldPass.accepted,true);
  const keys=await createGateKeys(),enrollment=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW),device=await f.repo.enrollDevice(enrollment.challengeId,keys.publicKey,await proveEnrollment(enrollment,keys.privateKey),NOW+1);
  const oldGrant=await f.repo.commitRecoveryCapacityHandoff({operationId:randomUUID(),authorizationId:old.authorizationId,deviceId:device.deviceId,gateId:'A'},issuer.privateKey,pub,NOW);assert.equal(oldGrant.accepted,true);
  const input=await bundle(f.repo,[envelope(issuer,'PAX-BACKUP-ONLINE')],pub),auth=await f.repo.authorizeOnlinePassengerRecovery(input,pub,AT);assert.equal(auth.accepted,true);
  const issued=await f.repo.issueRecoveryPasses({operationId:randomUUID(),authorizationId:auth.authorizationId},issuer.privateKey,pub,NOW);assert.equal(issued.accepted,true);
  const handoff=await f.repo.commitOnlineRecoveryHandoff({operationId:randomUUID(),authorizationId:auth.authorizationId,deviceId:device.deviceId,gateId:'A'},issuer.privateKey,pub,NOW);assert.equal(handoff.accepted,true);
  const c=await f.repo.createOnlineRecoveryAdmissionChallenge({deviceId:device.deviceId,handoffId:handoff.handoffs[0].payload.handoffId},NOW+1),operationId=randomUUID(),pass=issued.passes[0],{ONLINE_CHALLENGE_DOMAIN}=await import('../v5/online-admission.js'),message=new TextEncoder().encode(`${ONLINE_CHALLENGE_DOMAIN}\n${canonical({challenge:c.challenge,operationId,pass})}`),signature=Buffer.from(await crypto.subtle.sign('Ed25519',keys.privateKey,message)).toString('base64'),request={operationId,challengeId:c.challenge.challengeId,pass,signature};
  const admission=await f.repo.commitOnlineRecoveryAdmission(request,issuer.privateKey,pub,NOW+2);assert.equal(admission.accepted,true,JSON.stringify(admission));
  const next=structuredClone(f.config);next.revision=2;next.departures[2].timetable.departAt=76;next.departures[2].timetable.arrivalMin=101;next.departures[2].timetable.arrivalMax=101;await f.repo.updateVersionedConfiguration(next,1);
  assert.ok((await stat(`${f.path}-wal`)).size>0,'committed WAL must exist while the original connection stays open');
  const {copySqliteSnapshot,inspectSqliteRecovery}=await import('../v5/sqlite-snapshot.js'),backup=join(f.dir,'backup.db'),restoredPath=join(f.dir,'restore.db');
  const [report]=await Promise.all([copySqliteSnapshot(f.path,backup,{issuerPublicKey:pub}),f.repo.mutate(state=>{state.snapshotProbeCounter=(state.snapshotProbeCounter||0)+1;})]);assert.equal(report.status,'VALID');assert.equal(report.quarantineInterlock,'PRESENT');assert.equal(report.configurationRevision,2);assert.equal(report.unresolvedV2,1);assert.equal(report.onlineAdmissions,1);assert.equal(report.onlineAdmissionReceipts,1);assert.equal(report.freshness,'NOT_ESTABLISHED');
  const uncommittedCopy=join(f.dir,'uncommitted-snapshot.db');f.repo.db.exec('BEGIN IMMEDIATE');try{f.repo.db.prepare('UPDATE yatraseal_state SET state=? WHERE id=1').run(JSON.stringify({uncommittedCorruption:true}));const isolated=await copySqliteSnapshot(f.path,uncommittedCopy,{issuerPublicKey:pub});assert.equal(isolated.onlineAdmissions,1);assert.equal(isolated.unresolvedV2,1);}finally{f.repo.db.exec('ROLLBACK');}
  const restoredReport=await copySqliteSnapshot(backup,restoredPath,{issuerPublicKey:pub});assert.equal(restoredReport.storeId,f.repo.storeId);assert.equal(restoredReport.unresolvedV2,1);assert.equal(restoredReport.onlineAdmissions,1);
  const equalInspection=await inspectSqliteRecovery(restoredPath,{issuerPublicKey:pub,compare:backup});assert.deepEqual(equalInspection.comparison.differences,{});assert.equal(equalInspection.freshness,'NOT_ESTABLISHED');assert.equal(equalInspection.releaseAuthorized,false);
  const publicFile=join(f.dir,'issuer-public.pem'),cliBackup=join(f.dir,'cli-backup.db'),cliRestore=join(f.dir,'cli-restore.db');await writeFile(publicFile,pub);const cli=async(mode,source,target)=>spawnCaptured(['v5/sqlite-snapshot.mjs',mode,'--source',source,'--target',target,'--issuer-public-key',publicFile],join(f.dir,`snapshot-cli-${randomUUID()}`)).done;
  const cliBackupRun=await cli('backup',f.path,cliBackup);assert.equal(cliBackupRun.code,0,JSON.stringify(cliBackupRun));assert.equal(JSON.parse(cliBackupRun.out).status,'VALID');const cliRestoreRun=await cli('restore',cliBackup,cliRestore);assert.equal(cliRestoreRun.code,0,JSON.stringify(cliRestoreRun));assert.equal(JSON.parse(cliRestoreRun.out).unresolvedV2,1);
  // A copy cannot be opened by a writer even after restart or by a competing
  // repository. Inspect its retained receipts without removing the interlock.
  for(const path of [backup,restoredPath,cliBackup,cliRestore])for(let attempt=0;attempt<2;attempt++)assert.throws(()=>new SqliteLocalRepository(path),/SQLITE_RESTORE_QUARANTINED/);
  const script="import {SqliteLocalRepository} from './v5/sqlite-repository.js'; try { new SqliteLocalRepository(process.argv[1]); console.log('UNEXPECTED_OPEN'); process.exitCode=1; } catch(e) { console.log(e.code); if(e.code!=='SQLITE_RESTORE_QUARANTINED')process.exitCode=1; }";
  const contenders=await Promise.all([0,1].map(i=>spawnCaptured(['--input-type=module','-e',script,restoredPath],join(f.dir,`quarantine-writer-${i}`)).done));for(const result of contenders){assert.equal(result.code,0,JSON.stringify(result));assert.equal(result.out.trim(),'SQLITE_RESTORE_QUARANTINED');}
  const serverScript="process.env.YATRASEAL_REPOSITORY='sqlite'; process.env.YATRASEAL_SQLITE_FILE=process.argv[1]; process.env.YATRASEAL_PRIVATE_KEY_FILE=process.argv[2]; try { await import('./server.js'); console.log('UNEXPECTED_START'); process.exitCode=1; } catch(e) { console.log(e.code); if(e.code!=='SQLITE_RESTORE_QUARANTINED')process.exitCode=1; }";
  const serverResult=await spawnCaptured(['--input-type=module','-e',serverScript,restoredPath,join(f.dir,'server-private.pem')],join(f.dir,'quarantine-server')).done;assert.equal(serverResult.code,0,JSON.stringify(serverResult));assert.equal(serverResult.out.trim(),'SQLITE_RESTORE_QUARANTINED');
  const db=new DatabaseSync(restoredPath,{readOnly:true});const saved=JSON.parse(db.prepare('SELECT state FROM yatraseal_state WHERE id=1').get().state);db.close();assert.deepEqual(saved.onlineRecoveryAdmissionOperations[request.operationId].result.receipt,admission.receipt);
  const retry=await f.repo.commitOnlineRecoveryAdmission(request,issuer.privateKey,pub,NOW+99999);assert.equal(retry.retry,true);assert.deepEqual(retry.receipt,admission.receipt);
  const {operationId:authorizationOperation,...authorizationContent}=input,proof=createHash('sha256').update(JSON.stringify(authorizationContent)).digest('hex');assert.equal((await f.repo.getRecoveryOperation('authorization',authorizationOperation,proof)).authorizationId,auth.authorizationId);
  const v2=await f.repo.getV2RecoveryAssurance(old.authorizationId),v3=await f.repo.getV2RecoveryAssurance(auth.authorizationId);assert.equal(v2.unresolvedOfflineEvidence,true);assert.equal(v3.passengers[0].status,'ADMITTED_ONLINE');assert.equal(v3.capacity.committed,2);assert.equal(v3.capacity.available,1);assert.equal(v3.capacity.conserved,true);
  const laterInput=await bundle(f.repo,[envelope(issuer,'PAX-AFTER-BACKUP')],pub),later=await f.repo.authorizeOnlinePassengerRecovery(laterInput,pub,AT);assert.equal(later.accepted,true);const liveAfter=await f.repo.getV2RecoveryAssurance(later.authorizationId);assert.equal(liveAfter.capacity.committed,3);assert.equal(liveAfter.capacity.available,0);assert.equal(liveAfter.capacity.conserved,true);
  const stale=new DatabaseSync(restoredPath,{readOnly:true});assert.equal(JSON.parse(stale.prepare('SELECT state FROM yatraseal_state WHERE id=1').get().state).passengerRecoveryAuthorizations[later.authorizationId],undefined);stale.close();assert.throws(()=>new SqliteLocalRepository(restoredPath),/SQLITE_RESTORE_QUARANTINED/);
  const beforeInspection=await readFile(restoredPath),inspection=await inspectSqliteRecovery(restoredPath,{issuerPublicKey:pub,compare:f.path});assert.equal(inspection.status,'INSPECTED');assert.equal(inspection.releaseAuthorized,false);assert.equal(inspection.fencing,'NOT_ESTABLISHED');assert.equal(inspection.offlineEvidence,'UNKNOWN');assert.equal(inspection.source.quarantineInterlock,'PRESENT');assert.equal(inspection.source.unresolvedV2,1);assert.equal(inspection.comparison.differences.passengerRecoveryAuthorizations.onlyComparison,1);assert.equal(inspection.comparison.differences.passengerRecoveryOperations.onlyComparison,1);assert.equal(JSON.stringify(inspection).includes('PAX-AFTER-BACKUP'),false);assert.deepEqual(await readFile(restoredPath),beforeInspection);assert.throws(()=>new SqliteLocalRepository(restoredPath),/SQLITE_RESTORE_QUARANTINED/);
  const inspectRun=await spawnCaptured(['v5/sqlite-snapshot.mjs','inspect','--source',restoredPath,'--compare',f.path,'--issuer-public-key',publicFile],join(f.dir,'inspect-cli')).done;assert.equal(inspectRun.code,0,JSON.stringify(inspectRun));assert.equal(JSON.parse(inspectRun.out).comparison.differences.passengerRecoveryAuthorizations.onlyComparison,1);
  const otherPath=join(f.dir,'other-store.db');createSqliteLocalStore(otherPath,{versionedConfig:f.config});assert.equal((await inspectSqliteRecovery(restoredPath,{issuerPublicKey:pub,compare:otherPath})).comparison.status,'STORE_ID_MISMATCH');
  const existing=await readFile(restoredPath);await assert.rejects(copySqliteSnapshot(backup,restoredPath,{issuerPublicKey:pub}),/EEXIST/);assert.deepEqual(await readFile(restoredPath),existing);
  const mountDir=await mkdtemp(join(process.cwd(),'.yatraseal-link-test-'));try{const target=join(mountDir,'snapshot.db');try{await copySqliteSnapshot(f.path,target,{issuerPublicKey:pub});t.diagnostic('workspace supports hard links; unsupported-filesystem case NOT RUN on this mount');}catch(error){if(!['EPERM','EOPNOTSUPP','ENOTSUP'].includes(error.code))throw error;assert.equal(existsSync(target),false);assert.deepEqual(await (await import('node:fs/promises')).readdir(mountDir),[]);t.diagnostic(`unsupported link destination: ${error.code}; no snapshot published`);}}finally{await rm(mountDir,{recursive:true,force:true});}
  const noKey=join(f.dir,'missing-key.db');await assert.rejects(copySqliteSnapshot(backup,noKey),/ISSUER_PUBLIC_KEY_REQUIRED/);assert.equal(existsSync(noKey),false);
  const wrongKey=join(f.dir,'wrong-key.db');await assert.rejects(copySqliteSnapshot(backup,wrongKey,{issuerPublicKey:generateKeyPairSync('ed25519').publicKey}),/RECOVERY_PASS_SIGNATURE_INVALID/);assert.equal(existsSync(wrongKey),false);
  await f.repo.mutate(state=>{delete state.configurationHistory[1];});const invalid=join(f.dir,'invalid.db');await assert.rejects(copySqliteSnapshot(f.path,invalid,{issuerPublicKey:pub}),/HISTORICAL_CONFIGURATION_MISSING/);assert.equal(existsSync(invalid),false);assert.match((await inspectSqliteRecovery(f.path,{issuerPublicKey:pub})).source.error,/HISTORICAL_CONFIGURATION_MISSING/);const badInspection=await spawnCaptured(['v5/sqlite-snapshot.mjs','inspect','--source',f.path,'--issuer-public-key',publicFile],join(f.dir,'inspect-invalid')).done;assert.equal(badInspection.code,1,JSON.stringify(badInspection));assert.equal(JSON.parse(badInspection.out).status,'INVALID');
  await f.repo.mutate(state=>{state.configurationHistory[1]=structuredClone(f.config);delete state.onlineRecoveryAdmissionOperations[request.operationId];});const missingReceipt=join(f.dir,'missing-receipt.db');await assert.rejects(copySqliteSnapshot(f.path,missingReceipt,{issuerPublicKey:pub}),/ONLINE_ADMISSION_BINDING_INVALID/);assert.equal(existsSync(missingReceipt),false);assert.match((await inspectSqliteRecovery(f.path,{issuerPublicKey:pub})).source.error,/ONLINE_ADMISSION_BINDING_INVALID/);
  t.diagnostic(JSON.stringify({committed:2,available:1,unresolvedV2:report.unresolvedV2,onlineAdmissions:report.onlineAdmissions,receipts:report.onlineAdmissionReceipts,historyVersions:report.historyVersions,walBytes:(await stat(`${f.path}-wal`)).size}));
});

test('SQLite evidence recommendation is read-only and configuration updates require a new search',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),keys=await createGateKeys(),c=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-WINTER-001'},NOW),device=await f.repo.enrollDevice(c.challengeId,keys.publicKey,await proveEnrollment(c,keys.privateKey),NOW+1);
  const original=envelope(issuer,'PAX-CASE-EVIDENCE'),candidate={decisionId:randomUUID(),departureId:'DEMO-RECOVERY-001',assignments:[{passengerId:original.passengerId,originalEntitlementRef:original.envelope.payload.passId,recoveryDepartureId:'DEMO-RECOVERY-001',groupId:'GROUP-CASE'}],groups:[{groupId:'GROUP-CASE',policy:'KEEP_TOGETHER',members:[original.passengerId]}],unassignedPassengerIds:[],constraints:[{passengerId:original.passengerId,readyAt:0,departureAt:10,deadline:100,maxWaitMs:100,requiredAssistance:[],availableAssistance:[]}],deviceScope:null,validUntil:NOW+60000};
  const {createEvidenceSearchService}=await import('../v4/evidence-search-service.js'),service=createEvidenceSearchService({repository:f.repo,privateKey:issuer.privateKey,now:()=>NOW}),input={entitlements:[original],candidate,assumptions:{deadlineAt:NOW+10000,gates:{A:{cost:2,delayMs:3000},B:{cost:3,delayMs:5000}}}};
  const before=canonical(await f.repo.read()),search=await service.search(input);assert.equal(search.status,'COMPLETE',JSON.stringify(search));assert.equal(search.extraction.obligations.length,1);assert.equal(search.scope.recoveryDepartureId,'DEMO-RECOVERY-001');assert.equal(search.scope.commitmentSupported,true);
  const secondCandidate=structuredClone(candidate);secondCandidate.departureId='DEMO-RECOVERY-002';secondCandidate.assignments[0].recoveryDepartureId='DEMO-RECOVERY-002';const other=await service.search({...input,candidate:secondCandidate,originalDepartureId:'DEMO-WINTER-001',recoveryDepartureId:'DEMO-RECOVERY-002'});assert.equal(other.status,'COMPLETE',JSON.stringify(other));assert.equal(other.snapshot.recoveryDepartureId,'DEMO-RECOVERY-002');assert.equal(other.scope.commitmentSupported,true);assert.equal(other.recoveryCapacity.available,3);
  const unknown=structuredClone(secondCandidate);unknown.departureId='DEMO-NOT-CONFIGURED';unknown.assignments[0].recoveryDepartureId=unknown.departureId;assert.equal((await service.search({...input,candidate:unknown})).status,'UNSUPPORTED');
  const alternate=structuredClone(f.config);alternate.departures[0].gates[0].allocation=11;alternate.departures[0].gates[1].allocation=9;const alternatePath=join(f.dir,'alternate.db');createSqliteLocalStore(alternatePath,{versionedConfig:alternate});const alternateRepo=new SqliteLocalRepository(alternatePath);try{const altService=createEvidenceSearchService({repository:alternateRepo,privateKey:issuer.privateKey,now:()=>NOW});assert.equal((await altService.search(input)).reasonCode,'ORIGINAL_DEPARTURE_RULES_UNSUPPORTED');}finally{alternateRepo.close();}
  assert.equal((await service.search({...input,originalDepartureId:'DEMO-RECOVERY-001'})).reasonCode,'DEPARTURE_SCOPE_UNSUPPORTED_OR_MISMATCHED');assert.equal((await service.search({...input,recoveryDepartureId:'DEMO-RECOVERY-002'})).reasonCode,'DEPARTURE_SCOPE_UNSUPPORTED_OR_MISMATCHED');assert.equal((await service.search({...input,candidate:{...secondCandidate,assignments:[{...secondCandidate.assignments[0],recoveryDepartureId:'DEMO-RECOVERY-001'}]}})).reasonCode,'DEPARTURE_SCOPE_UNSUPPORTED_OR_MISMATCHED');assert.equal(canonical(await f.repo.read()),before);
  const eventId=randomUUID(),event={eventId,departureId:'DEMO-WINTER-001',gateId:'A',kind:'VERIFIED',passId:original.envelope.payload.passId,occurredAt:AT,envelope:original.envelope},record=await signHistoryEvent(device,keys.privateKey,1,null,'VERIFIED',event),publicKey=issuer.publicKey.export({type:'spki',format:'pem'});assert.equal((await f.repo.applySignedBatch([record],publicKey)).results[0].verification,'VALID_EVENT');assert.equal((await service.verify(search.searchId)).reasonCode,'ORIGINAL_ENTITLEMENT_CONSUMED');assert.equal((await service.verify(other.searchId)).reasonCode,'ORIGINAL_ENTITLEMENT_CONSUMED');
  const next=structuredClone(f.config);next.revision=2;next.departures[2].timetable.departAt=76;next.departures[2].timetable.arrivalMin=101;next.departures[2].timetable.arrivalMax=101;await f.repo.updateVersionedConfiguration(next,1);
  assert.equal((await f.repo.validateRecoveryCaseSnapshot(search.snapshot)).reasonCode,'DEPARTURE_CONFIGURATION_CHANGED');const verify=await service.verify(search.searchId);assert.equal(verify.status,'DEFERRED');assert.equal(verify.reasonCode,'DEPARTURE_CONFIGURATION_CHANGED_RECOMPUTE');assert.equal((await service.verify(other.searchId)).reasonCode,'DEPARTURE_CONFIGURATION_CHANGED_RECOMPUTE');
  const ledger=await f.repo.read();assert.equal(Object.keys(ledger.passengerRecoveryAuthorizations).length,0);assert.equal(Object.keys(ledger.recoveryHandoffs).length,0);assert.equal(recoveryPoolAvailability(ledger,f.repo.capacityConfig,'DEMO-RECOVERY-001').available,3);
});

test('advisory-only second pool cannot be committed; first-pool exact retry preserves both pools',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);const original=envelope(issuer,'PAX-SELECT-POOL'),valid=await bundle(f.repo,[original],pub),wrong=structuredClone(valid);wrong.operationId=randomUUID();wrong.proposal.plan.memberAssignments[original.passengerId]='DEMO-RECOVERY-002';
  const rejected=await f.repo.authorizeOnlinePassengerRecovery(wrong,pub,AT);assert.equal(rejected.accepted,false);assert.equal(rejected.errorCode,'UNSUPPORTED_RECOVERY_DESTINATION');const rejectedRetry=await f.repo.authorizeOnlinePassengerRecovery(wrong,pub,AT);assert.equal(rejectedRetry.retry,true);assert.equal(rejectedRetry.errorCode,rejected.errorCode);
  const committed=await f.repo.authorizeOnlinePassengerRecovery(valid,pub,AT);assert.equal(committed.accepted,true,JSON.stringify(committed));const retry=await f.repo.authorizeOnlinePassengerRecovery(valid,pub,AT);assert.equal(retry.retry,true);assert.equal(retry.authorizationId,committed.authorizationId);
  const state=await f.repo.read(),one=recoveryPoolAvailability(state,f.repo.capacityConfig,'DEMO-RECOVERY-001'),two=recoveryPoolAvailability(state,f.repo.capacityConfig,'DEMO-RECOVERY-002');assert.equal(one.committed,1);assert.equal(one.available,2);assert.equal(two.committed,0);assert.equal(two.available,3);assert.equal(one.conserved&&two.conserved,true);assert.equal(Object.keys(state.passengerRecoveryAuthorizations).length,1);
});

test('operator eligibility checks selected recovery pool through application without committing',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const first=await bundle(f.repo,[envelope(issuer,'PAX-POOL-FIRST')],pub);assert.equal((await f.repo.authorizeOnlinePassengerRecovery(first,pub,AT)).accepted,true);
  const {createApplication}=await import('../application.js'),token='operator-v5-pool-test-credential-123456';
  const app=createApplication({repository:f.repo,privateKey:issuer.privateKey,auth:{operator:token},now:()=>AT});
  const original=envelope(issuer,'PAX-POOL-SECOND');const read=target=>app({method:'POST',path:'/api/passenger-recovery/eligibility',headers:{'x-demo-operator-token':token},body:JSON.stringify({entitlements:[original],recoveryDepartureId:target})});
  const before=canonical(await f.repo.read()),a=await read('DEMO-RECOVERY-001'),b=await read('DEMO-RECOVERY-002');
  assert.equal(a.status,200);assert.equal(b.status,200);assert.equal(a.body.capacity.available,2);assert.equal(b.body.capacity.available,3);assert.equal(b.body.recoveryDepartureId,'DEMO-RECOVERY-002');assert.equal(b.body.caseSnapshot.recoveryDepartureId,'DEMO-RECOVERY-002');assert.equal(b.body.entitlements[0].status,'PROVABLY_INACTIVE');assert.notEqual(a.body.capacity.revision,b.body.capacity.revision);
  assert.notEqual((await read('DEMO-UNKNOWN-999')).status,200);assert.equal(canonical(await f.repo.read()),before);
});

test('second-pool online authorization commits only its own capacity',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  const input=await bundle(f.repo,[envelope(issuer,'PAX-SECOND-TRANSACTION')],pub,'DEMO-RECOVERY-002');
  const {createOnlineRecoveryApi,configuredOnlineRecoveryCapabilities}=await import('../v5/online-api.js'),operatorToken='second-pool-api-operator-credential-12345',api=createOnlineRecoveryApi({repository:f.repo,privateKey:issuer.privateKey,operatorToken,gateToken:'second-pool-api-gate-credential-12345678',now:()=>NOW}),beforeApi=canonical(await f.repo.read());
  assert.deepEqual(configuredOnlineRecoveryCapabilities(f.config),['DEMO-RECOVERY-001','DEMO-RECOVERY-002']);assert.deepEqual(configuredOnlineRecoveryCapabilities({...f.config,departures:f.config.departures.filter(d=>d.id!=='DEMO-RECOVERY-001')}),[]);assert.deepEqual(configuredOnlineRecoveryCapabilities({...f.config,schema:'WRONG'}),[]);
  const blocked=await api({method:'POST',path:'/api/v3/online/authorizations',headers:{'x-demo-operator-token':operatorToken},body:JSON.stringify({...input,allowConfiguredDeparture:true})});assert.equal(blocked.status,400);assert.equal(blocked.body.errorCode,'CLIENT_CAPABILITY_FLAG_UNSUPPORTED');assert.equal(canonical(await f.repo.read()),beforeApi);
  assert.equal((await api({method:'POST',path:'/api/v3/online/authorizations',body:JSON.stringify(input)})).status,403);
  const apiCall=value=>api({method:'POST',path:'/api/v3/online/authorizations',headers:{'x-demo-operator-token':operatorToken},body:JSON.stringify(value)});
  assert.equal((await apiCall({...input,operationId:randomUUID(),recoveryDepartureId:'DEMO-MISSING'})).body.errorCode,'ONLINE_RECOVERY_DEPARTURE_NOT_ENABLED');
  assert.equal((await apiCall({...input,operationId:randomUUID(),expectedConfigurationIdentity:{...input.expectedConfigurationIdentity,digest:'0'.repeat(64)}})).body.errorCode,'STALE_CONFIGURATION_IDENTITY');
  const wrongOriginal=structuredClone(input);wrongOriginal.operationId=randomUUID();wrongOriginal.entitlements[0].envelope.payload.departureId='DEMO-RECOVERY-001';assert.equal((await apiCall(wrongOriginal)).body.errorCode,'SIGNED_PASSENGER_BINDING_MISMATCH');
  const apiResult=await api({method:'POST',path:'/api/v3/online/authorizations',headers:{'x-demo-operator-token':operatorToken},body:JSON.stringify(input)});assert.equal(apiResult.status,200,JSON.stringify(apiResult));const result=apiResult.body;assert.equal(result.accepted,true,JSON.stringify(result));
  assert.equal(result.recoveryDepartureId,'DEMO-RECOVERY-002');assert.equal(result.configurationIdentity.departureId,'DEMO-RECOVERY-002');assert.equal(result.capacity.departureId,'DEMO-RECOVERY-002');assert.equal(result.passengers[0].configurationIdentity.departureId,'DEMO-RECOVERY-002');
  const state=await f.repo.read();assert.equal(recoveryPoolAvailability(state,f.repo.capacityConfig,'DEMO-RECOVERY-001').available,3);assert.equal(recoveryPoolAvailability(state,f.repo.capacityConfig,'DEMO-RECOVERY-002').available,2);assert.equal(state.passengerRecoveryOperations[input.operationId].result.authorizationId,result.authorizationId);
  const issuance={operationId:randomUUID(),authorizationId:result.authorizationId},issued=await f.repo.issueRecoveryPasses(issuance,issuer.privateKey,pub,NOW);assert.equal(issued.accepted,true,JSON.stringify(issued));assert.equal(issued.passes[0].payload.configurationIdentity.departureId,'DEMO-RECOVERY-002');
  const keys=await createGateKeys(),enrollment=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-002'},NOW),device=await f.repo.enrollDevice(enrollment.challengeId,keys.publicKey,await proveEnrollment(enrollment,keys.privateKey),NOW+1),request={operationId:randomUUID(),authorizationId:result.authorizationId,gateId:'A',deviceId:device.deviceId};
  const wrongKeys=await createGateKeys(),wrongChallenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW),wrongDevice=await f.repo.enrollDevice(wrongChallenge.challengeId,wrongKeys.publicKey,await proveEnrollment(wrongChallenge,wrongKeys.privateKey),NOW+1);
  assert.equal((await f.repo.commitOnlineRecoveryHandoff({...request,operationId:randomUUID(),deviceId:wrongDevice.deviceId},issuer.privateKey,pub,NOW)).errorCode,'RECOVERY_DESTINATION_NOT_ELIGIBLE');assert.equal((await f.repo.commitOnlineRecoveryHandoff({...request,operationId:randomUUID(),gateId:'B'},issuer.privateKey,pub,NOW)).errorCode,'RECOVERY_DESTINATION_NOT_ELIGIBLE');
  const handoff=await f.repo.commitOnlineRecoveryHandoff(request,issuer.privateKey,pub,NOW);assert.equal(handoff.accepted,true,JSON.stringify(handoff));assert.equal(handoff.handoffs[0].payload.recoveryDepartureId,'DEMO-RECOVERY-002');
  const staleInput=await bundle(f.repo,[envelope(issuer,'PAX-SECOND-STALE')],pub,'DEMO-RECOVERY-002');
  const next=structuredClone(f.config);next.revision=2;next.departures[2].timetable.departAt=76;next.departures[2].timetable.arrivalMin=101;next.departures[2].timetable.arrivalMax=101;await f.repo.updateVersionedConfiguration(next,1);
  assert.equal((await f.repo.authorizeOnlinePassengerRecovery(staleInput,pub,AT,{allowConfiguredDeparture:true})).errorCode,'STALE_CONFIGURATION_IDENTITY');
  const authRetry=await f.repo.authorizeOnlinePassengerRecovery(input,pub,AT,{allowConfiguredDeparture:true});assert.equal(authRetry.retry,true);assert.deepEqual(authRetry.configurationIdentity,result.configurationIdentity);const retryViaApi=await apiCall(input);assert.equal(retryViaApi.status,200);assert.equal(retryViaApi.body.retry,true);assert.deepEqual(retryViaApi.body.configurationIdentity,result.configurationIdentity);assert.equal((await apiCall({...input,recoveryDepartureId:'DEMO-MISSING'})).body.errorCode,'OPERATION_ID_CONFLICT');assert.equal((await f.repo.authorizeOnlinePassengerRecovery({...input,recoveryDepartureId:'DEMO-RECOVERY-001'},pub,AT,{allowConfiguredDeparture:true})).errorCode,'OPERATION_ID_CONFLICT');assert.deepEqual((await f.repo.issueRecoveryPasses(issuance,issuer.privateKey,pub,NOW)).passes,issued.passes);assert.deepEqual((await f.repo.commitOnlineRecoveryHandoff(request,issuer.privateKey,pub,NOW)).handoffs,handoff.handoffs);
  const {ONLINE_CHALLENGE_DOMAIN}=await import('../v5/online-admission.js'),challenge=await f.repo.createOnlineRecoveryAdmissionChallenge({deviceId:device.deviceId,handoffId:handoff.handoffs[0].payload.handoffId},NOW+1);assert.equal(challenge.accepted,true,JSON.stringify(challenge));
  const operationId=randomUUID(),message=new TextEncoder().encode(`${ONLINE_CHALLENGE_DOMAIN}\n${canonical({challenge:challenge.challenge,operationId,pass:issued.passes[0]})}`),signature=Buffer.from(await crypto.subtle.sign('Ed25519',keys.privateKey,message)).toString('base64'),admission={operationId,challengeId:challenge.challenge.challengeId,pass:issued.passes[0],signature};
  await f.repo.mutate(state=>{state.devices[device.deviceId].enrollmentRevision=2;});assert.equal((await f.repo.commitOnlineRecoveryAdmission(admission,issuer.privateKey,pub,NOW+2)).errorCode,'ONLINE_ADMISSION_SCOPE_INVALID');await f.repo.mutate(state=>{state.devices[device.deviceId].enrollmentRevision=1;delete state.configurationHistory[1];});assert.equal((await f.repo.commitOnlineRecoveryAdmission(admission,issuer.privateKey,pub,NOW+2)).errorCode,'ONLINE_ADMISSION_HISTORY_INVALID');await f.repo.mutate(state=>{state.configurationHistory[1]=structuredClone(f.config);});
  const admitted=await f.repo.commitOnlineRecoveryAdmission(admission,issuer.privateKey,pub,NOW+2);assert.equal(admitted.accepted,true,JSON.stringify(admitted));assert.equal(admitted.receipt.payload.configurationIdentity.departureId,'DEMO-RECOVERY-002');
  const assurance=await f.repo.getV2RecoveryAssurance(result.authorizationId);assert.equal(assurance.passengers[0].status,'ADMITTED_ONLINE');assert.equal(assurance.capacity.committed,1);assert.equal(assurance.capacity.available,2);assert.equal(assurance.capacity.conserved,true);
  const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());assert.deepEqual((await reopened.commitOnlineRecoveryAdmission(admission,issuer.privateKey,pub,NOW+3)).receipt,admitted.receipt);const restartedAuth=await reopened.authorizeOnlinePassengerRecovery(input,pub,AT,{allowConfiguredDeparture:true});assert.equal(restartedAuth.retry,true);assert.deepEqual(restartedAuth.configurationIdentity,result.configurationIdentity);assert.deepEqual((await reopened.issueRecoveryPasses(issuance,issuer.privateKey,pub,NOW)).passes,issued.passes);assert.deepEqual((await reopened.commitOnlineRecoveryHandoff(request,issuer.privateKey,pub,NOW)).handoffs,handoff.handoffs);
});

test('staged online authorizations race in separate processes for each independent final seat',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'});await closeA(f.repo,pub);
  for(const [target,prefix] of [['DEMO-RECOVERY-001','PAX-RACE-ONE'],['DEMO-RECOVERY-002','PAX-RACE-TWO']]){const initial=await bundle(f.repo,[envelope(issuer,`${prefix}-A`),envelope(issuer,`${prefix}-B`)],pub,target);const result=await f.repo.authorizeOnlinePassengerRecovery(initial,pub,AT,{allowConfiguredDeparture:true});assert.equal(result.accepted,true,JSON.stringify(result));}
  const jobs=[];for(const [target,prefix] of [['DEMO-RECOVERY-001','PAX-RACE-X'],['DEMO-RECOVERY-002','PAX-RACE-Y']])for(const suffix of ['A','B']){const input=await bundle(f.repo,[envelope(issuer,`${prefix}-${suffix}`)],pub,target);jobs.push({mode:'authorize-online-staged',payload:{input,publicKey:pub,at:AT}});}
  const results=await raceWorkers(f,jobs);for(const offset of [0,2]){assert.equal(results.slice(offset,offset+2).filter(x=>x.accepted).length,1,JSON.stringify(results));assert.equal(results.slice(offset,offset+2).filter(x=>!x.accepted).length,1,JSON.stringify(results));}
  const state=await f.repo.read();for(const target of ['DEMO-RECOVERY-001','DEMO-RECOVERY-002']){const pool=recoveryPoolAvailability(state,f.repo.capacityConfig,target);assert.equal(pool.committed,3);assert.equal(pool.available,0);assert.equal(pool.conserved,true);}assert.equal(Object.keys(state.passengerRecoveryAuthorizations).length,4);
});

test('read-only online gate scope derives both departures from enrolled devices and retained history',async t=>{
  const f=await fixture(t),issuer=generateKeyPairSync('ed25519'),gateToken='gate-scope-test-credential-123456789',operatorToken='gate-scope-test-operator-123456789',devices=[];
  for(const departureId of ['DEMO-RECOVERY-001','DEMO-RECOVERY-002']){const keys=await createGateKeys(),challenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId},NOW);devices.push(await f.repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1));}
  const {createOnlineRecoveryApi}=await import('../v5/online-api.js'),api=createOnlineRecoveryApi({repository:f.repo,privateKey:issuer.privateKey,operatorToken,gateToken,now:()=>NOW});
  const requestFor=d=>({deviceId:d.deviceId,devicePublicKey:d.publicKey,enrollmentEpoch:d.enrollmentRevision,gateId:d.gateId,departureId:d.departureId,storeId:d.storeId,configurationIdentity:d.configurationIdentity});
  const post=(body,token=gateToken)=>api({method:'POST',path:'/api/v3/online/gate-scope',headers:{'x-demo-gate-token':token},body:JSON.stringify(body)});
  assert.equal((await post(requestFor(devices[0]),operatorToken)).status,403);
  const {bindOnlineScopeToWorkspace,workspaceKey}=await import('../web/workspace.js');
  const before=canonical(await f.repo.read());for(const device of devices){const input=requestFor(device),res=await post(input);assert.equal(res.status,200,JSON.stringify(res));assert.equal(res.body.authority,'CENTRAL_READ_ONLY_NOT_ADMISSION_AUTHORIZATION');assert.equal(res.body.scope.departureId,device.departureId);assert.equal(res.body.scope.storeId,f.repo.storeId);assert.equal(res.body.scope.gateAllocation,10);assert.equal(res.body.scope.departureCapacity,20);assert.equal(res.body.scope.recoveryPool,3);
    const meta={workspaceId:randomUUID(),gateId:device.gateId,departureId:device.departureId,deviceId:device.deviceId,enrollmentRevision:device.enrollmentRevision,allocationVersion:1,assigned:10,closed:false},bound=bindOnlineScopeToWorkspace(meta,device,res.body.scope,meta.workspaceId);assert.equal(bound.onlineScope.departureId,device.departureId);assert.notEqual(workspaceKey('A','DEMO-RECOVERY-001'),workspaceKey('A','DEMO-RECOVERY-002'));assert.throws(()=>bindOnlineScopeToWorkspace({...meta,assigned:11},device,res.body.scope,meta.workspaceId),/ONLINE_GATE_SCOPE_MISMATCH/);assert.throws(()=>bindOnlineScopeToWorkspace({...meta,closed:true},device,res.body.scope,meta.workspaceId),/ONLINE_GATE_SCOPE_MISMATCH/);assert.throws(()=>bindOnlineScopeToWorkspace(meta,device,{...res.body.scope,storeId:randomUUID()},meta.workspaceId),/ONLINE_GATE_SCOPE_MISMATCH/);assert.throws(()=>bindOnlineScopeToWorkspace(meta,device,{...res.body.scope,enrollmentEpoch:2},meta.workspaceId),/ONLINE_GATE_SCOPE_MISMATCH/);assert.throws(()=>bindOnlineScopeToWorkspace(meta,device,{...res.body.scope,deviceId:randomUUID()},meta.workspaceId),/ONLINE_GATE_SCOPE_MISMATCH/);assert.throws(()=>bindOnlineScopeToWorkspace(meta,device,{...res.body.scope,departureId:'DEMO-WINTER-001'},meta.workspaceId),/ONLINE_GATE_SCOPE_MISMATCH/);
    for(const wrong of [{deviceId:randomUUID()},{devicePublicKey:'wrong'},{enrollmentEpoch:2},{gateId:'B'},{departureId:device.departureId==='DEMO-RECOVERY-001'?'DEMO-RECOVERY-002':'DEMO-RECOVERY-001'},{storeId:randomUUID()},{configurationIdentity:{...device.configurationIdentity,digest:'0'.repeat(64)}}])assert.equal((await post({...input,...wrong})).status,409);}
  assert.equal(canonical(await f.repo.read()),before);
  await f.repo.mutate(state=>{state.devices[devices[1].deviceId].enrollmentRevision=2;});assert.equal((await post(requestFor(devices[1]))).body.errorCode,'GATE_SCOPE_MISMATCH');await f.repo.mutate(state=>{state.devices[devices[1].deviceId].enrollmentRevision=1;state.devices[devices[1].deviceId].gateClosed=true;});assert.equal((await post(requestFor(devices[1]))).body.errorCode,'GATE_SCOPE_MISMATCH');await f.repo.mutate(state=>{delete state.devices[devices[1].deviceId].gateClosed;});
  const config=structuredClone(f.config);config.revision=2;config.departures[2].timetable.departAt=76;config.departures[2].timetable.arrivalMin=101;config.departures[2].timetable.arrivalMax=101;await f.repo.updateVersionedConfiguration(config,1);
  const reopened=new SqliteLocalRepository(f.path);t.after(()=>reopened.close());for(const device of devices){const result=await reopened.getOnlineGateScope(requestFor(device));assert.equal(result.accepted,true);assert.equal(result.scope.configurationIdentity.revision,1);assert.equal(result.scope.currentConfigurationIdentity.revision,2);}
  await reopened.mutate(state=>{delete state.configurationHistory[1];});assert.equal((await reopened.getOnlineGateScope(requestFor(devices[1]))).errorCode,'GATE_SCOPE_HISTORY_UNAVAILABLE');
  await reopened.mutate(state=>{state.configurationHistory[1]=structuredClone(f.config);state.configurationHistory[1].departures[2].timetable.departAt++;});assert.equal((await reopened.getOnlineGateScope(requestFor(devices[1]))).errorCode,'GATE_SCOPE_HISTORY_UNAVAILABLE');
});
