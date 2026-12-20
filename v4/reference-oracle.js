import { assertNormalizedEvidenceModel } from './evidence-state.js';

export function enumerateReferenceWorlds(model, { maxNodes = 250000, maxWorlds = 10000 } = {}) {
  assertNormalizedEvidenceModel(model);
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || !Number.isSafeInteger(maxWorlds) || maxWorlds < 1) throw Error('ORACLE_BUDGET_INVALID');
  const worlds = [], selected = {}; let nodes = 0, exhausted = false;
  const vars = model.variables;
  function brute(index) {
    if (nodes >= maxNodes || worlds.length >= maxWorlds) { exhausted = true; return; }
    nodes++;
    if (index === vars.length) {
      for (const equation of model.equations) {
        let actual = 0; for (const [id, coefficient] of Object.entries(equation.terms)) actual += coefficient * selected[id];
        if (actual !== equation.rhs) return;
      }
      worlds.push({ ...selected }); return;
    }
    const variable = vars[index];
    for (let x = variable.min; x <= variable.max; x++) { selected[variable.id] = x; brute(index + 1); delete selected[variable.id]; if (exhausted) return; }
  }
  brute(0);
  const admissions = worlds.map(world => vars.reduce((n,v) => n + (v.physicalAdmission ? world[v.id] : 0), 0));
  const central = worlds.map(world => vars.reduce((n,v) => n + (v.category === 'CENTRAL_RECOVERY_FREE' ? world[v.id] : 0), 0));
  return Object.freeze({ status: exhausted ? 'INCOMPLETE' : worlds.length ? 'CONSISTENT' : 'INCONSISTENT', exact: !exhausted, worlds, nodes, admissionBounds: worlds.length ? { lower: Math.min(...admissions), upper: Math.max(...admissions) } : null, centralRecoveryBounds: worlds.length ? { lower: Math.min(...central), upper: Math.max(...central) } : null });
}
