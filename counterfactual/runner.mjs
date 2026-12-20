import { mkdir, writeFile } from 'node:fs/promises';
import { runExperiment } from './experiment.js';

const report=runExperiment(), fmt=x=>x===null?'N/A':Number(x).toFixed(2);
report.runtime={node:process.version,platform:process.platform,arch:process.arch,command:'npm run test:counterfactual'};
await mkdir('evidence',{recursive:true});
await writeFile('evidence/counterfactual-results.json',JSON.stringify(report,null,2)+'\n');
const lines=[
  '# Counterfactual disruption experiment','',
  `Generated ${report.generatedAt}; simulator ${report.simulatorVersion}; local runtime ${report.durationMs} ms.`,
  '', '## Method', '',
  `${report.scenarios.length} presets × ${report.seedSchedule.length} predetermined evaluation seeds (${report.seedSchedule.join(', ')}) = ${report.counts.traces} external traces. All six strategies receive each identical trace. ${report.planningSeedRule}. Fixed allocation is the paired reference.`,
  '', '## Metric definitions', '',
  'Completion = physical admissions / eligible arrivals (N/A for zero demand). Elapsed time is arrival to admission in simulated milliseconds. Unserved waiting is censored at departure closure. Median averages the two middle observations for even samples; p95 uses nearest rank. Recovery duration is N/A if no recovery occurs.','',
  'Fixed temporal loss weights: 10 × unserved + 0.01 × mean admitted elapsed milliseconds + stranded capacity + unused reserve + 2 × historical uncertain capacity. This differs from the Capacity Planner aggregate objective. Raw metrics accompany the loss in JSON.','',
  '## Scenario definitions','',...report.scenarios.map(s=>`- ${s.id}: ${s.description}; capacity ${s.capacity}, fixed allocation ${s.fixedAllocation.join('/')}, forecast ${s.forecast.join('/')}, processing ${s.processingMs} ms, deadline ${s.deadlineMs} ms. ${s.assumptions}`),
  '', '## Strategies','',...report.strategies.map(s=>`- ${s.id}: ${s.policy}`),
  '', '## Strategy comparison','',
  '| Strategy | Completed | Mean admitted | Mean unserved | Mean completion | Mean elapsed ms | Mean loss | Worst loss |',
  '|---|---:|---:|---:|---:|---:|---:|---:|',
  ...report.strategies.map(s=>{const a=report.aggregates[s.id];return `| ${s.id} | ${a.completed} | ${fmt(a.mean.physicalAdmissions)} | ${fmt(a.mean.unservedPassengers)} | ${fmt(a.mean.completionRate)} | ${fmt(a.mean.meanWaitAdmitted)} | ${fmt(a.meanLoss)} | ${fmt(a.worstLoss)} |`;}),
  '', '## Scenario-level outcomes','',
  '| Scenario | Fixed admissions | Combined admissions | Fixed loss | Combined loss |', '|---|---:|---:|---:|---:|',
  ...report.scenarios.map(s=>{const rows=id=>report.runs.filter(r=>r.scenarioId===s.id&&r.strategyId===id&&r.complete),avg=(rs,f)=>rs.length?rs.reduce((n,r)=>n+f(r),0)/rs.length:null,f=rows('fixed'),c=rows('combined');return `| ${s.id} | ${fmt(avg(f,r=>r.metrics.physicalAdmissions))} | ${fmt(avg(c,r=>r.metrics.physicalAdmissions))} | ${fmt(avg(f,r=>r.modeledLoss))} | ${fmt(avg(c,r=>r.modeledLoss))} |`;}),
  '', '## Paired differences from fixed','',
  '| Strategy | Pairs | Mean admission difference | Mean unserved difference | Mean loss difference |', '|---|---:|---:|---:|---:|',
  ...report.strategies.map(s=>{const p=report.pairs.filter(x=>x.strategyId===s.id),avg=k=>p.length?p.reduce((n,x)=>n+x[k],0)/p.length:null;return `| ${s.id} | ${p.length} | ${fmt(avg('admissions'))} | ${fmt(avg('unserved'))} | ${fmt(avg('modeledLoss'))} |`;}),
  '', '## Combined strategy win/tie/loss','',
  '| Against | Admissions | Unserved | Modeled loss |', '|---|---:|---:|---:|',
  ...report.strategies.map(s=>{const w=report.wins[s.id],f=x=>`${x.win}/${x.tie}/${x.loss}`;return `| ${s.id} | ${f(w.admissions)} | ${f(w.unserved)} | ${f(w.loss)} |`;}),
  '', '## Unfavorable outcomes versus fixed','',
  ...(report.unfavorable.length?report.unfavorable.map(x=>`- ${x.scenarioId}, seed ${x.seed}, trace ${x.traceId}: loss difference +${fmt(x.lossDifference)}; admission difference ${x.admissionsDifference}.`):['None under these predetermined synthetic traces.']),
  '', '## Conservation and completion','',
  `${report.counts.strategyRuns} runs: ${report.counts.completed} completed, ${report.counts.incomplete} incomplete, ${report.counts.infeasible} infeasible/failed; ${report.counts.validPairs} valid paired results.`,
  `${report.conservation.checks} executed transition checks; ${report.conservation.violations} violations; ${report.semanticCoverage.length} preset semantic checks; ${report.failures.length} failures.`,
  '', '## Limitations','',...report.limitations.map(x=>`- ${x}`),
  '', 'Reproduce with `npm run test:counterfactual`. Full per-run metrics and trace identities are in `evidence/counterfactual-results.json`.',''
];
await writeFile('evidence/counterfactual-results.md',lines.join('\n'));
console.log(JSON.stringify({traces:report.counts.traces,runs:report.counts.strategyRuns,completed:report.counts.completed,incomplete:report.counts.incomplete,infeasible:report.counts.infeasible,pairs:report.counts.validPairs,conservation:report.conservation,failures:report.failures.length,durationMs:report.durationMs}));
if(report.failures.length||report.counts.completed!==report.counts.strategyRuns||report.conservation.violations)process.exitCode=1;
