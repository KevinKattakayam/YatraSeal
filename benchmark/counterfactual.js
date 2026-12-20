import { performance } from 'node:perf_hooks';
import { generateTrace, simulateStrategy } from '../counterfactual/engine.js';
import { pairedDifference } from '../counterfactual/experiment.js';
import { stateAt } from '../counterfactual/view.js';
import { measure } from './stats.js';

// Node-only measurement. The admission engine remains the browser-compatible source of truth.
export function runCounterfactualBenchmark({ workloads = [20,100,200,400], repetitions = [20,20,8,5] } = {}) {
  if (!Array.isArray(workloads)||!Array.isArray(repetitions)||workloads.length!==repetitions.length||workloads.length>4||workloads.some(n=>!Number.isSafeInteger(n)||n<1||n>400)||repetitions.some(n=>!Number.isSafeInteger(n)||n<1||n>20)) throw Error('COUNTERFACTUAL_BENCH_BUDGET_INVALID');
  const strategies=['fixed','demand-proportional','dynamic-escrow'],results=[];
  for(let w=0;w<workloads.length;w++){
    const demand=workloads[w],capacity=Math.min(200,Math.max(20,demand)),reps=repetitions[w],seeds=Array.from({length:reps},(_,i)=>7101+w*100+i),times={trace:[],simulation:[],aggregation:[],replay:[],endToEnd:[]};let completed=0,incomplete=0,failed=0,externalEvents=0,internalEvents=0,processedEvents=0,checks=0,violations=0;
    const run=(seed,record)=>{const whole=performance.now(),t0=performance.now(),trace=generateTrace({seed,preset:'normal',capacity,arrivalCount:demand}),t1=performance.now(),options={capacity,initialAllocation:[Math.ceil(capacity*.6),Math.floor(capacity*.4)],reserve:0,expectedDemand:[Math.ceil(demand*.55),Math.floor(demand*.45)],serviceMs:1000},s0=performance.now(),runs=strategies.map(id=>simulateStrategy(trace,id,options)),s1=performance.now(),a0=performance.now(),pairs=runs.slice(1).map(r=>pairedDifference(runs[0],r)),a1=performance.now(),r0=performance.now(),states=runs.map(r=>stateAt(r,trace.durationMs/2)),r1=performance.now();if(!pairs.length||states.some(x=>!x))throw Error('BENCHMARK_RESULT_INCOMPLETE');if(record){times.trace.push(t1-t0);times.simulation.push(s1-s0);times.aggregation.push(a1-a0);times.replay.push(r1-r0);times.endToEnd.push(performance.now()-whole);externalEvents+=trace.events.length;for(const r of runs){if(r.complete)completed++;else incomplete++;if(!r.capacityConserved||r.metrics.capacityConservationViolations)violations++;checks+=r.conservationCheckCount;processedEvents+=r.processedEventCount;internalEvents+=r.events.filter(e=>e.traceEventId==null).length;}}};
    run(7000+w,false); // One documented warm-up for each workload.
    for(const seed of seeds){try{run(seed,true);}catch{failed++;}}
    results.push({capacity,passengerDemand:demand,replications:reps,strategies:strategies.length,seedSchedule:seeds,warmupRuns:1,externalEvents,internalEvents,processedEvents,completed,incomplete,failed,conservationChecks:checks,conservationViolations:violations,budgetStatus:failed?'FAILED':incomplete?'INCOMPLETE':'WITHIN_BUDGET',timings:Object.fromEntries(Object.entries(times).map(([name,samples])=>[name,measure(samples,samples.length,failed)]))});
  }
  return {schemaVersion:1,kind:'local Node discrete-event simulator benchmark; not browser or AWS throughput',generatedAt:new Date().toISOString(),node:process.version,platform:process.platform,arch:process.arch,quantile:'Nearest rank; p95 omitted below 20 successful samples.',workloads:results};
}
