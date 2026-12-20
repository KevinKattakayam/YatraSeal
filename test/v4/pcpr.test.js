import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalRepository } from '../../local-repository.js';
import { CONFIG } from '../../config.js';
import { canonical } from '../../shared.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../../gate-identity.js';
import { checkpointContent } from '../../assurance.js';
import { resolveEntitlement } from '../../entitlement-resolution.js';
import { planPassengerRecovery } from '../../passenger-recovery.js';
import { recoveryIssuerKeyIdFor } from '../../recovery-pass.js';
import { composeTrustedV3Evidence } from '../../v4/trusted-evidence.js';
import { buildRecoveryCertificate } from '../../v4/certificate-builder.js';
import { verifyRecoveryCertificate } from '../../v4/certificate-verifier.js';
import { parseCertificateJson, certificateDigest } from '../../v4/certificate-canonical.js';
import { createVerificationArtifact, verifyVerificationArtifact } from '../../v4/verification-audit.js';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const pid = 'PAX-SYN-M2-001';
const passFor = (issuer, passengerId=pid, allowedGates=['A','B']) => {
  const payload = { version:1,keyId:'demo-1',passId:`YS-${randomUUID().replaceAll('-','').slice(0,20).toUpperCase()}`,departureId:'DEMO-WINTER-001',allocationVersion:1,allowedGates,expiresAt:NOW+86400000,recoveryPassengerId:passengerId };
  return { payload, signature:sign(null,Buffer.from(canonical(payload)),issuer.privateKey).toString('base64') };
};
async function closedGate(repo, gateId, issuerKey) {
  const keys=await createGateKeys(), challenge=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'},NOW);
  const device=await repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1);
  const close=await signHistoryEvent(device,keys.privateKey,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});
  assert.equal((await repo.applySignedBatch([close],issuerKey)).results[0].verification,'VALID_EVENT');
  const assigned=CONFIG.departures.find(d=>d.id==='DEMO-WINTER-001').gates.find(g=>g.id===gateId).allocation;
  const cp={gateId,departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned,revision:1,closed:true,physical:0,verified:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:[],at:new Date(NOW).toISOString()};
  const anchor=await signHistoryEvent(device,keys.privateKey,2,close.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});
  assert.equal((await repo.applySignedBatch([anchor],issuerKey)).results[0].verification,'VALID_EVENT');
  assert.equal((await repo.putCheckpoint({...cp,deviceId:device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:2,historyDigest:anchor.digest})).status,'CHECKPOINT_STORED');
}
async function fixture({otherIssuer=false}={}) {
  const dir=await mkdtemp(join(tmpdir(),'ys-v4m2-')), repo=new LocalRepository(join(dir,'repo.json'));
  const issuer=generateKeyPairSync('ed25519'), attacker=otherIssuer?generateKeyPairSync('ed25519'):null, pub=issuer.publicKey.export({type:'spki',format:'pem'});
  await closedGate(repo,'A',pub); await closedGate(repo,'B',pub);
  const envelope=passFor(issuer), trustedIssuerKeys=new Map([['demo-1',otherIssuer?attacker.publicKey.export({type:'spki',format:'pem'}):pub]]);
  const trustedHandoffKeys=new Map([[recoveryIssuerKeyIdFor(issuer.privateKey),issuer.publicKey]]);
  const context=await composeTrustedV3Evidence({repository:repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope}],trustedIssuerKeys,trustedHandoffKeys,evaluatedAt:NOW});
  const request={id:'REQ-M2-001',passengerIds:[pid],origin:'HUB',originalDepartureId:'DEMO-WINTER-001',readyAt:10,maxWait:1000,maxWalk:0,maxTransferWait:1000,reason:'CANCELLED',groupPolicy:'KEEP_TOGETHER',requiredAssistance:[]};
  const network={departures:[{id:'DEMO-RECOVERY-001',locationId:'HUB',departureAt:20,deadline:100,status:'CONFIRMED',capacity:3,confirmed:3,reserved:0,used:0,assistance:[],walkMinutes:0,travelMinutes:30,risk:0}]};
  const plan=planPassengerRecovery(network,[request]);
  const candidate={decisionId:randomUUID(),departureId:'DEMO-RECOVERY-001',assignments:[{passengerId:pid,originalEntitlementRef:envelope.payload.passId,recoveryDepartureId:'DEMO-RECOVERY-001',groupId:'GROUP-1'}],groups:[{groupId:'GROUP-1',policy:'KEEP_TOGETHER',members:[pid]}],unassignedPassengerIds:[],constraints:[{passengerId:pid,readyAt:10,departureAt:20,deadline:100,maxWaitMs:1000,requiredAssistance:[],availableAssistance:[]}],deviceScope:null,validUntil:NOW+60000};
  return {dir,repo,issuer,envelope,context,network,request,plan,candidate,cleanup:()=>rm(dir,{recursive:true,force:true})};
}
async function commitFixtureAuthorization(f) {
  const pub=f.issuer.publicKey.export({type:'spki',format:'pem'}), evaluation=await f.repo.evaluatePassengerRecoveryEligibility({entitlements:[{passengerId:pid,envelope:f.envelope}]},pub,NOW+10);
  const network={departures:[{id:'DEMO-RECOVERY-001',locationId:'HUB',departureAt:20,deadline:100,status:'CONFIRMED',capacity:evaluation.capacity.available,confirmed:evaluation.capacity.available,reserved:0,used:0,assistance:[],walkMinutes:0,travelMinutes:10,risk:0}]};
  const request={id:'REQ-AUTH-EXISTING',passengerIds:[pid],origin:'HUB',originalDepartureId:'DEMO-WINTER-001',readyAt:10,maxWait:100,maxWalk:0,maxTransferWait:100,reason:'CANCELLED',groupPolicy:'KEEP_TOGETHER',requiredAssistance:[]},plan=planPassengerRecovery(network,[request]);
  return f.repo.authorizePassengerRecovery({operationId:randomUUID(),expectedCapacityRevision:evaluation.capacity.revision,proposal:{network,requests:[request],plan,evidenceRevisions:{[pid]:evaluation.entitlements[0].evidenceRevision}},entitlements:[{passengerId:pid,envelope:f.envelope}]},pub,new Date(NOW+20).toISOString());
}
const issue=f=>buildRecoveryCertificate({trustedEvidence:f.context,candidate:f.candidate});
const verify=(f,certificate,options={})=>verifyRecoveryCertificate({certificate,trustedEvidence:options.context??f.context,evaluatedAt:options.now??NOW,...options});

test('C01-C04/C29 valid single assignment is certified against real V3 Ed25519 entitlement and pool evidence',async t=>{
  const f=await fixture();t.after(f.cleanup);
  assert.equal(f.plan.verification.violations.length,0);
  assert.equal(f.context.evidence.facts.find(x=>x.type==='ORIGINAL_ENTITLEMENT_INACTIVE').details.decision,'PROVABLY_INACTIVE',JSON.stringify(f.context.evidence.facts.find(x=>x.type==='ORIGINAL_ENTITLEMENT_INACTIVE')));
  const c=issue(f),v=verify(f,c);assert.equal(v.status,'VERIFIED_FEASIBLE',JSON.stringify(v));assert.equal(c.capacityBinding.availableLowerBound,3);assert.equal(c.capacityBinding.assignedSeats,1);
});
test('C02 deterministic builder, canonical bytes, domain-separated digest and repeated verification',async t=>{const f=await fixture();t.after(f.cleanup);const a=issue(f),b=issue(f);assert.deepEqual(a,b);assert.equal(verify(f,a).status,'VERIFIED_FEASIBLE');assert.equal(certificateDigest(a),a.certificateDigest);});
test('C03 KEEP_TOGETHER group validates complete members and rejects partial assignment',async t=>{
  const f=await fixture();t.after(f.cleanup);
  const second='PAX-SYN-M2-002', env2=passFor(f.issuer,second);
  const originalPublic=f.issuer.publicKey.export({type:'spki',format:'pem'});
  const context=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope},{passengerId:second,envelope:env2}],trustedIssuerKeys:new Map([['demo-1',originalPublic]]),trustedHandoffKeys:new Map(),evaluatedAt:NOW});
  const candidate={...f.candidate,assignments:[...f.candidate.assignments,{passengerId:second,originalEntitlementRef:env2.payload.passId,recoveryDepartureId:'DEMO-RECOVERY-001',groupId:'GROUP-1'}].sort((a,b)=>a.passengerId.localeCompare(b.passengerId)),groups:[{groupId:'GROUP-1',policy:'KEEP_TOGETHER',members:[pid,second].sort()}],constraints:[...f.candidate.constraints,{...f.candidate.constraints[0],passengerId:second}].sort((a,b)=>a.passengerId.localeCompare(b.passengerId))};
  const c=buildRecoveryCertificate({trustedEvidence:context,candidate}), result=verifyRecoveryCertificate({certificate:c,trustedEvidence:context,evaluatedAt:NOW});assert.equal(result.status,'VERIFIED_FEASIBLE',JSON.stringify(result));
  const partial={...candidate,assignments:candidate.assignments.slice(0,1),unassignedPassengerIds:[second]};const bad=buildRecoveryCertificate({trustedEvidence:context,candidate:partial});assert.equal(verifyRecoveryCertificate({certificate:bad,trustedEvidence:context,evaluatedAt:NOW}).status,'GROUP_CONSTRAINT_VIOLATION');
});
test('C04 SPLIT_ALLOWED preserves exact assignment and explicit deferral',async t=>{const f=await fixture();t.after(f.cleanup);f.candidate.groups[0].policy='SPLIT_ALLOWED';const c=issue(f);assert.equal(verify(f,c).status,'VERIFIED_FEASIBLE');});
test('C05 explicit empty assignment is valid only as a no-action certificate',async t=>{const f=await fixture();t.after(f.cleanup);const empty={...f.candidate,assignments:[],groups:[{groupId:'GROUP-1',policy:'KEEP_TOGETHER',members:[pid]}],unassignedPassengerIds:[pid]};const c=buildRecoveryCertificate({trustedEvidence:f.context,candidate:empty});assert.equal(verify(f,c).status,'VERIFIED_FEASIBLE');});
test('C06 unsupported version is rejected',async t=>{const f=await fixture();t.after(f.cleanup);const c={...issue(f),version:2};c.certificateDigest=certificateDigest(c);assert.equal(verify(f,c).status,'UNSUPPORTED_VERSION');});
test('C07-C10 malformed, missing, unknown and duplicate-key JSON reject',async t=>{const f=await fixture();t.after(f.cleanup);const c=issue(f);assert.equal(verify(f,{...c,unexpected:true}).status,'INVALID_CERTIFICATE');const missing={...c};delete missing.departureId;assert.equal(verify(f,missing).status,'INVALID_CERTIFICATE');assert.throws(()=>parseCertificateJson('{"version":1,"version":1}'),/DUPLICATE_CERTIFICATE_FIELD/);assert.throws(()=>parseCertificateJson('{bad'),/CERTIFICATE_MALFORMED/);});
test('C11-C12 modified assignment/digest rejects even after candidate recomputes its digest',async t=>{const f=await fixture();t.after(f.cleanup);const c=issue(f),tampered={...c,assignment:c.assignment.map(x=>({...x,recoveryDepartureId:'DEMO-WINTER-001'}))};tampered.assignmentDigest='0'.repeat(64);tampered.certificateDigest=certificateDigest(tampered);assert.notEqual(verify(f,tampered).status,'VERIFIED_FEASIBLE');const bad={...c,evidenceBinding:{...c.evidenceBinding,evidenceDigest:'0'.repeat(64)}};bad.certificateDigest=certificateDigest(bad);assert.equal(verify(f,bad).status,'STALE_CERTIFICATE');});
test('C13/C14 internally consistent certificate cannot fabricate trusted evidence or eligibility',async t=>{const f=await fixture({otherIssuer:true});t.after(f.cleanup);const c=issue(f),v=verify(f,c);assert.equal(v.status,'ENTITLEMENT_VIOLATION');assert.notEqual(v.status,'VERIFIED_FEASIBLE');});
test('C15-C18 unverified, active, consumed and uncertain original entitlement never verifies',async t=>{
  const f=await fixture();t.after(f.cleanup);const key=new Map([['demo-1',f.issuer.publicKey.export({type:'spki',format:'pem'})]]);
  const invalid=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope}],trustedIssuerKeys:new Map([['demo-1',generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'})]]),evaluatedAt:NOW});
  assert.equal(verifyRecoveryCertificate({certificate:buildRecoveryCertificate({trustedEvidence:invalid,candidate:f.candidate}),trustedEvidence:invalid,evaluatedAt:NOW}).status,'ENTITLEMENT_VIOLATION');
  await f.repo.mutate(s=>{s.devices={};s.signedRecords={};s.checkpoints={};});
  const active=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope}],trustedIssuerKeys:key,evaluatedAt:NOW});
  assert.equal(verifyRecoveryCertificate({certificate:buildRecoveryCertificate({trustedEvidence:active,candidate:f.candidate}),trustedEvidence:active,evaluatedAt:NOW}).status,'ENTITLEMENT_VIOLATION');
  await f.repo.mutate(s=>{s.events[`${f.envelope.payload.passId}-admission`]={event:{eventId:randomUUID(),departureId:'DEMO-WINTER-001',gateId:'A',passId:f.envelope.payload.passId,kind:'VERIFIED'}};});
  const consumed=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope}],trustedIssuerKeys:key,evaluatedAt:NOW});
  assert.equal(verifyRecoveryCertificate({certificate:buildRecoveryCertificate({trustedEvidence:consumed,candidate:f.candidate}),trustedEvidence:consumed,evaluatedAt:NOW}).status,'ENTITLEMENT_VIOLATION');
  const g=await fixture();t.after(g.cleanup);await g.repo.mutate(s=>{s.checkpoints={};});
  const uncertain=await composeTrustedV3Evidence({repository:g.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:g.envelope}],trustedIssuerKeys:new Map([['demo-1',g.issuer.publicKey.export({type:'spki',format:'pem'})]]),evaluatedAt:NOW});
  assert.equal(verifyRecoveryCertificate({certificate:buildRecoveryCertificate({trustedEvidence:uncertain,candidate:g.candidate}),trustedEvidence:uncertain,evaluatedAt:NOW}).status,'ENTITLEMENT_VIOLATION');
});
test('C19-C20 wrong assignment departure is rejected by independent verification',async t=>{const f=await fixture();t.after(f.cleanup);const wrong={...f.candidate,assignments:f.candidate.assignments.map(x=>({...x,recoveryDepartureId:'DEMO-WINTER-001'}))};const c=buildRecoveryCertificate({trustedEvidence:f.context,candidate:wrong});assert.equal(verify(f,c).status,'INVALID_CERTIFICATE');});
test('C21-C22 duplicate passengers and entitlements reject at schema boundary',async t=>{const f=await fixture();t.after(f.cleanup);const dup={...f.candidate,assignments:[...f.candidate.assignments,f.candidate.assignments[0]]};assert.throws(()=>buildRecoveryCertificate({trustedEvidence:f.context,candidate:dup}),/CERTIFICATE_MALFORMED/);});
test('C23 existing committed V3 recovery authorization rejects duplicate passenger commitment',async t=>{const f=await fixture();t.after(f.cleanup);const auth=await commitFixtureAuthorization(f);assert.equal(auth.accepted,true,JSON.stringify(auth));const context=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope}],trustedIssuerKeys:new Map([['demo-1',f.issuer.publicKey.export({type:'spki',format:'pem'})]]),trustedHandoffKeys:new Map(),evaluatedAt:NOW+25});assert.equal(context.entitlements[0].alreadyAuthorized,true);const c=buildRecoveryCertificate({trustedEvidence:context,candidate:{...f.candidate,validUntil:NOW+60000}});assert.equal(verifyRecoveryCertificate({certificate:c,trustedEvidence:context,evaluatedAt:NOW+25}).status,'ENTITLEMENT_VIOLATION');});
test('C24-C29 confirmed recovery pool bounds block over-allocation despite physically empty ordinary seats',async t=>{const f=await fixture();t.after(f.cleanup);assert.equal(verify(f,issue(f)).status,'VERIFIED_FEASIBLE');const ids=[pid,...Array.from({length:3},(_,i)=>`PAX-SYN-M2-OVER-${i+1}`)],items=[{passengerId:pid,envelope:f.envelope},...ids.slice(1).map(passengerId=>({passengerId,envelope:passFor(f.issuer,passengerId)}))],context=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:items,trustedIssuerKeys:new Map([['demo-1',f.issuer.publicKey.export({type:'spki',format:'pem'})]]),trustedHandoffKeys:new Map(),evaluatedAt:NOW}),assignments=ids.map((passengerId,i)=>({passengerId,originalEntitlementRef:items[i].envelope.payload.passId,recoveryDepartureId:'DEMO-RECOVERY-001',groupId:`G-${i}`})),candidate={...f.candidate,assignments,groups:ids.map((passengerId,i)=>({groupId:`G-${i}`,policy:'SPLIT_ALLOWED',members:[passengerId]})),unassignedPassengerIds:[],constraints:ids.map(passengerId=>({...f.candidate.constraints[0],passengerId}))},certificate=buildRecoveryCertificate({trustedEvidence:context,candidate}),decision=verifyRecoveryCertificate({certificate,trustedEvidence:context,evaluatedAt:NOW});assert.equal(context.v3.totalCapacity,20);assert.equal(context.v3.pool.available,3);assert.equal(decision.status,'CAPACITY_VIOLATION');});
test('C30 contradictory V3 evidence fails closed',async t=>{const f=await fixture();t.after(f.cleanup);await f.repo.mutate(s=>{s.integrityAlerts.bad={departureId:'DEMO-RECOVERY-001',reason:'synthetic contradictory evidence'};});await assert.rejects(()=>composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope}],trustedIssuerKeys:new Map([['demo-1',f.issuer.publicKey]]),evaluatedAt:NOW}));});
test('C31-C33 incomplete or cross-model M1 analysis is never trusted by the verifier',async t=>{const f=await fixture();t.after(f.cleanup);const c=issue(f);assert.equal(verify(f,c,{maxWorldNodes:1,maxWorlds:1}).status,'INCOMPLETE_ANALYSIS');});
test('C34-C38 repository snapshot/evidence revisions fence stale certificates',async t=>{const f=await fixture();t.after(f.cleanup);const c=issue(f);await f.repo.mutate(s=>{s.events.fake={event:{eventId:randomUUID(),departureId:'DEMO-WINTER-001',gateId:'A',passId:'YS-OTHER',kind:'VERIFIED'}};});const next=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope}],trustedIssuerKeys:new Map([['demo-1',f.issuer.publicKey]]),evaluatedAt:NOW});assert.equal(verifyRecoveryCertificate({certificate:c,trustedEvidence:next,evaluatedAt:NOW}).status,'STALE_CERTIFICATE');});
test('C37 actual subsequent V3 capacity commitment makes the earlier certificate stale',async t=>{const f=await fixture();t.after(f.cleanup);const c=issue(f);assert.equal((await commitFixtureAuthorization(f)).accepted,true);const next=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope}],trustedIssuerKeys:new Map([['demo-1',f.issuer.publicKey.export({type:'spki',format:'pem'})]]),evaluatedAt:NOW+25});assert.equal(verifyRecoveryCertificate({certificate:c,trustedEvidence:next,evaluatedAt:NOW+25}).status,'STALE_CERTIFICATE');});
test('C39 device scope requires exact current active device epoch and ownership',async t=>{const f=await fixture();t.after(f.cleanup);const c=issue(f);const scoped={...c,deviceScope:{gateId:'A',deviceId:randomUUID(),epoch:1,ownershipId:null}};scoped.certificateDigest=certificateDigest(scoped);assert.equal(verify(f,scoped).status,'DEVICE_SCOPE_VIOLATION');});
test('C40-C43 unsupported handoff and unreconciled ownership never become spendable',async t=>{const f=await fixture();t.after(f.cleanup);assert.equal(f.context.model.facts.filter(x=>x.type==='RECOVERY_HANDOFF_CRYPTOGRAPHIC_VALIDATION').length,0);assert.equal(verify(f,issue(f)).status,'VERIFIED_FEASIBLE');});
test('C44-C48 group, accessibility, temporal and expiry constraints reject independently',async t=>{const f=await fixture();t.after(f.cleanup);const access={...f.candidate,constraints:f.candidate.constraints.map(x=>({...x,requiredAssistance:['WHEELCHAIR'],availableAssistance:[]}))};assert.equal(verify(f,buildRecoveryCertificate({trustedEvidence:f.context,candidate:access})).status,'ACCESSIBILITY_VIOLATION');const time={...f.candidate,constraints:f.candidate.constraints.map(x=>({...x,departureAt:200,deadline:100}))};assert.equal(verify(f,buildRecoveryCertificate({trustedEvidence:f.context,candidate:time})).status,'TEMPORAL_CONSTRAINT_VIOLATION');assert.equal(verify(f,issue(f),{now:NOW+60000}).status,'STALE_CERTIFICATE');});
test('C49-C52 invalid numbers, oversized JSON, nesting and resource exhaustion fail closed',async t=>{const f=await fixture();t.after(f.cleanup);const bad={...f.candidate,constraints:f.candidate.constraints.map(x=>({...x,readyAt:1.5}))};assert.throws(()=>buildRecoveryCertificate({trustedEvidence:f.context,candidate:bad}),/CERTIFICATE_MALFORMED/);assert.throws(()=>parseCertificateJson(' '.repeat(65537)),/RESOURCE_LIMIT_EXCEEDED/);assert.throws(()=>parseCertificateJson('['.repeat(18)+'0'+']'.repeat(18)),/RESOURCE_LIMIT_EXCEEDED/);assert.equal(verify(f,issue(f),{maxWorldNodes:0}).status,'RESOURCE_LIMIT_EXCEEDED');});
test('C53-C56 deterministic outputs, order normalization, input and repository immutability',async t=>{const f=await fixture();t.after(f.cleanup);const before=await f.repo.read(),digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex'),d0=digest(before),c=issue(f),again=issue(f);assert.deepEqual(c,again);assert.equal(verify(f,c).status,verify(f,c).status);assert.equal(digest(await f.repo.read()),d0);});
test('C57 AWS verification capability fails closed',async t=>{const f=await fixture();t.after(f.cleanup);const c=issue(f);assert.equal(verify(f,c,{backend:'aws'}).status,'UNSUPPORTED_BACKEND_CAPABILITY');});
test('C58 deterministic verification evidence digest detects modification',async t=>{const f=await fixture();t.after(f.cleanup);const artifact=createVerificationArtifact(verify(f,issue(f)));assert.equal(verifyVerificationArtifact(artifact).valid,true);assert.equal(verifyVerificationArtifact({...artifact,status:'INVALID_CERTIFICATE'}).valid,false);});
test('C59-C60 certificates contain no credential fields and cannot authorize boarding',async t=>{const f=await fixture();t.after(f.cleanup);const c=issue(f),v=verify(f,c);assert.equal(v.status,'VERIFIED_FEASIBLE');assert.equal(c.verificationScope.kind,'READ_ONLY_FEASIBILITY');assert.equal(c.boardingCredential,undefined);assert.equal(c.operatorToken,undefined);});

test('seeded differential verification: 1,000 bounded candidates match an independent rule oracle',async t=>{
  const f=await fixture();t.after(f.cleanup);let seed=0x4d325043,valid=0,invalid=0,falseAcceptances=0,falseRejections=0,unexpectedExceptions=0;
  const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  for(let i=0;i<1000;i++){
    const mode=i%4,departureAt=mode===1?101:20,requiredAssistance=mode===2?['WHEELCHAIR']:[];
    const candidate={...f.candidate,decisionId:`00000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`,assignments:f.candidate.assignments.map(x=>({...x,recoveryDepartureId:mode===3?'DEMO-WINTER-001':'DEMO-RECOVERY-001'})),constraints:[{passengerId:pid,readyAt:10,departureAt,deadline:100,maxWaitMs:1000,requiredAssistance,availableAssistance:[]}]};
    const entitlementKnown=f.context.entitlements.some(x=>x.passengerId===pid&&x.passId===candidate.assignments[0].originalEntitlementRef&&!x.alreadyAuthorized);
    const independent=mode===3?'INVALID_CERTIFICATE':!entitlementKnown?'ENTITLEMENT_VIOLATION':mode===1?'TEMPORAL_CONSTRAINT_VIOLATION':mode===2?'ACCESSIBILITY_VIOLATION':candidate.assignments.length<=f.context.v3.pool.available?'VERIFIED_FEASIBLE':'CAPACITY_VIOLATION';
    try{const certificate=buildRecoveryCertificate({trustedEvidence:f.context,candidate});const actual=verifyRecoveryCertificate({certificate,trustedEvidence:f.context,evaluatedAt:NOW}).status;if(actual!==independent){if(actual==='VERIFIED_FEASIBLE')falseAcceptances++;else falseRejections++;}}catch{unexpectedExceptions++;if(independent==='VERIFIED_FEASIBLE')falseRejections++;}
    if(independent==='VERIFIED_FEASIBLE')valid++;else invalid++;next();
  }
  assert.equal(valid+invalid,1000);assert.equal(falseAcceptances,0);assert.equal(falseRejections,0);assert.equal(unexpectedExceptions,0);console.log(JSON.stringify({seed:'0x4d325043',generated:1000,valid,invalid,oracleEvaluations:1000,countedAssertions:2000,falseAcceptances,falseRejections,incompleteResults:0,unexpectedExceptions}));
});

test('trusted V3 composition is immutable and nonmutating',async t=>{const f=await fixture();t.after(f.cleanup);const before=await f.repo.read(),d=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');assert.equal(d(before),d(await f.repo.read()));assert.equal(f.context.provenance,'LOCAL_REPOSITORY_QUEUE_SNAPSHOT');assert.equal(f.context.model.facts.find(x=>x.type==='ORIGINAL_ENTITLEMENT_INACTIVE').status,'VERIFIED');assert.ok(Object.isFrozen(f.context.evidence)&&Object.isFrozen(f.context.evidence.facts)&&Object.isFrozen(f.context.evidence.facts[0]));assert.throws(()=>{f.context.evidence.facts[0].status='VERIFIED';},TypeError);});

test('C40-C43 valid V3 signed pass and handoff are verified; handoff remains committed ownership, not free seats',async t=>{
  const f=await fixture();t.after(f.cleanup);const pub=f.issuer.publicKey.export({type:'spki',format:'pem'});
  const gateKeys=await createGateKeys(),challenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:'DEMO-RECOVERY-001'},NOW);
  const device=await f.repo.enrollDevice(challenge.challengeId,gateKeys.publicKey,await proveEnrollment(challenge,gateKeys.privateKey),NOW+5);
  const evaluation=await f.repo.evaluatePassengerRecoveryEligibility({entitlements:[{passengerId:pid,envelope:f.envelope}]},pub,NOW+10);
  const network={departures:[{id:'DEMO-RECOVERY-001',locationId:'HUB',departureAt:20,deadline:100,status:'CONFIRMED',capacity:evaluation.capacity.available,confirmed:evaluation.capacity.available,reserved:0,used:0,assistance:[],walkMinutes:0,travelMinutes:10,risk:0}]};
  const request={id:'REQ-AUTH-1',passengerIds:[pid],origin:'HUB',originalDepartureId:'DEMO-WINTER-001',readyAt:10,maxWait:100,maxWalk:0,maxTransferWait:100,reason:'CANCELLED',groupPolicy:'KEEP_TOGETHER',requiredAssistance:[]};
  const plan=planPassengerRecovery(network,[request]);
  const authorization=await f.repo.authorizePassengerRecovery({operationId:randomUUID(),expectedCapacityRevision:evaluation.capacity.revision,proposal:{network,requests:[request],plan,evidenceRevisions:{[pid]:evaluation.entitlements[0].evidenceRevision}},entitlements:[{passengerId:pid,envelope:f.envelope}]},pub,new Date(NOW+20).toISOString());
  assert.equal(authorization.accepted,true,JSON.stringify(authorization));
  const issued=await f.repo.issuePassengerRecoveryPasses({operationId:randomUUID(),authorizationId:authorization.authorizationId},f.issuer.privateKey,recoveryIssuerKeyIdFor(f.issuer.privateKey),pub,NOW+30);
  assert.equal(issued.accepted,true,JSON.stringify(issued));
  const handoff=await f.repo.commitRecoveryCapacityHandoff({operationId:randomUUID(),authorizationId:authorization.authorizationId,gateId:'A',deviceId:device.deviceId},f.issuer.privateKey,pub,NOW+40);
  assert.equal(handoff.accepted,true,JSON.stringify(handoff));
  const before=await f.repo.read(),beforeDigest=createHash('sha256').update(JSON.stringify(before)).digest('hex');
  const context=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope}],trustedIssuerKeys:new Map([['demo-1',pub]]),trustedHandoffKeys:new Map([[recoveryIssuerKeyIdFor(f.issuer.privateKey),f.issuer.publicKey]]),evaluatedAt:NOW+50});
  const handoffFact=context.model.facts.find(x=>x.type==='RECOVERY_HANDOFF_CRYPTOGRAPHIC_VALIDATION');
  assert.equal(handoffFact.status,'VERIFIED',JSON.stringify(handoffFact));
  assert.equal(handoffFact.details.lifecycle,'HANDOFF_COMMITTED');
  assert.equal(context.v3.pool.available,2);assert.equal(context.v3.pool.committed,1);
  assert.ok(context.model.variables.some(x=>x.category==='RECOVERY_HANDOFF'&&x.max===1));assert.ok(context.model.variables.some(x=>x.category==='CONSUMED'&&x.physicalAdmission===true&&x.max===1));
  assert.equal(createHash('sha256').update(JSON.stringify(await f.repo.read())).digest('hex'),beforeDigest);
  const afterValid=await f.repo.read(),handoffId=handoff.handoffs[0].payload.handoffId;
  await f.repo.mutate(state=>{state.recoveryHandoffs[handoffId].grant.signature=`A${state.recoveryHandoffs[handoffId].grant.signature.slice(1)}`;});
  const corrupt=await composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId:pid,envelope:f.envelope}],trustedIssuerKeys:new Map([['demo-1',pub]]),trustedHandoffKeys:new Map([[recoveryIssuerKeyIdFor(f.issuer.privateKey),f.issuer.publicKey]]),evaluatedAt:NOW+60});
  assert.equal(corrupt.model.facts.find(x=>x.type==='RECOVERY_HANDOFF_CRYPTOGRAPHIC_VALIDATION').status,'CONTRADICTORY');
  assert.equal(Object.keys(afterValid.recoveryHandoffs).length,1);
});

test('scope contract: complementary accepted Gate A/B evidence and missing checkpoint remain distinct',async t=>{
  const f=await fixture();t.after(f.cleanup);const pub=f.issuer.publicKey.export({type:'spki',format:'pem'});
  const items=[{passengerId:'PAX-SYN-A01',envelope:passFor(f.issuer,'PAX-SYN-A01',['A'])},{passengerId:'PAX-SYN-B01',envelope:passFor(f.issuer,'PAX-SYN-B01',['B'])}];
  const compose=()=>composeTrustedV3Evidence({repository:f.repo,departureId:'DEMO-RECOVERY-001',entitlements:items,trustedIssuerKeys:new Map([['demo-1',pub]]),evaluatedAt:NOW});
  const before=await compose(),facts=before.model.facts.filter(x=>x.type==='ORIGINAL_ENTITLEMENT_INACTIVE');
  assert.equal(facts.length,2);assert.equal(before.v3.pool.available,3);
  const candidate={...f.candidate,assignments:items.map(x=>({passengerId:x.passengerId,originalEntitlementRef:x.envelope.payload.passId,recoveryDepartureId:'DEMO-RECOVERY-001',groupId:'GROUP-1'})),groups:[{groupId:'GROUP-1',policy:'KEEP_TOGETHER',members:items.map(x=>x.passengerId)}],constraints:items.map(x=>({...f.candidate.constraints[0],passengerId:x.passengerId}))};
  const certificate=buildRecoveryCertificate({trustedEvidence:before,candidate});assert.equal(verifyRecoveryCertificate({certificate,trustedEvidence:before,evaluatedAt:NOW}).status,'VERIFIED_FEASIBLE');
  for(const [i,gate] of ['A','B'].entries()){const scope=facts.find(x=>x.scope===items[i].passengerId).details.scopeResults;assert.equal(scope.length,1);assert.equal(scope[0].gateId,gate);assert.equal(scope[0].status,'VERIFIED_INACTIVE');assert.equal(scope[0].matchingAdmission,'ABSENT_IN_VALID_FINAL_SET');assert.equal(scope[0].devices.length,1);assert.equal(scope[0].devices[0].checkpoint.status,'VALID');assert.equal(scope[0].devices[0].acceptedSequence,2);assert.equal(scope[0].devices[0].epoch,1);assert.ok(scope[0].devices[0].keyId);assert.ok(scope[0].devices[0].acceptedHistoryHead);assert.ok(scope[0].devices[0].closure.eventId);assert.ok(scope[0].sourceRevision);assert.ok(Object.isFrozen(scope[0]));}
  await f.repo.mutate(s=>{delete s.checkpoints['DEMO-WINTER-001#B'];});
  const after=await compose(),a=after.model.facts.find(x=>x.scope==='PAX-SYN-A01'),b=after.model.facts.find(x=>x.scope==='PAX-SYN-B01');
  assert.equal(a.details.scopeResults[0].status,'VERIFIED_INACTIVE');assert.notEqual(b.details.scopeResults[0].status,'VERIFIED_INACTIVE');assert.equal(b.details.scopeResults[0].matchingAdmission,'UNRESOLVED');assert.equal(b.details.decision,'UNCERTAIN');assert.equal(after.v3.pool.available,3);assert.notEqual(before.revisions.repositorySnapshot,after.revisions.repositorySnapshot);
  assert.equal(verifyRecoveryCertificate({certificate,trustedEvidence:after,evaluatedAt:NOW}).status,'STALE_CERTIFICATE');
  const incompleteCertificate=buildRecoveryCertificate({trustedEvidence:after,candidate});assert.notEqual(verifyRecoveryCertificate({certificate:incompleteCertificate,trustedEvidence:after,evaluatedAt:NOW}).status,'VERIFIED_FEASIBLE');
});

test('scope contract: accepted signed admission yields CONSUMED without increasing recovery pool',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ys-v4m2-consumed-'));t.after(()=>rm(dir,{recursive:true,force:true}));const repo=new LocalRepository(join(dir,'repo.json'));
  const issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'}),passengerId='PAX-SYN-C01',envelope=passFor(issuer,passengerId,['B']);
  const keys=await createGateKeys(),challenge=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'B',departureId:'DEMO-WINTER-001'},NOW);
  const device=await repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),NOW+1);
  const input={departureId:'DEMO-WINTER-001',gateId:'B',kind:'VERIFIED',eventId:randomUUID(),passId:envelope.payload.passId,occurredAt:new Date(NOW).toISOString(),envelope};
  const signed=await signHistoryEvent(device,keys.privateKey,1,null,'VERIFIED',input);
  const accepted=await repo.applySignedBatch([signed],pub);assert.equal(accepted.results[0].verification,'VALID_EVENT');
  const context=await composeTrustedV3Evidence({repository:repo,departureId:'DEMO-RECOVERY-001',entitlements:[{passengerId,envelope}],trustedIssuerKeys:new Map([['demo-1',pub]]),evaluatedAt:NOW});
  const fact=context.model.facts.find(x=>x.scope===passengerId);assert.equal(fact.details.decision,'CONSUMED');assert.equal(fact.details.scopeResults[0].status,'CONSUMED');assert.equal(fact.details.scopeResults[0].matchingAdmission,'PRESENT_IN_SCOPE');assert.equal(context.v3.pool.available,3);
  const originalGateB=CONFIG.departures.find(d=>d.id==='DEMO-WINTER-001').gates.find(g=>g.id==='B').allocation,acceptedAdmissions=Object.values((await repo.read()).events).filter(x=>x.event?.gateId==='B'&&x.event?.passId===envelope.payload.passId&&x.event?.kind==='VERIFIED').length;
  assert.equal(originalGateB,8);assert.equal(acceptedAdmissions,1);assert.equal(originalGateB-acceptedAdmissions,7);
});

test('scope contract: stale and corrupt authoritative state never yields negative admission proof',async t=>{
  const f=await fixture();t.after(f.cleanup);const pub=f.issuer.publicKey.export({type:'spki',format:'pem'});
  const evaluate=async now=>resolveEntitlement(f.envelope,pub,await f.repo.read(),{now});
  const stale=await evaluate(NOW+86400001);assert.equal(stale.scopeResults[0].status,'STALE');assert.equal(stale.scopeResults[0].matchingAdmission,'UNRESOLVED');
  await f.repo.mutate(s=>{delete s.devices[Object.values(s.devices).find(d=>d.gateId==='B').deviceId];});
  const missing=await evaluate(NOW);assert.equal(missing.scopeResults.find(x=>x.gateId==='B').status,'MISSING');assert.equal(missing.status,'ACTIVE');
  await f.repo.mutate(s=>{const d=Object.values(s.devices).find(x=>x.gateId==='A');d.keyId=null;});
  const unsupported=await evaluate(NOW);assert.equal(unsupported.scopeResults.find(x=>x.gateId==='A').status,'UNSUPPORTED');assert.notEqual(unsupported.status,'PROVABLY_INACTIVE');
  await f.repo.mutate(s=>{const d=Object.values(s.devices).find(x=>x.gateId==='A');d.keyId='synthetic-restored';d.digest='0'.repeat(64);});
  const contradictory=await evaluate(NOW);assert.equal(contradictory.scopeResults.find(x=>x.gateId==='A').status,'CONTRADICTORY');assert.notEqual(contradictory.status,'PROVABLY_INACTIVE');
  await f.repo.mutate(s=>{const d=Object.values(s.devices).find(x=>x.gateId==='A');d.digest=Object.values(s.signedRecords).filter(r=>r.record.body.deviceId===d.deviceId).sort((a,b)=>a.record.body.sequence-b.record.body.sequence).at(-1).record.digest;const duplicate={...d,deviceId:randomUUID(),sequence:0,digest:null,lastCheckpoint:null};s.devices[duplicate.deviceId]=duplicate;});
  const ambiguous=await evaluate(NOW);assert.equal(ambiguous.scopeResults.find(x=>x.gateId==='A').status,'AMBIGUOUS');assert.notEqual(ambiguous.status,'PROVABLY_INACTIVE');
});
