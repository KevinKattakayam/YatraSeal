// Read-only temporal graph for explicitly synthetic disruption scenarios.
// This module never creates capacity ownership or an operational entitlement.
export const JOURNEY_GRAPH_LIMITS = Object.freeze({ departures:32, connections:64, groups:20, membersPerGroup:20 });

const fail = reasonCode => Object.freeze({ status:'UNSUPPORTED', reasonCode });
const integer = value => Number.isSafeInteger(value) && value >= 0;
const id = value => typeof value === 'string' && /^[A-Z][A-Z0-9_-]{0,63}$/.test(value);
const freeze = value => {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
};

/** Analyze fixed synthetic departure times and uncertain arrivals without
 * summing alternative capacities or asserting operational availability. */
export function analyzeJourneyGraph(input) {
  if (input?.source !== 'SYNTHETIC_SCENARIO' || !Array.isArray(input.departures) || !Array.isArray(input.connections) || !Array.isArray(input.groups)) return fail('SYNTHETIC_GRAPH_REQUIRED');
  if (input.departures.length < 1 || input.departures.length > JOURNEY_GRAPH_LIMITS.departures || input.connections.length > JOURNEY_GRAPH_LIMITS.connections || input.groups.length > JOURNEY_GRAPH_LIMITS.groups) return fail('GRAPH_LIMIT_EXCEEDED');
  const nodes = new Map();
  for (const row of input.departures) {
    const timeKnown = row?.arrivalMin !== null && row?.arrivalMax !== null;
    const capacityKnown = row?.confirmedCapacity !== null && row?.uncertainCapacity !== null;
    if (!id(row?.id) || nodes.has(row.id) || !id(row.origin) || !id(row.destination) || !(row.departAt === null || integer(row.departAt)) || !(timeKnown && integer(row.arrivalMin) && integer(row.arrivalMax) || row.arrivalMin === null && row.arrivalMax === null) || timeKnown && (row.arrivalMax < row.arrivalMin || row.departAt !== null && row.arrivalMin < row.departAt) || !['CONFIRMED','DELAYED','CANCELLED','UNCERTAIN'].includes(row.status) || !(capacityKnown && integer(row.confirmedCapacity) && integer(row.uncertainCapacity) || row.confirmedCapacity === null && row.uncertainCapacity === null) || !Array.isArray(row.assistance) || row.assistance.some(x=>!id(x))) return fail('DEPARTURE_INVALID');
    nodes.set(row.id,row);
  }
  const edges = [], seen = new Set(), incoming = new Map([...nodes.keys()].map(key=>[key,0]));
  for (const row of input.connections) {
    if (!nodes.has(row?.from) || !nodes.has(row?.to) || row.from === row.to || !integer(row.minTransfer) || seen.has(`${row.from}\u0000${row.to}`) || nodes.get(row.from).destination !== nodes.get(row.to).origin || nodes.get(row.from).arrivalMax !== null && !integer(nodes.get(row.from).arrivalMax + row.minTransfer)) return fail('CONNECTION_INVALID');
    seen.add(`${row.from}\u0000${row.to}`); incoming.set(row.to,incoming.get(row.to)+1); edges.push(row);
  }
  const outgoing = new Map([...nodes.keys()].map(key=>[key,[]]));
  for (const edge of edges) outgoing.get(edge.from).push(edge);
  const ready = [...nodes.keys()].filter(key=>incoming.get(key)===0).sort(), order=[];
  while (ready.length) {
    const key=ready.shift();order.push(key);
    for (const edge of outgoing.get(key)) { incoming.set(edge.to,incoming.get(edge.to)-1);if(incoming.get(edge.to)===0){ready.push(edge.to);ready.sort();} }
  }
  if(order.length!==nodes.size) return fail('GRAPH_CYCLE');
  const groups=[];
  for(const row of input.groups){
    if(!id(row?.id)||!Array.isArray(row.passengerIds)||!row.passengerIds.length||row.passengerIds.length>JOURNEY_GRAPH_LIMITS.membersPerGroup||new Set(row.passengerIds).size!==row.passengerIds.length||row.passengerIds.some(x=>!id(x))||!['KEEP_TOGETHER','SPLIT_ALLOWED'].includes(row.policy)||!Array.isArray(row.requiredAssistance)||row.requiredAssistance.some(x=>!id(x))||!integer(row.readyAt)||!integer(row.deadline))return fail('GROUP_INVALID');
    groups.push(row);
  }
  if(new Set(groups.map(x=>x.id)).size!==groups.length||new Set(groups.flatMap(x=>x.passengerIds)).size!==groups.flatMap(x=>x.passengerIds).length)return fail('DUPLICATE_GROUP_OR_PASSENGER');
  const connections=edges.map(edge=>{
    const from=nodes.get(edge.from),to=nodes.get(edge.to);
    const earliest=from.arrivalMin === null ? null : from.arrivalMin+edge.minTransfer,latest=from.arrivalMax === null ? null : from.arrivalMax+edge.minTransfer;
    const status=from.status==='CANCELLED'||to.status==='CANCELLED'?'MISSED':earliest === null || to.departAt === null?'UNKNOWN':earliest>to.departAt?'MISSED':latest<=to.departAt?'GUARANTEED':'POSSIBLE_ONLY';
    const reasonCode=from.status==='CANCELLED'||to.status==='CANCELLED'?'DEPARTURE_CANCELLED':status==='UNKNOWN'?'TIMETABLE_INCOMPLETE':status==='POSSIBLE_ONLY'?'ARRIVAL_UNCERTAINTY':null;
    return { from:edge.from,to:edge.to,minTransfer:edge.minTransfer,earliestReadyAt:earliest,latestReadyAt:latest,status,reasonCode };
  }).sort((a,b)=>a.from.localeCompare(b.from)||a.to.localeCompare(b.to));
  const alternatives=groups.flatMap(group=>[...nodes.values()].map(departure=>{
    const reasons=[];
    if(departure.status==='CANCELLED')reasons.push('DEPARTURE_CANCELLED');
    if(departure.departAt === null)reasons.push('TIMETABLE_INCOMPLETE');
    else if(departure.departAt<group.readyAt||departure.departAt>group.deadline)reasons.push('DECLARED_TIME_WINDOW');
    if(departure.confirmedCapacity === null)reasons.push('CAPACITY_SOURCE_UNSUPPORTED');
    else if(departure.confirmedCapacity<group.passengerIds.length)reasons.push('CONFIRMED_CAPACITY_INSUFFICIENT');
    if(group.requiredAssistance.some(x=>!departure.assistance.includes(x)))reasons.push('DECLARED_ASSISTANCE_UNAVAILABLE');
    return { groupId:group.id,departureId:departure.id,confirmedCapacity:departure.confirmedCapacity,uncertainCapacityExcluded:departure.uncertainCapacity,groupSize:group.passengerIds.length,status:reasons.some(x=>['TIMETABLE_INCOMPLETE','CAPACITY_SOURCE_UNSUPPORTED'].includes(x))?'UNKNOWN':reasons.length?'DEFERRED':'SYNTHETIC_CANDIDATE',reasonCodes:reasons };
  })).sort((a,b)=>a.groupId.localeCompare(b.groupId)||a.departureId.localeCompare(b.departureId));
  return freeze({ status:'COMPLETE',source:'SYNTHETIC_SCENARIO',assumptions:['TIMES_AND_ASSISTANCE_DECLARED','CAPACITY_NOT_OPERATIONALLY_VERIFIED','ALTERNATIVES_NOT_ADDITIVE'],topologicalOrder:order,connections,alternatives });
}
