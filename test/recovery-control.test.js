import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceRecommendationState, evidenceSnapshotBinding, projectRecoveryCase, sortRecoveryQueue } from '../web/recovery-control.js';

const entitlements=['PAX-FAMILY-A','PAX-FAMILY-B'].map(passengerId=>({passengerId,envelope:{payload:{departureId:'DEMO-WINTER-001'}}}));
const capacity={departureId:'DEMO-RECOVERY-001',capacity:3,available:3,committed:0,eligible:true,conserved:true};
const base={groupId:'FAMILY-SYN',groupPolicy:'KEEP_TOGETHER',assistance:['ASSISTED'],departureAt:30,deadline:60,entitlements,capacity};

test('case stays deferred on missing evidence and excludes uncertain original seats',()=>{
  const search={status:'COMPLETE',extraction:{obligations:[{gateId:'A',deviceId:'device-a',keyId:'key-a',epoch:1,sourceRevision:'rev-a',requiredFacts:['SIGNED_CLOSURE','FINAL_SIGNED_CHECKPOINT']},{gateId:'B',deviceId:'device-b',keyId:'key-b',epoch:1,sourceRevision:'rev-b',requiredFacts:['SIGNED_CLOSURE','FINAL_SIGNED_CHECKPOINT']}]}};
  const input={...base,search};const before=structuredClone(input);const result=projectRecoveryCase(input);
  assert.equal(result.queue,'READY_FOR_INDEPENDENT_VERIFICATION');
  assert.equal(result.declaredDepartureAt,30);
  assert.equal(result.decision,'DEFERRED');assert.equal(result.pool.uncertainOriginal,'UNKNOWN_AND_EXCLUDED');
  assert.deepEqual(result.timeline.filter(x=>x.kind==='CONDITIONAL_OBLIGATION').map(x=>x.revision),['rev-a','rev-b']);
  assert.deepEqual(input,before);
});

test('accepted inactivity permits only an authorization check; consumption blocks',()=>{
  const eligibility={accepted:true,entitlements:entitlements.map(x=>({passengerId:x.passengerId,status:'PROVABLY_INACTIVE',evidenceRevision:'signed-revision'}))};
  const ready=projectRecoveryCase({...base,eligibility,eligibilityCurrent:true,verification:{status:'VERIFIED'},verificationCurrent:true});
  assert.equal(ready.queue,'ELIGIBLE_FOR_AUTHORIZATION_CHECK');assert.equal(ready.decision,'VERIFIED_ADVISORY');
  const incomplete=projectRecoveryCase({...base,eligibility,eligibilityCurrent:true,evidenceComplete:false});assert.equal(incomplete.queue,'EVIDENCE_REQUIRED');assert.equal(incomplete.timeline.filter(x=>x.kind==='ACCEPTED_REPOSITORY_EVALUATION').length,2);
  const consumed=projectRecoveryCase({...base,eligibility,eligibilityCurrent:false,verification:{status:'DEFERRED',reasonCode:'ORIGINAL_ENTITLEMENT_CONSUMED'},verificationCurrent:true});
  assert.equal(consumed.queue,'CONSUMED_OR_BLOCKED');assert.equal(consumed.decision,'CONSUMED');assert.equal(consumed.pool.available,3);
  const stale=projectRecoveryCase({...base,eligibility,eligibilityCurrent:false,verification:{status:'VERIFIED'},verificationCurrent:false});
  assert.equal(stale.queue,'EVIDENCE_REQUIRED');assert.equal(stale.decision,'DEFERRED');
});

test('commit, handoff and central assurance are distinct; queue sort is read-only',()=>{
  const auth={accepted:true,status:'AUTHORIZED_CAPACITY_COMMITTED',capacity:{seats:2},commitRevision:'r2'};
  const committed=projectRecoveryCase({...base,capacity:{...capacity,available:1,committed:2},authorization:auth});
  assert.equal(committed.queue,'HANDOFF_OR_GATE_ACTION_PENDING');assert.equal(committed.pool.available,1);
  const reconciled=projectRecoveryCase({...base,authorization:auth,handoff:{status:'RECONCILED',members:[{passengerId:'PAX-FAMILY-A',status:'RECONCILED'}]},assurance:{recovery:{centrallyReconciledAdmissions:1,pendingEvidence:0}}});
  assert.equal(reconciled.queue,'CENTRALLY_RECONCILED');
  const pending=projectRecoveryCase({...base,authorization:auth,handoff:{status:'PARTIALLY_OR_FULLY_ACTIVATED',members:[{passengerId:'PAX-FAMILY-A',status:'GATE_ACTIVATED',admissionEventId:'signed-event'}]},assurance:{recovery:{centrallyReconciledAdmissions:0,pendingEvidence:1}}});
  assert.equal(pending.queue,'RECONCILIATION_REQUIRED');
  const rows=[{caseId:'B',declaredDeadline:80,declaredAssistance:[]},{caseId:'A',declaredDeadline:30,declaredAssistance:['ASSISTED']}];const snapshot=structuredClone(rows);
  assert.deepEqual(sortRecoveryQueue(rows).map(x=>x.caseId),['A','B']);assert.deepEqual(sortRecoveryQueue(rows,'ASSISTANCE').map(x=>x.caseId),['A','B']);assert.deepEqual(rows,snapshot);
  assert.throws(()=>sortRecoveryQueue(rows,'CAPACITY'));
});

test('conditional evidence requests disappear for changed declarations or stale and unknown snapshots',()=>{
  assert.equal(evidenceRecommendationState({hasSearch:false}),'NONE');
  for(const snapshotStatus of ['CURRENT','INCOMPLETE'])assert.equal(evidenceRecommendationState({hasSearch:true,declarationsMatch:true,snapshotStatus}),'CONDITIONAL');
  for(const snapshotStatus of ['STALE','CHECKING','UNSUPPORTED',undefined])assert.equal(evidenceRecommendationState({hasSearch:true,declarationsMatch:true,snapshotStatus}),'STALE_OR_UNKNOWN');
  assert.equal(evidenceRecommendationState({hasSearch:true,declarationsMatch:true,snapshotStatus:'CURRENT',snapshotMatches:false}),'STALE_OR_UNKNOWN');
  assert.equal(evidenceRecommendationState({hasSearch:true,declarationsMatch:false,snapshotStatus:'CURRENT'}),'STALE_DECLARATIONS');
  const snapshot={consistency:'SQLITE',processBoundary:'store',repositoryId:'repo',departureId:'original',recoveryDepartureId:'recovery',revision:{sequence:2,digest:'head'},configDigest:'config',createdAt:'old'};
  assert.equal(evidenceSnapshotBinding(snapshot),evidenceSnapshotBinding({...snapshot,createdAt:'new'}));
  assert.notEqual(evidenceSnapshotBinding(snapshot),evidenceSnapshotBinding({...snapshot,configDigest:'new-config'}));
  assert.notEqual(evidenceSnapshotBinding(snapshot),evidenceSnapshotBinding({...snapshot,revision:{sequence:3,digest:'other'}}));
  assert.equal(evidenceSnapshotBinding({revision:{}}),null);
});

test('SQLite assurance distinguishes online admission from unresolved offline handoffs',()=>{
  const auth={accepted:true,status:'AUTHORIZED_CAPACITY_COMMITTED',capacity:{seats:2}};
  const members=entitlements.map(x=>({passengerId:x.passengerId,status:'ADMITTED_ONLINE',localAdmission:'SERVER_RECORDED',timeTrust:'SERVER_CLOCK_ASSUMED'}));
  const result=projectRecoveryCase({...base,authorization:auth,assurance:{passengers:members,unresolvedOfflineEvidence:false},assuranceCheckedAt:'2026-12-19T12:00:00Z'});
  assert.equal(result.queue,'CENTRALLY_RECONCILED');assert.equal(result.timeline.filter(x=>x.kind==='CENTRAL_RECOVERY_ASSURANCE').length,2);assert.equal(result.timeline.find(x=>x.kind==='CENTRAL_RECOVERY_ASSURANCE').at,'2026-12-19T12:00:00Z');assert.match(result.reason,/server clock/);
  const uncertain=projectRecoveryCase({...base,authorization:auth,assurance:{passengers:[members[0],{...members[1],status:'HANDED_OFF',localAdmission:'UNKNOWN_OFFLINE',timeTrust:'UNVERIFIED_DEVICE_CLOCK'}],unresolvedOfflineEvidence:true}});
  assert.notEqual(uncertain.queue,'CENTRALLY_RECONCILED');assert.ok(uncertain.timeline.some(x=>x.kind==='UNKNOWN_OFFLINE'));
  const duplicated=projectRecoveryCase({...base,authorization:auth,assurance:{passengers:[members[0],members[0]],unresolvedOfflineEvidence:false}});assert.notEqual(duplicated.queue,'CENTRALLY_RECONCILED');
});
test('a second recovery target is advisory-only and never borrows the first pool',()=>{
  const second={...capacity,departureId:'DEMO-RECOVERY-002',available:1,committed:2};
  const result=projectRecoveryCase({...base,recoveryDepartureId:'DEMO-RECOVERY-002',capacity:second,verification:{status:'VERIFIED'},verificationCurrent:true});assert.equal(result.queue,'ADVISORY_ONLY');assert.equal(result.pool.available,1);assert.match(result.reason,/advisory-only/);
  assert.equal(projectRecoveryCase({...base,recoveryDepartureId:'DEMO-RECOVERY-002',capacity}).pool,null);
  const eligibility={accepted:true,entitlements:entitlements.map(x=>({passengerId:x.passengerId,status:'PROVABLY_INACTIVE',reasonCodes:[]}))},supported=projectRecoveryCase({...base,recoveryDepartureId:'DEMO-RECOVERY-002',operationalTarget:true,capacity:{...second,available:3,committed:0},eligibility,eligibilityCurrent:true});assert.equal(supported.queue,'ELIGIBLE_FOR_AUTHORIZATION_CHECK');assert.equal(supported.recoveryDepartureId,'DEMO-RECOVERY-002');
});

test('case timeline displays only current resolver-provided gate and checkpoint facts',()=>{
  const eligibility={accepted:true,entitlements:entitlements.map((x,i)=>({passengerId:x.passengerId,status:'UNCERTAIN',reasonCodes:['CHECKPOINT_UNTRUSTED_OR_STALE'],scopeResults:[{gateId:i?'B':'A',status:'STALE',reasonCodes:['CHECKPOINT_UNTRUSTED_OR_STALE'],sourceRevision:'scope-rev',devices:[{deviceId:`device-${i}`,deviceStatus:'ACTIVE',epoch:2,checkpoint:{status:'UNRESOLVED',at:'2026-12-19T12:00:00Z'}}]}]}))};
  const current=projectRecoveryCase({...base,eligibility,eligibilityCurrent:true}),stale=projectRecoveryCase({...base,eligibility,eligibilityCurrent:false});
  assert.equal(current.timeline.filter(x=>x.kind==='ACCEPTED_GATE_SCOPE').length,2);assert.match(current.timeline.find(x=>x.kind==='ACCEPTED_GATE_SCOPE').label,/checkpoint UNRESOLVED/);assert.ok(!stale.timeline.some(x=>x.kind==='ACCEPTED_GATE_SCOPE'));
  const partial={...eligibility,entitlements:[{...eligibility.entitlements[0],status:'CONSUMED',reasonCodes:['ORIGINAL_ADMISSION_RECORDED']},eligibility.entitlements[1]]};const consumed=projectRecoveryCase({...base,eligibility:partial,eligibilityCurrent:true,evidenceComplete:false});assert.equal(consumed.queue,'CONSUMED_OR_BLOCKED');assert.ok(consumed.timeline.some(x=>x.label.includes('ORIGINAL_ADMISSION_RECORDED')));assert.ok(consumed.timeline.some(x=>x.label.includes('CHECKPOINT_UNTRUSTED_OR_STALE')));
});
