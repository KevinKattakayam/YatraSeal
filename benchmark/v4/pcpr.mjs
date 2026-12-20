import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { LocalRepository } from '../../local-repository.js';
import { CONFIG } from '../../config.js';
import { canonical } from '../../shared.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../../gate-identity.js';
import { recoveryIssuerKeyIdFor } from '../../recovery-pass.js';
import { composeTrustedV3Evidence } from '../../v4/trusted-evidence.js';
import { buildRecoveryCertificate } from '../../v4/certificate-builder.js';
import { verifyRecoveryCertificate } from '../../v4/certificate-verifier.js';
import { canonicalCertificateValue } from '../../v4/certificate-canonical.js';
import { createVerificationArtifact } from '../../v4/verification-audit.js';

const now=Date.parse('2026-12-19T12:00:00Z'),dir=await mkdtemp(join(tmpdir(),'ys-pcpr-bench-'));
const issuer=generateKeyPairSync('ed25519'),pub=issuer.publicKey.export({type:'spki',format:'pem'}),repo=new LocalRepository(join(dir,'state.json'));
const elapsed=(fn)=>{const a=performance.now();const value=fn();return {value,ms:performance.now()-a};};
const timeAsync=async fn=>{const a=performance.now();const value=await fn();return {value,ms:performance.now()-a};};
const signKey=new Map([['demo-1',pub]]),handoffKeys=new Map([[recoveryIssuerKeyIdFor(issuer.privateKey),issuer.publicKey]]);
const samples=[];let exampleValid=null,exampleRejected=null;
try {
  for(const gateId of ['A','B']) {
    const gateKeys=await createGateKeys(),challenge=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'},now),device=await repo.enrollDevice(challenge.challengeId,gateKeys.publicKey,await proveEnrollment(challenge,gateKeys.privateKey),now+1);
    const close=await signHistoryEvent(device,gateKeys.privateKey,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});await repo.applySignedBatch([close],pub);
    const assigned=CONFIG.departures.find(d=>d.id==='DEMO-WINTER-001').gates.find(g=>g.id===gateId).allocation;
    const cp={gateId,departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned,revision:1,closed:true,physical:0,verified:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:[],at:new Date(now).toISOString()};
    const anchor=await signHistoryEvent(device,gateKeys.privateKey,2,close.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});await repo.applySignedBatch([anchor],pub);await repo.putCheckpoint({...cp,deviceId:device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:2,historyDigest:anchor.digest});
  }
  const sizes=[1,5,10,20],items=sizes.flatMap((n)=>Array.from({length:n},(_,i)=>({passengerId:`PAX-SYN-BENCH-${n}-${i+1}`,envelope:(()=>{const payload={version:1,keyId:'demo-1',passId:`YS-${String(n).padStart(2,'0')}-${String(i+1).padStart(2,'0')}-${randomUUID().replaceAll('-','').slice(0,12).toUpperCase()}`,departureId:'DEMO-WINTER-001',allocationVersion:1,allowedGates:['A','B'],expiresAt:now+86400000,recoveryPassengerId:`PAX-SYN-BENCH-${n}-${i+1}`};return{payload,signature:sign(null,Buffer.from(canonical(payload)),issuer.privateKey).toString('base64')};})()})));
  const unique=[...new Map(items.map(x=>[x.passengerId,x])).values()].slice(0,20);
  for(const count of sizes) for(let replicate=0;replicate<15;replicate++) {
    const composition=await timeAsync(()=>composeTrustedV3Evidence({repository:repo,departureId:'DEMO-RECOVERY-001',entitlements:unique,trustedIssuerKeys:signKey,trustedHandoffKeys:handoffKeys,evaluatedAt:now}));
    const chosen=unique.slice(0,count),assignments=chosen.map((x,i)=>({passengerId:x.passengerId,originalEntitlementRef:x.envelope.payload.passId,recoveryDepartureId:'DEMO-RECOVERY-001',groupId:`G-${String(i).padStart(2,'0')}`})).sort((a,b)=>a.passengerId.localeCompare(b.passengerId));
    const groups=assignments.map(x=>({groupId:x.groupId,policy:'SPLIT_ALLOWED',members:[x.passengerId]})).sort((a,b)=>a.groupId.localeCompare(b.groupId));
    const constraints=chosen.map(x=>({passengerId:x.passengerId,readyAt:10,departureAt:20,deadline:100,maxWaitMs:1000,requiredAssistance:[],availableAssistance:[]})).sort((a,b)=>a.passengerId.localeCompare(b.passengerId));
    const candidate={decisionId:randomUUID(),departureId:'DEMO-RECOVERY-001',assignments,groups,unassignedPassengerIds:[],constraints,deviceScope:null,validUntil:now+60000};
    const builder=elapsed(()=>buildRecoveryCertificate({trustedEvidence:composition.value,candidate}));
    const canonicalRun=elapsed(()=>canonicalCertificateValue(builder.value));
    const verification=elapsed(()=>verifyRecoveryCertificate({certificate:builder.value,trustedEvidence:composition.value,evaluatedAt:now}));
    if(replicate===0&&count===1) exampleValid={certificate:builder.value,result:verification.value};
    if(replicate===0&&count===5) exampleRejected={certificate:builder.value,result:verification.value};
    samples.push({assignments:count,replicate:replicate+1,evidenceRecords:composition.value.evidence.facts.length,compositionMs:composition.ms,constructionMs:builder.ms,canonicalAndEncodingMs:canonicalRun.ms,verificationMs:verification.ms,endToEndMs:composition.ms+builder.ms+canonicalRun.ms+verification.ms,certificateBytes:Buffer.byteLength(canonicalRun.value),result:verification.value.status,expectedCapacityOutcome:count<=3?'feasible':'capacity rejection'});
  }
  await repo.mutate(state=>{state.v4M2SyntheticRevisionMarker='STALE_CERTIFICATE_FIXTURE_ONLY';});
  const fresh=await composeTrustedV3Evidence({repository:repo,departureId:'DEMO-RECOVERY-001',entitlements:unique,trustedIssuerKeys:signKey,trustedHandoffKeys:handoffKeys,evaluatedAt:now});
  const staleResult=verifyRecoveryCertificate({certificate:exampleValid.certificate,trustedEvidence:fresh,evaluatedAt:now});
  const memory=process.memoryUsage();
  console.log(JSON.stringify({schema:'YATRASEAL_V4_M2_PCPR_BENCHMARK',version:1,environment:'local Node.js; synthetic signed V3 repository fixture; not AWS performance',sampleCount:samples.length,compositionEvidenceCount:unique.length,repetitionsPerSize:15,measurements:samples,examples:{validCertificate:exampleValid.certificate,capacityRejectedCertificate:exampleRejected.certificate,capacityRejectedResult:exampleRejected.result,staleCertificate:exampleValid.certificate,staleResult,verificationArtifact:createVerificationArtifact(exampleValid.result)},heapUsedBytes:memory.heapUsed,rssBytes:memory.rss},null,2));
} finally { await rm(dir,{recursive:true,force:true}); }
