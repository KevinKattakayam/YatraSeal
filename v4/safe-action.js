import { assertNormalizedEvidenceModel } from './evidence-state.js';
import { analyzeCapacityBounds, isCapacityAnalysis } from './capacity-bounds.js';

const result = (status, reasonCodes, details = {}) => Object.freeze({ status, reasonCodes: Object.freeze(reasonCodes), ...details });
const uuidLike = value => typeof value === 'string' && value.length > 0 && value.length <= 128;

export function evaluateSafeAction(model, action, analysis = null) {
  assertNormalizedEvidenceModel(model);
  if (analysis && !isCapacityAnalysis(analysis)) return result('INCOMPLETE_ANALYSIS', ['ANALYSIS_PROVENANCE_INVALID'], { safe: false });
  if (analysis && (analysis.departureId !== model.departureId || analysis.operationalStateId !== model.operationalStateId || analysis.operationalRevision !== model.operationalRevision || analysis.evidenceDigest !== model.evidenceDigest)) return result('STALE_STATE', ['ANALYSIS_MODEL_BINDING_MISMATCH'], { safe: false });
  const bounds = analysis ?? analyzeCapacityBounds(model);
  if (model.facts.some(f => f.status === 'CONTRADICTORY')) return result('CONTRADICTORY_EVIDENCE', ['CONTRADICTORY_EVIDENCE'], { safe: false });
  const stale = model.facts.filter(f => f.status === 'STALE' && (f.type === 'RECOVERY_POOL_PROJECTION' || f.type === 'ORIGINAL_ENTITLEMENT_INACTIVE'));
  if (stale.length) return result('STALE_STATE', ['AUTHORITATIVE_EVIDENCE_STALE'], { safe: false, evidenceReferences: stale.map(f => f.sourceRef ?? f.id) });
  if (bounds.status === 'INCONSISTENT') return result('CONTRADICTORY_EVIDENCE', ['NO_CONSISTENT_OPERATIONAL_WORLD'], { safe: false });
  const poolEvidence = model.facts.find(f => f.type === 'RECOVERY_POOL_PROJECTION' && f.scope === model.departureId);
  if (!poolEvidence || poolEvidence.status !== 'VERIFIED') return result(poolEvidence?.status === 'STALE' ? 'STALE_STATE' : poolEvidence?.status === 'CONTRADICTORY' ? 'CONTRADICTORY_EVIDENCE' : 'INSUFFICIENT_EVIDENCE', ['RECOVERY_POOL_OWNERSHIP_UNVERIFIED'], { safe: false });
  if (!action || typeof action !== 'object' || action.type !== 'RECOVERY_CAPACITY_ASSIGNMENT') return result('UNSUPPORTED_ACTION', ['ACTION_TYPE_UNSUPPORTED'], { safe: false });
  if (action.departureId !== model.departureId) return result('UNSAFE', ['WRONG_DEPARTURE'], { safe: false });
  if (!Number.isSafeInteger(action.quantity) || action.quantity < 1) return result('UNSAFE', ['ACTION_QUANTITY_INVALID'], { safe: false });
  const passengers = action.passengerIds;
  if (!Array.isArray(passengers) || passengers.length !== action.quantity || passengers.some(x => !uuidLike(x)) || new Set(passengers).size !== passengers.length) return result('UNSAFE', ['ENTITLEMENT_SET_INVALID'], { safe: false });
  const missing = [], unsafe = [];
  for (const passengerId of passengers) {
    const fact = model.facts.find(f => f.type === 'ORIGINAL_ENTITLEMENT_INACTIVE' && f.scope === passengerId);
    if (!fact || fact.status === 'MISSING' || fact.status === 'UNVERIFIED' || fact.status === 'UNSUPPORTED') missing.push(passengerId);
    else if (fact.status !== 'VERIFIED') unsafe.push({ passengerId, status: fact.status });
  }
  if (unsafe.length) return result(unsafe.some(x => x.status === 'CONTRADICTORY') ? 'CONTRADICTORY_EVIDENCE' : unsafe.some(x => x.status === 'STALE') ? 'STALE_STATE' : 'UNSAFE', unsafe.map(x => `ENTITLEMENT_${x.status}`), { safe: false, evidenceReferences: unsafe.map(x => x.passengerId) });
  if (missing.length) return result('INSUFFICIENT_EVIDENCE', ['ORIGINAL_ENTITLEMENT_INACTIVITY_UNPROVEN'], { safe: false, obligations: missing.map(passengerId => ({ id: `inactive:${passengerId}`, operator: 'AND', required: [{ type: 'ORIGINAL_ENTITLEMENT_INACTIVE', scope: passengerId }] })) });
  if (bounds.status !== 'CONSISTENT' && !(bounds.status === 'INCOMPLETE' && bounds.worldModel.worldCount > 0 && bounds.unresolvedDependencies.length === 0)) return result(bounds.status === 'INCOMPLETE' ? 'INCOMPLETE_ANALYSIS' : 'CONTRADICTORY_EVIDENCE', bounds.reasonCodes.length ? bounds.reasonCodes : ['NONEMPTY_CONSISTENT_WORLD_NOT_ESTABLISHED'], { safe: false });
  const available = bounds.centralRecoveryFree.lower;
  if (!Number.isSafeInteger(available) || action.quantity > available) return result('UNSAFE', ['INSUFFICIENT_ROBUST_CENTRAL_RECOVERY_CAPACITY'], { safe: false, available: Number.isSafeInteger(available) ? available : null, requested: action.quantity });
  const references = passengers.map(passengerId => model.facts.find(f => f.type === 'ORIGINAL_ENTITLEMENT_INACTIVE' && f.scope === passengerId)?.sourceRef);
  return result('SAFE_UNDER_MODEL', [], { safe: true, available, requested: action.quantity, evidenceReferences: references, qualifications: [bounds.worldModel.exact ? 'Exact bounded world set evaluated.' : 'Conservative ownership lower bound used; full world enumeration incomplete.', 'Advisory feasibility only; this is not transactional authorization, pass issuance, handoff, or boarding.'] });
}
