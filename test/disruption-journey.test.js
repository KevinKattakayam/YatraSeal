import test from 'node:test';
import assert from 'node:assert/strict';
import { projectDisruptionJourney } from '../web/disruption-journey.js';
import { planPassengerRecovery } from '../passenger-recovery.js';
import { verifyRecoveryPlan } from '../passenger-recovery/verify.js';

const departures = { departures: [
  { id:'DEMO-WINTER-001', capacity:20, gates:[{id:'A',allocation:12},{id:'B',allocation:8}] },
  { id:'DEMO-RECOVERY-001', capacity:20, gates:[{id:'A',allocation:10},{id:'B',allocation:7}] }
] };
const entitlements = ['PAX-FAMILY-A','PAX-FAMILY-B'].map(passengerId=>({passengerId,envelope:{payload:{departureId:'DEMO-WINTER-001'}}}));
const capacity = {departureId:'DEMO-RECOVERY-001',capacity:3,available:3,committed:0,eligible:true,conserved:true,ownership:{gates:17}};
const eligibility = {accepted:true,entitlements:entitlements.map(row=>({passengerId:row.passengerId,status:'PROVABLY_INACTIVE'})),capacity};

test('disruption projection separates unverified input, accepted evidence and read-only capacity',()=>{
  const input={departures,entitlements,capacitySnapshot:capacity,search:{extraction:{obligations:[{gateId:'A'},{gateId:'B'}]}}};
  const before=structuredClone(input);
  const blocked=projectDisruptionJourney(input);
  assert.equal(blocked.originalDepartureId,'DEMO-WINTER-001');
  assert.equal(blocked.originalStatus,'UNKNOWN');
  assert.equal(blocked.outcome,'DEFERRED');
  assert.deepEqual(blocked.gateObligations,['A','B']);
  assert.deepEqual(blocked.capacity,{total:20,ordinaryGateAllocation:17,recoveryPool:3,committed:0,available:3,eligible:true});
  assert.equal(blocked.authorizationStatus,null);
  assert.deepEqual(input,before);
  const verified=projectDisruptionJourney({...input,eligibility,eligibilityCurrent:true,verification:{status:'VERIFIED'},verificationCurrent:true});
  assert.equal(verified.originalStatus,'PROVABLY_INACTIVE');
  assert.equal(verified.outcome,'VERIFIED_ADVISORY');
  const rechecked=projectDisruptionJourney({...input,verification:{status:'VERIFIED'},verificationCurrent:true});
  assert.equal(rechecked.originalStatus,'PROVABLY_INACTIVE');
  assert.equal(projectDisruptionJourney({...input,verification:{status:'VERIFIED'},verificationCurrent:false}).outcome,'DEFERRED');
});

test('consumption, stale state and inconsistent pool fail closed in the journey',()=>{
  const consumed=projectDisruptionJourney({departures,entitlements,eligibility:{...eligibility,entitlements:[{passengerId:'PAX-FAMILY-A',status:'CONSUMED'},{passengerId:'PAX-FAMILY-B',status:'PROVABLY_INACTIVE'}]},eligibilityCurrent:true,capacitySnapshot:capacity,verification:{status:'VERIFIED'},verificationCurrent:true});
  assert.equal(consumed.outcome,'CONSUMED');
  const signedConsumed=projectDisruptionJourney({departures,entitlements,verification:{status:'DEFERRED',reasonCode:'ORIGINAL_ENTITLEMENT_CONSUMED'},verificationCurrent:true});
  assert.equal(signedConsumed.outcome,'CONSUMED');
  assert.equal(signedConsumed.originalStatus,'CONSUMED');
  for(const wrong of [{...capacity,available:4},{...capacity,conserved:false},{...capacity,ownership:{gates:20}},{...capacity,ownership:{gates:16}},{...capacity,departureId:'DEMO-WINTER-001'}])
    assert.equal(projectDisruptionJourney({departures,entitlements,capacitySnapshot:wrong}).capacity,null);
});

test('identical two-departure family input ties the existing planner baseline; uncertain seats are excluded',()=>{
  const network={departures:[
    {id:'DEMO-WINTER-001',locationId:'ORIGIN',departureAt:0,status:'CANCELLED',capacity:20,confirmed:0,used:0,reserved:0,assistance:['ASSISTED']},
    {id:'DEMO-RECOVERY-001',locationId:'ORIGIN',departureAt:30,status:'CONFIRMED',capacity:3,confirmed:3,used:0,reserved:0,assistance:['ASSISTED']},
    {id:'UNCERTAIN-ORIGINAL-RIGHTS',locationId:'ORIGIN',departureAt:20,status:'UNCERTAIN',capacity:9,confirmed:0,used:0,reserved:0,assistance:['ASSISTED']}
  ]};
  const request={id:'FAMILY-SYN',passengerIds:entitlements.map(row=>row.passengerId),origin:'ORIGIN',originalDepartureId:'DEMO-WINTER-001',readyAt:0,maxWait:60,maxWalk:0,reason:'CANCELLED',groupPolicy:'KEEP_TOGETHER',requiredAssistance:['ASSISTED']};
  const snapshot=JSON.stringify({network,request});
  const main=planPassengerRecovery(network,[request],{strategy:'constrained-recovery'});
  const baseline=planPassengerRecovery(network,[request],{strategy:'first-come-first-served'});
  for(const plan of [main,baseline]){
    assert.equal(verifyRecoveryPlan(network,[request],plan).valid,true);
    assert.equal(plan.metrics.served,2);
    assert.deepEqual(Object.values(plan.memberAssignments),['DEMO-RECOVERY-001','DEMO-RECOVERY-001']);
  }
  assert.equal(main.objective,baseline.objective);
  assert.equal(JSON.stringify({network,request}),snapshot);
  const larger={...request,passengerIds:['PAX-A','PAX-B','PAX-C','PAX-D']};
  const deferred=planPassengerRecovery(network,[larger],{strategy:'constrained-recovery'});
  assert.equal(deferred.metrics.served,0);
});
