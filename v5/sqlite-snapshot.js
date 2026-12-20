import { DatabaseSync, backup } from 'node:sqlite';
import { randomUUID, createPublicKey } from 'node:crypto';
import { open, link, unlink, readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { canonical } from '../shared.js';
import { caseDigest } from '../local-repository.js';
import { validateVersionedDepartureConfig } from './versioned-config.js';
import { historicalConfiguration } from './configuration-identity.js';
import { boundAuthorization, verifyBoundRecoveryRecord, verifyOnlineRecoveryRight } from './bound-recovery.js';
import { verifyOnlineAdmissionReceipt } from './online-admission.js';
import { verifyRecoveryPass } from '../recovery-pass.js';
import { verifyRecoveryHandoffGrant } from '../recovery-handoff.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';

const fail=code=>{throw Error(code);};
const same=(a,b)=>canonical(a)===canonical(b);
const all=(state,key)=>Object.values(state[key]||{});

// Validate a self-contained SQLite snapshot. This checks retained record and
// signature consistency, not freshness relative to the live store or devices.
export async function validateSqliteSnapshot(path,{issuerPublicKey}={}){
  const db=new DatabaseSync(resolve(path),{readOnly:true});
  try{
    const integrity=db.prepare('PRAGMA integrity_check').all();if(integrity.length!==1||Object.values(integrity[0])[0]!=='ok')fail('SQLITE_INTEGRITY_CHECK_FAILED');
    const meta=db.prepare('SELECT storeId,schemaVersion,config FROM yatraseal_meta WHERE id=1').get(),row=db.prepare('SELECT state FROM yatraseal_state WHERE id=1').get();
    if(!meta||meta.schemaVersion!==1||typeof meta.storeId!=='string'||!row)fail('SQLITE_STORE_SCHEMA_UNSUPPORTED');
    const config=validateVersionedDepartureConfig(JSON.parse(meta.config)),state=JSON.parse(row.state);
    if(state.caseRevision&&state.caseRevision.digest!==caseDigest(state))fail('CASE_REVISION_DIGEST_MISMATCH');
    for(const [revision,historical] of Object.entries(state.configurationHistory||{})){const parsed=validateVersionedDepartureConfig(historical);if(String(parsed.revision)!==revision)fail('HISTORICAL_CONFIGURATION_REVISION_MISMATCH');}
    const currentHistory=state.configurationHistory?.[config.revision];if(currentHistory&&!same(currentHistory,config))fail('CURRENT_CONFIGURATION_HISTORY_MISMATCH');
    const authorizations=all(state,'passengerRecoveryAuthorizations');let legacyUnbound=0;
    for(const a of authorizations){if(!a.configurationIdentity){legacyUnbound++;continue;}boundAuthorization(state,a.authorizationId);}
    for(const [id,receipt] of Object.entries(state.passengerRecoveryOperations||{})){if(receipt.operationId!==id||!/^[0-9a-f]{64}$/.test(receipt.requestDigest||'')||typeof receipt.result?.accepted!=='boolean'||receipt.result.accepted&&(!receipt.authorizationId||!state.passengerRecoveryAuthorizations?.[receipt.authorizationId]))fail('AUTHORIZATION_RECEIPT_INVALID');}
    for(const device of all(state,'devices'))if(device.configurationIdentity)historicalConfiguration(state,device.configurationIdentity);
    const passes=all(state,'recoveryPasses'),handoffs=all(state,'recoveryHandoffs'),admissions=all(state,'onlineRecoveryAdmissions');
    let issuer=null;if(passes.length||handoffs.length||admissions.length){if(!issuerPublicKey)fail('ISSUER_PUBLIC_KEY_REQUIRED');issuer=issuerPublicKey?.type==='public'?issuerPublicKey:createPublicKey(issuerPublicKey);}
    for(const row of passes){const envelope={payload:row.payload,signature:row.signature},p=row.payload,trust={[p?.issuerKeyId]:issuer};const bound=p?.version===2?boundAuthorization(state,row.authorizationId):null,person=bound?.authorization.passengers.find(x=>x.passengerId===row.passengerId);const verdict=p?.version===2&&person?verifyBoundRecoveryRecord('pass',envelope,trust,{authorizationId:row.authorizationId,passengerId:person.passengerId,originalPassId:person.passId,configurationIdentity:bound.identity,authorizationCommitRevision:bound.authorization.commitRevision}):p?.version===1?verifyRecoveryPass(envelope,trust):null;if(!verdict?.authentic)fail('RECOVERY_PASS_SIGNATURE_INVALID');const binding=state.recoveryPassBindings?.[`${row.authorizationId}#${row.passengerId}`],receipt=state.recoveryPassOperations?.[row.operationId];if(!binding||binding.recoveryPassId!==row.recoveryPassId||binding.operationId!==row.operationId||!receipt?.result?.passes?.some(x=>same(x,envelope)))fail('RECOVERY_PASS_BINDING_INVALID');}
    for(const [operationId,receipt] of Object.entries(state.recoveryPassOperations||{})){if(receipt.operationId!==operationId||!/^[0-9a-f]{64}$/.test(receipt.requestDigest||'')||!Array.isArray(receipt.result?.passes)||!receipt.result.passes.length||receipt.result.passes.some(envelope=>{const row=state.recoveryPasses?.[envelope.payload?.recoveryPassId];return !row||row.operationId!==operationId||!same({payload:row.payload,signature:row.signature},envelope);}))fail('RECOVERY_PASS_RECEIPT_INVALID');}
    for(const marker of all(state,'onlineRecoveryCommitments')){const bound=boundAuthorization(state,marker.authorizationId);if(!bound||marker.operationId!==bound.authorization.operationId||!same(marker.configurationIdentity,bound.identity))fail('ONLINE_COMMITMENT_BINDING_INVALID');}
    let unresolvedV2=0,unverifiedV2Time=0;
    for(const row of handoffs){const grant=row.grant,p=grant?.payload,trust={[p?.issuerKeyId]:issuer},bound=p?.version>=2?boundAuthorization(state,row.authorizationId):null,expected=bound?{authorizationId:row.authorizationId,recoveryPassId:row.recoveryPassId,originalPassId:row.originalPassId,passengerId:row.passengerId,deviceId:row.deviceId,gateId:row.gateId,enrollmentEpoch:row.enrollmentEpoch,ownershipId:row.ownershipId,configurationIdentity:bound.identity,authorizationCommitRevision:bound.authorization.commitRevision}:{};const verdict=p?.version===3?verifyOnlineRecoveryRight(grant,trust,expected):p?.version===2?verifyBoundRecoveryRecord('grant',grant,trust,expected):p?.version===1?verifyRecoveryHandoffGrant(grant,trust):null;if(!verdict?.authentic||p.version===3&&!state.onlineRecoveryCommitments?.[row.authorizationId])fail('RECOVERY_HANDOFF_SIGNATURE_INVALID');const binding=state.recoveryHandoffBindings?.[row.originalPassId],pass=state.recoveryPasses?.[row.recoveryPassId],receipt=state.recoveryHandoffOperations?.[row.operationId];if(!binding||binding.handoffId!==row.handoffId||binding.ownershipId!==row.ownershipId||binding.recoveryPassId!==row.recoveryPassId||!pass||!receipt?.result?.handoffs?.some(x=>same(x,grant)))fail('RECOVERY_HANDOFF_BINDING_INVALID');if(p.version===2){unverifiedV2Time++;if(!state.v2RecoveryAdmissions?.[row.originalPassId])unresolvedV2++;}}
    for(const [originalPassId,binding] of Object.entries(state.recoveryHandoffBindings||{})){const row=state.recoveryHandoffs?.[binding.handoffId];if(!row||row.originalPassId!==originalPassId||row.authorizationId!==binding.authorizationId||row.recoveryPassId!==binding.recoveryPassId||row.ownershipId!==binding.ownershipId)fail('RECOVERY_HANDOFF_BINDING_INVALID');}
    for(const [operationId,receipt] of Object.entries(state.recoveryHandoffOperations||{})){if(receipt.operationId!==operationId||!/^[0-9a-f]{64}$/.test(receipt.requestDigest||'')||!Array.isArray(receipt.result?.handoffs)||!receipt.result.handoffs.length||receipt.result.handoffs.some(grant=>{const row=state.recoveryHandoffs?.[grant.payload?.handoffId];return !row||row.operationId!==operationId||!same(row.grant,grant);}))fail('RECOVERY_HANDOFF_RECEIPT_INVALID');}
    for(const [key,binding] of Object.entries(state.recoveryPassBindings||{})){const row=state.recoveryPasses?.[binding.recoveryPassId];if(!row||key!==`${row.authorizationId}#${row.passengerId}`||binding.operationId!==row.operationId)fail('RECOVERY_PASS_BINDING_INVALID');}
    for(const [originalPassId,right] of Object.entries(state.v2RecoveryRights||{})){const handoff=state.recoveryHandoffs?.[right.handoffId],activation=state.v2RecoveryEvents?.[right.activationEventId],admission=state.v2RecoveryAdmissions?.[originalPassId];if(handoff?.originalPassId!==originalPassId||handoff.grant?.payload?.version!==2||activation?.envelope?.body?.type!=='ACTIVATION'||activation.envelope.body.grant?.payload?.handoffId!==right.handoffId||right.admissionEventId&&admission?.eventId!==right.admissionEventId)fail('V2_RIGHT_BINDING_INVALID');}
    for(const [originalPassId,admission] of Object.entries(state.v2RecoveryAdmissions||{})){const right=state.v2RecoveryRights?.[originalPassId],event=state.v2RecoveryEvents?.[admission.eventId];if(!right||right.handoffId!==admission.handoffId||right.admissionEventId!==admission.eventId||event?.envelope?.body?.type!=='ADMISSION'||event.envelope.body.grant?.payload?.handoffId!==admission.handoffId)fail('V2_ADMISSION_BINDING_INVALID');}
    for(const row of admissions){const p=row.receipt?.payload,operation=state.onlineRecoveryAdmissionOperations?.[row.operationId],binding=state.recoveryHandoffBindings?.[p?.originalPassId],handoff=state.recoveryHandoffs?.[row.handoffId],grant=handoff?.grant?.payload;if(!p||!verifyOnlineAdmissionReceipt(row.receipt,{[p.issuerKeyId]:issuer},{configurationIdentity:grant?.configurationIdentity,deviceId:grant?.deviceId,gateId:grant?.gateId,enrollmentEpoch:grant?.enrollmentEpoch,ownershipId:grant?.ownershipId,recoveryPassId:grant?.recoveryPassId}).authentic||p.admissionId!==row.admissionId||p.operationId!==row.operationId||p.authorizationId!==row.authorizationId||p.handoffId!==row.handoffId||binding?.handoffId!==row.handoffId||grant?.version!==3||!same(operation?.result?.receipt,row.receipt))fail('ONLINE_ADMISSION_BINDING_INVALID');}
    for(const [operationId,operation] of Object.entries(state.onlineRecoveryAdmissionOperations||{})){const p=operation.result?.receipt?.payload,row=state.onlineRecoveryAdmissions?.[p?.originalPassId];if(!p||p.operationId!==operationId||!/^[0-9a-f]{64}$/.test(operation.requestDigest||'')||!row||row.operationId!==operationId||!same(row.receipt,operation.result.receipt))fail('ONLINE_ADMISSION_RECEIPT_INVALID');}
    const pools=config.departures.filter(d=>d.recoveryPool>0).map(d=>{const pool=recoveryPoolAvailability(state,config,d.id);if(!pool.conserved)fail('RECOVERY_CAPACITY_INCONSISTENT');const reservedSeats=authorizations.filter(a=>a.recoveryDepartureId===d.id&&a.status==='AUTHORIZED_CAPACITY_COMMITTED').reduce((sum,a)=>sum+a.capacity.seats,0);return {departureId:d.id,eligible:pool.eligible,committed:pool.eligible?pool.committed:null,available:pool.eligible?pool.available:null,reservedSeats,conserved:pool.conserved,reasonCodes:pool.reasonCodes};});
    return {status:'VALID',storeId:meta.storeId,configurationRevision:config.revision,historyVersions:Object.keys(state.configurationHistory||{}).length,authorizations:authorizations.length,legacyUnbound,passes:passes.length,handoffs:handoffs.length,unresolvedV2,unverifiedV2Time,onlineAdmissions:admissions.length,onlineAdmissionReceipts:Object.keys(state.onlineRecoveryAdmissionOperations||{}).length,pools,signatureVerification:issuer?'PASS_GRANT_ONLINE_RECEIPT_VERIFIED':'NO_ISSUER_RECORDS',deviceHistoryVerification:'NOT_PERFORMED',offlineEvidence:'UNKNOWN',freshness:'NOT_ESTABLISHED',restoreSafety:'QUARANTINE_REQUIRED'};
  }finally{db.close();}
}

// sqlite3_backup copies a transactionally consistent image including committed
// WAL pages. Publish with an atomic hard link so an existing target is untouched.
export async function copySqliteSnapshot(source,target,{issuerPublicKey}={}){
  const from=resolve(source),to=resolve(target);if(from===to)fail('SOURCE_TARGET_MUST_DIFFER');
  const temp=resolve(dirname(to),`.yatraseal-snapshot-${randomUUID()}.tmp`);let sourceDb,created=false;
  try{
    const file=await open(temp,'wx',0o600);created=true;await file.close();
    sourceDb=new DatabaseSync(from,{readOnly:true});await backup(sourceDb,temp);sourceDb.close();sourceDb=null;
    // Mark every copied image, including backups, before it can be published.
    // The marker is a safety interlock, not tamper-proof fencing or proof of
    // freshness. There is intentionally no automatic release operation.
    const copy=new DatabaseSync(temp);try{copy.exec("PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS yatraseal_restore_quarantine (id INTEGER PRIMARY KEY CHECK (id=1), reason TEXT NOT NULL); INSERT OR REPLACE INTO yatraseal_restore_quarantine VALUES (1, 'FENCING_AND_EVIDENCE_RECONCILIATION_REQUIRED'); COMMIT;");}finally{copy.close();}
    const report=await validateSqliteSnapshot(temp,{issuerPublicKey});const wal=await stat(`${temp}-wal`).catch(error=>{if(error.code==='ENOENT')return null;throw error;});if(wal?.size)fail('SNAPSHOT_WAL_NOT_CHECKPOINTED');const syncFile=await open(temp,'r');try{await syncFile.sync();}finally{await syncFile.close();}
    await link(temp,to);await unlink(temp);await Promise.all(['-wal','-shm','-journal'].map(suffix=>unlink(`${temp}${suffix}`).catch(()=>{})));created=false;
    return {...report,target:to,quarantineInterlock:'PRESENT',warning:'SNAPSHOT_FRESHNESS_AND_OFFLINE_EVIDENCE_NOT_ESTABLISHED'};
  }finally{if(sourceDb)sourceDb.close();if(created)await Promise.all(['','-wal','-shm','-journal'].map(suffix=>unlink(`${temp}${suffix}`).catch(()=>{})));}
}

export async function readIssuerPublicKey(path){return readFile(path,'utf8');}

// Diagnostic comparison only: two individually validated, consistent reads do
// not attest writer fencing, completeness, authenticity of all history, or
// the absence of evidence on offline devices. Never grants release authority.
export async function inspectSqliteRecovery(source,{issuerPublicKey,compare}={}){
  const inspect=async path=>{
    try{
      const validation=await validateSqliteSnapshot(path,{issuerPublicKey});
      const db=new DatabaseSync(resolve(path),{readOnly:true});
      try{db.exec('BEGIN');const meta=db.prepare('SELECT storeId,config FROM yatraseal_meta WHERE id=1').get(),row=db.prepare('SELECT state FROM yatraseal_state WHERE id=1').get(),marker=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='yatraseal_restore_quarantine'").get();db.exec('COMMIT');return {validation,storeId:meta.storeId,config:JSON.parse(meta.config),state:JSON.parse(row.state),marker};}finally{db.close();}
    }catch(error){return {error:error.code||error.message};}
  };
  const first=await inspect(source),out={status:first.error?'INVALID':'INSPECTED',quarantineRequired:true,releaseAuthorized:false,fencing:'NOT_ESTABLISHED',freshness:'NOT_ESTABLISHED',offlineEvidence:'UNKNOWN',source:first.error?{status:'INVALID',error:first.error}:{...first.validation,quarantineInterlock:first.marker?'PRESENT':'ABSENT'}};
  if(!compare)return out;
  const second=await inspect(compare);out.comparison=second.error?{status:'INVALID',error:second.error}:{status:'INSPECTED',storeId:second.storeId,quarantineInterlock:second.marker?'PRESENT':'ABSENT'};
  if(first.error||second.error)return out;
  if(first.storeId!==second.storeId){out.comparison.status='STORE_ID_MISMATCH';return out;}
  out.comparison.differences={};
  if(!same(first.config,second.config))out.comparison.configurationChanged=true;
  for(const bucket of [...new Set([...Object.keys(first.state),...Object.keys(second.state)])].sort()){const a=first.state[bucket],b=second.state[bucket],map=x=>x&&typeof x==='object'&&!Array.isArray(x);if(!map(a)||!map(b)){if(!same(a??null,b??null))out.comparison.differences[bucket]={changed:1};continue;}let onlySource=0,onlyComparison=0,changed=0;for(const [key,value] of Object.entries(a)){if(!Object.hasOwn(b,key))onlySource++;else if(!same(value,b[key]))changed++;}for(const key of Object.keys(b))if(!Object.hasOwn(a,key))onlyComparison++;if(onlySource||onlyComparison||changed)out.comparison.differences[bucket]={onlySource,onlyComparison,changed};}
  out.comparison.note='OBSERVATIONAL_ONLY_NO_FRESHNESS_OR_FENCING_PROOF';return out;
}
