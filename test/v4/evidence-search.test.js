import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalRepository } from '../../local-repository.js';
import { canonical } from '../../shared.js';
import { CONFIG } from '../../config.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../../gate-identity.js';
import { checkpointContent } from '../../assurance.js';
import { composeTrustedV3Evidence } from '../../v4/trusted-evidence.js';
import { extractEvidenceObligations, searchEvidenceBundles, verifyAfterEvidence } from '../../v4/evidence-search.js';
import { createEvidenceSearchService } from '../../v4/evidence-search-service.js';

const NOW=Date.parse('2026-12-19T12:00:00.000Z');
async function setup() {
  const dir=await mkdtemp(join(tmpdir(),'ys-evidence-search-')), repo=new LocalRepository(join(dir,'state.json'));
  const issuer=generateKeyPairSync('ed25519'), pub=issuer.publicKey.export({type:'spki',format:'pem'});
  const devices=[];
  for(const gateId of ['A','B']) {
    const keys=await createGateKeys(), challenge=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'},NOW);
    const device=await repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1);
    devices.push({gateId,keys,device});
  }
  const entitlements=['A','B'].map((gateId,i)=>{
    const passengerId=`PAX-SEARCH-${gateId}`, payload={version:1,keyId:'demo-1',passId:`YS-SEARCH-${gateId}`,departureId:'DEMO-WINTER-001',allocationVersion:1,allowedGates:[gateId],expiresAt:NOW+86400000,recoveryPassengerId:passengerId};
    return {passengerId,envelope:{payload,signature:sign(null,Buffer.from(canonical(payload)),issuer.privateKey).toString('base64')}};
  });
  const candidate={decisionId:randomUUID(),departureId:'DEMO-RECOVERY-001',assignments:entitlements.map(x=>({passengerId:x.passengerId,originalEntitlementRef:x.envelope.payload.passId,recoveryDepartureId:'DEMO-RECOVERY-001',groupId:'GROUP-SEARCH'})),groups:[{groupId:'GROUP-SEARCH',policy:'KEEP_TOGETHER',members:entitlements.map(x=>x.passengerId)}],unassignedPassengerIds:[],constraints:entitlements.map(x=>({passengerId:x.passengerId,readyAt:0,departureAt:10,deadline:100,maxWaitMs:100,requiredAssistance:[],availableAssistance:[]})),deviceScope:null,validUntil:NOW+60000};
  const compose=(at=NOW)=>composeTrustedV3Evidence({repository:repo,departureId:'DEMO-RECOVERY-001',entitlements,trustedIssuerKeys:new Map([['demo-1',pub]]),evaluatedAt:at});
  async function finish(gateId,admit=false) {
    const {device,keys}=devices.find(x=>x.gateId===gateId);
    let sequence=1, head=null, admissionId=null;
    if(admit){ const eventId=randomUUID(),envelope=entitlements.find(x=>x.envelope.payload.allowedGates[0]===gateId).envelope; const event={eventId,departureId:'DEMO-WINTER-001',gateId,passId:envelope.payload.passId,kind:'VERIFIED',occurredAt:new Date(NOW).toISOString(),envelope}; const record=await signHistoryEvent(device,keys.privateKey,sequence++,head,'VERIFIED',event); assert.equal((await repo.applySignedBatch([record],pub)).results[0].verification,'VALID_EVENT');head=record.digest;admissionId=eventId; }
    const close=await signHistoryEvent(device,keys.privateKey,sequence++,head,'GATE_CLOSURE',{eventId:randomUUID(),closed:true}); assert.equal((await repo.applySignedBatch([close],pub)).results[0].verification,'VALID_EVENT');
    const assigned=CONFIG.departures.find(d=>d.id==='DEMO-WINTER-001').gates.find(g=>g.id===gateId).allocation;
    const cp={gateId,departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned,revision:1,closed:true,physical:admit?1:0,verified:admit?1:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:admissionId?[admissionId]:[],at:new Date(NOW).toISOString()};
    const anchor=await signHistoryEvent(device,keys.privateKey,sequence,close.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});assert.equal((await repo.applySignedBatch([anchor],pub)).results[0].verification,'VALID_EVENT');
    assert.equal((await repo.putCheckpoint({...cp,deviceId:device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:sequence,historyDigest:anchor.digest})).status,'CHECKPOINT_STORED');
  }
  return {repo,dir,issuer,devices,entitlements,candidate,compose,finish,cleanup:()=>rm(dir,{recursive:true,force:true})};
}
function assumptions(f,context,deadline=NOW+10000) {
  const items=[];
  for(const fact of context.evidence.facts.filter(x=>x.type==='ORIGINAL_ENTITLEMENT_INACTIVE')) for(const scope of fact.details.scopeResults) for(const device of scope.devices) {
    const scopeId=`${scope.departureId}/${scope.gateId}/${device.deviceId}/${device.keyId}/${device.epoch}`;
    if(!items.some(x=>x.scopeId===scopeId)) items.push({scopeId,cost:scope.gateId==='A'?2:3,delayMs:scope.gateId==='A'?3000:5000});
  }
  return {deadlineAt:deadline,items};
}
test('fixed evidence cases compare bounded search with requesting every trusted obligation',async t=>{
  const f=await setup();t.after(f.cleanup);const initial=await f.compose(),before=canonical(await f.repo.read());
  const ex=extractEvidenceObligations({trustedEvidence:initial,candidate:f.candidate,assumptions:assumptions(f,initial)}),search=searchEvidenceBundles({extraction:ex});
  const baselineCost=ex.obligations.reduce((n,row)=>n+row.declaredCost,0),baselineDelay=ex.obligations.reduce((n,row)=>n+row.declaredDelayMs,0);
  assert.equal(search.status,'COMPLETE');assert.equal(search.bundles[0].declaredCost,baselineCost);assert.equal(search.bundles[0].expectedCompletionAt,NOW+baselineDelay);assert.equal(baselineCost,5);assert.equal(baselineDelay,8000);
  const tooSoon=extractEvidenceObligations({trustedEvidence:initial,candidate:f.candidate,assumptions:assumptions(f,initial,NOW+1000)});assert.equal(searchEvidenceBundles({extraction:tooSoon}).status,'INFEASIBLE');assert.ok(NOW+baselineDelay>NOW+1000);
  assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:initial,evaluatedAt:NOW}).status,'DEFERRED');
  assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:initial,evaluatedAt:NOW+10001}).reasonCode,'EVIDENCE_DEADLINE_EXPIRED');
  assert.equal(canonical(await f.repo.read()),before,'advisory comparison must not mutate the repository');
  await f.finish('A');await f.finish('B',true);const consumed=await f.compose();assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:consumed,evaluatedAt:NOW}).reasonCode,'ORIGINAL_ENTITLEMENT_CONSUMED');
  t.diagnostic(JSON.stringify({scenario:'fixed gates A and B',seed:'none; random identifiers do not affect scoring',declaredCosts:[2,3],declaredDelaysMs:[3000,5000],baseline:'request every resolver obligation',favorable:'TIE cost 5 and delay 8000ms',unfavorable:'TIE neither completes by deadline',missing:'INCOMPLETE',consumed:'INCOMPLETE; recovery deferred',stale:'INCOMPLETE; expired evidence deadline',wins:0,ties:2,losses:0,incomplete:3}));
});
test('complementary gates require both signed outcome packets; shared costs deduplicate',async t=>{
  const f=await setup();t.after(f.cleanup);const before=await f.compose(), ex=extractEvidenceObligations({trustedEvidence:before,candidate:f.candidate,assumptions:assumptions(f,before)});
  assert.equal(ex.status,'COMPLETE');assert.equal(ex.obligations.length,2);assert.equal(searchEvidenceBundles({extraction:ex}).bundles[0].declaredCost,5);
  assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:before,evaluatedAt:NOW}).status,'DEFERRED');
  await f.finish('A');const one=await f.compose();assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:one,evaluatedAt:NOW}).status,'DEFERRED');
  await f.finish('B');const after=await f.compose();assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:after,evaluatedAt:NOW}).status,'VERIFIED');
  assert.equal(after.v3.pool.available,3);
  const changed={...f.candidate,groups:[{...f.candidate.groups[0],members:[f.entitlements[0].passengerId]}]};assert.equal(verifyAfterEvidence({extraction:ex,candidate:changed,currentTrustedEvidence:after,evaluatedAt:NOW}).status,'DEFERRED');
  assert.equal(searchEvidenceBundles({extraction:ex,maxEvaluations:1}).status,'BUDGET_EXHAUSTED');
  assert.equal(searchEvidenceBundles({extraction:ex,maxBundleSize:1}).status,'INFEASIBLE');
});
test('signed consumption never becomes a recovery seat',async t=>{
  const f=await setup();t.after(f.cleanup);const before=await f.compose(),ex=extractEvidenceObligations({trustedEvidence:before,candidate:f.candidate,assumptions:assumptions(f,before)});
  await f.finish('A');await f.finish('B',true);const after=await f.compose();
  assert.equal(after.v3.pool.available,3);assert.equal(after.evidence.facts.find(x=>x.scope==='PAX-SEARCH-B').details.decision,'CONSUMED');
  const consumedResult=verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:after,evaluatedAt:NOW});assert.equal(consumedResult.status,'DEFERRED');assert.equal(consumedResult.reasonCode,'ORIGINAL_ENTITLEMENT_CONSUMED');
  assert.equal(extractEvidenceObligations({trustedEvidence:after,candidate:f.candidate,assumptions:assumptions(f,after)}).status,'INFEASIBLE');
});
test('accepted admission remains visible when an earlier gate still lacks evidence',async t=>{
  const f=await setup();t.after(f.cleanup);const before=await f.compose(),ex=extractEvidenceObligations({trustedEvidence:before,candidate:f.candidate,assumptions:assumptions(f,before)});
  await f.finish('B',true);const partial=await f.compose(),result=verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:partial,evaluatedAt:NOW});
  assert.equal(result.status,'DEFERRED');assert.equal(result.reasonCode,'ORIGINAL_ENTITLEMENT_CONSUMED');assert.equal(partial.evidence.facts.find(x=>x.scope==='PAX-SEARCH-A').details.decision,'UNCERTAIN');assert.equal(partial.v3.pool.available,3);
});
test('trusted evidence resolves original scope against repository configuration rather than static defaults',async t=>{
  const f=await setup();t.after(f.cleanup);await f.finish('A');await f.finish('B');
  const prior=await f.compose();assert.ok(prior.evidence.facts.filter(x=>x.type==='ORIGINAL_ENTITLEMENT_INACTIVE').every(x=>x.details.decision==='PROVABLY_INACTIVE'));
  const changed=structuredClone(f.repo.capacityConfig);changed.departures=changed.departures.filter(d=>d.id!=='DEMO-WINTER-001');f.repo.capacityConfig=changed;
  const after=await f.compose(),facts=after.evidence.facts.filter(x=>x.type==='ORIGINAL_ENTITLEMENT_INACTIVE');assert.ok(facts.every(x=>x.details.decision==='UNVERIFIABLE'));assert.ok(facts.every(x=>x.details.reasonCodes.includes('ENTITLEMENT_UNVERIFIABLE')));
});
test('authenticated eligibility projection exposes resolver scope and checkpoint without inventing device facts',async t=>{
  const f=await setup();t.after(f.cleanup);const key=f.issuer.publicKey.export({type:'spki',format:'pem'});
  const missing=await f.repo.evaluatePassengerRecoveryEligibility({entitlements:f.entitlements},key,NOW);assert.equal(missing.accepted,true);assert.equal(missing.entitlements[0].scopeResults[0].devices[0].checkpoint.status,'MISSING');assert.equal(missing.entitlements[0].scopeResults[0].devices[0].deviceId,f.devices[0].device.deviceId);
  await f.finish('A');const partial=await f.repo.evaluatePassengerRecoveryEligibility({entitlements:f.entitlements},key,NOW);const a=partial.entitlements[0].scopeResults[0];assert.equal(a.status,'VERIFIED_INACTIVE');assert.equal(a.devices[0].checkpoint.status,'VALID');assert.equal(a.devices[0].checkpoint.at,new Date(NOW).toISOString());assert.equal(partial.entitlements[1].status,'UNCERTAIN');
});
test('aged accepted checkpoints remain stale rather than proof of no admission',async t=>{
  const f=await setup();t.after(f.cleanup);await f.finish('A');await f.finish('B');const before=canonical(await f.repo.read());
  const aged=await f.compose(NOW+86400001),facts=aged.evidence.facts.filter(x=>x.type==='ORIGINAL_ENTITLEMENT_INACTIVE');assert.ok(facts.every(x=>x.details.decision==='UNCERTAIN'));assert.ok(facts.every(x=>x.details.scopeResults.some(scope=>scope.status==='STALE')));assert.equal(canonical(await f.repo.read()),before);
});
test('deadline, unsupported source, wrong issuer and input immutability fail closed',async t=>{
  const f=await setup();t.after(f.cleanup);const before=await f.compose(),assumed=assumptions(f,before),copy=JSON.stringify(assumed),candidateCopy=JSON.stringify(f.candidate),ex=extractEvidenceObligations({trustedEvidence:before,candidate:f.candidate,assumptions:assumed});
  assert.equal(searchEvidenceBundles({extraction:extractEvidenceObligations({trustedEvidence:before,candidate:f.candidate,assumptions:assumptions(f,before,NOW+1000)})}).status,'INFEASIBLE');
  assert.equal(JSON.stringify(assumed),copy);assert.equal(JSON.stringify(f.candidate),candidateCopy);assert.ok(Object.isFrozen(ex.obligations[0]));
  const bad=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:f.entitlements,trustedIssuerKeys:new Map([['demo-1',generateKeyPairSync('ed25519').publicKey]]),evaluatedAt:NOW});
  assert.equal(extractEvidenceObligations({trustedEvidence:bad,candidate:f.candidate,assumptions:assumed}).status,'UNSUPPORTED');
});
test('local service retains declared group in bounded session and recomposes actual accepted facts',async t=>{
  const f=await setup();t.after(f.cleanup);
  const service=createEvidenceSearchService({repository:f.repo,privateKey:f.issuer.privateKey,now:()=>NOW,maxSessions:1});
  const input={entitlements:f.entitlements,candidate:f.candidate,assumptions:{deadlineAt:NOW+10000,gates:{A:{cost:2,delayMs:3000},B:{cost:3,delayMs:5000}}}};
  const repositoryBeforeSearch=canonical(await f.repo.read());
  const search=await service.search(input);assert.equal(search.status,'COMPLETE');assert.equal(search.search.bundles[0].declaredCost,5);
  assert.equal(canonical(await f.repo.read()),repositoryBeforeSearch);
  input.candidate.groups[0].members.pop();assert.equal((await service.verify(search.searchId)).status,'DEFERRED');
  await f.finish('A');await f.finish('B');const repositoryBeforeVerify=canonical(await f.repo.read());assert.equal((await service.verify(search.searchId)).status,'VERIFIED');assert.equal(canonical(await f.repo.read()),repositoryBeforeVerify);
  assert.equal((await service.verify('missing')).reasonCode,'LOCAL_SEARCH_SESSION_UNAVAILABLE');
});
test('two passengers sharing one Gate A evidence source pay the declared acquisition cost once',async t=>{
  const f=await setup();t.after(f.cleanup);
  const second=f.entitlements[1],payload={...second.envelope.payload,allowedGates:['A']};
  second.envelope={payload,signature:sign(null,Buffer.from(canonical(payload)),f.issuer.privateKey).toString('base64')};
  f.candidate.assignments[1].originalEntitlementRef=payload.passId;
  const context=await f.compose(),ex=extractEvidenceObligations({trustedEvidence:context,candidate:f.candidate,assumptions:assumptions(f,context)});
  assert.equal(ex.status,'COMPLETE');assert.equal(ex.obligations.length,1);assert.deepEqual(ex.obligations[0].passengerIds,['PAX-SEARCH-A','PAX-SEARCH-B']);
  assert.equal(searchEvidenceBundles({extraction:ex}).bundles[0].declaredCost,2);
});
test('changed device key, epoch, and retired status defer even after otherwise complete signed evidence',async t=>{
  const f=await setup();t.after(f.cleanup);const before=await f.compose(),ex=extractEvidenceObligations({trustedEvidence:before,candidate:f.candidate,assumptions:assumptions(f,before)});
  await f.finish('A');await f.finish('B');const deviceId=f.devices[1].device.deviceId;
  for(const [field,value] of [['keyId','OTHER-KEY'],['enrollmentRevision',2],['status','RETIRED']]) {
    const original=(await f.repo.read()).devices[deviceId][field];
    await f.repo.mutate(s=>{s.devices[deviceId][field]=value;});
    const changed=await f.compose();assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:changed,evaluatedAt:NOW}).status,'DEFERRED',field);
    await f.repo.mutate(s=>{s.devices[deviceId][field]=original;});
  }
  assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:await f.compose(),evaluatedAt:NOW+10001}).reasonCode,'EVIDENCE_DEADLINE_EXPIRED');
});
test('invalid signed arrival and contradictory accepted history cannot satisfy a conditional bundle',async t=>{
  const f=await setup();t.after(f.cleanup);const before=await f.compose(),ex=extractEvidenceObligations({trustedEvidence:before,candidate:f.candidate,assumptions:assumptions(f,before)});
  const {device,keys}=f.devices[1],record=await signHistoryEvent(device,keys.privateKey,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});
  const invalid={...record,signature:Buffer.alloc(64).toString('base64')};
  const rejected=await f.repo.applySignedBatch([invalid],f.issuer.publicKey.export({type:'spki',format:'pem'}));
  assert.notEqual(rejected.results[0].verification,'VALID_EVENT');
  assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:await f.compose(),evaluatedAt:NOW}).status,'DEFERRED');
  await f.finish('A');await f.finish('B');await f.repo.mutate(s=>{s.devices[device.deviceId].digest='CORRUPT-HEAD';});
  const contradicted=await f.compose();assert.equal(verifyAfterEvidence({extraction:ex,candidate:f.candidate,currentTrustedEvidence:contradicted,evaluatedAt:NOW}).status,'DEFERRED');
});
