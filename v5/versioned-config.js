import { createHash } from 'node:crypto';
import { canonical } from '../shared.js';
import { validateConfig } from '../config.js';
import { analyzeJourneyGraph } from './journey-graph.js';

export const DURABLE_CONFIG_SCHEMA='YATRASEAL_V5_DURABLE_DEPARTURES';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const freeze=value=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};
export function validateVersionedDepartureConfig(input){
  if(input?.schema!==DURABLE_CONFIG_SCHEMA||input.version!==1||!integer(input.revision)||input.revision<1||!Array.isArray(input.departures)||!Array.isArray(input.connections)||input.departures.length<3||input.departures.length>32)fail('VERSIONED_CONFIGURATION_INVALID');
  const copy=structuredClone(input);validateConfig(copy);
  const recovery=copy.departures.filter(x=>(x.recoveryPool??0)>0);
  if(recovery.length<2)fail('TWO_RECOVERY_POOLS_REQUIRED');
  for(const d of copy.departures){
    const owned=d.gates.reduce((n,g)=>n+g.allocation,0),pool=d.recoveryPool??0;
    if(!integer(d.unallocatedCentral)||owned+pool+d.unallocatedCentral!==d.capacity||!Array.isArray(d.assistance)||d.assistance.some(x=>typeof x!=='string'||!/^[-A-Z0-9_]{1,64}$/.test(x))||typeof d.origin!=='string'||typeof d.destination!=='string'||!d.timetable||!integer(d.timetable.departAt)||!integer(d.timetable.arrivalMin)||!integer(d.timetable.arrivalMax)||d.timetable.arrivalMin<d.timetable.departAt||d.timetable.arrivalMax<d.timetable.arrivalMin||d.timetable.source!=='DECLARED_SYNTHETIC')fail('DEPARTURE_OWNERSHIP_OR_TIMETABLE_INVALID');
  }
  const graph=analyzeJourneyGraph({source:'SYNTHETIC_SCENARIO',departures:copy.departures.map(d=>({id:d.id,origin:d.origin,destination:d.destination,departAt:d.timetable.departAt,arrivalMin:d.timetable.arrivalMin,arrivalMax:d.timetable.arrivalMax,status:'CONFIRMED',assistance:d.assistance,confirmedCapacity:d.recoveryPool??0,uncertainCapacity:0})),connections:copy.connections,groups:[]});
  if(graph.status!=='COMPLETE')fail(`CONFIGURATION_GRAPH_${graph.reasonCode}`);
  return freeze(copy);
}
export function versionedConfigDigest(config){return createHash('sha256').update(canonical(validateVersionedDepartureConfig(config))).digest('hex');}
