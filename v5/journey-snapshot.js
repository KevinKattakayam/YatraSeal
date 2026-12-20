import { createHash } from 'node:crypto';
import { canonical } from '../shared.js';
import { LocalRepository } from '../local-repository.js';
import { capacityUncertainty } from '../recovery.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { resolveEntitlement } from '../entitlement-resolution.js';
import { analyzeJourneyGraph, JOURNEY_GRAPH_LIMITS } from './journey-graph.js';

export const JOURNEY_SNAPSHOT_VERSION = 1;
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const freeze = value => { if (value && typeof value === 'object') { for (const x of Object.values(value)) freeze(x); Object.freeze(value); } return value; };
const defer = (status, reasonCode) => freeze({ status, reasonCode });

function projectDeparture(state, config, declared) {
  const configured = config.departures.find(x => x.id === declared.id);
  if (!configured) return { departureId:declared.id, status:'UNKNOWN', reasonCode:'NO_V3_OWNERSHIP_CONFIGURATION', capacity:null, gateEvidence:[], commitments:[] };
  const records = {
    events:Object.values(state.events).map(x=>x.event), transfers:Object.values(state.transfers), checkpoints:Object.values(state.checkpoints),
    devices:Object.values(state.devices), recoveryCases:Object.values(state.recoveryCases), replacementGrants:Object.values(state.replacementGrants)
  };
  const bounds = capacityUncertainty({ config, departureId:declared.id, ...records });
  const pool = recoveryPoolAvailability(state,config,declared.id);
  if (!bounds.conserved || !pool.conserved || pool.capacity + configured.gates.reduce((n,g)=>n+g.allocation,0) > configured.capacity) return { departureId:declared.id, status:'CONTRADICTORY', reasonCode:'V3_CAPACITY_CONSERVATION_FAILED' };
  const devices=Object.values(state.devices).filter(x=>x.departureId===declared.id);
  const gateEvidence=bounds.gates.map(gate=>{
    const scoped=devices.filter(x=>x.gateId===gate.gateId);
    return { gateId:gate.gateId,assigned:gate.assigned,confirmedAdmissions:gate.confirmedPhysical,possibleAdmissionsUpper:gate.maximumPhysical,
      finalCheckpoint:gate.finalCheckpoint,offlineAdmissionPossible:!gate.finalCheckpoint && gate.maximumPhysical>gate.confirmedPhysical,
      devices:scoped.map(x=>({deviceId:x.deviceId,keyId:x.keyId,epoch:x.enrollmentRevision,status:x.status,acceptedSequence:x.sequence,acceptedHistoryHead:x.digest,closureAccepted:x.gateClosed===true,checkpointEventId:x.lastCheckpoint?.eventId??null})).sort((a,b)=>a.deviceId.localeCompare(b.deviceId)) };
  });
  const commitments=Object.values(state.passengerRecoveryAuthorizations).filter(x=>x.recoveryDepartureId===declared.id && x.status==='AUTHORIZED_CAPACITY_COMMITTED').map(x=>({authorizationId:x.authorizationId,seats:x.capacity?.seats??null,commitRevision:x.commitRevision,passStatus:x.passStatus,handedOff:Object.values(state.recoveryHandoffs).filter(h=>h.authorizationId===x.authorizationId).length})).sort((a,b)=>a.authorizationId.localeCompare(b.authorizationId));
  return { departureId:declared.id,status:'SUPPORTED_V3_LOCAL',capacity:{physicalTotal:configured.capacity,gateOwned:configured.gates.reduce((n,g)=>n+g.allocation,0),recoveryPoolConfigured:pool.capacity,recoveryCommitted:pool.committed,centralRecoveryAvailable:pool.eligible?pool.available:0,centralRecoveryEligible:pool.eligible,centralRecoveryReasonCodes:pool.reasonCodes,confirmedPhysicalAdmissions:bounds.confirmedPhysical,possiblePhysicalAdmissionsUpper:bounds.maximumPhysical,uncertainGateConsumption:bounds.uncertain,inTransfer:bounds.inTransfer,closedUnusedNotReleased:bounds.closedUnusedNotReleased,unallocatedCentral:bounds.unallocated,conserved:bounds.conserved&&pool.conserved},gateEvidence,commitments };
}

/** Read-only V3 projection bounded by one LocalRepository process queue.
 * Timetable, group identity, deadlines, and assistance are declared scenario
 * inputs; only V3 state and signed entitlement decisions are authoritative. */
export async function analyzeLocalJourney({ repository, scenario, entitlements = [], issuerPublicKey, evaluatedAt = Date.now() }) {
  if (!(repository instanceof LocalRepository) || scenario?.source !== 'SYNTHETIC_SCENARIO' || !Array.isArray(scenario.departures) || !Array.isArray(scenario.groups) || !Array.isArray(entitlements) || entitlements.length>20 || !Number.isSafeInteger(evaluatedAt) || !issuerPublicKey) return defer('UNSUPPORTED','JOURNEY_TRUST_BOUNDARY_UNAVAILABLE');
  if (!Array.isArray(scenario.connections) || scenario.departures.length>JOURNEY_GRAPH_LIMITS.departures || scenario.connections.length>JOURNEY_GRAPH_LIMITS.connections || scenario.groups.length>JOURNEY_GRAPH_LIMITS.groups) return defer('UNSUPPORTED','GRAPH_LIMIT_EXCEEDED');
  if (Object.keys(scenario).some(x=>!['source','departures','connections','groups','originalDepartureId'].includes(x)) || !scenario.originalDepartureId || !repository.capacityConfig.departures.some(x=>x.id===scenario.originalDepartureId)) return defer('UNSUPPORTED','JOURNEY_SCENARIO_UNSUPPORTED');
  const first=await repository.getRecoveryCaseSnapshot({ departureId:scenario.originalDepartureId, recoveryDepartureId:'DEMO-RECOVERY-001', entitlements });
  if (!['CURRENT','INCOMPLETE'].includes(first.status)) return defer(first.status,first.reasonCode??'CASE_SNAPSHOT_UNAVAILABLE');
  const state=await repository.readConsistentJourneyState();
  if(repository.snapshotConsistency==='SQLITE_SINGLE_ROW_TRANSACTION'){
    const configured=repository.capacityConfig;
    if(configured.departures.some(d=>!scenario.departures.some(x=>x.id===d.id))||digest(scenario.connections)!==digest(configured.connections))return defer('UNSUPPORTED','VERSIONED_JOURNEY_CONFIGURATION_MISMATCH');
    for(const row of scenario.departures){const d=configured.departures.find(x=>x.id===row.id);if(!d||row.origin!==d.origin||row.destination!==d.destination||row.departAt!==d.timetable.departAt||row.arrivalMin!==d.timetable.arrivalMin||row.arrivalMax!==d.timetable.arrivalMax||digest(row.assistance)!==digest(d.assistance))return defer('UNSUPPORTED','VERSIONED_JOURNEY_CONFIGURATION_MISMATCH');}
  }
  if (Object.values(state.devices).length>128 || Object.values(state.signedRecords).length>5000 || Object.values(state.passengerRecoveryAuthorizations).length>10000) return defer('UNSUPPORTED','JOURNEY_EVIDENCE_LIMIT');
  let projections;
  try { projections=scenario.departures.map(row=>projectDeparture(state,repository.capacityConfig,row)); }
  catch { return defer('CONTRADICTORY','V3_CAPACITY_PROJECTION_FAILED'); }
  if(projections.some(x=>x.status==='CONTRADICTORY'))return defer('CONTRADICTORY','V3_CAPACITY_CONSERVATION_FAILED');
  const operational=new Map(projections.map(x=>[x.departureId,x]));
  const graphInput={ source:'SYNTHETIC_SCENARIO', connections:scenario.connections, groups:scenario.groups,
    departures:scenario.departures.map(row=>{
      const p=operational.get(row.id),available=p?.status==='SUPPORTED_V3_LOCAL'?p.capacity.centralRecoveryAvailable:null;
      return { id:row.id,origin:row.origin,destination:row.destination,departAt:row.departAt,arrivalMin:row.arrivalMin,arrivalMax:row.arrivalMax,status:row.status,assistance:row.assistance,confirmedCapacity:available,uncertainCapacity:p?.status==='SUPPORTED_V3_LOCAL'?p.capacity.uncertainGateConsumption:null };
    }) };
  const graph=analyzeJourneyGraph(graphInput);
  if(graph.status!=='COMPLETE')return defer('UNSUPPORTED',graph.reasonCode);
  const trustedIssuerPem=issuerPublicKey?.type==='public'?issuerPublicKey.export({type:'spki',format:'pem'}):issuerPublicKey;
  const entitlementRows=entitlements.map(item=>{
    const binding=item?.envelope?.payload?.recoveryPassengerId===item?.passengerId;
    const result=binding?resolveEntitlement(item.envelope,trustedIssuerPem,state,{config:repository.capacityConfig,now:evaluatedAt}):null;
    return {passengerId:item?.passengerId??null,originalPassId:item?.envelope?.payload?.passId??null,status:result?.status??'UNVERIFIABLE',reasonCodes:result?.reasonCodes??['SIGNED_PASSENGER_BINDING_MISMATCH'],evidenceReferences:result?.evidenceReferences??[]};
  });
  const entitlementById=new Map(entitlementRows.map(x=>[x.passengerId,x]));
  const reach=new Map([[scenario.originalDepartureId,'GUARANTEED']]);
  const rank={MISSED:0,UNKNOWN:1,POSSIBLE_ONLY:2,GUARANTEED:3};
  for(const from of graph.topologicalOrder){
    for(const edge of graph.connections.filter(x=>x.from===from)){
      const incoming=reach.get(from);
      if(!incoming)continue;
      const path=incoming==='MISSED'||edge.status==='MISSED'?'MISSED':incoming==='UNKNOWN'||edge.status==='UNKNOWN'?'UNKNOWN':incoming==='POSSIBLE_ONLY'||edge.status==='POSSIBLE_ONLY'?'POSSIBLE_ONLY':'GUARANTEED';
      if((rank[path]??-1)>(rank[reach.get(edge.to)]??-1))reach.set(edge.to,path);
    }
  }
  const initialAlternatives=graph.alternatives.map(row=>{
    const group=scenario.groups.find(x=>x.id===row.groupId),statuses=group.passengerIds.map(id=>entitlementById.get(id)?.status??'UNKNOWN');
    const reasons=[...row.reasonCodes];
    if(statuses.includes('CONSUMED'))reasons.push('ORIGINAL_ENTITLEMENT_CONSUMED');
    else if(statuses.some(x=>x!=='PROVABLY_INACTIVE'))reasons.push('ORIGINAL_ENTITLEMENT_EVIDENCE_INCOMPLETE');
    const connection=reach.get(row.departureId)??'UNKNOWN';
    if(connection==='MISSED')reasons.push('DECLARED_CONNECTION_MISSED');
    else if(connection==='POSSIBLE_ONLY')reasons.push('DECLARED_CONNECTION_POSSIBLE_ONLY');
    else if(connection==='UNKNOWN')reasons.push('DECLARED_CONNECTION_UNKNOWN');
    const status=reasons.includes('ORIGINAL_ENTITLEMENT_CONSUMED')||row.status==='DEFERRED'||connection==='MISSED'?'BLOCKED':reasons.includes('CAPACITY_SOURCE_UNSUPPORTED')||row.status==='UNKNOWN'||connection==='UNKNOWN'?'UNKNOWN':reasons.length?'CONDITIONAL':'ADVISORY_CANDIDATE';
    return {...row,status,connectionStatus:connection,reasonCodes:reasons};
  });
  const alternatives=initialAlternatives.map(row=>{
    const competing=initialAlternatives.filter(x=>x.departureId===row.departureId && ['ADVISORY_CANDIDATE','CONDITIONAL'].includes(x.status));
    const combined=competing.reduce((n,x)=>n+x.groupSize,0);
    return combined>row.confirmedCapacity && ['ADVISORY_CANDIDATE','CONDITIONAL'].includes(row.status)
      ? {...row,status:'CONDITIONAL',reasonCodes:[...row.reasonCodes,'SHARED_DEPARTURE_RIGHTS_NOT_RESERVED'],capacityShared:true}
      : {...row,capacityShared:competing.length>1};
  });
  const fence=await repository.validateRecoveryCaseSnapshot(first);
  if(!['CURRENT','INCOMPLETE'].includes(fence.status))return defer(fence.status,fence.reasonCode??'JOURNEY_SNAPSHOT_STALE');
  const snapshot={schemaVersion:JOURNEY_SNAPSHOT_VERSION,consistency:first.consistency,caseSnapshot:first,sourceRevisions:first.sourceRevisions,configDigest:first.configDigest,configRevision:first.configRevision,scenarioDigest:digest(scenario),evaluatedAt,scenarioSource:'DECLARED_SYNTHETIC_TIMETABLE_AND_GROUP',departures:projections,groups:scenario.groups.map(x=>({id:x.id,policy:x.policy,passengerIds:[...x.passengerIds],requiredAssistance:[...x.requiredAssistance],readyAt:x.readyAt,deadline:x.deadline,source:'DECLARED'})),entitlements:entitlementRows,graph:{...graph,alternatives},status:fence.status};
  return freeze({status:fence.status,snapshot:{...snapshot,snapshotDigest:digest(snapshot)}});
}
