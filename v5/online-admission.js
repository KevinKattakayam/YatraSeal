import { createHash, createPublicKey, randomBytes, randomUUID, sign, verify } from 'node:crypto';
import { canonical } from '../shared.js';
import { boundAuthorization, verifyBoundRecoveryRecord, verifyOnlineRecoveryRight } from './bound-recovery.js';
import { evaluatePassengerRecoveryEligibility } from '../passenger-recovery/authorization.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';

export const ONLINE_CHALLENGE_DOMAIN='YATRASEAL:ONLINE_RECOVERY_ADMISSION:V1';
export const ONLINE_RECEIPT_DOMAIN='YATRASEAL:ONLINE_RECOVERY_RECEIPT:V1';
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
const same=(a,b)=>canonical(a)===canonical(b);
const hash=x=>createHash('sha256').update(canonical(x)).digest('hex');
const reject=errorCode=>({accepted:false,errorCode});
export function verifyOnlineAdmissionReceipt(envelope,trustedKeys,expected={}){
  const p=envelope?.payload;if(!p||p.version!==1||p.domain!==ONLINE_RECEIPT_DOMAIN||!uuid(p.operationId)||!uuid(p.admissionId)||!uuid(p.authorizationId)||!uuid(p.handoffId)||!uuid(p.recoveryPassId)||!uuid(p.deviceId)||!uuid(p.ownershipId)||p.capacityCommitmentId!==`CAPACITYCOMMIT#${p.authorizationId}`||!p.configurationIdentity||!Number.isSafeInteger(p.enrollmentEpoch)||p.enrollmentEpoch<1||!Number.isSafeInteger(p.serverTime)||typeof envelope.signature!=='string')return {authentic:false};
  for(const [field,value] of Object.entries(expected))if(!same(p[field],value))return {authentic:false};
  const key=trustedKeys instanceof Map?trustedKeys.get(p.issuerKeyId):trustedKeys?.[p.issuerKeyId];if(!key)return {authentic:false};
  try{return {authentic:verify(null,Buffer.from(`${ONLINE_RECEIPT_DOMAIN}\n${canonical(p)}`),key.type==='public'?key:createPublicKey(key),Buffer.from(envelope.signature,'base64'))};}catch{return {authentic:false};}
}

// Both functions run exclusively inside the SQLite write transaction.
export function createOnlineAdmissionChallenge(state,storeId,input,now){
  if(!input||Object.keys(input).sort().join()!=='deviceId,handoffId'||!uuid(input.deviceId)||!uuid(input.handoffId)||!Number.isSafeInteger(now))return reject('ONLINE_CHALLENGE_MALFORMED');
  const row=state.recoveryHandoffs?.[input.handoffId],device=state.devices?.[input.deviceId];
  if(!row||row.grant?.payload?.version!==3||row.grant.payload.mode!=='ONLINE_ONLY'||row.deviceId!==input.deviceId||!device||device.status!=='ACTIVE'||device.gateClosed||device.storeId!==storeId||device.enrollmentRevision!==row.enrollmentEpoch)return reject('ONLINE_CHALLENGE_UNAVAILABLE');
  if(Number.isSafeInteger(state.onlineRecoveryLastServerTime)&&now<state.onlineRecoveryLastServerTime)return reject('ONLINE_SERVER_CLOCK_ROLLBACK');
  const challenge={version:1,challengeId:randomUUID(),storeId,deviceId:device.deviceId,handoffId:row.handoffId,gateId:device.gateId,departureId:device.departureId,enrollmentEpoch:device.enrollmentRevision,devicePublicKey:device.publicKey,nonce:randomBytes(32).toString('hex'),issuedAt:now,expiresAt:now+60000};
  state.onlineRecoveryChallenges??={};state.onlineRecoveryChallenges[challenge.challengeId]={challenge,status:'ISSUED'};state.onlineRecoveryLastServerTime=now;
  return {accepted:true,challenge};
}
export function commitOnlineAdmission(state,storeId,input,issuerPrivateKey,issuerPublicKey,now){
  if(!input||Object.keys(input).sort().join()!=='challengeId,operationId,pass,signature'||!uuid(input.operationId)||!uuid(input.challengeId)||typeof input.signature!=='string'||!input.pass||!Number.isSafeInteger(now))return reject('ONLINE_ADMISSION_MALFORMED');
  const requestDigest=hash(input),prior=state.onlineRecoveryAdmissionOperations?.[input.operationId];
  if(prior)return prior.requestDigest===requestDigest?{...structuredClone(prior.result),retry:true}:reject('ONLINE_ADMISSION_OPERATION_CONFLICT');
  const entry=state.onlineRecoveryChallenges?.[input.challengeId],c=entry?.challenge,row=state.recoveryHandoffs?.[c?.handoffId],device=state.devices?.[c?.deviceId],grant=row?.grant,p=grant?.payload;
  if(!c||entry.status!=='ISSUED'||c.storeId!==storeId||now<c.issuedAt||now>=c.expiresAt||!row||!device||device.status!=='ACTIVE'||device.gateClosed||device.storeId!==storeId||device.deviceId!==p?.deviceId||device.publicKey!==p.devicePublicKey||device.gateId!==p.gateId||device.departureId!==p.recoveryDepartureId||device.enrollmentRevision!==p.enrollmentEpoch||!same(c.devicePublicKey,device.publicKey)||c.enrollmentEpoch!==device.enrollmentRevision)return reject('ONLINE_ADMISSION_SCOPE_INVALID');
  if(Number.isSafeInteger(state.onlineRecoveryLastServerTime)&&now<state.onlineRecoveryLastServerTime)return reject('ONLINE_SERVER_CLOCK_ROLLBACK');
  let bound;try{bound=boundAuthorization(state,p.authorizationId);}catch{return reject('ONLINE_ADMISSION_HISTORY_INVALID');}if(!bound)return reject('ONLINE_ADMISSION_HISTORY_INVALID');
  const {authorization:a,config,identity}=bound,marker=state.onlineRecoveryCommitments?.[a.authorizationId],person=a.passengers.find(x=>x.passId===p.originalPassId&&x.passengerId===p.passengerId),pass=state.recoveryPasses?.[p.recoveryPassId],binding=state.recoveryHandoffBindings?.[p.originalPassId],handoffReceipt=state.recoveryHandoffOperations?.[row.operationId],passReceipt=pass&&state.recoveryPassOperations?.[pass.operationId];
  if(!marker||marker.operationId!==a.operationId||!same(marker.configurationIdentity,identity)||!person||!pass||!binding||binding.handoffId!==p.handoffId||binding.ownershipId!==p.ownershipId||binding.recoveryPassId!==p.recoveryPassId||row.authorizationId!==a.authorizationId||row.status!=='HANDOFF_COMMITTED'||p.authorizationCommitRevision!==a.commitRevision||!same(p.configurationIdentity,identity)||!same(device.configurationIdentity,identity)||!same(input.pass,{payload:pass.payload,signature:pass.signature})||!handoffReceipt?.result?.handoffs.some(x=>same(x,grant))||!passReceipt?.result?.passes.some(x=>same(x,input.pass)))return reject('ONLINE_ADMISSION_BINDING_INVALID');
  const trust={[p.issuerKeyId]:issuerPublicKey};if(!verifyOnlineRecoveryRight(grant,trust,{configurationIdentity:identity,deviceId:device.deviceId,enrollmentEpoch:device.enrollmentRevision}).authentic||!verifyBoundRecoveryRecord('pass',input.pass,trust,{configurationIdentity:identity,originalPassId:person.passId}).authentic||now<p.notBefore||now>=p.expiresAt||now<input.pass.payload.notBefore||now>=input.pass.payload.expiresAt)return reject('ONLINE_ADMISSION_CREDENTIAL_INVALID');
  try{const key=createPublicKey({key:Buffer.from(device.publicKey,'base64'),format:'der',type:'spki'}),message=Buffer.from(`${ONLINE_CHALLENGE_DOMAIN}\n${canonical({challenge:c,operationId:input.operationId,pass:input.pass})}`);if(!verify(null,message,key,Buffer.from(input.signature,'base64')))return reject('ONLINE_ADMISSION_PROOF_INVALID');}catch{return reject('ONLINE_ADMISSION_PROOF_INVALID');}
  const pool=recoveryPoolAvailability(state,config,identity.departureId),evidence=a.passengers.map(x=>({passengerId:x.passengerId,envelope:x.originalEnvelope}));const eligibility=evaluatePassengerRecoveryEligibility(state,{entitlements:evidence,recoveryDepartureId:a.recoveryDepartureId},issuerPublicKey,{config,now});
  if(!pool.eligible||!pool.conserved||pool.committed<a.capacity.seats||!eligibility.accepted||eligibility.entitlements.some(x=>x.status!=='PROVABLY_INACTIVE'))return reject('ONLINE_ADMISSION_EVIDENCE_UNAVAILABLE');
  if(state.onlineRecoveryAdmissions?.[person.passId]||state.v2RecoveryRights?.[person.passId]||state.v2RecoveryAdmissions?.[person.passId])return reject('ONLINE_ADMISSION_ALREADY_CONSUMED');
  const payload={version:1,domain:ONLINE_RECEIPT_DOMAIN,operationId:input.operationId,admissionId:randomUUID(),authorizationId:a.authorizationId,handoffId:p.handoffId,recoveryPassId:p.recoveryPassId,originalPassId:p.originalPassId,passengerId:p.passengerId,capacityCommitmentId:p.capacityCommitmentId,configurationIdentity:identity,deviceId:device.deviceId,gateId:device.gateId,enrollmentEpoch:device.enrollmentRevision,ownershipId:p.ownershipId,serverTime:now,issuerKeyId:p.issuerKeyId};
  const receipt={payload,signature:sign(null,Buffer.from(`${ONLINE_RECEIPT_DOMAIN}\n${canonical(payload)}`),issuerPrivateKey).toString('base64')};if(!verifyOnlineAdmissionReceipt(receipt,trust).authentic)return reject('ONLINE_RECEIPT_ISSUER_MISMATCH');const result={accepted:true,status:'ADMITTED_ONLINE',receipt};
  state.onlineRecoveryAdmissions??={};state.onlineRecoveryAdmissionOperations??={};state.onlineRecoveryAdmissions[person.passId]={admissionId:payload.admissionId,authorizationId:a.authorizationId,handoffId:p.handoffId,operationId:input.operationId,receipt};state.onlineRecoveryAdmissionOperations[input.operationId]={requestDigest,result};entry.status='CONSUMED';entry.operationId=input.operationId;state.onlineRecoveryLastServerTime=now;
  return structuredClone(result);
}
