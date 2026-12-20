import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonical } from '../shared.js';
import { CONFIG, RECOVERY_DEMO_CONFIG, validateConfig } from '../config.js';
import { LocalRepository } from '../local-repository.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { planRecoveryOptions } from '../v5/recovery-options.js';

const NOW=Date.parse('2026-12-19T12:00:00Z');
const alternate={id:'DEMO-RECOVERY-002',capacity:20,allocationVersion:1,gates:[{id:'A',allocation:10},{id:'B',allocation:7}],recoveryPool:3,gateGroups:{A:['A'],B:['B'],BOTH:['A','B']}};
const config=validateConfig({departures:[CONFIG.departures[0],RECOVERY_DEMO_CONFIG.departures[0],alternate]});
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'ys-v5c-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const repo=new LocalRepository(join(dir,'state.json'),config),other=new LocalRepository(join(dir,'state.json'),config);
  const issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'}),devices=[];
  for(const gateId of ['A','B']){const keys=await createGateKeys(),challenge=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'},NOW);const device=await repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1);devices.push({gateId,keys,device});}
  const entitlements=['A','B'].map((gateId,i)=>{const passengerId=`PAX-OPTIONS-${gateId}`,payload={version:1,keyId:'demo-1',passId:`YS-OPTIONS-${gateId}`,departureId:'DEMO-WINTER-001',allocationVersion:1,allowedGates:[gateId],expiresAt:NOW+86400000,recoveryPassengerId:passengerId};return {passengerId,envelope:{payload,signature:sign(null,Buffer.from(canonical(payload)),issuer.privateKey).toString('base64')}};});
  const group={id:'FAMILY-OPTIONS',passengerIds:entitlements.map(x=>x.passengerId),policy:'KEEP_TOGETHER',requiredAssistance:['ASSISTED'],readyAt:0,deadline:90};
  const scenario={source:'SYNTHETIC_SCENARIO',originalDepartureId:'DEMO-WINTER-001',departures:[
    {id:'DEMO-WINTER-001',origin:'ORIGIN',destination:'TRANSFER',departAt:0,arrivalMin:30,arrivalMax:50,status:'DELAYED',assistance:['ASSISTED']},
    {id:'DEMO-RECOVERY-001',origin:'TRANSFER',destination:'DESTINATION',departAt:45,arrivalMin:70,arrivalMax:70,status:'CONFIRMED',assistance:['ASSISTED']},
    {id:'DEMO-RECOVERY-002',origin:'TRANSFER',destination:'DESTINATION',departAt:75,arrivalMin:100,arrivalMax:100,status:'CONFIRMED',assistance:['ASSISTED']}
  ],connections:[{from:'DEMO-WINTER-001',to:'DEMO-RECOVERY-001',minTransfer:10},{from:'DEMO-WINTER-001',to:'DEMO-RECOVERY-002',minTransfer:10}],groups:[group]};
  const acquisition={deadlineAt:NOW+10000,gates:{A:{cost:2,delayMs:3000},B:{cost:3,delayMs:5000}}};
  async function finish(gateId,admit=false){const {device,keys}=devices.find(x=>x.gateId===gateId);let sequence=1,head=null,admissionId=null;
    if(admit){const envelope=entitlements.find(x=>x.envelope.payload.allowedGates[0]===gateId).envelope,eventId=randomUUID(),event={eventId,departureId:'DEMO-WINTER-001',gateId,passId:envelope.payload.passId,kind:'VERIFIED',occurredAt:new Date(NOW).toISOString(),envelope};const record=await signHistoryEvent(device,keys.privateKey,sequence++,head,'VERIFIED',event);assert.equal((await repo.applySignedBatch([record],pub)).results[0].verification,'VALID_EVENT');head=record.digest;admissionId=eventId;}
    const close=await signHistoryEvent(device,keys.privateKey,sequence++,head,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});assert.equal((await repo.applySignedBatch([close],pub)).results[0].verification,'VALID_EVENT');
    const assigned=CONFIG.departures[0].gates.find(x=>x.id===gateId).allocation,cp={gateId,departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned,revision:1,closed:true,physical:admit?1:0,verified:admit?1:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:admissionId?[admissionId]:[],at:new Date(NOW).toISOString()};
    const anchor=await signHistoryEvent(device,keys.privateKey,sequence,close.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});assert.equal((await repo.applySignedBatch([anchor],pub)).results[0].verification,'VALID_EVENT');assert.equal((await repo.putCheckpoint({...cp,deviceId:device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:sequence,historyDigest:anchor.digest})).status,'CHECKPOINT_STORED');}
  const plan=(overrides={})=>planRecoveryOptions({repository:repo,scenario,entitlements,issuerPublicKey:pub,evaluatedAt:NOW,acquisition,...overrides});
  return {repo,other,issuer,pub,entitlements,scenario,acquisition,plan,finish};
}

test('complementary signed evidence yields shared-cost conditional bundles, then M2-verified later option',async t=>{
  const f=await fixture(t),before=JSON.stringify(await f.repo.read()),input=structuredClone(f.scenario),result=await f.plan();
  assert.equal(result.status,'INCOMPLETE');assert.equal(result.candidates.length,2);
  assert.deepEqual(result.candidates.map(x=>x.status),['CONDITIONAL','CONDITIONAL']);
  assert.equal(result.candidates[0].bundle.declaredCost,5);assert.equal(result.candidates[1].bundle.declaredCost,5);
  assert.equal(result.candidates[0].obligations.length,2);assert.equal(result.candidates[1].obligations.length,2);
  assert.equal(JSON.stringify(await f.repo.read()),before);assert.deepEqual(f.scenario,input);
  await f.finish('A');await f.finish('B');
  const current=await f.plan();assert.equal(current.status,'COMPLETE');
  assert.equal(current.ranked[0].departureId,'DEMO-RECOVERY-002');assert.equal(current.ranked[0].status,'VERIFIED_ADVISORY');assert.equal(current.ranked[0].verificationStatus,'VERIFIED_FEASIBLE');
  const arrivalWorlds=Array.from({length:21},(_,i)=>30+i),robust= f.scenario.departures.slice(1).filter(d=>arrivalWorlds.every(arrival=>arrival+10<=d.departAt)&&d.id!=='DEMO-WINTER-001');
  assert.deepEqual(robust.map(x=>x.id),['DEMO-RECOVERY-002']);
  assert.equal(current.candidates[0].status,'DEFERRED');assert.equal(current.candidates[0].connectionStatus,'POSSIBLE_ONLY');
  assert.equal(current.candidates.every(x=>x.confirmedAvailable===3&&x.committed===0),true);
  await f.other.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-WINTER-001'});
  assert.equal((await f.repo.validateRecoveryCaseSnapshot(current.caseSnapshot)).status,'STALE');
});

test('signed original admission defers both alternatives without creating seats',async t=>{
  const f=await fixture(t);await f.finish('A');await f.finish('B',true);
  const result=await f.plan();assert.equal(result.status,'COMPLETE');assert.equal(result.candidates.every(x=>x.status==='DEFERRED'&&x.reasonCodes.includes('ORIGINAL_ENTITLEMENT_CONSUMED')),true);
  assert.equal(result.candidates.every(x=>x.confirmedAvailable===3),true);
});

test('group, assistance, configured capacity and bounded search fail closed',async t=>{
  const f=await fixture(t);
  assert.equal((await f.plan({maxEvaluations:1})).status,'SEARCH_INCOMPLETE');
  const mismatch=structuredClone(f.scenario);mismatch.groups[0].passengerIds=['PAX-OPTIONS-A'];
  assert.equal((await f.plan({scenario:mismatch})).status,'UNSUPPORTED');
  const differentOrigin=structuredClone(f.entitlements),payload=differentOrigin[0].envelope.payload;payload.departureId='DEMO-RECOVERY-001';differentOrigin[0].envelope.signature=sign(null,Buffer.from(canonical(payload)),f.issuer.privateKey).toString('base64');
  assert.equal((await f.plan({entitlements:differentOrigin})).reasonCode,'ORIGINAL_DEPARTURE_BINDING_MISMATCH');
  const needs=structuredClone(f.scenario);needs.groups[0].requiredAssistance=['WHEELCHAIR'];
  assert.equal((await f.plan({scenario:needs})).candidates.every(x=>x.status==='INFEASIBLE'),true);
  const noPool=structuredClone(f.scenario);noPool.departures[2].id='DEMO-UNCONFIGURED';noPool.connections[1].to='DEMO-UNCONFIGURED';
  const result=await f.plan({scenario:noPool});assert.equal(result.candidates.length,1);assert.equal(result.candidates[0].departureId,'DEMO-RECOVERY-001');
  const downstream=structuredClone(f.scenario);downstream.departures.push({id:'DEMO-DOWNSTREAM',origin:'DESTINATION',destination:'FINAL',departAt:110,arrivalMin:130,arrivalMax:130,status:'UNCERTAIN',assistance:[]});downstream.connections.push({from:'DEMO-RECOVERY-002',to:'DEMO-DOWNSTREAM',minTransfer:10});
  const linked=await f.plan({scenario:downstream});assert.deepEqual(linked.candidates.find(x=>x.departureId==='DEMO-RECOVERY-002').downstream,[{from:'DEMO-RECOVERY-002',to:'DEMO-DOWNSTREAM',status:'GUARANTEED',reasonCode:null}]);
});

test('wrong issuer and an interleaved participating write cannot yield verified advice',async t=>{
  const f=await fixture(t);await f.finish('A');await f.finish('B');
  const alien=generateKeyPairSync('ed25519').publicKey;
  const wrong=await f.plan({issuerPublicKey:alien});assert.equal(wrong.candidates.some(x=>x.status==='VERIFIED_ADVISORY'),false);
  const read=f.repo.readConsistentJourneyState.bind(f.repo);
  f.repo.readConsistentJourneyState=async()=>{const state=await read();await f.other.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-WINTER-001'});return state;};
  const raced=await f.plan();assert.equal(raced.status,'STALE');assert.equal(raced.candidates.length,0);
});
