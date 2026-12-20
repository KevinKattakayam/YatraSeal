import { createSyntheticEvidenceModel } from '../../v4/evidence-state.js';
import { analyzeCapacityBounds } from '../../v4/capacity-bounds.js';
import { evaluateSafeAction } from '../../v4/safe-action.js';

const sizes=[20,100,500,1000,5000], repetitions=31, actionSamples=25;
const percentile=(xs,p)=>[...xs].sort((a,b)=>a-b)[Math.min(xs.length-1,Math.ceil(p*xs.length)-1)];
const factsFor=gates=>[{id:'pool',type:'RECOVERY_POOL_PROJECTION',status:'VERIFIED',scope:'DEMO-V4-BENCH',sourceRef:'pool:bench'},...Array.from({length:Math.min(254,Math.max(4,gates*8))},(_,i)=>({id:`ev-${i}`,type:'SIGNED_EVIDENCE_REFERENCE',status:'VERIFIED',scope:`G${i%gates}`,sourceRef:`evidence:${i}`})),{id:'ent',type:'ORIGINAL_ENTITLEMENT_INACTIVE',status:'VERIFIED',scope:'PAX-SYN-BENCH',sourceRef:'pass:bench'}];
function makeModel(total,gates,uncertain=false){
  const recovery=Math.max(1,Math.floor(total*0.05)), consumed=Math.floor(total*0.1), gateFree=total-recovery-consumed;
  const vars=[{id:'CONFIRMED_ADMISSIONS',min:consumed,max:consumed,category:'CONSUMED',physicalAdmission:true},{id:'RECOVERY_AVAILABLE',min:recovery,max:recovery,category:'CENTRAL_RECOVERY_FREE'}];
  const equations=[];let remaining=gateFree, uncertaintyShare=0;
  for(let i=0;i<gates;i++){
    const share=i===gates-1?remaining:Math.floor(gateFree/gates);remaining-=share;
    if(uncertain&&i===0){uncertaintyShare=share;vars.push({id:'POSSIBLE_ADMISSIONS',min:0,max:share,category:'CONSUMED',physicalAdmission:true},{id:`GATE_FREE_${String(i).padStart(2,'0')}`,min:0,max:share,category:'GATE_FREE',scope:`G${i}`});equations.push({id:'UNCERTAINTY_SCOPE',terms:{POSSIBLE_ADMISSIONS:1,[`GATE_FREE_${String(i).padStart(2,'0')}`]:1},rhs:share});}
    else vars.push({id:`GATE_FREE_${String(i).padStart(2,'0')}`,min:share,max:share,category:'GATE_FREE',scope:`G${i}`});
  }
  equations.push({id:'OWNERSHIP_PARTITION',terms:Object.fromEntries(vars.map(v=>[v.id,1])),rhs:total});
  return {model:createSyntheticEvidenceModel({sourceCapability:'SYNTHETIC_TEST_ONLY',departureId:'DEMO-V4-BENCH',totalCapacity:total,operationalStateId:`BENCH-${total}`,operationalRevision:'r1',evidenceRevision:'r1',variables:vars,equations,facts:factsFor(gates)}),uncertaintyShare};
}
function measure(total,gates,kind,model,uncertaintyShare){
  const analysisTimes=[],actionTimes=[],combinedTimes=[];let worldCount=0,exact=true,status='',safeActions=0,correctnessViolations=0;
  for(let r=0;r<repetitions;r++){
    let t=performance.now();const analysis=analyzeCapacityBounds(model,{maxWorlds:100,maxNodes:25000});analysisTimes.push(performance.now()-t);worldCount=analysis.worldModel.worldCount;exact=analysis.worldModel.exact;status=analysis.status;
    const confirmed=model.variables.filter(v=>v.physicalAdmission).reduce((n,v)=>n+v.min,0),possible=model.variables.filter(v=>v.physicalAdmission).reduce((n,v)=>n+v.max,0),centralMin=model.variables.filter(v=>v.category==='CENTRAL_RECOVERY_FREE').reduce((n,v)=>n+v.min,0),centralMax=model.variables.filter(v=>v.category==='CENTRAL_RECOVERY_FREE').reduce((n,v)=>n+v.max,0);
    if(!analysis.admissions||analysis.admissions.confirmedLower>confirmed||analysis.admissions.possibleUpper<possible||analysis.admissions.remainingLower>total-possible||analysis.admissions.remainingUpper<total-confirmed||!analysis.centralRecoveryFree||analysis.centralRecoveryFree.lower>centralMin||analysis.centralRecoveryFree.upper<centralMax||(status==='CONSISTENT'&&!exact)||(status==='INCOMPLETE'&&exact))correctnessViolations++;
    t=performance.now();for(let i=0;i<actionSamples;i++){const result=evaluateSafeAction(model,{type:'RECOVERY_CAPACITY_ASSIGNMENT',departureId:'DEMO-V4-BENCH',quantity:1,passengerIds:['PAX-SYN-BENCH']},analysis);if(result.status==='SAFE_UNDER_MODEL'&&result.available>=1)safeActions++;else correctnessViolations++;}actionTimes.push((performance.now()-t)/actionSamples);combinedTimes.push(analysisTimes.at(-1)+actionTimes.at(-1));
  }
  return {scenario:kind,totalCapacity:total,gateScopes:gates,evidenceRecords:model.facts.length,uncertaintyRange:uncertaintyShare,candidateActionsPerIteration:actionSamples,repetitions,status,worldCount,exact,successfulAdvisoryChecks:safeActions,analysisMs:{median:percentile(analysisTimes,.5),p95:percentile(analysisTimes,.95),max:Math.max(...analysisTimes)},perActionMs:{median:percentile(actionTimes,.5),p95:percentile(actionTimes,.95),max:Math.max(...actionTimes)},analysisPlusActionMs:{median:percentile(combinedTimes,.5),p95:percentile(combinedTimes,.95),max:Math.max(...combinedTimes)},heapUsedBytes:process.memoryUsage().heapUsed,correctnessViolations};
}
const rows=[];
for(const total of sizes){const gates=Math.min(16,Math.max(2,Math.ceil(total/300)));const exact=makeModel(total,gates,false);rows.push(measure(total,gates,'FIXED_EXACT_OWNERSHIP',exact.model,0));const uncertain=makeModel(total,gates,true);rows.push(measure(total,gates,'UNCERTAIN_GATE_CONSUMPTION',uncertain.model,uncertain.uncertaintyShare));}
const report={schemaVersion:1,label:'LOCAL SYNTHETIC EMCA MODEL; NOT AWS LATENCY OR BILLING',createdAt:new Date().toISOString(),runtime:process.version,seed:'DETERMINISTIC_FIXED_FIXTURES',results:rows};
process.stdout.write(`${JSON.stringify(report,null,2)}\n`);
