import { createHash, createPublicKey, verify } from 'node:crypto';
import { canonical } from '../shared.js';
import { boundAuthorization, verifyBoundRecoveryRecord } from './bound-recovery.js';
import { historicalConfiguration } from './configuration-identity.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { GATE_CONTEXT_DOMAIN, gateBinding } from '../web/v2-gate-context.js';

export const V2_HISTORY_DOMAIN='YATRASEAL:V2_RECOVERY_HISTORY:V1';
const same=(a,b)=>canonical(a)===canonical(b);
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
const trustedV2EventTimeAvailable=()=>false;
const deny=errorCode=>({accepted:false,errorCode});
const digest=x=>createHash('sha256').update(canonical(x)).digest('hex');

// Runs only inside the SQLite write transaction. New V2 events remain
// retryable until an independently trusted offline time source is supported.
export function reconcileV2History(state,storeId,envelope,issuerKey){
  const b=envelope?.body;
  if(!b||b.version!==1||b.domain!==V2_HISTORY_DOMAIN||!uuid(b.eventId)||!['ACTIVATION','ADMISSION'].includes(b.type)||!Number.isSafeInteger(b.sequence)||b.sequence<1||!Number.isSafeInteger(b.occurredAt)||typeof envelope.signature!=='string')return deny('V2_EVENT_MALFORMED');
  state.v2RecoveryEvents??={};state.v2RecoveryRights??={};state.v2RecoveryAdmissions??={};
  const prior=state.v2RecoveryEvents[b.eventId];
  if(prior&&!same(prior.envelope,envelope))return deny('V2_EVENT_ID_CONFLICT');
  if(state.signedRecords?.[b.eventId]||state.events?.[b.eventId])return deny('V2_EVENT_ID_CONFLICT');
  const c=b.context?.payload, binding=c?.binding,device=state.devices?.[binding?.deviceId],row=state.recoveryHandoffs?.[binding?.handoffId];
  if(b.deviceId!==binding?.deviceId||b.gateId!==binding?.gateId||b.departureId!==binding?.recoveryDepartureId||b.enrollmentRevision!==binding?.enrollmentEpoch||envelope.digest!==digest({body:b,signature:envelope.signature}))return deny('V2_EVENT_SCOPE_INVALID');
  if(!c||!binding||!device||!row||device.status!=='ACTIVE'||device.gateClosed||c.storeId!==storeId||device.storeId!==storeId||device.publicKey!==binding.devicePublicKey||device.enrollmentRevision!==binding.enrollmentEpoch||device.departureId!==binding.recoveryDepartureId||device.gateId!==binding.gateId||!same(device.configurationIdentity,binding.configurationIdentity)||!same(row.grant,b.grant))return deny('V2_EVENT_SCOPE_INVALID');
  let config, authorization;
  try{config=historicalConfiguration(state,binding.configurationIdentity);authorization=boundAuthorization(state,binding.authorizationId)?.authorization;}catch{return deny('V2_EVENT_HISTORY_INVALID');}
  const person=authorization?.passengers.find(p=>p.passengerId===binding.passengerId&&p.passId===binding.originalPassId),pass=state.recoveryPasses?.[binding.recoveryPassId],owner=state.recoveryHandoffBindings?.[binding.originalPassId],receipt=state.recoveryHandoffOperations?.[row.operationId];
  if(!person||!pass||!owner||owner.handoffId!==row.handoffId||owner.ownershipId!==binding.ownershipId||owner.recoveryPassId!==binding.recoveryPassId||row.authorizationId!==binding.authorizationId||row.deviceId!==device.deviceId||row.status!=='HANDOFF_COMMITTED'||authorization.commitRevision!==binding.authorizationCommitRevision||binding.capacityCommitmentId!==`CAPACITYCOMMIT#${authorization.authorizationId}`||!same(b.pass,{payload:pass.payload,signature:pass.signature})||!receipt?.result?.handoffs?.some(x=>same(x,b.grant))||!same(c.historicalConfiguration,config))return deny('V2_EVENT_BINDING_INVALID');
  const pool=recoveryPoolAvailability(state,config,binding.recoveryDepartureId);
  if(!pool.eligible||!pool.conserved||pool.committed<authorization.capacity.seats)return deny('V2_EVENT_CAPACITY_INVALID');
  const trusted={[c.issuerKeyId]:issuerKey};
  if(!verifyBoundRecoveryRecord('pass',b.pass,trusted,gateBinding(binding,'pass')).authentic||!verifyBoundRecoveryRecord('grant',b.grant,trusted,binding).authentic||!Number.isSafeInteger(c.issuedAt)||!Number.isSafeInteger(c.expiresAt)||c.expiresAt-c.issuedAt>300000||b.occurredAt<c.issuedAt||b.occurredAt>=c.expiresAt||b.occurredAt<b.pass.payload.notBefore||b.occurredAt>=b.pass.payload.expiresAt)return deny('V2_EVENT_CREDENTIAL_INVALID');
  try{
    const publicIssuer=issuerKey.type==='public'?issuerKey:createPublicKey(issuerKey);
    if(!verify(null,Buffer.from(`${GATE_CONTEXT_DOMAIN}\n${canonical(c)}`),publicIssuer,Buffer.from(b.context.signature,'base64')))return deny('V2_EVENT_CONTEXT_SIGNATURE_INVALID');
    const publicDevice=createPublicKey({key:Buffer.from(device.publicKey,'base64'),format:'der',type:'spki'});
    if(!verify(null,Buffer.from(`${V2_HISTORY_DOMAIN}\n${canonical(b)}`),publicDevice,Buffer.from(envelope.signature,'base64')))return deny('V2_EVENT_SIGNATURE_INVALID');
  }catch{return deny('V2_EVENT_SIGNATURE_INVALID');}
  if(prior)return {...structuredClone(prior.result),retry:true};
  // Device-reported wall time cannot establish that an offline event was
  // created inside the signed validity interval. Keep new events pending
  // until an independently trusted time protocol is available.
  if(!trustedV2EventTimeAvailable())return deny('V2_TRUSTED_TIME_UNAVAILABLE');
  if(b.sequence!==(device.sequence??0)+1||b.previousDigest!==(device.digest??null))return deny('V2_EVENT_HISTORY_CONFLICT');
  const right=state.v2RecoveryRights[binding.originalPassId];
  if(b.type==='ACTIVATION'&&(right||b.activationEventId!==null))return deny('V2_RIGHT_ALREADY_ACTIVATED');
  if(b.type==='ADMISSION'&&(!right||right.handoffId!==binding.handoffId||right.activationEventId!==b.activationEventId||right.admissionEventId||state.v2RecoveryAdmissions[binding.originalPassId]))return deny('V2_ADMISSION_CONFLICT');
  const result={accepted:true,eventId:b.eventId,status:b.type==='ACTIVATION'?'CENTRALLY_ACTIVATED':'CENTRALLY_RECONCILED',recoveryPassId:binding.recoveryPassId};
  if(b.type==='ACTIVATION')state.v2RecoveryRights[binding.originalPassId]={handoffId:binding.handoffId,activationEventId:b.eventId,admissionEventId:null};
  else{right.admissionEventId=b.eventId;state.v2RecoveryAdmissions[binding.originalPassId]={eventId:b.eventId,handoffId:binding.handoffId,recoveryPassId:binding.recoveryPassId,authorizationId:binding.authorizationId};}
  const eventDigest=envelope.digest;device.sequence=b.sequence;device.digest=eventDigest;state.v2RecoveryEvents[b.eventId]={envelope:structuredClone(envelope),digest:eventDigest,result};
  return structuredClone(result);
}
