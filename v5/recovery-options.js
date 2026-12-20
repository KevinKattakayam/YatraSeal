import { createHash, createPublicKey } from 'node:crypto';
import { canonical } from '../shared.js';
import { LocalRepository } from '../local-repository.js';
import { analyzeLocalJourney } from './journey-snapshot.js';
import { composeTrustedV3Evidence } from '../v4/trusted-evidence.js';
import { buildRecoveryCertificate } from '../v4/certificate-builder.js';
import { verifyRecoveryCertificate } from '../v4/certificate-verifier.js';
import { extractEvidenceObligations, searchEvidenceBundles } from '../v4/evidence-search.js';

export const RECOVERY_OPTIONS_LIMITS=Object.freeze({ candidates:16, evaluations:128, evidenceItems:12, bundleSize:6 });
const hash=value=>createHash('sha256').update(canonical(value)).digest('hex');
const freeze=value=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};
const fail=(status,reasonCode)=>freeze({status,reasonCode,candidates:[],ranked:[],evaluations:0});
const pem=key=>key?.type==='public'?key.export({type:'spki',format:'pem'}):key;
const uuidFrom=value=>{const h=hash(value);return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;};
const statusRank=Object.freeze({VERIFIED_ADVISORY:0,CONDITIONAL:1,DEFERRED:2,INFEASIBLE:3,UNSUPPORTED:4});
export function rankRecoveryOptions(options){return [...options].sort((a,b)=>(statusRank[a.status]??5)-(statusRank[b.status]??5)||(a.connectionStatus==='GUARANTEED'?0:1)-(b.connectionStatus==='GUARANTEED'?0:1)||(a.departAt??Infinity)-(b.departAt??Infinity)||((a.bundle?.declaredCost??0)-(b.bundle?.declaredCost??0))||a.departureId.localeCompare(b.departureId));}

function candidateFor(snapshot,scenario,entitlements,group,departure,evaluatedAt){
  const rows=entitlements.map(x=>({passengerId:x.passengerId,originalEntitlementRef:x.envelope.payload.passId,recoveryDepartureId:departure.id,groupId:group.id})).sort((a,b)=>a.passengerId.localeCompare(b.passengerId));
  const constraints=rows.map(x=>({passengerId:x.passengerId,readyAt:group.readyAt,departureAt:departure.departAt,deadline:group.deadline,maxWaitMs:group.deadline-group.readyAt,requiredAssistance:[...group.requiredAssistance].sort(),availableAssistance:[...departure.assistance].sort()}));
  return {decisionId:uuidFrom([snapshot.snapshotDigest,departure.id,group.id]),departureId:departure.id,assignments:rows,groups:[{groupId:group.id,policy:group.policy,members:[...group.passengerIds].sort()}],unassignedPassengerIds:[],constraints,deviceScope:null,validUntil:evaluatedAt+60000};
}

function declaredItems(context,assumptions){
  const items=[];
  for(const fact of context.evidence.facts.filter(x=>x.type==='ORIGINAL_ENTITLEMENT_INACTIVE'))for(const scope of fact.details?.scopeResults??[])for(const device of scope.devices??[]){
    const scopeId=`${scope.departureId}/${scope.gateId}/${device.deviceId}/${device.keyId}/${device.epoch}`;
    if(items.some(x=>x.scopeId===scopeId))continue;
    const row=assumptions.gates?.[scope.gateId];
    items.push({scopeId,cost:row?.cost,delayMs:row?.delayMs});
  }
  return items;
}
function downstreamConnections(graph,departureId){
  const reached=new Set([departureId]),rows=[];
  for(const from of graph.topologicalOrder){
    if(!reached.has(from))continue;
    for(const edge of graph.connections.filter(x=>x.from===from)){rows.push({from:edge.from,to:edge.to,status:edge.status,reasonCode:edge.reasonCode});reached.add(edge.to);}
  }
  return rows;
}

/** A read-only comparison. Trusted issuer material is injected by the server;
 * declared schedule, group, assistance and acquisition assumptions are not facts. */
export async function planRecoveryOptions({repository,scenario,entitlements,issuerPublicKey,evaluatedAt=Date.now(),acquisition,maxCandidates=RECOVERY_OPTIONS_LIMITS.candidates,maxEvaluations=RECOVERY_OPTIONS_LIMITS.evaluations}){
  if(!(repository instanceof LocalRepository)||!issuerPublicKey||!Array.isArray(entitlements)||!acquisition||!Number.isSafeInteger(acquisition.deadlineAt)||!Number.isSafeInteger(maxCandidates)||maxCandidates<1||maxCandidates>RECOVERY_OPTIONS_LIMITS.candidates||!Number.isSafeInteger(maxEvaluations)||maxEvaluations<1||maxEvaluations>RECOVERY_OPTIONS_LIMITS.evaluations)return fail('UNSUPPORTED','OPTIONS_INPUT_OR_CONSISTENCY_UNSUPPORTED');
  if(!Array.isArray(scenario?.groups)||scenario.groups.length!==1)return fail('UNSUPPORTED','ONE_DECLARED_GROUP_REQUIRED');
  if(!Array.isArray(scenario.groups[0]?.passengerIds)||!Array.isArray(scenario.groups[0]?.requiredAssistance)||entitlements.some(x=>!x?.passengerId||!x?.envelope?.payload?.passId))return fail('UNSUPPORTED','DECLARED_GROUP_OR_ENTITLEMENT_INVALID');
  if(entitlements.some(x=>x.envelope.payload.departureId!==scenario.originalDepartureId))return fail('UNSUPPORTED','ORIGINAL_DEPARTURE_BINDING_MISMATCH');
  const group=scenario.groups[0],people=[...group.passengerIds].sort(),provided=entitlements.map(x=>x.passengerId).sort();
  if(people.length!==provided.length||people.some((x,i)=>x!==provided[i])||new Set(people).size!==people.length)return fail('UNSUPPORTED','DECLARED_GROUP_ENTITLEMENT_MISMATCH');
  const journey=await analyzeLocalJourney({repository,scenario,entitlements,issuerPublicKey,evaluatedAt});
  if(!journey.snapshot)return fail(journey.status,journey.reasonCode);
  const snapshot=journey.snapshot, configured=scenario.departures.filter(x=>x.id!==scenario.originalDepartureId&&snapshot.departures.some(p=>p.departureId===x.id&&p.status==='SUPPORTED_V3_LOCAL'));
  if(configured.length>maxCandidates)return freeze({status:'SEARCH_INCOMPLETE',reasonCode:'CANDIDATE_LIMIT_EXCEEDED',snapshotDigest:snapshot.snapshotDigest,candidates:[],ranked:[],evaluations:0,limits:RECOVERY_OPTIONS_LIMITS});
  let evaluations=0;const options=[];
  const issuer=pem(issuerPublicKey),keys=new Map([['demo-1',issuer]]);
  for(const departure of configured.sort((a,b)=>(a.departAt??Infinity)-(b.departAt??Infinity)||a.id.localeCompare(b.id))){
    if(++evaluations>maxEvaluations)break;
    const projection=snapshot.departures.find(x=>x.departureId===departure.id),graphRow=snapshot.graph.alternatives.find(x=>x.groupId===group.id&&x.departureId===departure.id);
    const base={departureId:departure.id,connectionStatus:graphRow?.connectionStatus??'UNKNOWN',downstream:downstreamConnections(snapshot.graph,departure.id),departAt:departure.departAt,confirmedAvailable:projection.capacity.centralRecoveryAvailable,committed:projection.capacity.recoveryCommitted,uncertainExcluded:projection.capacity.uncertainGateConsumption,snapshotDigest:snapshot.snapshotDigest,sourceRevisions:snapshot.sourceRevisions,declared:true};
    let row;
    if(!graphRow||graphRow.connectionStatus==='MISSED'||graphRow.reasonCodes.includes('DECLARED_TIME_WINDOW')||graphRow.reasonCodes.includes('DECLARED_ASSISTANCE_UNAVAILABLE'))row={...base,status:'INFEASIBLE',reasonCodes:graphRow?.reasonCodes??['CONNECTION_UNSUPPORTED']};
    else if(projection.capacity.centralRecoveryAvailable<people.length||!projection.capacity.centralRecoveryEligible)row={...base,status:'INFEASIBLE',reasonCodes:['CONFIRMED_RECOVERY_CAPACITY_UNAVAILABLE']};
    else if(snapshot.entitlements.some(x=>x.status==='CONSUMED'))row={...base,status:'DEFERRED',reasonCodes:['ORIGINAL_ENTITLEMENT_CONSUMED']};
    else{
      const candidate=candidateFor(snapshot,scenario,entitlements,group,departure,evaluatedAt);
      try{
        const context=await composeTrustedV3Evidence({repository,departureId:departure.id,entitlements,trustedIssuerKeys:keys,evaluatedAt});
        const allInactive=snapshot.entitlements.every(x=>x.status==='PROVABLY_INACTIVE');
        if(allInactive&&snapshot.status==='CURRENT'&&graphRow.connectionStatus==='GUARANTEED'){
          const certificate=buildRecoveryCertificate({trustedEvidence:context,candidate});
          const verification=verifyRecoveryCertificate({certificate,trustedEvidence:context,evaluatedAt});
          row=verification.status==='VERIFIED_FEASIBLE'?{...base,status:'VERIFIED_ADVISORY',reasonCodes:[],certificateDigest:certificate.certificateDigest,verificationStatus:verification.status}:{...base,status:'DEFERRED',reasonCodes:[verification.status,verification.reasonCode??'INDEPENDENT_VERIFICATION_FAILED'],verificationStatus:verification.status};
        }else{
          const items=declaredItems(context,acquisition);
          if(items.length>RECOVERY_OPTIONS_LIMITS.evidenceItems)row={...base,status:'UNSUPPORTED',reasonCodes:['EVIDENCE_ITEM_LIMIT']};
          else{
            const extraction=extractEvidenceObligations({trustedEvidence:context,candidate,assumptions:{deadlineAt:acquisition.deadlineAt,items}});
            const remaining=maxEvaluations-evaluations;
            const search=remaining>0?searchEvidenceBundles({extraction,maxBundleSize:RECOVERY_OPTIONS_LIMITS.bundleSize,maxEvaluations:Math.min(remaining,4096)}):{status:'BUDGET_EXHAUSTED',reasonCode:'SEARCH_BUDGET_EXHAUSTED',evaluations:0};
            evaluations+=search.evaluations;
            const timing=graphRow.connectionStatus;
            row=extraction.status==='COMPLETE'&&extraction.obligations.length>0&&search.status==='COMPLETE'?{...base,status:'CONDITIONAL',reasonCodes:timing==='POSSIBLE_ONLY'?['DECLARED_CONNECTION_POSSIBLE_ONLY']:['SIGNED_ORIGINAL_EVIDENCE_PENDING'],obligations:extraction.obligations,bundle:search.bundles[0],acquisitionAssumptions:'OPERATOR_DECLARED_UNMEASURED',conditionalClaim:'Only valid no-admission signed outcomes for every required scope could permit later independent verification; current ownership and revisions must remain valid.'}: { ...base,status:search.status==='BUDGET_EXHAUSTED'?'SEARCH_INCOMPLETE':'DEFERRED',reasonCodes:[extraction.reasonCode??search.reasonCode??'EVIDENCE_UNRESOLVED'],obligations:extraction.obligations??[],searchStatus:search.status};
          }
        }
      }catch(error){row={...base,status:'DEFERRED',reasonCodes:[error.code??'TRUSTED_VERIFICATION_UNAVAILABLE']};}
    }
    options.push(row);
  }
  const fence=await repository.validateRecoveryCaseSnapshot(snapshot.caseSnapshot);
  if(!['CURRENT','INCOMPLETE'].includes(fence.status))return fail(fence.status,fence.reasonCode??'JOURNEY_SNAPSHOT_STALE');
  if(fence.status==='INCOMPLETE')for(let i=0;i<options.length;i++)if(options[i].status==='VERIFIED_ADVISORY')options[i]={...options[i],status:'DEFERRED',reasonCodes:['PENDING_OFFLINE_EVIDENCE_POSSIBLE']};
  const ranked=rankRecoveryOptions(options);
  const incomplete=options.length<configured.length||options.some(x=>x.status==='SEARCH_INCOMPLETE');
  return freeze({schemaVersion:1,status:incomplete?'SEARCH_INCOMPLETE':fence.status==='INCOMPLETE'?'INCOMPLETE':'COMPLETE',reasonCode:incomplete?'SEARCH_BUDGET_EXHAUSTED':fence.status==='INCOMPLETE'?'PENDING_OFFLINE_EVIDENCE_POSSIBLE':null,consistency:snapshot.consistency,configRevision:snapshot.configRevision,snapshotDigest:snapshot.snapshotDigest,caseSnapshot:snapshot.caseSnapshot,sourceRevisions:snapshot.sourceRevisions,groupSource:'DECLARED',timetableSource:'SYNTHETIC_SCENARIO',candidates:options,ranked,evaluations,limits:RECOVERY_OPTIONS_LIMITS,ranking:'VERIFIED_THEN_CONDITIONAL_THEN_GUARANTEED_CONNECTION_THEN_EARLIEST_DEPARTURE_THEN_DECLARED_COST_THEN_ID; alternatives are mutually exclusive and do not reserve shared rights'});
}
