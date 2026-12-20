import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalRepository } from '../local-repository.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { canonical } from '../shared.js';
import { resolveEntitlement } from '../entitlement-resolution.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { CONFIG, RECOVERY_AUTHORIZATION_CONFIG, RECOVERY_DEMO_CONFIG, departure } from '../config.js';
import { unallocatedBalance } from '../replacement.js';

const at = '2026-12-19T00:00:00.000Z', now = Date.parse(at);
const issuer = generateKeyPairSync('ed25519');
const publicKey = issuer.publicKey.export({ type: 'spki', format: 'pem' });
const pass = gates => { const payload = { version: 1, keyId: 'demo-1', passId: `YS-${randomUUID().slice(0,8).toUpperCase()}`, departureId: 'DEMO-WINTER-001', allocationVersion: 1, allowedGates: gates, expiresAt: now + 86400000 }; return { payload, signature: sign(null, Buffer.from(canonical(payload)), issuer.privateKey).toString('base64') }; };
async function fixture() { const dir=await mkdtemp(join(tmpdir(),'ys-entitlement-')); const repo=new LocalRepository(join(dir,'state.json')); return { repo, cleanup:()=>rm(dir,{recursive:true,force:true}) }; }
async function closeGate(repo, gateId, { checkpoint=true, closure=true }={}) {
 const keys=await createGateKeys(), challenge=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId,departureId:'DEMO-WINTER-001'},now);
 const device=await repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),now+1);
 if (!closure) return device;
 const e=await signHistoryEvent(device,keys.privateKey,1,null,'GATE_CLOSURE',{eventId:randomUUID(),closed:true});
 assert.equal((await repo.applySignedBatch([e],publicKey)).results[0].verification,'VALID_EVENT');
 if (!checkpoint) return device;
 const cp={gateId,departureId:device.departureId,allocationVersion:1,allocationRevision:0,assigned:CONFIG.departures[0].gates.find(g=>g.id===gateId).allocation,revision:1,closed:true,physical:0,verified:0,manual:0,observations:0,pending:0,pendingEventIds:[],eventIds:[],at};
 const anchor=await signHistoryEvent(device,keys.privateKey,2,e.digest,'CHECKPOINT',{eventId:randomUUID(),checkpoint:cp});
 assert.equal((await repo.applySignedBatch([anchor],publicKey)).results[0].verification,'VALID_EVENT');
 assert.equal((await repo.putCheckpoint({...cp,deviceId:device.deviceId,enrollmentRevision:1,historyEventId:anchor.body.eventId,historySequence:2,historyDigest:anchor.digest})).status,'CHECKPOINT_STORED');
 return device;
}
const evalPass=async(repo,p)=>resolveEntitlement(p,publicKey,await repo.read(),{now});
test('A01 and A17: accepted signed closure and checkpoint resolve every pass scope',async()=>{const f=await fixture();try{await closeGate(f.repo,'A');await closeGate(f.repo,'B');const p=pass(['A','B']);const r=await evalPass(f.repo,p);assert.equal(r.status,'PROVABLY_INACTIVE');assert.deepEqual(r.authorizedScopes.map(x=>x.gateId),['A','B']);}finally{await f.cleanup();}});
test('A03-A10: incomplete and unverifiable evidence fails closed',async()=>{const f=await fixture();try{const p=pass(['A','B']);assert.equal((await evalPass(f.repo,p)).status,'ACTIVE');await closeGate(f.repo,'A');assert.equal((await evalPass(f.repo,p)).status,'ACTIVE');await closeGate(f.repo,'B',{checkpoint:false});assert.equal((await evalPass(f.repo,p)).status,'UNCERTAIN');const bad={...p,signature:'bad'};assert.equal((await evalPass(f.repo,bad)).status,'UNVERIFIABLE');const state=await f.repo.read();state.cancelledPasses={[p.payload.passId]:true};assert.equal(resolveEntitlement(p,publicKey,state,{now}).status,'UNCERTAIN');state.integrityAlerts.x={departureId:p.payload.departureId};assert.equal(resolveEntitlement(p,publicKey,state,{now}).status,'UNCERTAIN');}finally{await f.cleanup();}});
test('A02: central claim proves consumption',async()=>{const f=await fixture();try{const p=pass(['A']);const keys=await createGateKeys(), challenge=await f.repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'A',departureId:p.payload.departureId},now);const device=await f.repo.enrollDevice(challenge.challengeId,keys.publicKey,await proveEnrollment(challenge,keys.privateKey),now+1);const event={eventId:randomUUID(),passId:p.payload.passId,departureId:p.payload.departureId,gateId:'A',kind:'VERIFIED',occurredAt:at,envelope:p};const signed=await signHistoryEvent(device,keys.privateKey,1,null,'VERIFIED',event);assert.equal((await f.repo.applySignedBatch([signed],publicKey)).results[0].verification,'VALID_EVENT');assert.equal((await evalPass(f.repo,p)).status,'CONSUMED');}finally{await f.cleanup();}});
test('A11-A16 and A18: isolated synthetic pool and unchanged defaults',()=>{const empty={};const r=recoveryPoolAvailability(empty,RECOVERY_DEMO_CONFIG);assert.equal(r.available,3);assert.equal(r.ownership.gates,17);assert.equal(r.ownership.generalUnallocated,0);assert.equal(r.ownership.gates+r.ownership.recovery,20);assert.equal(CONFIG.departures[1].recoveryPool,undefined);assert.equal(unallocatedBalance(RECOVERY_DEMO_CONFIG,'DEMO-RECOVERY-001').available,0);const grant={payload:{departureId:'DEMO-RECOVERY-001',amount:1},status:'COMMITTED_UNACTIVATED'};assert.equal(recoveryPoolAvailability({replacementGrants:{x:grant}},RECOVERY_DEMO_CONFIG).available,0);});

test('A04: enrolled original gate remains open',async()=>{const f=await fixture();try{await closeGate(f.repo,'A',{closure:false});assert.equal((await evalPass(f.repo,pass(['A']))).status,'UNCERTAIN');}finally{await f.cleanup();}});
test('A05: accepted closure without checkpoint',async()=>{const f=await fixture();try{await closeGate(f.repo,'A',{checkpoint:false});assert.equal((await evalPass(f.repo,pass(['A']))).status,'UNCERTAIN');}finally{await f.cleanup();}});
test('A06: divergent accepted history head',async()=>{const f=await fixture();try{const d=await closeGate(f.repo,'A');const p=pass(['A']);await f.repo.mutate(s=>{s.devices[d.deviceId].digest='0'.repeat(64);});assert.equal((await evalPass(f.repo,p)).status,'UNCERTAIN');}finally{await f.cleanup();}});
test('A07: stale or mismatched checkpoint',async()=>{const f=await fixture();try{await closeGate(f.repo,'A');const p=pass(['A']);assert.equal(resolveEntitlement(p,publicKey,await f.repo.read(),{now:now+172800000}).status,'UNCERTAIN');await f.repo.mutate(s=>{s.checkpoints['DEMO-WINTER-001#A'].departureId='DEMO-RECOVERY-001';});assert.equal((await evalPass(f.repo,p)).status,'UNCERTAIN');}finally{await f.cleanup();}});
test('A08: only one scope of a multi-gate pass resolved',async()=>{const f=await fixture();try{await closeGate(f.repo,'A');assert.notEqual((await evalPass(f.repo,pass(['A','B']))).status,'PROVABLY_INACTIVE');}finally{await f.cleanup();}});
test('A09: missing or invalid signed entitlement',async()=>{const f=await fixture();try{assert.equal((await evalPass(f.repo,null)).status,'UNVERIFIABLE');assert.equal((await evalPass(f.repo,{...pass(['A']),signature:'invalid'})).status,'UNVERIFIABLE');}finally{await f.cleanup();}});
test('A10: cancellation cannot revoke an open offline entitlement',async()=>{const f=await fixture();try{const p=pass(['A']);await f.repo.mutate(s=>{s.cancelledPasses={[p.payload.passId]:true};});assert.notEqual((await evalPass(f.repo,p)).status,'PROVABLY_INACTIVE');}finally{await f.cleanup();}});
test('A12-A13: gate-owned and uncertain seats excluded',()=>{const p=recoveryPoolAvailability({},RECOVERY_DEMO_CONFIG);assert.equal(p.available,3);assert.equal(p.ownership.gates,17);assert.equal(p.ownership.recovery,3);});
test('recovery accounting uses the repository recovery overlay while base CONFIG remains unchanged',()=>{const base=departure(CONFIG,'DEMO-RECOVERY-001'), operational=departure(RECOVERY_AUTHORIZATION_CONFIG,'DEMO-RECOVERY-001');assert.equal(base.recoveryPool,undefined);assert.equal(recoveryPoolAvailability({},CONFIG,'DEMO-RECOVERY-001').capacity,0);assert.deepEqual({capacity:operational.capacity,gateA:operational.gates.find(g=>g.id==='A').allocation,gateB:operational.gates.find(g=>g.id==='B').allocation,recoveryPool:operational.recoveryPool},{capacity:20,gateA:10,gateB:7,recoveryPool:3});const pool=recoveryPoolAvailability({passengerRecoveryAuthorizations:{auth:{authorizationId:'auth',recoveryDepartureId:'DEMO-RECOVERY-001',status:'AUTHORIZED_CAPACITY_COMMITTED',capacity:{seats:1}}}},RECOVERY_AUTHORIZATION_CONFIG,'DEMO-RECOVERY-001');assert.deepEqual({capacity:pool.capacity,committed:pool.committed,available:pool.available,conserved:pool.conserved},{capacity:3,committed:1,available:2,conserved:true});});
test('A14: replacement grant cannot spend isolated pool',()=>{assert.equal(unallocatedBalance(RECOVERY_DEMO_CONFIG,'DEMO-RECOVERY-001').available,0);});
test('A15: transfer-owned capacity stays outside central recovery pool',()=>{const transfer={departureId:'DEMO-RECOVERY-001',sourceGateId:'A',targetGateId:'B',amount:1,state:'GRANT_COMMITTED'};const p=recoveryPoolAvailability({transfers:{x:transfer}},RECOVERY_DEMO_CONFIG);assert.equal(p.ownership.inTransfer,1);assert.equal(p.available,3);assert.equal(p.conserved,true);});
test('A16: ownership sum conserves total capacity',()=>{const p=recoveryPoolAvailability({},RECOVERY_DEMO_CONFIG);assert.equal(p.conserved,true);assert.equal(p.ownership.gates+p.ownership.recovery+p.ownership.generalUnallocated,20);});
test('A18: original default departures unchanged',()=>{assert.equal(CONFIG.departures[0].gates[0].allocation,12);assert.equal(CONFIG.departures[1].gates[0].allocation,10);assert.equal(CONFIG.departures[1].recoveryPool,undefined);});
