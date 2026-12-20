import { assertNormalizedEvidenceModel } from './evidence-state.js';
import { enumerateWorlds } from './capacity-bounds.js';
import { evaluateSafeAction } from './safe-action.js';
import { evidenceModelDigest } from './evidence-state.js';

const signature = world => Object.entries(world).sort(([a],[b]) => a.localeCompare(b)).map(([id,n]) => `${id}=${n}`).join('|');

export function compareEvidenceRefinement(earlier, later, actions = [], options = {}) {
  assertNormalizedEvidenceModel(earlier); assertNormalizedEvidenceModel(later);
  if (earlier.departureId !== later.departureId || earlier.totalCapacity !== later.totalCapacity || earlier.operationalStateId !== later.operationalStateId || earlier.operationalRevision !== later.operationalRevision) return Object.freeze({ valid: false, status: 'OPERATIONAL_STATE_CHANGED', reasonCodes: ['NOT_FIXED_OPERATIONAL_STATE'] });
  if (earlier.variables.length !== later.variables.length || earlier.variables.some((v,i) => v.id !== later.variables[i].id || v.category !== later.variables[i].category || v.scope !== later.variables[i].scope || v.physicalAdmission !== later.variables[i].physicalAdmission) || JSON.stringify(earlier.equations) !== JSON.stringify(later.equations)) return Object.freeze({ valid: false, status: 'INCOMPARABLE_MODELS', reasonCodes: ['STATE_SPACE_CHANGED'] });
  const laterFacts = new Map(later.facts.map(f => [f.id, f]));
  for (const fact of earlier.facts) {
    const next = laterFacts.get(fact.id);
    if (!next || next.type !== fact.type || next.scope !== fact.scope || next.sourceRef !== fact.sourceRef) return Object.freeze({ valid: false, status: 'EVIDENCE_DROPPED_OR_REBOUND', reasonCodes: ['PRIOR_EVIDENCE_NOT_PRESERVED'] });
    if (fact.status === 'VERIFIED' && (next.status !== 'VERIFIED' || evidenceModelDigest(fact) !== evidenceModelDigest(next))) return Object.freeze({ valid: false, status: 'VERIFIED_EVIDENCE_WEAKENED', reasonCodes: ['VERIFIED_EVIDENCE_CHANGED'] });
  }
  const a = enumerateWorlds(earlier, options), b = enumerateWorlds(later, options);
  if (a.status === 'INCOMPLETE' || b.status === 'INCOMPLETE') return Object.freeze({ valid: false, status: 'INCOMPLETE', reasonCodes: ['WORLD_ENUMERATION_INCOMPLETE'] });
  if (a.status !== 'CONSISTENT' || b.status !== 'CONSISTENT') return Object.freeze({ valid: false, status: 'CONTRADICTORY_EVIDENCE', reasonCodes: ['EMPTY_WORLD_SET'] });
  const previous = new Set(a.worlds.map(signature)), current = new Set(b.worlds.map(signature));
  if ([...current].some(world => !previous.has(world))) return Object.freeze({ valid: false, status: 'NOT_A_REFINEMENT', reasonCodes: ['NEW_WORLD_INTRODUCED'] });
  const monotoneBounds = b.bounds.admissions.lower >= a.bounds.admissions.lower && b.bounds.admissions.upper <= a.bounds.admissions.upper;
  const safeActionsPreserved = actions.every(action => {
    const wasSafe = evaluateSafeAction(earlier, action).status === 'SAFE_UNDER_MODEL';
    return !wasSafe || evaluateSafeAction(later, action).status === 'SAFE_UNDER_MODEL';
  });
  return Object.freeze({ valid: true, status: 'FIXED_STATE_REFINEMENT', earlierWorldCount: a.worldCount, laterWorldCount: b.worldCount, lowerBoundNondecreasing: monotoneBounds && b.bounds.admissions.lower >= a.bounds.admissions.lower, upperBoundNonincreasing: monotoneBounds && b.bounds.admissions.upper <= a.bounds.admissions.upper, safeActionsPreserved, earlierAdmissionBounds: a.bounds.admissions, laterAdmissionBounds: b.bounds.admissions });
}

export function explainOperationalTransition(before, after) {
  assertNormalizedEvidenceModel(before); assertNormalizedEvidenceModel(after);
  if (before.operationalStateId === after.operationalStateId && before.operationalRevision === after.operationalRevision) return Object.freeze({ sameOperationalState: true, reasonCodes: [] });
  return Object.freeze({ sameOperationalState: false, reasonCodes: ['OPERATIONAL_STATE_TRANSITION_NOT_EVIDENCE_REFINEMENT'], before: { stateId: before.operationalStateId, revision: before.operationalRevision }, after: { stateId: after.operationalStateId, revision: after.operationalRevision } });
}
