// Contract simulator only. This fake cannot attest hardware, time or storage
// and is deliberately not imported by production gate code.
import test from 'node:test';
import assert from 'node:assert/strict';

function fakeVerifier({deviceId, keyId, epoch, gateId, departureId, challenge, bootId, generation, validUntil, revoked=false}) {
  let highWater=0,lastTime=0;
  return report => {
    if (!report || report.fakeAttestation !== 'SIMULATED' || revoked ||
        report.deviceId !== deviceId || report.keyId !== keyId || report.epoch !== epoch || report.gateId !== gateId || report.departureId !== departureId || report.challenge !== challenge ||
        report.bootId !== bootId || report.generation !== generation ||
        !Number.isSafeInteger(report.counter) || report.counter < highWater ||
        !Number.isSafeInteger(report.time) || report.time > validUntil || report.time < lastTime) return {accepted:false};
    highWater=report.counter;lastTime=report.time;
    return {accepted:true, time:report.time};
  };
}

test('simulated time capability fails closed on binding, reboot, rollback, reset and expiry',()=>{
  const policy={deviceId:'device-a',keyId:'key-a',epoch:4,gateId:'A',departureId:'departure-a',challenge:'nonce',bootId:'boot-a',generation:8,validUntil:1000};
  const sample={...policy,counter:10,time:999,fakeAttestation:'SIMULATED'};
  const verify=fakeVerifier(policy);
  assert.equal(verify(null).accepted,false);
  for(const change of [{deviceId:'device-b'},{keyId:'key-b'},{epoch:5},{gateId:'B'},{departureId:'other'},{challenge:'replayed'},{bootId:'boot-b'},{generation:9},{fakeAttestation:'INVALID'},{time:1001}])assert.equal(verify({...sample,...change}).accepted,false,JSON.stringify(change));
  assert.equal(verify(sample).accepted,true);
  assert.equal(verify({...sample,counter:9}).accepted,false);
  assert.equal(verify({...sample,counter:0}).accepted,false);
  assert.equal(verify({...sample,counter:11,time:998}).accepted,false);
  assert.equal(verify({...sample,counter:11,time:1000}).accepted,true);
  assert.equal(fakeVerifier({...policy,revoked:true})(sample).accepted,false);
});

test('fake reboot requires a separately provisioned boot binding and cannot enable gate',()=>{
  const old={deviceId:'d',keyId:'k',epoch:1,gateId:'A',departureId:'departure',challenge:'nonce',bootId:'old',generation:1,validUntil:50};
  const report={...old,bootId:'new',counter:1,time:40,fakeAttestation:'SIMULATED'};
  assert.equal(fakeVerifier(old)(report).accepted,false);
  assert.equal(fakeVerifier({...old,bootId:'new'})(report).accepted,true);
  // A successful fake report is never a production authorization decision.
});
