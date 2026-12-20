import { admissionDecision } from '../accounting.js';
import { localSurrender, localActivate } from '../capacity-transfer.js';
import { requestTransfer, commitSurrender, completeTransfer } from '../transfer-ledger.js';
import { optimize } from '../optimization.js';

export const SIMULATOR_VERSION = '1.0.0';
export const TRACE_VERSION = 1;
const MAX_EVENTS = 5000;
const MAX_PROCESSED_EVENTS = 25_000;
// Stable synthetic identifiers. This is not a cryptographic integrity digest.
export function stableTraceId(value) { const bytes=JSON.stringify(value);let out='';for(let seed=0;seed<4;seed++){let h=(2166136261^Math.imul(seed+1,0x9e3779b9))>>>0;for(let i=0;i<bytes.length;i++)h=Math.imul(h^bytes.charCodeAt(i),16777619)>>>0;out+=h.toString(16).padStart(8,'0');}return out; }
const hash = stableTraceId;
const clone = value => structuredClone(value);

export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => { state = (state + 0x6D2B79F5) >>> 0; let t = state; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

const order = (a, b) => a.atMs - b.atMs || (a.phase ?? 0) - (b.phase ?? 0) || a.sequence - b.sequence || a.id.localeCompare(b.id);
export function validateTrace(trace) {
  if (!trace || trace.schemaVersion !== TRACE_VERSION || !Number.isSafeInteger(trace.seed) || trace.seed < 0 || !Array.isArray(trace.events) || trace.events.length > MAX_EVENTS) throw Error('INVALID_TRACE');
  const ids = new Set();
  for (const [i, e] of trace.events.entries()) {
    if (!e || typeof e.id !== 'string' || !/^e[0-9]+$|^x-[0-9]+-[0-9]+$/.test(e.id) || ids.has(e.id) || !Number.isSafeInteger(e.atMs) || e.atMs < 0 || e.atMs > 86_400_000 || !Number.isSafeInteger(e.sequence) || e.sequence < 0 || !['ARRIVAL','SURGE','CONNECTIVITY','COMMON_OUTAGE','DEVICE_FAILURE','DEVICE_RECOVERY','REPLACEMENT_AVAILABLE','SLOWDOWN','DEADLINE'].includes(e.type)) throw Error(`INVALID_TRACE_EVENT_${i}`);
    if (['ARRIVAL','SURGE','SLOWDOWN'].includes(e.type) && (!['A','B'].includes(e.gateId) || !Number.isSafeInteger(e.count ?? 1) || (e.count ?? 1) < 1 || (e.count ?? 1) > 1000)) throw Error(`INVALID_TRACE_EVENT_${i}`);
    ids.add(e.id);
  }
  return trace;
}

export function generateTrace({ seed = 41, preset = 'normal', capacity = 20, durationMs = 60_000, arrivalCount = 24 } = {}) {
  if (!Number.isSafeInteger(seed) || seed < 0 || !Number.isSafeInteger(capacity) || capacity < 1 || capacity > 200 || !Number.isSafeInteger(arrivalCount) || arrivalCount < 0 || arrivalCount > 1000) throw Error('INVALID_TRACE_OPTIONS');
  const rng = seededRandom(seed), events = []; let sequence = 0;
  const add = (atMs,type,extra={}) => events.push({ id:`x-${seed}-${String(sequence).padStart(5,'0')}`, sequence:sequence++, atMs, type, ...extra });
  let countA = Math.ceil(arrivalCount * .55), countB = arrivalCount - countA;
  if (preset === 'asymmetric') { countA = Math.ceil(arrivalCount * .8); countB = arrivalCount - countA; }
  if (preset === 'surge') { countA = Math.ceil(arrivalCount * .7); countB = arrivalCount-countA; }
  for (const [gateId,count] of [['A',countA],['B',countB]]) for (let i=0;i<count;i++) {
    let at = Math.floor(rng() * durationMs);
    if (preset === 'surge' && i >= Math.floor(count*.65)) at = Math.floor(durationMs*.45 + rng()*durationMs*.1);
    add(at,'ARRIVAL',{gateId,count:1});
  }
  if (['temporary-partition','prolonged-partition','common-outage','surge','combined'].includes(preset)) {
    const start = Math.floor(durationMs*.3), end = preset==='temporary-partition' ? Math.floor(durationMs*.55) : Math.floor(durationMs*.9);
    if (preset==='common-outage'||preset==='combined') { add(start,'COMMON_OUTAGE',{online:false}); add(end,'COMMON_OUTAGE',{online:true}); }
    else { add(start,'CONNECTIVITY',{gateId:preset==='prolonged-partition'?'A':'B',online:false}); add(end,'CONNECTIVITY',{gateId:preset==='prolonged-partition'?'A':'B',online:true}); }
  }
  if (['device-failure','no-reserve-failure','replacement-recovery','combined'].includes(preset)) {
    const at = Math.floor(durationMs*.35); add(at,'DEVICE_FAILURE',{gateId:'A'});
    if (preset==='replacement-recovery'||preset==='combined') add(Math.floor(durationMs*.6),'REPLACEMENT_AVAILABLE',{gateId:'A'});
    if (preset==='combined') add(Math.floor(durationMs*.75),'DEVICE_RECOVERY',{gateId:'A'});
  }
  if (preset === 'slowdown') add(Math.floor(durationMs*.35),'SLOWDOWN',{gateId:'B',count:2});
  add(durationMs,'DEADLINE');
  events.sort(order);
  return validateTrace({ schemaVersion:TRACE_VERSION, seed, preset, durationMs, id:`trace-${hash(events).slice(0,16)}`, events });
}

function allocations(strategy, options) {
  const capacity=options.capacity, demand=options.expectedDemand ?? [12,8], reserve=options.reserve ?? 0;
  if (options.initialAllocation && ['fixed','dynamic-escrow','recovery-aware'].includes(strategy)) return {allocation:options.initialAllocation.slice(),reserve};
  if (strategy === 'risk-aware' || strategy === 'combined' || strategy === 'recovery-aware') {
    const minReserve = strategy === 'recovery-aware' || strategy === 'combined' ? Math.max(1,reserve) : reserve;
    try {
      const plan={capacity,gates:[{id:'A',meanDemand:demand[0],demandSigma:options.demandSigma??2,failureProbability:options.failureProbability??.15,minAllocation:0,maxAllocation:capacity,minServiceShare:0,processingRate:1,connectivityAvailability:1},{id:'B',meanDemand:demand[1],demandSigma:options.demandSigma??2,failureProbability:options.failureProbability??.1,minAllocation:0,maxAllocation:capacity,minServiceShare:0,processingRate:1,connectivityAvailability:1}],minReserve,maxReserve:Math.max(minReserve,options.maxReserve??capacity),commonCauseProbability:options.commonCauseProbability??.1,reserveRecoveryProbability:1,riskAlpha:.9,riskAversion:strategy==='risk-aware'?1:0.5,weights:{unserved:10,stranded:1,reserve:1,delay:0.02,fairness:1,recovery:1},deadlineMinutes:60,optimizationScenarios:12,evaluationScenarios:12,maxCandidates:20_000,seed:(options.seed??41)+1,evaluationSeed:(options.seed??41)+2};
      const result=optimize(plan); return { allocation:result.allocation, reserve:result.reserve, plan:result };
    } catch { /* fall through to deterministic feasible policy */ }
  }
  if (strategy === 'demand-proportional') { const total=demand[0]+demand[1]||1, alloc=capacity-reserve; const a=Math.round(alloc*demand[0]/total); return {allocation:[a,alloc-a],reserve}; }
  if (strategy === 'recovery-aware') { const spendable=capacity-reserve,a=Math.ceil(spendable*.6);return {allocation:[a,spendable-a],reserve}; }
  return {allocation:options.initialAllocation?.slice() ?? [Math.ceil((capacity-reserve)*.6),Math.floor((capacity-reserve)*.4)],reserve};
}

export const STRATEGIES = Object.freeze([
  {id:'fixed',name:'Fixed initial allocation'},
  {id:'demand-proportional',name:'Demand-proportional'},
  {id:'dynamic-escrow',name:'Dynamic escrow redistribution'},
  {id:'risk-aware',name:'Risk-aware allocation with reserve'},
  {id:'recovery-aware',name:'Recovery-aware reserve-funded replacement'},
  {id:'combined',name:'Combined risk-aware, escrow and recovery'}
]);

function uuidFrom(value) { const h=hash(value).slice(0,32); return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`; }

export function simulateStrategy(traceInput, strategyId='fixed', options={}) {
  const trace=validateTrace(clone(traceInput));
  if (!STRATEGIES.some(s=>s.id===strategyId)) throw Error('UNKNOWN_STRATEGY');
  const capacity=options.capacity??20, deadline=trace.durationMs??60_000;
  if (!Number.isSafeInteger(capacity)||capacity<1||capacity>200||!Number.isSafeInteger(deadline)||deadline<1) throw Error('SIMULATION_BUDGET_INVALID');
  const processedBudget=options.maxProcessedEvents??MAX_PROCESSED_EVENTS;
  if(!Number.isSafeInteger(processedBudget)||processedBudget<1||processedBudget>MAX_PROCESSED_EVENTS||!Number.isSafeInteger(options.serviceMs??1000)||(options.serviceMs??1000)<1||!Number.isSafeInteger(options.transferLatencyMs??1000)||(options.transferLatencyMs??1000)<1)throw Error('SIMULATION_BUDGET_INVALID');
  const initial=allocations(strategyId,{...options,capacity});
  if (initial.allocation.some(x=>!Number.isSafeInteger(x)||x<0)||initial.reserve<0||initial.allocation[0]+initial.allocation[1]+initial.reserve!==capacity) throw Error('INITIAL_CAPACITY_NOT_CONSERVED');
  const config={departures:[{id:'DEMO-SIM-001',capacity,allocationVersion:1,gates:[{id:'A',allocation:initial.allocation[0]},{id:'B',allocation:initial.allocation[1]}],gateGroups:{A:['A'],B:['B'],BOTH:['A','B']}}]};
  const gates={}; for(const id of ['A','B']) {const rate=options.processingRates?.[id]??1;if(!Number.isFinite(rate)||rate<0.1||rate>10)throw Error('INVALID_PROCESSING_RATE');gates[id]={id,assigned:initial.allocation[id==='A'?0:1],queue:[],online:true,device:'ACTIVE',rate,used:0,uncertain:0,failedAt:null,serviceEpoch:0};}
  const state={clock:0,events:[],arrivals:[],admissions:[],decisions:[],traceEvents:[],gates,reserve:initial.reserve,inTransfer:0,transfers:0,replacements:0,deadline:false,accountingComplete:true,violations:0,conservationChecks:0,serviceScheduled:{A:false,B:false},arrivalSequence:0,internalSequence:0,processed:0,terminationReason:null,grants:new Set(),pendingTransfers:new Map(),centralConfirmed:0};
  const push=(type,atMs,details={})=>{const row={id:`i-${state.events.length}`,atMs,type,...details,state:snapshot()};state.events.push(row);state.traceEvents.push(row);};
  const snapshot=()=>({clock:state.clock,queues:{A:gates.A.queue.length,B:gates.B.queue.length,R:gates.R?.queue.length??0},physicalAdmissions:state.admissions.length,centralConfirmed:state.centralConfirmed,pendingSync:state.admissions.length-state.centralConfirmed,capacity:{A:gates.A.assigned,B:gates.B.assigned,R:gates.R?.assigned??0,reserve:state.reserve,inTransfer:state.inTransfer,physicalConsumed:state.admissions.length,activeSpendable:Object.values(gates).filter(g=>g.device==='ACTIVE').reduce((n,g)=>n+g.assigned-g.used,0),unavailableUnused:Object.values(gates).filter(g=>g.device!=='ACTIVE').reduce((n,g)=>n+g.assigned-g.used,0),historicalUncertain:gates.A.uncertain+gates.B.uncertain},connectivity:{A:gates.A.online,B:gates.B.online},devices:{A:gates.A.device,B:gates.B.device}});
  const conservation=()=>{state.conservationChecks++;const c=snapshot().capacity,owners=c.physicalConsumed+c.activeSpendable+c.unavailableUnused+c.reserve+c.inTransfer;const integers=Object.values(c);if(owners!==capacity||integers.some(n=>!Number.isSafeInteger(n)||n<0)||Object.values(gates).some(g=>g.used>g.assigned)||c.historicalUncertain>c.unavailableUnused)throw Error(`CAPACITY_INVARIANT_VIOLATION ${JSON.stringify(c)}`);};
  const scheduleService=gateId=>{const g=gates[gateId];if(!state.serviceScheduled[gateId]&&g.queue.length&&g.device==='ACTIVE'&&!state.deadline){state.serviceScheduled[gateId]=true;state.events.push({id:`s-${gateId}-${state.internalSequence++}`,type:'SERVICE',atMs:state.clock+Math.max(1,Math.ceil((options.serviceMs??1000)/g.rate)),gateId,serviceEpoch:g.serviceEpoch,atInternal:true});}};
  const activateTransfer=record=>{if(record.activated)return;const t=gates[record.target];if(!t.online||t.device!=='ACTIVE'){push('TRANSFER_ACTIVATION_DEFERRED',state.clock,{transferId:record.request.transferId,reason:'TARGET_UNAVAILABLE'});return;}const {request,grant,ledger,amount}=record;const targetWorkspace={workspaceId:`sim-${t.id}`,departureId:request.departureId,gateId:t.id,allocationVersion:1,assigned:t.assigned,revision:0,capacityTransfers:{},closed:false};const activated=localActivate(targetWorkspace,state.admissions,grant,true,config);completeTransfer(ledger,request.transferId,activated.acknowledgement,state.clock);record.activated=true;t.assigned+=amount;state.inTransfer-=amount;state.transfers++;push('TRANSFER_ACTIVATED',state.clock,{transferId:request.transferId,amount});conservation();scheduleService(t.id);};
  const tryEscrow=(targetId)=>{
    if(!['dynamic-escrow','combined'].includes(strategyId))return;
    const target=gates[targetId],source=gates[targetId==='A'?'B':'A'];
    if(!target||!source||!target.online||target.device!=='ACTIVE')return;
    if(!source.online||source.device!=='ACTIVE'){if(target.queue.length>target.assigned-target.used)push('TRANSFER_BLOCKED',state.clock,{source:source.id,target:target.id,reason:'SOURCE_UNAVAILABLE'});return;}
    const targetFree=target.assigned-target.used, sourceFree=source.assigned-source.used;
    const amount=Math.min(Math.max(0,target.queue.length-targetFree),Math.max(0,sourceFree-(options.sourceSafetyMargin??1)));
    if(!amount)return;
    try{
      const departureId='DEMO-SIM-001',allocationVersion=1;
      const workspace={workspaceId:`sim-${source.id}`,departureId,gateId:source.id,allocationVersion,assigned:source.assigned,revision:0,capacityTransfers:{},closed:false};
      const request={transferId:uuidFrom(`${trace.id}:${strategyId}:${source.id}:${target.id}:${state.clock}:${state.transfers}`),departureId,sourceGateId:source.id,targetGateId:target.id,amount,allocationVersion};
      const surrendered=localSurrender(workspace,state.admissions,request,config),ledger={}; requestTransfer(ledger,request,state.clock,config);
      const payload={version:1,keyId:'demo-1',...request,sourceWorkspaceId:surrendered.receipt.sourceWorkspaceId,sourceRevision:surrendered.receipt.sourceRevision,sourceCapacityAfter:surrendered.receipt.sourceCapacityAfter};
      const grant={payload,signature:'SIMULATION_ONLY_SIGNATURE_ABSTRACTION'};
      commitSurrender(ledger,request.transferId,surrendered.receipt,grant,state.clock,config);
      source.assigned-=amount;state.inTransfer+=amount;
      push('TRANSFER_COMMITTED',state.clock,{source:source.id,target:target.id,amount,transferId:request.transferId});
      const record={source:source.id,target:target.id,amount,request,grant,ledger,activated:false};state.pendingTransfers.set(request.transferId,record);
      state.events.push({id:`t-${state.internalSequence++}`,type:'TRANSFER_ACTIVATE',atMs:state.clock+Math.max(1,options.transferLatencyMs??1000),transferId:request.transferId,atInternal:true});conservation();
    }catch(error){push('TRANSFER_BLOCKED',state.clock,{source:source.id,target:target.id,reason:error.message});}
  };
  const all=[...trace.events.map(e=>({...e,atInternal:false})),{id:'deadline-internal',type:'DEADLINE',atMs:deadline,sequence:Number.MAX_SAFE_INTEGER,phase:0,atInternal:false}];
  const byTime=(a,b)=>a.atMs-b.atMs||(a.atInternal===b.atInternal?(a.sequence??Number.MAX_SAFE_INTEGER)-(b.sequence??Number.MAX_SAFE_INTEGER):a.atInternal?1:-1)||(a.id||'').localeCompare(b.id||'');
  while(all.length||state.events.some(e=>['SERVICE','TRANSFER_ACTIVATE'].includes(e.type)&&!e.processed)){
    if(state.processed>=processedBudget){state.terminationReason='EVENT_BUDGET_EXCEEDED';break;}
    const pendingInternal=state.events.filter(e=>['SERVICE','TRANSFER_ACTIVATE'].includes(e.type)&&!e.processed).map(e=>({...e,atInternal:true}));
    const next=[...all,...pendingInternal].sort(byTime)[0]; if(!next)break;
    if(next.atInternal){const found=state.events.find(e=>e.id===next.id);if(!found||found.processed)continue;found.processed=true;}
    else all.splice(all.findIndex(e=>e.id===next.id),1);
    if(next.atMs<state.clock)throw Error('NON_MONOTONIC_SIMULATION_TIME');state.clock=next.atMs;state.processed++;
    const log=(type,details={})=>{const ev={id:`i-${state.events.length}`,atMs:state.clock,type,traceEventId:next.atInternal?null:next.id,...details,state:snapshot()};state.events.push(ev);state.traceEvents.push(ev);};
    switch(next.type){
      case 'ARRIVAL': case 'SURGE': { const n=next.count??1,owner=next.gateId==='A'&&gates.R?'R':next.gateId; for(let i=0;i<n;i++){const row={id:`p-${trace.seed}-${state.arrivalSequence++}`,gateId:next.gateId,arrivedAt:state.clock};state.arrivals.push(row);gates[owner].queue.push(row);} log('PASSENGER_ARRIVAL',{gateId:next.gateId,count:n});if(owner!=='R')tryEscrow(next.gateId);scheduleService(owner);break; }
      case 'CONNECTIVITY': gates[next.gateId].online=next.online;log(next.online?'CONNECTIVITY_RESTORED':'CONNECTIVITY_LOST',{gateId:next.gateId});if(next.online){for(const record of state.pendingTransfers.values())if(record.target===next.gateId)activateTransfer(record);state.centralConfirmed=state.admissions.filter(a=>gates[a.ownershipId]?.online).length;}break;
      case 'COMMON_OUTAGE': for(const g of Object.values(gates))g.online=next.online;log(next.online?'COMMON_OUTAGE_ENDED':'COMMON_OUTAGE_STARTED');break;
      case 'DEVICE_FAILURE': {const g=gates[next.gateId];g.device='UNAVAILABLE';g.serviceEpoch++;state.serviceScheduled[g.id]=false;g.failedAt=state.clock;g.uncertain=Math.max(0,g.assigned-g.used);state.accountingComplete=false;log('DEVICE_FAILURE',{gateId:g.id,uncertainCapacity:g.uncertain});break;}
      case 'DEVICE_RECOVERY': {const g=gates[next.gateId];g.device='ACTIVE';g.uncertain=0;log('DEVICE_RECOVERED',{gateId:g.id});scheduleService(g.id);break;}
      case 'REPLACEMENT_AVAILABLE': {const g=gates[next.gateId],grantId=`replacement-${g.id}`;const policy=['recovery-aware','combined'].includes(strategyId);if(state.grants.has(grantId)){log('REPLACEMENT_GRANT_RETRY',{gateId:g.id,grantId});break;}if(policy&&g.device==='UNAVAILABLE'&&state.reserve>0){const grant=Math.min(state.reserve,options.replacementCapacity??3);state.reserve-=grant;const replacement={id:'R',logicalGateId:g.id,assigned:grant,queue:g.queue.splice(0),online:g.online,device:'ACTIVE',rate:g.rate,used:0,uncertain:0};gates.R=replacement;state.grants.add(grantId);g.uncertain=Math.max(0,g.assigned-g.used);state.accountingComplete=false;log('REPLACEMENT_GRANT_ACTIVATED',{gateId:g.id,replacementGateId:'R',grant,grantId,source:'CENTRALLY_UNALLOCATED_RESERVE'});scheduleService('R');}else log('REPLACEMENT_UNAVAILABLE',{gateId:g.id,reason:g.device!=='UNAVAILABLE'?'ORIGINAL_DEVICE_ACTIVE':state.reserve?'POLICY_DID_NOT_AUTHORIZE':'NO_INDEPENDENT_RESERVE'});break;}
      case 'SLOWDOWN': gates[next.gateId].rate=Math.max(.1,gates[next.gateId].rate/(next.count??2));log('PROCESSING_SLOWDOWN',{gateId:next.gateId,rate:gates[next.gateId].rate});break;
      case 'DEADLINE': state.deadline=true;log('DEPARTURE_CLOSED');break;
      case 'TRANSFER_ACTIVATE': {const record=state.pendingTransfers.get(next.transferId);if(record)activateTransfer(record);break;}
      case 'SERVICE': {const g=gates[next.gateId];if(next.serviceEpoch!==g?.serviceEpoch){log('STALE_SERVICE_IGNORED',{gateId:next.gateId});break;}state.serviceScheduled[next.gateId]=false;if(g&&g.queue.length&&g.device==='ACTIVE'&&!state.deadline){const passenger=g.queue.shift(),logicalGateId=g.logicalGateId??g.id,candidate={departureId:'DEMO-SIM-001',gateId:logicalGateId,kind:'VERIFIED',passId:passenger.id};const domainEvents=state.admissions.filter(a=>a.gateId===logicalGateId);const reason=admissionDecision(domainEvents,candidate,config,g.logicalGateId?gates[logicalGateId].used+g.assigned:g.assigned);if(!reason){const admitted={...candidate,eventId:uuidFrom(passenger.id),kind:'VERIFIED',atMs:state.clock,arrivedAt:passenger.arrivedAt,synced:g.online,ownershipId:g.id};state.admissions.push(admitted);g.used++;if(g.online)state.centralConfirmed++;}else state.decisions.push({passengerId:passenger.id,gateId:logicalGateId,reason,atMs:state.clock});log(reason?'ADMISSION_REFUSED':'PHYSICAL_ADMISSION',{gateId:logicalGateId,ownershipId:g.id,passengerId:passenger.id,reason:reason??(g.online?'ACCEPTED_ONLINE':'ACCEPTED_OFFLINE'),waitMs:state.clock-passenger.arrivedAt});scheduleService(g.id);conservation();}break;}
    }
    if(!next.atInternal)log('EXOGENOUS_EVENT',{traceEventId:next.id,eventType:next.type});
    conservation(); if(state.events.length>MAX_EVENTS*4){state.terminationReason='QUEUE_BUDGET_EXCEEDED';break;}
  }
  if(!state.terminationReason)state.terminationReason='COMPLETED';
  const admitted=state.admissions.length, totalDemand=state.arrivals.length, unserved=totalDemand-admitted;
  const admittedWait=state.admissions.map(a=>a.atMs-a.arrivedAt).sort((a,b)=>a-b), unservedWait=state.arrivals.filter(p=>!state.admissions.some(a=>a.passId===p.id)).map(p=>Math.max(0,deadline-p.arrivedAt)).sort((a,b)=>a-b);
  const percentile=(xs,p)=>xs.length?xs[Math.min(xs.length-1,Math.ceil(xs.length*p)-1)]:null;
  const active=Object.values(gates), remaining=active.reduce((n,g)=>n+Math.max(0,g.assigned-g.used),0), uncertain=active.reduce((n,g)=>n+g.uncertain,0), stranded=active.reduce((n,g)=>n+(g.device==='UNAVAILABLE'?Math.max(0,g.assigned-g.used):0),0);
  const metrics={totalDemand,physicalAdmissions:admitted,centrallyConfirmedAdmissions:state.centralConfirmed,uniqueVerifiedAdmissions:new Set(state.admissions.map(a=>a.passId)).size,unservedPassengers:unserved,completionRate:totalDemand?admitted/totalDemand:null,meanWaitAdmitted:admittedWait.length?admittedWait.reduce((a,b)=>a+b,0)/admittedWait.length:null,medianWaitAdmitted:percentile(admittedWait,.5),p95WaitAdmitted:percentile(admittedWait,.95),meanWaitUnservedCensored:unservedWait.length?unservedWait.reduce((a,b)=>a+b,0)/unservedWait.length:null,maxQueueLength:Math.max(0,...state.traceEvents.map(e=>(e.state?.queues?.A??0)+(e.state?.queues?.B??0)+(e.state?.queues?.R??0))),strandedCapacity:stranded,uncertainCapacity:uncertain,reserveUtilization:initial.reserve-state.reserve,replacementAdmissions:state.admissions.filter(a=>a.ownershipId==='R').length,successfulTransfers:state.transfers,operationalRecoveryDurationMs:state.traceEvents.find(e=>e.type==='DEVICE_RECOVERED')?.atMs??null,deadlineCompliance:state.deadline&&unserved===0,capacityConservationViolations:state.violations,accountingComplete:state.accountingComplete&&!Object.values(gates).some(g=>g.uncertain>0)};
  const loss=unserved*10+(metrics.meanWaitAdmitted??0)*.01+stranded+state.reserve+metrics.uncertainCapacity*2;
  return {simulatorVersion:SIMULATOR_VERSION,strategyId,traceId:trace.id,seed:trace.seed,initialAllocation:initial.allocation,reserve:initial.reserve,events:state.traceEvents,decisions:state.decisions,metrics,modeledLoss:loss,finalState:snapshot(),processedEventCount:state.processed,conservationCheckCount:state.conservationChecks,terminationReason:state.terminationReason,complete:state.terminationReason==='COMPLETED',capacityConserved:true};
}

export function compareTrace(trace, strategies=STRATEGIES.map(s=>s.id), options={}) {
  const before=hash(trace); const results=strategies.map(id=>simulateStrategy(trace,id,options)); if(hash(trace)!==before)throw Error('TRACE_MUTATED');
  const base=results[0]; return {traceId:trace.id,seed:trace.seed,results,paired:results.map(r=>({strategyId:r.strategyId,completionDifference:r.metrics.completionRate-base.metrics.completionRate,unservedDifference:r.metrics.unservedPassengers-base.metrics.unservedPassengers,waitDifference:(r.metrics.meanWaitAdmitted??0)-(base.metrics.meanWaitAdmitted??0),lossDifference:r.modeledLoss-base.modeledLoss}))};
}

export function runDisruptionExperiments({seeds=[101,202,303],presets=['normal','asymmetric','temporary-partition','prolonged-partition','common-outage','device-failure','no-reserve-failure','replacement-recovery','surge','slowdown','combined'],capacity=20,arrivalCount=24}={}) {
  if(!Array.isArray(seeds)||!seeds.length||seeds.length>100||!Array.isArray(presets)||presets.length>20)throw Error('EXPERIMENT_BUDGET_INVALID');
  const started=performance.now(),traces=[];for(const preset of presets)for(const seed of seeds)traces.push(generateTrace({seed,preset,capacity,arrivalCount}));
  const paired=traces.map(trace=>compareTrace(trace,STRATEGIES.map(s=>s.id),{capacity,seed:trace.seed,expectedDemand:[Math.ceil(arrivalCount*.55),Math.floor(arrivalCount*.45)],initialAllocation:[12,8],reserve:3,maxReserve:capacity}));
  const aggregate=Object.fromEntries(STRATEGIES.map(({id})=>{const rows=paired.flatMap(p=>p.results).filter(r=>r.strategyId===id),mean=key=>rows.reduce((n,r)=>n+r.metrics[key],0)/(rows.length||1);return[id,{runs:rows.length,meanDemand:mean('totalDemand'),meanAdmissions:mean('physicalAdmissions'),meanUnserved:mean('unservedPassengers'),meanCompletion:mean('completionRate'),meanWaitAdmitted:mean('meanWaitAdmitted')||0,meanStranded:mean('strandedCapacity'),meanUncertain:mean('uncertainCapacity'),meanLoss:mean('modeledLoss'),conservationViolations:rows.reduce((n,r)=>n+r.metrics.capacityConservationViolations,0)}];}));
  const baseline='fixed',wins={};for(const {id} of STRATEGIES){let win=0,tie=0,loss=0;for(const p of paired){const d=p.paired.find(x=>x.strategyId===id).lossDifference;if(d<-1e-9)win++;else if(d>1e-9)loss++;else tie++;}wins[id]={win,tie,loss};}
  const unfavorable=paired.filter(p=>p.paired.find(x=>x.strategyId==='combined').lossDifference>1e-9).map(p=>({traceId:p.traceId,seed:p.seed,combinedLossDifference:p.paired.find(x=>x.strategyId==='combined').lossDifference}));
  return {schemaVersion:1,simulatorVersion:SIMULATOR_VERSION,generatedAt:new Date().toISOString(),seedSchedule:seeds,scenarioPresets:presets,traceCount:traces.length,strategyDefinitions:STRATEGIES,paired,aggregate,winsVsFixed:wins,combinedUnderperformed:unfavorable,runtimeMs:Number((performance.now()-started).toFixed(3)),limitations:['Synthetic assumptions are not measured transport statistics.','Simulation abstracts QR cryptography, IndexedDB transactions, browser storage and AWS operations.','Capacity transitions call production accounting and escrow primitives but do not exercise browser/cloud persistence.','Results are paired simulation outcomes, not causal claims about real transport operations.']};
}

export function replayAt(result, eventIndex) { if(!result||!Array.isArray(result.events)||!Number.isSafeInteger(eventIndex)||eventIndex<0||eventIndex>=result.events.length)throw Error('INVALID_REPLAY_POSITION');return clone(result.events[eventIndex]); }
