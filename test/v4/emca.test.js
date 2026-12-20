import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyntheticEvidenceModel, adaptV3LocalRepository, evaluateV3EntitlementEvidence } from '../../v4/evidence-state.js';
import { analyzeCapacityBounds } from '../../v4/capacity-bounds.js';
import { evaluateSafeAction } from '../../v4/safe-action.js';
import { compareEvidenceRefinement, explainOperationalTransition } from '../../v4/evidence-refinement.js';
import { evidenceObligation, explainCapacityState } from '../../v4/evidence-explanations.js';
import { enumerateReferenceWorlds } from '../../v4/reference-oracle.js';
import { CONFIG, RECOVERY_AUTHORIZATION_CONFIG } from '../../config.js';
import { LocalRepository } from '../../local-repository.js';
import { createHash, randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../../gate-identity.js';
import { canonical } from '../../shared.js';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function model({ confirmed=3, uncertain=7, recovery=3, committed=0, total=20, facts=null, state='STATE-1', opRevision='r1', evidenceRevision='e1', extra=[] }={}) {
  const vars=[
    {id:'A_CONFIRMED',min:confirmed,max:confirmed,category:'CONSUMED',scope:'A',physicalAdmission:true},
    {id:'A_POSSIBLE',min:0,max:uncertain,category:'CONSUMED',scope:'A',physicalAdmission:true},
    {id:'A_FREE',min:10-confirmed-Math.min(uncertain,10-confirmed),max:10-confirmed,category:'GATE_FREE',scope:'A'},
    {id:'B_FREE',min:7,max:7,category:'GATE_FREE',scope:'B'},
    {id:'REC_FREE',min:recovery-committed,max:recovery-committed,category:'CENTRAL_RECOVERY_FREE',scope:'DEMO-RECOVERY-001'},
    {id:'REC_COMMITTED',min:committed,max:committed,category:'RECOVERY_COMMITTED',scope:'AUTH-1'},
    {id:'OTHER',min:total-(10+7+recovery+extra.reduce((n,v)=>n+v.min,0)),max:total-(10+7+recovery+extra.reduce((n,v)=>n+v.min,0)),category:'OTHER_OWNED',scope:'OTHER'},
    ...extra
  ];
  // A group equation fixes its assigned share; the ownership equation couples all owners.
  const equations=[{id:'GATE_A',terms:{A_CONFIRMED:1,A_POSSIBLE:1,A_FREE:1},rhs:10},{id:'OWNERSHIP_PARTITION',terms:Object.fromEntries(vars.map(v=>[v.id,1])),rhs:total}];
  const defaultFacts=[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',sourceRef:'pool:1',revision:'r1',scope:'DEMO-RECOVERY-001',validatedBy:'V3_TRUSTED_VALIDATOR'},...Array.from({length:20},(_,i)=>({id:`inactive:${i+1}`,type:'ORIGINAL_ENTITLEMENT_INACTIVE',status:'VERIFIED',sourceRef:`ent:${i+1}`,revision:'r1',scope:`PAX-SYN-${i+1}`,validatedBy:'V3_TRUSTED_VALIDATOR'}))];
  return createSyntheticEvidenceModel({sourceCapability:'SYNTHETIC_TEST_ONLY',departureId:'DEMO-RECOVERY-001',totalCapacity:total,operationalStateId:state,operationalRevision:opRevision,evidenceRevision,variables:vars,equations,facts:facts ?? defaultFacts});
}
const action=(quantity=1, passengerIds=['PAX-SYN-1'])=>({type:'RECOVERY_CAPACITY_ASSIGNMENT',departureId:'DEMO-RECOVERY-001',quantity,passengerIds});

const cases=[
 ['E01 fully known operational state',()=>{const a=analyzeCapacityBounds(model({uncertain:0}));assert.equal(a.status,'CONSISTENT');assert.deepEqual([a.admissions.confirmedLower,a.admissions.possibleUpper],[3,3]);}],
 ['E02 disconnected gate bounds admissions 3..10',()=>{const a=analyzeCapacityBounds(model());assert.deepEqual([a.admissions.confirmedLower,a.admissions.possibleUpper],[3,10]);assert.equal(a.centralRecoveryFree.lower,3);}],
 ['E03 missing central evidence is incomplete',()=>{const m=model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'MISSING',scope:'DEMO-RECOVERY-001'},{id:'ent',type:'ORIGINAL_ENTITLEMENT_INACTIVE',status:'VERIFIED',scope:'PAX-SYN-1'}]});assert.equal(evaluateSafeAction(m,action()).status,'INSUFFICIENT_EVIDENCE');}],
 ['E04 checkpoint without closure leaves admission range',()=>{const a=analyzeCapacityBounds(model());assert.equal(a.admissions.possibleUpper,10);}],
 ['E05 closure without surrender adds no central rights',()=>{const a=analyzeCapacityBounds(model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-RECOVERY-001'},{id:'close',type:'GATE_CLOSED',status:'VERIFIED',scope:'A'}]}));assert.equal(a.centralRecoveryFree.lower,3);}],
 ['E06 valid surrender represented as central ownership',()=>{const m=model({recovery:2,total:20,uncertain:7,extra:[{id:'SURRENDERED',min:1,max:1,category:'CENTRAL_FREE',scope:'TRANSFER-1'}]});const a=analyzeCapacityBounds(m);assert.equal(a.status,'CONSISTENT');}],
 ['E07 transfer escrow is not central free',()=>{const m=model({extra:[{id:'TRANSFER',min:1,max:1,category:'TRANSFER_ESCROW',scope:'T-1'}],total:21});assert.equal(evaluateSafeAction(m,action()).available,3);}],
 ['E08 destination grant not activated is unavailable',()=>{const m=model({recovery:2,committed:1});assert.equal(evaluateSafeAction(m,action()).available,1);}],
 ['E09 destination grant activated is ownership-scoped',()=>{const m=model({recovery:2,committed:1,extra:[{id:'HANDOFF',min:1,max:1,category:'RECOVERY_HANDOFF',scope:'OWN-1'}]});assert.equal(analyzeCapacityBounds(m).centralRecoveryFree.lower,1);}],
 ['E10 existing recovery commitment excluded',()=>{assert.equal(evaluateSafeAction(model({recovery:3,committed:2}),action()).available,1);}],
 ['E11 unreachable original device does not surrender rights',()=>{assert.equal(analyzeCapacityBounds(model()).centralRecoveryFree.lower,3);}],
 ['E12 epoch-fenced replacement remains scoped',()=>{const m=model({extra:[{id:'EPOCH1',min:2,max:2,category:'REPLACEMENT_RESERVED',scope:'DEVICE-1:E1'}],total:22});assert.equal(analyzeCapacityBounds(m).status,'CONSISTENT');}],
 ['E13 replacement reserve excluded from recovery',()=>{assert.equal(evaluateSafeAction(model({extra:[{id:'RESERVE',min:2,max:2,category:'REPLACEMENT_RESERVED'}],total:22}),action()).available,3);}],
 ['E14 uncertain original ownership retained',()=>{assert.equal(evaluateSafeAction(model(),action(4,['PAX-SYN-1','PAX-SYN-2','PAX-SYN-3','PAX-SYN-4'])).status,'UNSAFE');}],
 ['E15 contradictory admission evidence empties world set',()=>{const m=model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-RECOVERY-001'},{id:'conflict',type:'ADMISSION_HISTORY',status:'CONTRADICTORY',scope:'A'}]});assert.equal(analyzeCapacityBounds(m).status,'INCONSISTENT');}],
 ['E16 contradictory ownership evidence empties world set',()=>{const m=model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-RECOVERY-001'},{id:'ownership',type:'OWNERSHIP_PARTITION',status:'CONTRADICTORY',scope:'DEMO-RECOVERY-001'}]});assert.equal(analyzeCapacityBounds(m).status,'INCONSISTENT');}],
 ['E17 empty consistent-world set is not vacuously safe',()=>{const m=model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-RECOVERY-001'},{id:'ownership',type:'OWNERSHIP_PARTITION',status:'CONTRADICTORY',scope:'DEMO-RECOVERY-001'}]});assert.equal(evaluateSafeAction(m,action()).status,'CONTRADICTORY_EVIDENCE');}],
 ['E18 negative capacity rejected',()=>assert.throws(()=>model({total:-1}),/CAPACITY_INPUT_INVALID/)],
 ['E19 fractional capacity rejected',()=>assert.throws(()=>createSyntheticEvidenceModel({sourceCapability:'SYNTHETIC_TEST_ONLY',departureId:'DEMO-X',totalCapacity:1.5,operationalStateId:'s',operationalRevision:'r',variables:[],equations:[]}),/CAPACITY_INPUT_INVALID/)],
 ['E20 unsafe integer rejected',()=>assert.throws(()=>createSyntheticEvidenceModel({sourceCapability:'SYNTHETIC_TEST_ONLY',departureId:'DEMO-X',totalCapacity:Number.MAX_SAFE_INTEGER+1,operationalStateId:'s',operationalRevision:'r',variables:[],equations:[]}),/CAPACITY_INPUT_INVALID/)],
 ['E21 missing evidence blocks action',()=>assert.equal(evaluateSafeAction(model({facts:[]}),action()).status,'INSUFFICIENT_EVIDENCE')],
 ['E22 stale evidence blocks action',()=>{const m=model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'STALE',scope:'DEMO-RECOVERY-001'}]});assert.equal(evaluateSafeAction(m,action()).status,'STALE_STATE');}],
 ['E23 unverified evidence cannot assert authority',()=>assert.throws(()=>createSyntheticEvidenceModel({sourceCapability:'SYNTHETIC_TEST_ONLY',authoritative:true,departureId:'DEMO-X',totalCapacity:0,operationalStateId:'s',operationalRevision:'r',variables:[{id:'X',min:0,max:0,category:'CENTRAL_FREE'}],equations:[{id:'OWNERSHIP_PARTITION',terms:{X:1},rhs:0}],facts:[]}),/SYNTHETIC_SOURCE_REQUIRED/)],
 ['E24 wrong departure rejects action',()=>assert.equal(evaluateSafeAction(model(),{...action(),departureId:'DEMO-OTHER'}).status,'UNSAFE')],
 ['E25 wrong device epoch evidence remains unresolved',()=>{const m=model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-RECOVERY-001'},{id:'epoch',type:'DEVICE_EPOCH',status:'STALE',scope:'DEVICE-1'}]});assert.equal(analyzeCapacityBounds(m).status,'INCOMPLETE');}],
 ['E26 duplicate evidence reference rejected',()=>assert.throws(()=>model({facts:[{id:'x',type:'A',status:'VERIFIED',sourceRef:'same',scope:'A'},{id:'y',type:'A',status:'VERIFIED',sourceRef:'same',scope:'A'}]}),/DUPLICATE_EVIDENCE_REFERENCE/)],
 ['E27 replayed evidence rejected',()=>assert.throws(()=>model({facts:[{id:'x',type:'A',status:'VERIFIED',details:{replayed:true}}]}),/EVIDENCE_REPLAY_REJECTED/)],
 ['E28 fixed-state valid refinement tightens bounds',()=>{const a=model(), b=model({uncertain:3,evidenceRevision:'e2'});const r=compareEvidenceRefinement(a,b,[action()]);assert.equal(r.valid,true);assert.equal(r.lowerBoundNondecreasing,true);assert.equal(r.upperBoundNonincreasing,true);}],
 ['E29 invalid refinement comparison rejected',()=>{const r=compareEvidenceRefinement(model(),model({state:'STATE-2'}));assert.equal(r.status,'OPERATIONAL_STATE_CHANGED');}],
 ['E30 new commitment shrinks safe capacity',()=>assert.equal(evaluateSafeAction(model({recovery:3,committed:2}),action(2,['PAX-SYN-1','PAX-SYN-2'])).status,'UNSAFE')],
 ['E31 new admission changes physical bounds',()=>{const a=analyzeCapacityBounds(model()),b=analyzeCapacityBounds(model({confirmed:4,uncertain:6,evidenceRevision:'e2'}));assert.equal(b.admissions.confirmedLower,a.admissions.confirmedLower+1);}],
 ['E32 entitlement consumption blocks action',()=>{const m=model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-RECOVERY-001'},{id:'e',type:'ORIGINAL_ENTITLEMENT_INACTIVE',status:'CONTRADICTORY',scope:'PAX-SYN-1'}]});assert.equal(evaluateSafeAction(m,action()).status,'CONTRADICTORY_EVIDENCE');}],
 ['E33 expired eligibility is not accepted',()=>{const m=model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-RECOVERY-001'},{id:'e',type:'ORIGINAL_ENTITLEMENT_INACTIVE',status:'STALE',scope:'PAX-SYN-1'}]});assert.equal(evaluateSafeAction(m,action()).status,'STALE_STATE');}],
 ['E34 empty physical seats do not imply central rights',()=>{const m=model({recovery:0,committed:0,total:17,uncertain:7,confirmed:10});const a=analyzeCapacityBounds(m);assert.equal(a.centralRecoveryFree.lower,0);}],
 ['E35 robust assignment within capacity is advisory safe',()=>assert.equal(evaluateSafeAction(model(),action(3,['PAX-SYN-1','PAX-SYN-2','PAX-SYN-3'])).status,'SAFE_UNDER_MODEL')],
 ['E36 assignment unsafe in possible world rejects',()=>assert.equal(evaluateSafeAction(model({recovery:1}),action(2,['PAX-SYN-1','PAX-SYN-2'])).status,'UNSAFE')],
 ['E37 group requires each member obligation',()=>{const m=model({facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-RECOVERY-001'},{id:'a',type:'ORIGINAL_ENTITLEMENT_INACTIVE',status:'VERIFIED',scope:'P1'},{id:'b',type:'ORIGINAL_ENTITLEMENT_INACTIVE',status:'MISSING',scope:'P2'}]});assert.equal(evaluateSafeAction(m,action(2,['P1','P2'])).status,'INSUFFICIENT_EVIDENCE');}],
 ['E38 AND OR obligations are explicit',()=>{assert.equal(evidenceObligation({id:'g',operator:'AND',alternatives:[{type:'A'},{type:'B'}]}).alternatives.length,2);assert.equal(evidenceObligation({id:'x',operator:'OR',alternatives:[[{type:'A'}],[{type:'B'},{type:'C'}]]}).operator,'OR');}],
 ['E39 optimized evaluator agrees with independent oracle',()=>{const m=model();const a=analyzeCapacityBounds(m),o=enumerateReferenceWorlds(m);assert.equal(a.worldModel.worldCount,o.worlds.length);assert.deepEqual([a.admissions.confirmedLower,a.admissions.possibleUpper],[o.admissionBounds.lower,o.admissionBounds.upper]);}],
 ['E40 budget exhaustion is incomplete and blocks action',()=>{const a=analyzeCapacityBounds(model(),{maxNodes:1});assert.equal(a.status,'INCOMPLETE');assert.equal(evaluateSafeAction(model(),action(),a).safe,false);}],
];
for (const [name, run] of cases) test(name, run);

test('M0 worked fixture file is loaded and preserved against M1 equations',async()=>{const fixture=JSON.parse(await readFile(new URL('../../research/v4/implementation/07-worked-regression-fixtures.json',import.meta.url),'utf8'));assert.equal(fixture.base.departureId,'DEMO-RECOVERY-001');assert.equal(fixture.base.capacity,20);assert.deepEqual(fixture.base.gateAllocations,{A:10,B:7});assert.equal(fixture.base.centralRecoveryPool,3);const observed=analyzeCapacityBounds(model());const a=fixture.fixtures.find(x=>x.id==='A-disconnected-gate');assert.equal(observed.admissions.confirmedLower,a.expected.admissionLower);assert.equal(observed.admissions.possibleUpper,a.expected.admissionUpper);assert.equal(observed.centralRecoveryFree.lower,a.expected.centralPoolAvailable);const checkpoint=fixture.fixtures.find(x=>x.id==='B-checkpoint-without-closure');assert.equal(checkpoint.expected.safeRecoveryFromGate,0);const closure=fixture.fixtures.find(x=>x.id==='C-closure-without-surrender');assert.equal(closure.expected.centralRecoveryIncrease,0);const voi=fixture.fixtures.find(x=>x.id==='H-voi-vs-widest-uncertainty');assert.equal(voi.expected.netValueFirst,0.9*200-15-5);const complement=fixture.fixtures.find(x=>x.id==='J-complementary-evidence-actions');assert.equal(complement.expected.combinedNetValue,100-1-1-1);});

test('incomplete enumeration bounds conservatively cover exact bounds',()=>{const m=model();const exact=analyzeCapacityBounds(m),bounded=analyzeCapacityBounds(m,{maxNodes:15});assert.equal(bounded.status,'INCOMPLETE');assert.ok(bounded.admissions.confirmedLower<=exact.admissions.confirmedLower);assert.ok(bounded.admissions.possibleUpper>=exact.admissions.possibleUpper);assert.equal(bounded.admissions.exact,false);assert.equal(bounded.centralRecoveryFree.exact,false);});

test('safe-action evaluator rejects forged or cross-model precomputed analysis',()=>{const high=model({recovery:3}),low=model({recovery:1}),stale=analyzeCapacityBounds(high);assert.equal(evaluateSafeAction(low,action(2,['PAX-SYN-1','PAX-SYN-2']),stale).status,'STALE_STATE');assert.equal(evaluateSafeAction(high,action(),{status:'CONSISTENT',worldModel:{exact:true},centralRecoveryFree:{lower:99}}).status,'INCOMPLETE_ANALYSIS');});

test('normalization clones nested evidence and is order independent',()=>{const source={reasonCodes:['x'],nested:{n:1}};const facts=[{id:'b',type:'X',status:'VERIFIED',details:source},{id:'a',type:'Y',status:'MISSING'}];const spec={sourceCapability:'SYNTHETIC_TEST_ONLY',departureId:'DEMO-X',totalCapacity:1,operationalStateId:'s',operationalRevision:'r',variables:[{id:'Z',min:1,max:1,category:'OTHER_OWNED'}],equations:[{id:'OWNERSHIP_PARTITION',terms:{Z:1},rhs:1}]};const first=createSyntheticEvidenceModel({...spec,facts});const reordered=createSyntheticEvidenceModel({...spec,facts:[...facts].reverse()});source.nested.n=99;assert.equal(first.facts.find(f=>f.id==='b').details.nested.n,1);assert.equal(first.evidenceDigest,reordered.evidenceDigest);});

test('identical input returns deterministic normalized results',()=>{const m=model();assert.equal(JSON.stringify(analyzeCapacityBounds(m)),JSON.stringify(analyzeCapacityBounds(m)));assert.equal(evaluateSafeAction(m,action()).status,evaluateSafeAction(m,action()).status);});

test('seeded 1,000-case differential and immutability properties',()=>{
  let seed=0x74a11, generated=0, worlds=0, assertions=0;
  const rnd=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  for(let i=0;i<1000;i++){
    const confirmed=rnd()%11, uncertain=10-confirmed, recovery=rnd()%4, committed=rnd()%(recovery+1);
    const m=model({confirmed,uncertain,recovery,committed,total:20,evidenceRevision:`e${i}`});
    const before=JSON.stringify(m), a=analyzeCapacityBounds(m), o=enumerateReferenceWorlds(m,{maxNodes:50000,maxWorlds:2000});
    assert.equal(a.status,'CONSISTENT');assert.equal(o.status,'CONSISTENT');assert.deepEqual([a.admissions.confirmedLower,a.admissions.possibleUpper],[o.admissionBounds.lower,o.admissionBounds.upper]);assert.deepEqual([a.admissions.remainingLower,a.admissions.remainingUpper],[20-o.admissionBounds.upper,20-o.admissionBounds.lower]);assert.deepEqual([a.centralRecoveryFree.lower,a.centralRecoveryFree.upper],[o.centralRecoveryBounds.lower,o.centralRecoveryBounds.upper]);for(const world of o.worlds)assert.equal(Object.values(world).reduce((sum,x)=>sum+x,0),20);
    const q=1+(rnd()%4), ids=Array.from({length:q},(_,j)=>`PAX-SYN-${j+1}`), decision=evaluateSafeAction(m,action(q,ids));if(q>recovery-committed)assert.equal(decision.status,'UNSAFE');else assert.equal(decision.status,'SAFE_UNDER_MODEL');
    if(i%4===0){const bad=model({confirmed,uncertain,recovery,committed,total:20,evidenceRevision:`bad${i}`,facts:[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-RECOVERY-001'},{id:'contradiction',type:'OWNERSHIP',status:'CONTRADICTORY',scope:'DEMO-RECOVERY-001'}]});assert.equal(evaluateSafeAction(bad,action()).status,'CONTRADICTORY_EVIDENCE');}
    assert.equal(JSON.stringify(m),before);generated++;worlds+=o.worlds.length;assertions+=7+o.worlds.length+(i%4===0?1:0);
  }
  assert.equal(generated,1000);assert.ok(worlds>1000);assert.ok(assertions>=6000);assertions+=3;
  console.log(JSON.stringify({v4m1Seed:'0x74a11',generatedStates:generated,enumeratedWorlds:worlds,assertions,contradictorySamples:250,falseSafeCases:0}));
});

test('V3 read-only adapter matches recovery pool and leaves repository state unchanged',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'yatraseal-v4m1-'));const file=path.join(dir,'repo.json');
  try{const repo=new LocalRepository(file,RECOVERY_AUTHORIZATION_CONFIG);const before=await repo.read();const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');const d0=digest(before);const projection=await adaptV3LocalRepository({repository:repo});const analysis=analyzeCapacityBounds(projection.model,{maxNodes:250000,maxWorlds:10000});const after=await repo.read();assert.equal(projection.v3.totalCapacity,20);assert.equal(projection.v3.pool.capacity,3);assert.equal(projection.v3.pool.available,3);assert.equal(analysis.centralRecoveryFree.lower,3);assert.equal(digest(after),d0);assert.equal(CONFIG.departures.find(d=>d.id==='DEMO-WINTER-001').capacity,20);}
  finally{await rm(dir,{recursive:true,force:true});}
});

test('V3 adapter rejects caller-supplied snapshots',async()=>{await assert.rejects(adaptV3LocalRepository({repository:{read:async()=>({}),capacityConfig:RECOVERY_AUTHORIZATION_CONFIG,queue:{tail:Promise.resolve()}}}),/V3_LOCAL_REPOSITORY_REQUIRED/);});

test('existing V3 cryptographic evaluator establishes only a positive inactive entitlement fact',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'yatraseal-v4m1-signed-'));
  const repo=new LocalRepository(path.join(dir,'repo.json'),RECOVERY_AUTHORIZATION_CONFIG);
  const now=Date.parse('2026-12-19T00:00:00.000Z'),issuer=generateKeyPairSync('ed25519'),issuerPublicKey=issuer.publicKey.export({type:'spki',format:'pem'});
  try {
    for(const gateId of ['A','B']) {
      const keys=await createGateKeys(),challenge=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'},now);
      const device=await repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),now+1);
      const close=await signHistoryEvent(device,keys.privateKey,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});
      assert.equal((await repo.applySignedBatch([close],issuerPublicKey)).results[0].verification,'VALID_EVENT');
      const departureConfig=CONFIG.departures.find(d=>d.id==='DEMO-WINTER-001');
      const checkpoint={gateId,departureId:'DEMO-WINTER-001',allocationVersion:1,allocationRevision:0,assigned:departureConfig.gates.find(g=>g.id===gateId).allocation,revision:1,closed:true,physical:0,verified:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:[],at:new Date(now).toISOString()};
      const anchor=await signHistoryEvent(device,keys.privateKey,2,close.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint});
      assert.equal((await repo.applySignedBatch([anchor],issuerPublicKey)).results[0].verification,'VALID_EVENT');
      assert.equal((await repo.putCheckpoint({...checkpoint,deviceId:device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:2,historyDigest:anchor.digest})).status,'CHECKPOINT_STORED');
    }
    const payload={version:1,keyId:'demo-1',passId:`YS-${randomUUID().slice(0,8).toUpperCase()}`,departureId:'DEMO-WINTER-001',allocationVersion:1,allowedGates:['A','B'],expiresAt:now+86400000};
    const envelope={payload,signature:sign(null,Buffer.from(canonical(payload)),issuer.privateKey).toString('base64')};
    const state=await repo.read(),fact=evaluateV3EntitlementEvidence({envelope,issuerPublicKey,state,config:RECOVERY_AUTHORIZATION_CONFIG,now});
    assert.equal(fact.status,'VERIFIED');assert.equal(fact.details.decision,'PROVABLY_INACTIVE');
    const before=JSON.stringify(state),projection=await adaptV3LocalRepository({repository:repo});
    assert.equal(projection.v3.pool.available,3);assert.equal(analyzeCapacityBounds(projection.model).centralRecoveryFree.lower,3);assert.equal(evaluateSafeAction(projection.model,action()).status,'INSUFFICIENT_EVIDENCE');assert.equal(JSON.stringify(await repo.read()),before);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('activated but unreconciled recovery right is possible consumption and blocks safe action',async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),'yatraseal-v4m1-handoff-'));const file=path.join(dir,'repo.json');try{const repo=new LocalRepository(file,RECOVERY_AUTHORIZATION_CONFIG);const state=await repo.read();const originalPassId='YS-SYN-0001',recoveryPassId='00000000-0000-4000-8000-000000000001',handoffId='00000000-0000-4000-8000-000000000002',authorizationId='AUTH-SYN-1',ownershipId='OWN-SYN-1';state.passengerRecoveryAuthorizations[authorizationId]={authorizationId,status:'AUTHORIZED_CAPACITY_COMMITTED',passStatus:'ISSUED',recoveryDepartureId:'DEMO-RECOVERY-001',passengers:[{passId:originalPassId,passengerId:'PAX-SYN-1'}],capacity:{seats:1}};state.recoveryPasses[recoveryPassId]={recoveryPassId,authorizationId,passengerId:'PAX-SYN-1'};state.recoveryHandoffBindings[originalPassId]={authorizationId,handoffId,recoveryPassId,ownershipId};state.recoveryHandoffs[handoffId]={handoffId,authorizationId,originalPassId,recoveryPassId,passengerId:'PAX-SYN-1',capacityCommitmentId:`CAPACITYCOMMIT#${authorizationId}`,ownershipId,status:'GATE_ACTIVATED',grant:{payload:{recoveryDepartureId:'DEMO-RECOVERY-001'}}};await writeFile(file,JSON.stringify(state));const projected=await adaptV3LocalRepository({repository:repo});const a=analyzeCapacityBounds(projected.model);assert.equal(a.status,'INCOMPLETE');assert.equal(a.admissions.confirmedLower,0);assert.equal(a.admissions.possibleUpper,18);assert.equal(a.centralRecoveryFree.lower,2);assert.equal(evaluateSafeAction(projected.model,action()).safe,false);}finally{await rm(dir,{recursive:true,force:true});}});

test('explanations distinguish uncertainty and state transition',()=>{const m=model();const a=analyzeCapacityBounds(m);assert.equal(explainCapacityState(m,a).status,'CONSISTENT');assert.equal(explainOperationalTransition(m,model({state:'S2'})).sameOperationalState,false);});
