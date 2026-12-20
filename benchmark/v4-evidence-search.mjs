import { writeFile } from 'node:fs/promises';
import { searchEvidenceBundles } from '../v4/evidence-search.js';

const now=1000000;
const traces=[
  {id:'COMPLEMENTARY_FAVORABLE',deadline:now+15000,required:['A','B'],items:[['A',2,3000,2,'VALID_NO_ADMISSION'],['B',3,5000,5,'VALID_NO_ADMISSION'],['C',4,2000,1,'VALID_NO_ADMISSION']]},
  {id:'CONSUMED_SEAT_NEW_LOSES_TO_WIDEST',deadline:now+15000,required:['A','B'],items:[['A',2,3000,2,'VALID_NO_ADMISSION'],['B',3,5000,5,'CONSUMED_ADMISSION'],['C',4,2000,1,'VALID_NO_ADMISSION']]},
  {id:'MISSING_EVIDENCE_DEFERS',deadline:now+15000,required:['A','B'],items:[['A',2,3000,2,'VALID_NO_ADMISSION'],['B',3,5000,5,'MISSING'],['C',4,2000,1,'VALID_NO_ADMISSION']]},
  {id:'TIGHT_DEADLINE_TIMEOUT',deadline:now+4000,required:['A','B'],items:[['A',2,3000,2,'VALID_NO_ADMISSION'],['B',3,5000,5,'VALID_NO_ADMISSION']]},
  {id:'SHARED_GATE_COST',deadline:now+10000,required:['A'],items:[['A',2,3000,4,'VALID_NO_ADMISSION'],['C',4,2000,1,'VALID_NO_ADMISSION']]}
].map(t=>({...t,items:t.items.map(([id,cost,delayMs,width,outcome])=>({id,cost,delayMs,width,outcome}))}));

function exhaustiveReference(trace) {
  let best=null, examined=0;
  for(let mask=0;mask<2**trace.items.length;mask++) {
    examined++;
    const chosen=trace.items.filter((_,i)=>mask&(2**i));
    if(!trace.required.every(id=>chosen.some(x=>x.id===id)))continue;
    const cost=chosen.reduce((n,x)=>n+x.cost,0),delay=chosen.reduce((n,x)=>n+x.delayMs,0);
    if(now+delay>trace.deadline)continue;
    const ids=chosen.map(x=>x.id).sort().join('|');
    if(!best||cost<best.cost||cost===best.cost&&delay<best.delay||cost===best.cost&&delay===best.delay&&ids<best.ids)best={cost,delay,ids};
  }
  return {best,examined};
}
function randomOrder(items,seed) {
  const rows=[...items];let x=seed;
  for(let i=rows.length-1;i>0;i--){x=(1664525*x+1013904223)>>>0;const j=x%(i+1);[rows[i],rows[j]]=[rows[j],rows[i]];}
  return rows;
}
function runPolicy(trace,order,collectAll=false) {
  let cost=0,elapsed=0,outcome='VERIFIED_CONDITIONAL_OUTCOME',requests=0;
  for(const item of order){
    if(now+elapsed+item.delayMs>trace.deadline){outcome='TIMEOUT';break;}
    cost+=item.cost;elapsed+=item.delayMs;requests++;
    if(item.outcome!=='VALID_NO_ADMISSION'){outcome=item.outcome==='CONSUMED_ADMISSION'?'CONSUMED_DEFER':'UNKNOWN_DEFER';if(!collectAll)break;}
  }
  if(outcome==='VERIFIED_CONDITIONAL_OUTCOME'&&!trace.required.every(id=>order.slice(0,requests).some(x=>x.id===id)))outcome='INCOMPLETE_DEFER';
  return {cost,elapsedMs:elapsed,requests,outcome};
}
const report=[];let oracleMismatches=0;
for(let index=0;index<traces.length;index++){
  const trace=traces[index],lookup=new Map(trace.items.map(x=>[x.id,x]));
  const extraction={status:'COMPLETE',evaluatedAt:now,obligations:trace.required.map(id=>{const x=lookup.get(id);return {id,declaredCost:x.cost,declaredDelayMs:x.delayMs,deadlineAt:trace.deadline};})};
  const search=searchEvidenceBundles({extraction});const reference=exhaustiveReference(trace);
  if((search.status==='COMPLETE')!==!!reference.best||reference.best&&search.bundles[0].declaredCost!==reference.best.cost)oracleMismatches++;
  const needed=search.status==='COMPLETE'?search.bundles[0].ids.map(id=>lookup.get(id)):[];
  const policies={
    boundedBundle:search.status==='COMPLETE'?runPolicy(trace,needed.sort((a,b)=>a.cost-b.cost||a.id.localeCompare(b.id))):{cost:0,elapsedMs:0,requests:0,outcome:'DEFER_'+search.status},
    pollAll:runPolicy(trace,trace.items,true),
    deterministicRandom:runPolicy(trace,randomOrder(trace.items,4171+index)),
    widestUncertaintyFirst:runPolicy(trace,[...trace.items].sort((a,b)=>b.width-a.width||a.id.localeCompare(b.id)))
  };
  report.push({id:trace.id,required:trace.required,deadlineMs:trace.deadline-now,searchStatus:search.status,searchEvaluations:search.evaluations,reference,policies});
}
const output={schema:'YATRASEAL_V4_EVIDENCE_SEARCH_SYNTHETIC_TRACE_COMPARISON',version:1,scope:'Fixed synthetic outcome model only; no real gate acquisition, no cloud performance, no operational authorization.',traces:report,oracleMismatches};
if(oracleMismatches)throw Error(`Independent reference disagreements: ${oracleMismatches}`);
await writeFile(new URL('../evidence/v4/evidence-search-comparison.json',import.meta.url),JSON.stringify(output,null,2)+'\n');
console.log(JSON.stringify({traces:report.length,oracleMismatches,losses:report.filter(x=>x.policies.boundedBundle.cost>x.policies.widestUncertaintyFirst.cost).map(x=>x.id),deferrals:report.filter(x=>x.policies.boundedBundle.outcome.includes('DEFER')||x.policies.boundedBundle.outcome==='TIMEOUT').map(x=>x.id)}));
