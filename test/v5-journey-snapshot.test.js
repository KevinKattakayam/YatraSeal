import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { LocalRepository } from '../local-repository.js';
import { canonical } from '../shared.js';
import { analyzeLocalJourney } from '../v5/journey-snapshot.js';
import { analyzeJourneyGraph } from '../v5/journey-graph.js';

const issuer=generateKeyPairSync('ed25519');
function entitlement(passengerId,gateId='A') {
  const payload={version:1,keyId:'demo-1',passId:`YS-${passengerId}`,departureId:'DEMO-WINTER-001',allowedGates:[gateId],recoveryPassengerId:passengerId,expiresAt:Date.now()+7200000};
  return {passengerId,envelope:{payload,signature:sign(null,Buffer.from(canonical(payload)),issuer.privateKey).toString('base64')}};
}
const family=()=>[entitlement('PAX-SYN-A'),entitlement('PAX-SYN-B','B')];
const graphDeparture=row=>({...row,confirmedCapacity:0,uncertainCapacity:0});
function scenario(passengerIds=['PAX-SYN-A','PAX-SYN-B']){return {source:'SYNTHETIC_SCENARIO',originalDepartureId:'DEMO-WINTER-001',departures:[
  {id:'DEMO-WINTER-001',origin:'ORIGIN',destination:'TRANSFER',departAt:0,arrivalMin:30,arrivalMax:50,status:'DELAYED',assistance:['ASSISTED'],confirmedCapacity:9999},
  {id:'DEMO-RECOVERY-001',origin:'TRANSFER',destination:'DESTINATION',departAt:45,arrivalMin:70,arrivalMax:70,status:'CONFIRMED',assistance:['ASSISTED'],confirmedCapacity:9999},
  {id:'DEMO-LATER-UNCONFIGURED',origin:'TRANSFER',destination:'DESTINATION',departAt:75,arrivalMin:100,arrivalMax:100,status:'UNCERTAIN',assistance:['ASSISTED'],confirmedCapacity:9999}
],connections:[{from:'DEMO-WINTER-001',to:'DEMO-RECOVERY-001',minTransfer:10},{from:'DEMO-WINTER-001',to:'DEMO-LATER-UNCONFIGURED',minTransfer:10}],groups:[{id:'FAMILY',passengerIds,policy:'KEEP_TOGETHER',requiredAssistance:['ASSISTED'],readyAt:0,deadline:90}]};}
async function fixture(t){const dir=await mkdtemp(join(tmpdir(),'ys-v5b-'));t.after(()=>rm(dir,{recursive:true,force:true}));const path=join(dir,'state.json');return {repo:new LocalRepository(path),other:new LocalRepository(path)};}

test('V3 snapshot excludes uncertain gate rights and ignores caller capacity totals',async t=>{
  const {repo}=await fixture(t), entitlements=family(), input=scenario(), before=JSON.stringify(await repo.read());
  const result=await analyzeLocalJourney({repository:repo,scenario:input,entitlements,issuerPublicKey:issuer.publicKey});
  assert.equal(result.status,'INCOMPLETE');
  assert.equal(result.snapshot.graph.connections.find(x=>x.to==='DEMO-RECOVERY-001').status,'POSSIBLE_ONLY');
  assert.equal(result.snapshot.graph.alternatives.find(x=>x.departureId==='DEMO-RECOVERY-001').status,'CONDITIONAL');
  assert.equal(result.snapshot.graph.connections.find(x=>x.to==='DEMO-LATER-UNCONFIGURED').status,'GUARANTEED');
  const original=result.snapshot.departures.find(x=>x.departureId==='DEMO-WINTER-001').capacity;
  const recovery=result.snapshot.departures.find(x=>x.departureId==='DEMO-RECOVERY-001').capacity;
  assert.equal(original.physicalTotal,20);assert.equal(original.uncertainGateConsumption,20);assert.equal(original.centralRecoveryAvailable,0);
  assert.equal(recovery.physicalTotal,20);assert.equal(recovery.gateOwned,17);assert.equal(recovery.recoveryPoolConfigured,3);assert.equal(recovery.centralRecoveryAvailable,3);
  assert.equal(result.snapshot.departures.find(x=>x.departureId==='DEMO-LATER-UNCONFIGURED').capacity,null);
  assert.equal(result.snapshot.graph.alternatives.find(x=>x.departureId==='DEMO-LATER-UNCONFIGURED').status,'UNKNOWN');
  assert.equal(result.snapshot.graph.alternatives.find(x=>x.departureId==='DEMO-RECOVERY-001').status,'CONDITIONAL');
  assert.equal(JSON.stringify(await repo.read()),before);assert.equal(input.departures[1].confirmedCapacity,9999);
  assert.equal(Object.isFrozen(result.snapshot.departures[0].capacity),true);
});

test('actual accepted admission consumes original entitlement and creates no recovery seat',async t=>{
  const {repo}=await fixture(t), entitlements=family(), input=scenario();
  const before=await analyzeLocalJourney({repository:repo,scenario:input,entitlements,issuerPublicKey:issuer.publicKey});
  const event={eventId:randomUUID(),passId:entitlements[0].envelope.payload.passId,departureId:'DEMO-WINTER-001',gateId:'A',kind:'VERIFIED',occurredAt:new Date().toISOString(),envelope:entitlements[0].envelope};
  assert.equal((await repo.applyBatch([event])).results[0].status,'SYNCED_OK');
  assert.equal((await repo.validateRecoveryCaseSnapshot(before.snapshot.caseSnapshot)).status,'STALE');
  const after=await analyzeLocalJourney({repository:repo,scenario:input,entitlements,issuerPublicKey:issuer.publicKey});
  assert.equal(after.snapshot.entitlements[0].status,'CONSUMED');
  assert.equal(after.snapshot.graph.alternatives.find(x=>x.departureId==='DEMO-RECOVERY-001').status,'BLOCKED');
  assert.equal(after.snapshot.departures.find(x=>x.departureId==='DEMO-RECOVERY-001').capacity.centralRecoveryAvailable,3);
});

test('separate repository handles in one process invalidate a journey after concurrent participating writes',async t=>{
  const {repo,other}=await fixture(t), entitlements=family();
  const result=await analyzeLocalJourney({repository:repo,scenario:scenario(),entitlements,issuerPublicKey:issuer.publicKey});
  await Promise.all(['A','B'].map((gateId,i)=>[repo,other][i].createDeviceChallenge({deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'})));
  const fence=await repo.validateRecoveryCaseSnapshot(result.snapshot.caseSnapshot);
  assert.equal(fence.status,'STALE');assert.deepEqual(fence.changedSources,['challenges']);
});

test('competing groups share the same three confirmed recovery seats',async t=>{
  const {repo}=await fixture(t), entitlements=[...family(),entitlement('PAX-SYN-C'),entitlement('PAX-SYN-D','B')], input=scenario();
  input.groups.push({id:'FAMILY_TWO',passengerIds:['PAX-SYN-C','PAX-SYN-D'],policy:'KEEP_TOGETHER',requiredAssistance:['ASSISTED'],readyAt:0,deadline:90});
  const result=await analyzeLocalJourney({repository:repo,scenario:input,entitlements,issuerPublicKey:issuer.publicKey});
  const recovery=result.snapshot.graph.alternatives.filter(x=>x.departureId==='DEMO-RECOVERY-001');
  assert.equal(recovery.length,2);assert.ok(recovery.every(x=>x.status==='CONDITIONAL'&&x.capacityShared&&x.reasonCodes.includes('SHARED_DEPARTURE_RIGHTS_NOT_RESERVED')));
  assert.equal(result.snapshot.departures.find(x=>x.departureId==='DEMO-RECOVERY-001').capacity.centralRecoveryAvailable,3);
});

test('small independent arrival-world oracle agrees on guaranteed, possible and missed',()=>{
  const base=scenario();
  for(let earliest=20;earliest<=25;earliest++)for(let latest=earliest;latest<=30;latest++)for(let departure=20;departure<=40;departure+=5){
    const input={source:'SYNTHETIC_SCENARIO',departures:[graphDeparture({...base.departures[0],arrivalMin:earliest,arrivalMax:latest}),graphDeparture({...base.departures[1],departAt:departure,arrivalMin:departure+10,arrivalMax:departure+10})],connections:[{from:'DEMO-WINTER-001',to:'DEMO-RECOVERY-001',minTransfer:10}],groups:base.groups};
    const observed=analyzeJourneyGraph(input).connections[0].status;
    const worlds=Array.from({length:latest-earliest+1},(_,i)=>earliest+i+10<=departure);
    const expected=worlds.every(Boolean)?'GUARANTEED':worlds.some(Boolean)?'POSSIBLE_ONLY':'MISSED';
    assert.equal(observed,expected,`${earliest}-${latest}, depart ${departure}`);
  }
});

test('missing times, cycle, malformed group and unsupported source fail closed',()=>{
  const input=scenario();input.departures=input.departures.map(graphDeparture);input.departures[0].arrivalMin=null;input.departures[0].arrivalMax=null;
  assert.equal(analyzeJourneyGraph(input).connections[0].status,'UNKNOWN');
  input.departures[0].arrivalMax=50;assert.equal(analyzeJourneyGraph(input).status,'UNSUPPORTED');
  const duplicate=scenario();duplicate.departures=duplicate.departures.map(graphDeparture);duplicate.groups.push({...duplicate.groups[0],id:'OTHER'});assert.equal(analyzeJourneyGraph(duplicate).reasonCode,'DUPLICATE_GROUP_OR_PASSENGER');
});
