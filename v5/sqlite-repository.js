import { createRequire } from 'node:module';
import { existsSync, mkdirSync, chmodSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, randomBytes, createPublicKey, createHash, verify } from 'node:crypto';
import { LocalRepository, advanceCaseRevisions, caseDigest } from '../local-repository.js';
import { reconcile, summary } from '../sync-core.js';
import { canonical } from '../shared.js';
import { validateVersionedDepartureConfig } from './versioned-config.js';
import { configurationIdentity, historicalConfiguration } from './configuration-identity.js';
import { authorizePassengerRecovery as authorizeRecoveryDecision, getPassengerRecoveryAuthorization, recoveryAuthorizationDigest } from '../passenger-recovery/authorization.js';
import { boundAuthorization, issueBoundRecoveryPasses, handoffBoundRecovery, handoffOnlineRecovery, verifyBoundRecoveryRecord } from './bound-recovery.js';
import { provisionGateContext } from './gate-provisioning.js';
import { reconcileV2History, V2_HISTORY_DOMAIN } from './v2-reconciliation.js';
import { applySignedRecord } from '../signed-reconciliation.js';
import { newChallenge, enrollDevice, publicDevice, deviceKeyId } from '../device-registry.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { recoveryHandoffStatus } from '../recovery-handoff.js';
import { createOnlineAdmissionChallenge, commitOnlineAdmission } from './online-admission.js';
import { configuredOnlineRecoveryCapabilities } from './online-support.js';

const require=createRequire(import.meta.url);
const Database=()=>require('node:sqlite').DatabaseSync;
const fail=code=>{throw Object.assign(new Error(code),{code});};
const sha256=value=>createHash('sha256').update(value).digest('hex');
function bindOperationRecoveryProof(state,kind,input,bucket){
  const receipt=state[bucket]?.[input?.operationId];
  if(!receipt||receipt.requestDigest!==sha256(canonical(input)))return;
  const {operationId,...content}=input;state.recoveryOperationProofs??={};state.recoveryOperationProofs[kind]??={};
  state.recoveryOperationProofs[kind][operationId]??=sha256(JSON.stringify(content));
}
const buckets=['events','claims','conflicts','checkpoints','integrityAlerts','transfers','devices','challenges','signedRecords','recoveryCases','replacementGrants','passengerRecoveryAuthorizations','passengerRecoveryOperations','recoveryPasses','recoveryPassOperations','recoveryPassBindings','recoveryHandoffs','recoveryHandoffOperations','recoveryHandoffBindings','recoveryAdmissions'];
export const emptyLocalState=()=>Object.fromEntries(buckets.map(x=>[x,{}]));
const normalize=state=>{for(const key of buckets)state[key]??={};return state;};
const ownership=config=>config.departures.map(d=>({id:d.id,capacity:d.capacity,allocationVersion:d.allocationVersion,gates:d.gates,recoveryPool:d.recoveryPool??0,unallocatedCentral:d.unallocatedCentral}));

/** Explicit opt-in local SQLite repository. Every inherited production writer
 * calls mutate or applyBatch; both commit the full V3 state and case revision
 * in one BEGIN IMMEDIATE transaction. The JSON repository is never opened. */
export class SqliteLocalRepository extends LocalRepository{
  constructor(path){
    if(!existsSync(path))fail('SQLITE_STORE_NOT_INITIALIZED');
    super(path);const DB=Database();this.db=new DB(path,{timeout:5000});
    // A copied store retains its original identity. Never start a writer on a
    // snapshot whose source and later device evidence have not been fenced.
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='yatraseal_restore_quarantine'").get()){this.db.close();fail('SQLITE_RESTORE_QUARANTINED');}
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;');
    const meta=this.db.prepare('SELECT storeId, schemaVersion, config FROM yatraseal_meta WHERE id=1').get();
    if(!meta||meta.schemaVersion!==1||typeof meta.storeId!=='string')fail('SQLITE_STORE_SCHEMA_UNSUPPORTED');
    this.storeId=meta.storeId;this.capacityConfig=validateVersionedDepartureConfig(JSON.parse(meta.config));this.config=this.capacityConfig;
    this.snapshotConsistency='SQLITE_SINGLE_ROW_TRANSACTION';this.snapshotBoundary=this.storeId;
    this.persistState=async state=>{const changed=this.db.prepare('UPDATE yatraseal_state SET state=? WHERE id=1').run(JSON.stringify(state));if(changed.changes!==1)fail('SQLITE_STATE_ROW_MISSING');};
  }
  close(){this.db.close();}
  async read(){
    const owned=this.db.isTransaction;
    if(!owned)this.db.exec('BEGIN');
    try{
      const meta=this.db.prepare('SELECT config FROM yatraseal_meta WHERE id=1').get(),row=this.db.prepare('SELECT state FROM yatraseal_state WHERE id=1').get();
      if(!meta||!row)fail('SQLITE_STORE_INCOMPLETE');
      const config=validateVersionedDepartureConfig(JSON.parse(meta.config)),state=normalize(JSON.parse(row.state));
      if(state.caseRevision&&state.caseRevision.digest!==caseDigest(state))fail('CASE_REVISION_DIGEST_MISMATCH');
      this.capacityConfig=config;this.config=config;
      if(!owned)this.db.exec('COMMIT');
      return state;
    }catch(error){if(!owned&&this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
  }
  async mutate(fn){
    const task=this.queue.tail.then(async()=>{
      this.db.exec('BEGIN IMMEDIATE');
      try{const state=await this.read(),before=structuredClone(state),value=await fn(state);advanceCaseRevisions(before,state);await this.persistState(state);this.db.exec('COMMIT');return value;}
      catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
    });
    this.queue.tail=task.catch(()=>{});return task;
  }
  async applyBatch(events){return this.mutate(state=>({results:events.map(event=>Object.values(state.devices).some(d=>d.departureId===event.departureId&&d.gateId===event.gateId)?{eventId:event.eventId,status:'PERMANENT_ERROR',error:'ENROLLED_DEVICE_REQUIRES_SIGNED_HISTORY'}:reconcile(state,event)),summary:summary(state)}));}
  async authorizePassengerRecovery(input, issuerPublicKey, at=new Date().toISOString()){
    return this.authorizeRecovery(input,issuerPublicKey,at,false);
  }
  // Explicitly new online-only commitments; never backfill an old receipt.
  async authorizeOnlinePassengerRecovery(input,issuerPublicKey,at=new Date().toISOString(), { allowConfiguredDeparture = false } = {}){
    return this.authorizeRecovery(input,issuerPublicKey,at,true,allowConfiguredDeparture);
  }
  async authorizeRecovery(input, issuerPublicKey, at, onlineOnly, allowConfiguredDeparture=false){
    return this.mutate(state=>{
      const effectiveAt=typeof at==='function'?at():at;
      const prior=state.passengerRecoveryOperations?.[input?.operationId];
      if(prior && prior.requestDigest!==recoveryAuthorizationDigest(input))return {accepted:false,errorCode:'OPERATION_ID_CONFLICT'};
      if(prior?.authorizationId){
        if(onlineOnly&&!state.onlineRecoveryCommitments?.[prior.authorizationId])return {accepted:false,errorCode:'ONLINE_ONLY_NEW_COMMITMENT_REQUIRED'};
        const row=state.passengerRecoveryAuthorizations?.[prior.authorizationId];
        if(!row?.configurationIdentity) return {accepted:false,errorCode:'LEGACY_UNBOUND'};
        historicalConfiguration(state,row.configurationIdentity);
      }
      const config=this.capacityConfig, target=onlineOnly&&allowConfiguredDeparture ? (input?.recoveryDepartureId ?? 'DEMO-RECOVERY-001') : 'DEMO-RECOVERY-001';
      if(onlineOnly&&allowConfiguredDeparture&&!prior&&!configuredOnlineRecoveryCapabilities(config).includes(target))return {accepted:false,errorCode:'ONLINE_RECOVERY_DEPARTURE_NOT_ENABLED'};
      const identity=configurationIdentity(config,target);
      state.configurationHistory??={};
      const old=state.configurationHistory[config.revision];
      if(old&&canonical(old)!==canonical(config))fail('HISTORICAL_CONFIGURATION_DIGEST_MISMATCH');
      state.configurationHistory[config.revision]??=config;
      const result=authorizeRecoveryDecision(state,input,issuerPublicKey,{config,now:Date.parse(effectiveAt),at:effectiveAt,configurationIdentity:identity,supportedDeparture:target});
      bindOperationRecoveryProof(state,'authorization',input,'passengerRecoveryOperations');
      if(result.accepted){
        const row=state.passengerRecoveryAuthorizations[result.authorizationId],receipt=state.passengerRecoveryOperations[input.operationId];
        if(!row||canonical(row.configurationIdentity)!==canonical(row.capacity.configurationIdentity)||canonical(row.configurationIdentity)!==canonical(receipt.configurationIdentity)||row.passengers.some(p=>canonical(p.configurationIdentity)!==canonical(row.configurationIdentity)))fail('CONFIGURATION_BINDING_INCONSISTENT');
        historicalConfiguration(state,row.configurationIdentity);
        if(onlineOnly&&!prior){state.onlineRecoveryCommitments??={};state.onlineRecoveryCommitments[result.authorizationId]={authorizationId:result.authorizationId,operationId:input.operationId,configurationIdentity:structuredClone(identity)};}
      }
      return result;
    });
  }
  async getBoundPassengerRecoveryAuthorization(id){
    const task=this.queue.tail.then(async()=>{const state=await this.read(),row=state.passengerRecoveryAuthorizations?.[id];
      if(!row)return null;
      const boundConfig=historicalConfiguration(state,row.configurationIdentity);
      if(canonical(row.capacity?.configurationIdentity)!==canonical(row.configurationIdentity)||row.passengers.some(p=>canonical(p.configurationIdentity)!==canonical(row.configurationIdentity))||canonical(state.passengerRecoveryOperations?.[row.operationId]?.configurationIdentity)!==canonical(row.configurationIdentity))fail('CONFIGURATION_BINDING_INCONSISTENT');
      return getPassengerRecoveryAuthorization(state,id,boundConfig);
    });this.queue.tail=task.catch(()=>{});return task;
  }
  async issueRecoveryPasses(input,privateKey,issuerPublicKey,at=Date.now()){
    return this.mutate(state=>{const result=issueBoundRecoveryPasses(state,input,privateKey,issuerPublicKey,at);bindOperationRecoveryProof(state,'issuance',input,'recoveryPassOperations');return result;});
  }
  // Read-only central scope lookup. This is not an admission credential and
  // does not prove possession of the device key; admission still requires its
  // own one-use signed challenge.
  async getOnlineGateScope(input){
    await this.queue.tail;
    const state=await this.read(), device=state.devices?.[input?.deviceId];
    if(!input||Object.keys(input).sort().join()!=='configurationIdentity,departureId,deviceId,devicePublicKey,enrollmentEpoch,gateId,storeId'||!device)return {accepted:false,errorCode:'GATE_SCOPE_UNAVAILABLE'};
    const same=(a,b)=>canonical(a)===canonical(b);
    if(device.status!=='ACTIVE'||device.gateClosed||device.storeId!==this.storeId||input.storeId!==this.storeId||device.deviceId!==input.deviceId||device.departureId!==input.departureId||device.gateId!==input.gateId||typeof device.publicKey!=='string'||device.publicKey!==input.devicePublicKey||device.keyId!==deviceKeyId(device.publicKey)||!Number.isSafeInteger(device.enrollmentRevision)||device.enrollmentRevision<1||device.enrollmentRevision!==input.enrollmentEpoch||!device.configurationIdentity||!input.configurationIdentity||!same(device.configurationIdentity,input.configurationIdentity))return {accepted:false,errorCode:'GATE_SCOPE_MISMATCH'};
    let history;try{history=historicalConfiguration(state,device.configurationIdentity);}catch{return {accepted:false,errorCode:'GATE_SCOPE_HISTORY_UNAVAILABLE'};}
    const oldDeparture=history.departures.find(d=>d.id===device.departureId),currentDeparture=this.capacityConfig.departures.find(d=>d.id===device.departureId),oldGate=oldDeparture?.gates.find(g=>g.id===device.gateId),currentGate=currentDeparture?.gates.find(g=>g.id===device.gateId);
    if(!oldGate||!currentGate||!oldDeparture.recoveryPool||!currentDeparture.recoveryPool||oldDeparture.capacity!==currentDeparture.capacity||oldDeparture.recoveryPool!==currentDeparture.recoveryPool||oldDeparture.allocationVersion!==currentDeparture.allocationVersion||oldGate.allocation!==currentGate.allocation)return {accepted:false,errorCode:'GATE_SCOPE_CONFIGURATION_UNSUPPORTED'};
    return {accepted:true,scope:{storeId:this.storeId,deviceId:device.deviceId,devicePublicKey:device.publicKey,enrollmentEpoch:device.enrollmentRevision,departureId:device.departureId,gateId:device.gateId,configurationIdentity:device.configurationIdentity,currentConfigurationIdentity:configurationIdentity(this.capacityConfig,device.departureId),allocationVersion:oldDeparture.allocationVersion,gateAllocation:oldGate.allocation,departureCapacity:oldDeparture.capacity,recoveryPool:oldDeparture.recoveryPool},authority:'CENTRAL_READ_ONLY_NOT_ADMISSION_AUTHORIZATION'};
  }
  async issuePassengerRecoveryPasses(input,privateKey,issuerKeyId,issuerPublicKey,at=Date.now()){
    return this.issueRecoveryPasses(input,privateKey,issuerPublicKey,at);
  }
  async getPassengerRecoveryAuthorization(id){
    return this.getBoundPassengerRecoveryAuthorization(id);
  }
  async getRecoveryPassIssuance(id,issuerPublicKey){
    const task=this.queue.tail.then(async()=>{
      const state=await this.read(), bound=boundAuthorization(state,id);
      if(!bound)return null;
      if(bound.authorization.passStatus!=='ISSUED')return {accepted:true,authorizationId:id,passStatus:'NOT_ISSUED',passes:[]};
      const receipts=Object.values(state.recoveryPassOperations).filter(row=>row.authorizationId===id);
      if(receipts.length!==1 || !Array.isArray(receipts[0].result?.passes) || receipts[0].result.passes.length!==bound.authorization.passengers.length)return {accepted:false,errorCode:'RECOVERY_PASS_STATE_INCONSISTENT'};
      const result=receipts[0].result,seen=new Set();
      for(const envelope of result.passes){
        const p=envelope?.payload, person=bound.authorization.passengers.find(member=>member.passengerId===p?.passengerId), record=state.recoveryPasses[p?.recoveryPassId], binding=state.recoveryPassBindings[`${id}#${p?.passengerId}`];
        if(!person || seen.has(person.passengerId) || p.authorizationId!==id || p.originalPassId!==person.passId || p.authorizationCommitRevision!==bound.authorization.commitRevision || canonical(p.configurationIdentity)!==canonical(bound.identity) || binding?.recoveryPassId!==p.recoveryPassId || binding.operationId!==result.operationId || record?.signature!==envelope.signature || canonical(record.payload)!==canonical(p) || !verifyBoundRecoveryRecord('pass',envelope,{[p.issuerKeyId]:issuerPublicKey}).authentic)return {accepted:false,errorCode:'RECOVERY_PASS_STATE_INCONSISTENT'};
        seen.add(person.passengerId);
      }
      return structuredClone(result);
    });
    this.queue.tail=task.catch(()=>{});return task;
  }
  async commitRecoveryCapacityHandoff(input,privateKey,issuerPublicKey,at=Date.now()){
    return this.mutate(state=>{const result=handoffBoundRecovery(state,input,privateKey,issuerPublicKey,at);bindOperationRecoveryProof(state,'handoff',input,'recoveryHandoffOperations');return result;});
  }
  // Staged repository method: no public route or gate admission is enabled.
  async commitOnlineRecoveryHandoff(input,privateKey,issuerPublicKey,at=Date.now()){
    return this.mutate(state=>{const result=handoffOnlineRecovery(state,input,privateKey,issuerPublicKey,typeof at==='function'?at():at);bindOperationRecoveryProof(state,'handoff',input,'recoveryHandoffOperations');return result;});
  }
  async createOnlineRecoveryAdmissionChallenge(input,at=Date.now()){
    return this.mutate(state=>createOnlineAdmissionChallenge(state,this.storeId,input,typeof at==='function'?at():at));
  }
  async commitOnlineRecoveryAdmission(input,privateKey,issuerPublicKey,at=Date.now()){
    return this.mutate(state=>commitOnlineAdmission(state,this.storeId,input,privateKey,issuerPublicKey,typeof at==='function'?at():at));
  }
  async getRecoveryOperation(kind,operationId,proof){
    const task=this.queue.tail.then(async()=>{
      const state=await this.read(),bucket={authorization:'passengerRecoveryOperations',issuance:'recoveryPassOperations',handoff:'recoveryHandoffOperations'}[kind];
      if(!bucket)return null;
      const receipt=state[bucket]?.[operationId];if(!receipt||!/^[0-9a-f]{64}$/.test(proof||'')||state.recoveryOperationProofs?.[kind]?.[operationId]!==proof)return {status:'NOT_FOUND',operationId};
      if(receipt.operationId!==operationId||!receipt.result||typeof receipt.result.accepted!=='boolean')fail('RECOVERY_OPERATION_STATE_INCONSISTENT');
      if(receipt.authorizationId){const bound=boundAuthorization(state,receipt.authorizationId);if(!bound)fail('RECOVERY_OPERATION_STATE_INCONSISTENT');}
      return {status:receipt.result.accepted?'COMMITTED':'REJECTED',operationId,authorizationId:receipt.authorizationId??null,errorCode:receipt.result.errorCode??null,onlineOnly:!!(receipt.authorizationId&&state.onlineRecoveryCommitments?.[receipt.authorizationId])};
    });this.queue.tail=task.catch(()=>{});return task;
  }
  async getRecoveryHandoffStatus(authorizationId){
    const task=this.queue.tail.then(async()=>{
      const state=await this.read(),result=recoveryHandoffStatus(state,authorizationId);
      if(!result)return null;
      const rows=Object.values(state.recoveryHandoffs||{}).filter(row=>row.authorizationId===authorizationId);
      if(rows.every(row=>row.grant?.payload?.version===3)){
        if(!boundAuthorization(state,authorizationId))fail('RECOVERY_HANDOFF_STATE_INCONSISTENT');
        const members=result.members.map(member=>{const row=state.recoveryHandoffs[member.handoffId],admission=state.onlineRecoveryAdmissions?.[row.originalPassId];if(admission&&admission.handoffId!==row.handoffId)fail('RECOVERY_HANDOFF_STATE_INCONSISTENT');return {...member,status:admission?'ADMITTED_ONLINE':'ONLINE_ONLY_AWAITING_ADMISSION',admissionEventId:admission?.admissionId};});
        return {...result,status:members.every(row=>row.status==='ADMITTED_ONLINE')?'ADMITTED_ONLINE':'ONLINE_ONLY_AWAITING_ADMISSION',members};
      }
      if(!rows.some(row=>row.grant?.payload?.version===2))return result;
      const bound=boundAuthorization(state,authorizationId);if(!bound||rows.some(row=>row.grant?.payload?.version!==2))fail('RECOVERY_HANDOFF_STATE_INCONSISTENT');
      const members=result.members.map(member=>{
        const row=state.recoveryHandoffs[member.handoffId],right=state.v2RecoveryRights?.[row.originalPassId],admission=state.v2RecoveryAdmissions?.[row.originalPassId];
        if(right&&right.handoffId!==row.handoffId||admission&&(!right||admission.handoffId!==row.handoffId||right.admissionEventId!==admission.eventId))fail('RECOVERY_HANDOFF_STATE_INCONSISTENT');
        return {...member,status:admission?'RECONCILED':right?'GATE_ACTIVATED':row.status,activationEventId:right?.activationEventId,admissionEventId:admission?.eventId};
      });
      return {...result,status:members.every(row=>row.status==='RECONCILED')?'RECONCILED':members.some(row=>row.status==='GATE_ACTIVATED'||row.status==='RECONCILED')?'PARTIALLY_OR_FULLY_ACTIVATED':'HANDOFF_COMMITTED_AWAITING_ACTIVATION',members};
    });this.queue.tail=task.catch(()=>{});return task;
  }
  async provisionRecoveryGateContext(deviceId,handoffId,issuerKeyId,privateKey,now=Date.now()){
    const task=this.queue.tail.then(async()=>{
      const state=await this.read();
      return provisionGateContext(state,this.storeId,deviceId,handoffId,issuerKeyId,privateKey,now);
    });
    this.queue.tail=task.catch(()=>{});
    return task;
  }
  async reconcileV2RecoveryHistory(envelope, issuerPublicKey) {
    return this.mutate(state=>reconcileV2History(state,this.storeId,envelope,issuerPublicKey));
  }
  async applySignedBatch(records, issuerPublicKey) {
    return this.mutate(async state=>{
      const results=[];
      for(const record of records){
        if(record?.body?.domain===V2_HISTORY_DOMAIN){
          const decision=reconcileV2History(state,this.storeId,record,issuerPublicKey);
          results.push(decision.accepted
            ? {...decision,status:'SYNCED_OK',lifecycleStatus:decision.status,verification:decision.retry?'EXACT_RETRY':'VALID_EVENT'}
            : {eventId:record.body.eventId??null,status:decision.errorCode==='V2_TRUSTED_TIME_UNAVAILABLE'?'RETRYABLE_ERROR':'PERMANENT_ERROR',verification:decision.errorCode});
        } else if(state.v2RecoveryEvents?.[record?.body?.eventId]) {
          results.push({eventId:record.body.eventId,status:'PERMANENT_ERROR',verification:'IMMUTABLE_EVENT_CONFLICT'});
        } else results.push(await applySignedRecord(state,record,issuerPublicKey));
      }
      return {results,summary:summary(state)};
    });
  }
  async getV2RecoveryAssurance(authorizationId) {
    const task=this.queue.tail.then(async()=>{
      const state=await this.read(), bound=boundAuthorization(state,authorizationId);
      if(!bound)return null;
      const {authorization,config,identity}=bound;
      const pool=recoveryPoolAvailability(state,config,identity.departureId);
      const passengers=authorization.passengers.map(person=>{
        const pass=state.recoveryPassBindings?.[`${authorizationId}#${person.passengerId}`];
        const handoff=state.recoveryHandoffBindings?.[person.passId];
        const right=state.v2RecoveryRights?.[person.passId];
        const admission=state.v2RecoveryAdmissions?.[person.passId];
        const onlineRight=handoff&&state.recoveryHandoffs?.[handoff.handoffId]?.grant?.payload?.version===3,onlineAdmission=state.onlineRecoveryAdmissions?.[person.passId];
        const status=onlineAdmission?'ADMITTED_ONLINE':onlineRight?'ONLINE_ONLY_AWAITING_ADMISSION':admission?'CENTRALLY_RECONCILED':right?'CENTRALLY_ACTIVATED':handoff?'HANDED_OFF':pass?'ISSUED':'AUTHORIZED';
        return {passengerId:person.passengerId,status,uncertain:!!handoff&&!onlineRight&&!admission,localAdmission:onlineAdmission?'SERVER_RECORDED':onlineRight?'ONLINE_ONLY':admission?'RECONCILED':handoff?'UNKNOWN_OFFLINE':'NOT_HANDED_OFF',timeTrust:onlineAdmission?'SERVER_CLOCK_ASSUMED':onlineRight?'AWAITING_SERVER_DECISION':handoff?'UNVERIFIED_DEVICE_CLOCK':'NOT_APPLICABLE'};
      });
      return {authorizationId,configurationIdentity:identity,capacity:{committed:pool.committed,available:pool.available,conserved:pool.conserved},passengers,unresolvedOfflineEvidence:passengers.some(person=>person.uncertain),unresolvedTimeEvidence:passengers.some(person=>person.timeTrust==='UNVERIFIED_DEVICE_CLOCK')};
    });
    this.queue.tail=task.catch(()=>{});return task;
  }
  async createRecoveryGateDeliveryChallenge(deviceId, handoffId, now=Date.now()) {
    return this.mutate(state => {
      const device=state.devices[deviceId], handoff=state.recoveryHandoffs[handoffId];
      if (!Number.isSafeInteger(now) || !device || device.status!=='ACTIVE' || device.gateClosed || handoff?.grant?.payload?.version!==2 || handoff?.deviceId!==deviceId || handoff.status!=='HANDOFF_COMMITTED') fail('V2_GATE_DELIVERY_UNAVAILABLE');
      state.recoveryGateDeliveryChallenges ??= {};
      const challenge={challengeId:randomUUID(),storeId:this.storeId,deviceId,handoffId,gateId:device.gateId,departureId:device.departureId,enrollmentEpoch:device.enrollmentRevision,devicePublicKey:device.publicKey,configurationIdentity:device.configurationIdentity,nonce:randomBytes(32).toString('hex'),expiresAt:now+60000};
      state.recoveryGateDeliveryChallenges[challenge.challengeId]={challenge,status:'ISSUED'};
      return challenge;
    });
  }
  async deliverRecoveryGateContext(challengeId, signature, issuerKeyId, privateKey, now=Date.now()) {
    return this.mutate(state => {
      const record=state.recoveryGateDeliveryChallenges?.[challengeId], challenge=record?.challenge;
      const device=state.devices[challenge?.deviceId];
      if (!challenge || !['ISSUED','CONSUMED'].includes(record.status) || !Number.isSafeInteger(now) || now>=challenge.expiresAt || !device || device.status!=='ACTIVE' || device.gateClosed || device.publicKey!==challenge.devicePublicKey || canonical(device.configurationIdentity)!==canonical(challenge.configurationIdentity) || device.enrollmentRevision!==challenge.enrollmentEpoch || device.gateId!==challenge.gateId || device.departureId!==challenge.departureId) fail('V2_GATE_DELIVERY_UNAVAILABLE');
      let valid=false;
      try {
        const key=createPublicKey({key:Buffer.from(device.publicKey,'base64'),format:'der',type:'spki'});
        valid=verify(null,Buffer.from(`YATRASEAL:V2_GATE_DELIVERY:V1\n${canonical(challenge)}`),key,Buffer.from(signature,'base64'));
      } catch { /* invalid proof */ }
      if (!valid) fail('V2_GATE_DELIVERY_PROOF_INVALID');
      if (record.status==='CONSUMED') {
        if (record.signature!==signature || record.issuerKeyId!==issuerKeyId || !record.packet || now>=record.packet.context.payload.expiresAt) fail('V2_GATE_DELIVERY_UNAVAILABLE');
        provisionGateContext(state,this.storeId,device.deviceId,challenge.handoffId,issuerKeyId,privateKey,now);
        return structuredClone(record.packet);
      }
      const packet=provisionGateContext(state,this.storeId,device.deviceId,challenge.handoffId,issuerKeyId,privateKey,now);
      record.status='CONSUMED';
      record.signature=signature;
      record.issuerKeyId=issuerKeyId;
      record.packet=structuredClone(packet);
      return packet;
    });
  }
  async createDeviceChallenge(scope,now=Date.now()){
    return this.mutate(state=>{const config=this.capacityConfig,identity=configurationIdentity(config,scope.departureId);state.configurationHistory??={};if(state.configurationHistory[config.revision]&&canonical(state.configurationHistory[config.revision])!==canonical(config))fail('HISTORICAL_CONFIGURATION_DIGEST_MISMATCH');state.configurationHistory[config.revision]??=config;const challenge=newChallenge(scope,now,config,identity);challenge.storeId=this.storeId;state.challenges[challenge.challengeId]=challenge;return challenge;});
  }
  async enrollDevice(challengeId,publicKey,proof,now=Date.now()){
    return this.mutate(async state=>{const challenge=state.challenges?.[challengeId];if(!challenge?.configurationIdentity)fail('LEGACY_UNBOUND');const config=historicalConfiguration(state,challenge.configurationIdentity);const device=await enrollDevice(state,challengeId,publicKey,proof,now,config);return publicDevice(device);});
  }
  async getRecoveryCaseSnapshot(input){await this.queue.tail;await this.read();return super.getRecoveryCaseSnapshot(input);}
  async validateRecoveryCaseSnapshot(snapshot){await this.queue.tail;await this.read();return super.validateRecoveryCaseSnapshot(snapshot);}
  async updateVersionedConfiguration(next,expectedRevision){
    const candidate=validateVersionedDepartureConfig(next);
    const task=this.queue.tail.then(async()=>{
      this.db.exec('BEGIN IMMEDIATE');
      try{const state=await this.read(),current=this.capacityConfig;
        if(current.revision!==expectedRevision||candidate.revision!==current.revision+1)fail('CONFIGURATION_REVISION_CONFLICT');
        if(canonical(ownership(current))!==canonical(ownership(candidate)))fail('CONFIGURATION_OWNERSHIP_CHANGE_REQUIRES_MIGRATION');
        state.configurationHistory??={};
        if(state.configurationHistory[current.revision]&&canonical(state.configurationHistory[current.revision])!==canonical(current))fail('HISTORICAL_CONFIGURATION_DIGEST_MISMATCH');
        state.configurationHistory[current.revision]??=current;
        state.configurationHistory[candidate.revision]=candidate;
        state.caseRevision={sequence:(state.caseRevision?.sequence??0)+1,digest:caseDigest(state)};
        this.db.prepare('UPDATE yatraseal_meta SET config=? WHERE id=1').run(JSON.stringify(candidate));
        await this.persistState(state);this.db.exec('COMMIT');this.capacityConfig=candidate;this.config=candidate;return {status:'CONFIGURATION_UPDATED',revision:candidate.revision};
      }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
    });this.queue.tail=task.catch(()=>{});return task;
  }
}

export function createSqliteLocalStore(path,{versionedConfig,initialState=emptyLocalState(),storeId=randomUUID()}={}){
  const config=validateVersionedDepartureConfig(versionedConfig);
  if(existsSync(path))fail('SQLITE_TARGET_EXISTS');
  mkdirSync(dirname(path),{recursive:true});const DB=Database();let db;
  try{
    db=new DB(path,{timeout:5000});db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE yatraseal_meta(id INTEGER PRIMARY KEY CHECK(id=1),storeId TEXT NOT NULL,schemaVersion INTEGER NOT NULL,config TEXT NOT NULL); CREATE TABLE yatraseal_state(id INTEGER PRIMARY KEY CHECK(id=1),state TEXT NOT NULL);');
    const state=normalize(structuredClone(initialState));
    if(state.caseRevision&&state.caseRevision.digest!==caseDigest(state))fail('CASE_REVISION_DIGEST_MISMATCH');
    db.prepare('INSERT INTO yatraseal_meta(id,storeId,schemaVersion,config) VALUES(1,?,?,?)').run(storeId,1,JSON.stringify(config));
    db.prepare('INSERT INTO yatraseal_state(id,state) VALUES(1,?)').run(JSON.stringify(state));
    db.exec('COMMIT');db.close();db=null;chmodSync(path,0o600);
    return {path,storeId,configurationRevision:config.revision,caseRevision:state.caseRevision??{sequence:0,digest:caseDigest(state)}};
  }catch(error){if(db){if(db.isTransaction)db.exec('ROLLBACK');db.close();}try{unlinkSync(path);}catch{}throw error;}
}
