import { assertNormalizedEvidenceModel } from './evidence-state.js';

const validBudget = n => Number.isSafeInteger(n) && n >= 1 && n <= 1_000_000;
const sum = values => values.reduce((n, x) => n + x, 0);
const ANALYSIS_BRAND = Symbol('v4.emca.capacity-analysis');
const freezeDeep = value => { if (value && typeof value === 'object' && !Object.isFrozen(value)) { for (const child of Object.values(value)) freezeDeep(child); Object.freeze(value); } return value; };
export const isCapacityAnalysis = value => !!value?.[ANALYSIS_BRAND];

function equationBounds(eq, assigned, remaining) {
  let low = 0, high = 0;
  for (const [id, coefficient] of Object.entries(eq.terms)) {
    const v = remaining.find(x => x.id === id);
    const x = assigned.get(id);
    if (x !== undefined) { low += coefficient * x; high += coefficient * x; }
    else if (coefficient > 0) { low += coefficient * v.min; high += coefficient * v.max; }
    else { low += coefficient * v.max; high += coefficient * v.min; }
  }
  return { low, high };
}

export function enumerateWorlds(model, { maxWorlds = 10000, maxNodes = 10000 } = {}) {
  assertNormalizedEvidenceModel(model);
  if (!validBudget(maxWorlds) || !validBudget(maxNodes)) throw Error('WORLD_BUDGET_INVALID');
  const variables = [...model.variables].sort((a, b) => (a.max - a.min) - (b.max - b.min) || a.id.localeCompare(b.id));
  const equations = model.equations;
  const worlds = [], assigned = new Map(); let nodes = 0, exhausted = false;
  const viable = remaining => equations.every(eq => { const b = equationBounds(eq, assigned, remaining); return b.low <= eq.rhs && b.high >= eq.rhs; });
  function visit(index) {
    if (nodes >= maxNodes || worlds.length >= maxWorlds) { exhausted = true; return; }
    nodes++;
    const remaining = variables.slice(index);
    if (!viable(remaining)) return;
    if (index === variables.length) {
      if (equations.every(eq => Object.entries(eq.terms).reduce((n, [id, coefficient]) => n + coefficient * assigned.get(id), 0) === eq.rhs)) worlds.push(Object.fromEntries(variables.map(v => [v.id, assigned.get(v.id)])));
      return;
    }
    const variable = variables[index];
    for (let value = variable.min; value <= variable.max; value++) {
      assigned.set(variable.id, value); visit(index + 1); assigned.delete(variable.id);
      if (exhausted) return;
    }
  }
  visit(0);
  const status = exhausted ? 'INCOMPLETE' : worlds.length ? 'CONSISTENT' : 'INCONSISTENT';
  const admissionTotals = worlds.map(world => sum(model.variables.filter(v => v.physicalAdmission).map(v => world[v.id])));
  const centralTotals = worlds.map(world => sum(model.variables.filter(v => v.category === 'CENTRAL_RECOVERY_FREE').map(v => world[v.id])));
  const fallbackBounds = () => {
    const admitted = model.variables.filter(v => v.physicalAdmission);
    const central = model.variables.filter(v => v.category === 'CENTRAL_RECOVERY_FREE');
    const admissionLower = sum(admitted.map(v => v.min));
    const admissionUpper = Math.min(model.totalCapacity, sum(admitted.map(v => v.max)));
    return {
      admissions: { lower: admissionLower, upper: admissionUpper, exact: false },
      remainingPhysical: { lower: model.totalCapacity - admissionUpper, upper: model.totalCapacity - admissionLower, exact: false },
      centralRecoveryFree: { lower: sum(central.map(v => v.min)), upper: Math.min(model.totalCapacity, sum(central.map(v => v.max))), exact: false }
    };
  };
  let bounds = null;
  if (exhausted && worlds.length) bounds = fallbackBounds();
  else if (worlds.length) bounds = {
    admissions: { lower: Math.min(...admissionTotals), upper: Math.max(...admissionTotals), exact: !exhausted },
    remainingPhysical: { lower: model.totalCapacity - Math.max(...admissionTotals), upper: model.totalCapacity - Math.min(...admissionTotals), exact: !exhausted },
    centralRecoveryFree: { lower: Math.min(...centralTotals), upper: Math.max(...centralTotals), exact: !exhausted }
  };
  return freezeDeep({ status, exact: !exhausted && worlds.length > 0, worldCount: worlds.length, worlds, exploredNodes: nodes, bounds, reasonCodes: status === 'INCONSISTENT' ? ['NO_CONSISTENT_OPERATIONAL_WORLD'] : exhausted ? ['WORLD_SEARCH_BUDGET_EXCEEDED'] : [] });
}

export function analyzeCapacityBounds(model, options = {}) {
  const enumeration = enumerateWorlds(model, options);
  const unresolved = model.facts.filter(f => f.status !== 'VERIFIED').map(f => ({ factId: f.id, status: f.status, type: f.type }));
  const contradictoryFacts = unresolved.filter(f => f.status === 'CONTRADICTORY');
  const status = enumeration.status === 'INCONSISTENT' || contradictoryFacts.length ? 'INCONSISTENT' : enumeration.status === 'INCOMPLETE' ? 'INCOMPLETE' : unresolved.length ? 'INCOMPLETE' : 'CONSISTENT';
  const admissions = status === 'INCONSISTENT' ? null : enumeration.bounds ? Object.freeze({ confirmedLower: enumeration.bounds.admissions.lower, possibleUpper: enumeration.bounds.admissions.upper, remainingLower: enumeration.bounds.remainingPhysical?.lower ?? null, remainingUpper: enumeration.bounds.remainingPhysical?.upper ?? null, exact: enumeration.bounds.admissions.exact }) : null;
  const output = { schemaVersion: 1, departureId: model.departureId, status, operationalStateId: model.operationalStateId, operationalRevision: model.operationalRevision, evidenceRevision: model.evidenceRevision, evidenceDigest: model.evidenceDigest, ownership: { configuredTotal: model.totalCapacity, partition: model.variables.map(v => ({ category: v.category, scope: v.scope, lower: v.min, upper: v.max, exact: v.min === v.max })), conserved: enumeration.status === 'CONSISTENT' && !contradictoryFacts.length ? true : status === 'INCOMPLETE' ? null : false }, admissions, centralRecoveryFree: status === 'INCONSISTENT' ? null : enumeration.bounds?.centralRecoveryFree ?? null, worldModel: { worldCount: enumeration.worldCount, exact: enumeration.exact, exploredNodes: enumeration.exploredNodes }, unresolvedDependencies: unresolved, reasonCodes: [...enumeration.reasonCodes, ...(contradictoryFacts.length ? ['CONTRADICTORY_EVIDENCE'] : []), ...(unresolved.length && !contradictoryFacts.length ? ['EVIDENCE_UNRESOLVED'] : [])] };
  Object.defineProperty(output, ANALYSIS_BRAND, { value: true });
  return freezeDeep(output);
}
