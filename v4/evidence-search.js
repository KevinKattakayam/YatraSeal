import { createHash } from 'node:crypto';
import { canonical } from '../shared.js';
import { assertTrustedEvidenceContext } from './trusted-evidence.js';
import { buildRecoveryCertificate } from './certificate-builder.js';
import { verifyRecoveryCertificate } from './certificate-verifier.js';
import { validateCandidate } from './certificate-schema.js';

export const EVIDENCE_SEARCH_LIMITS = Object.freeze({ maxItems: 12, maxBundleSize: 6, maxEvaluations: 4096 });
export const EVIDENCE_OUTCOMES = Object.freeze(['VALID_NO_ADMISSION', 'CONSUMED_ADMISSION', 'MISSING', 'STALE', 'CONTRADICTORY', 'INVALID_SIGNATURE', 'UNSUPPORTED_SOURCE']);
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const freeze = value => { if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } return value; };
const idOf = (scope, device) => `${scope.departureId}/${scope.gateId}/${device.deviceId}/${device.keyId}/${device.epoch}`;
const validInteger = x => Number.isSafeInteger(x) && x >= 0;

// Only a branded, locally composed M2 context is accepted. The returned packet
// is a conditional acquisition request, never a synthetic evidence fact.
export function extractEvidenceObligations({ trustedEvidence, candidate, assumptions }) {
  const context = assertTrustedEvidenceContext(trustedEvidence);
  if (context.provenance !== 'LOCAL_REPOSITORY_QUEUE_SNAPSHOT' || candidate?.departureId !== context.departureId || !Array.isArray(candidate?.assignments) || !candidate.assignments.length || candidate.assignments.length > 20 || !assumptions || !validInteger(assumptions.deadlineAt) || !Array.isArray(assumptions.items)) return freeze({ status: 'UNSUPPORTED', reasonCode: 'SEARCH_INPUT_OR_SNAPSHOT_UNSUPPORTED', obligations: [] });
  if (validateCandidate(candidate)) return freeze({ status:'INFEASIBLE', reasonCode:'CANDIDATE_CONSTRAINTS_INVALID', obligations:[] });
  if (candidate.validUntil <= context.evaluatedAt || assumptions.deadlineAt > candidate.validUntil || assumptions.deadlineAt <= context.evaluatedAt || candidate.validUntil - context.evaluatedAt > 30*60*1000) return freeze({ status:'INFEASIBLE', reasonCode:'EVIDENCE_DEADLINE_OUTSIDE_CANDIDATE_VALIDITY', obligations:[] });
  if (context.v3.pool.eligible !== true || context.v3.pool.conserved !== true || context.v3.pool.available < candidate.assignments.length) return freeze({ status:'INFEASIBLE', reasonCode:'CONFIRMED_RECOVERY_CAPACITY_UNAVAILABLE', obligations:[] });
  if (assumptions.items.length > EVIDENCE_SEARCH_LIMITS.maxItems) return freeze({ status:'UNSUPPORTED', reasonCode:'ACQUISITION_ITEM_LIMIT', obligations:[] });
  const declared = new Map();
  for (const row of assumptions.items) {
    if (typeof row?.scopeId !== 'string' || declared.has(row.scopeId) || !validInteger(row.cost) || row.cost > 1000000 || !validInteger(row.delayMs) || row.delayMs > 30*60*1000) return freeze({ status: 'UNSUPPORTED', reasonCode: 'ACQUISITION_ASSUMPTION_INVALID', obligations: [] });
    declared.set(row.scopeId, row);
  }
  const facts = new Map(context.evidence.facts.filter(f => f.type === 'ORIGINAL_ENTITLEMENT_INACTIVE').map(f => [f.scope, f]));
  const bindings = new Map(context.entitlements.map(e => [e.passengerId, e]));
  const obligations = new Map(), unsupported = [];
  for (const assignment of candidate.assignments) {
    const binding = bindings.get(assignment.passengerId), fact = facts.get(assignment.passengerId);
    if (!binding || !fact || binding.passId !== assignment.originalEntitlementRef || assignment.recoveryDepartureId !== context.departureId || binding.alreadyAuthorized) return freeze({ status: 'INFEASIBLE', reasonCode: 'ENTITLEMENT_OR_ASSIGNMENT_BINDING_INVALID', obligations: [] });
    if (fact.details?.decision === 'CONSUMED') return freeze({ status: 'INFEASIBLE', reasonCode: 'ORIGINAL_ENTITLEMENT_CONSUMED', obligations: [] });
    if (fact.status === 'CONTRADICTORY') return freeze({ status: 'INFEASIBLE', reasonCode: 'CONTRADICTORY_EVIDENCE', obligations: [] });
    const scopes = fact.details?.scopeResults;
    if (!Array.isArray(scopes) || !scopes.length) return freeze({ status: 'UNSUPPORTED', reasonCode: 'TRUSTED_SCOPE_RESULT_UNAVAILABLE', obligations: [] });
    for (const scope of scopes) {
      if (scope.status === 'VERIFIED_INACTIVE' && scope.matchingAdmission === 'ABSENT_IN_VALID_FINAL_SET') continue;
      if (scope.status === 'CONSUMED') return freeze({ status: 'INFEASIBLE', reasonCode: 'ORIGINAL_ENTITLEMENT_CONSUMED', obligations: [] });
      const device = scope.devices?.length === 1 ? scope.devices[0] : null;
      if (!device || !device.deviceId || !device.keyId || !validInteger(device.epoch) || device.epoch < 1 || device.deviceStatus !== 'ACTIVE' || device.historyValidation !== 'CONTIGUOUS_ACCEPTED' || scope.matchingAdmission !== 'UNRESOLVED' || scope.status !== 'MISSING' || !scope.reasonCodes?.includes('SIGNED_CLOSURE_OR_CHECKPOINT_MISSING')) {
        unsupported.push({ passengerId: assignment.passengerId, gateId: scope.gateId, status: scope.status }); continue;
      }
      const scopeId = idOf(scope, device), assumption = declared.get(scopeId);
      if (!assumption) { unsupported.push({ passengerId: assignment.passengerId, gateId: scope.gateId, status: 'ACQUISITION_ASSUMPTION_MISSING' }); continue; }
      const existing = obligations.get(scopeId);
      if (existing && existing.sourceRevision !== scope.sourceRevision) return freeze({ status: 'UNSUPPORTED', reasonCode: 'SHARED_SCOPE_REVISION_CONFLICT', obligations: [] });
      if (!existing) obligations.set(scopeId, {
        id: scopeId, source: 'V3_ACCEPTED_SIGNED_DEVICE_HISTORY', departureId: scope.departureId, gateId: scope.gateId,
        deviceId: device.deviceId, keyId: device.keyId, epoch: device.epoch, acceptedSequence: device.acceptedSequence,
        acceptedHistoryHead: device.acceptedHistoryHead, sourceRevision: scope.sourceRevision,
        requiredFacts: ['SIGNED_CLOSURE', 'FINAL_SIGNED_CHECKPOINT', 'COMPLETE_ACCEPTED_HISTORY', 'MATCHING_ADMISSION_SET'],
        favorableOutcome: 'VALID_NO_ADMISSION', possibleOutcomes: EVIDENCE_OUTCOMES,
        passengerIds: [], deadlineAt: assumptions.deadlineAt, declaredCost: assumption.cost, declaredDelayMs: assumption.delayMs,
        assumptionStatus: 'OPERATOR_DECLARED_UNMEASURED'
      });
      obligations.get(scopeId).passengerIds.push(assignment.passengerId);
    }
  }
  if (unsupported.length) return freeze({ status: 'UNSUPPORTED', reasonCode: 'EXACT_TRUSTED_SOURCE_UNAVAILABLE', unsupported, obligations: [...obligations.values()] });
  const rows = [...obligations.values()].sort((a,b) => a.id.localeCompare(b.id));
  for (const row of rows) row.passengerIds.sort();
  return freeze({ status: 'COMPLETE', reasonCode: null, obligations: rows, repositoryRevision: context.revisions.repositorySnapshot, ownershipRevision: context.revisions.ownership, recoveryPoolRevision: context.revisions.recoveryPool, trustAnchorRevision: context.revisions.trustAnchors, candidateDigest: hash(candidate), evaluatedAt: context.evaluatedAt });
}

export function searchEvidenceBundles({ extraction, maxBundleSize = EVIDENCE_SEARCH_LIMITS.maxBundleSize, maxEvaluations = EVIDENCE_SEARCH_LIMITS.maxEvaluations }) {
  if (!extraction || extraction.status !== 'COMPLETE') return freeze({ status: extraction?.status ?? 'UNSUPPORTED', reasonCode: extraction?.reasonCode ?? 'EXTRACTION_UNAVAILABLE', bundles: [], evaluations: 0 });
  if (!validInteger(maxBundleSize) || maxBundleSize > EVIDENCE_SEARCH_LIMITS.maxBundleSize || !validInteger(maxEvaluations) || maxEvaluations < 1 || maxEvaluations > EVIDENCE_SEARCH_LIMITS.maxEvaluations || extraction.obligations.length > EVIDENCE_SEARCH_LIMITS.maxItems) return freeze({ status: 'UNSUPPORTED', reasonCode: 'SEARCH_LIMIT_INVALID', bundles: [], evaluations: 0 });
  const rows = extraction.obligations, n = rows.length;
  let evaluations = 0, exhausted = false;
  const bundles = [];
  for (let mask=0; mask<2**n; mask++) {
    if (++evaluations > maxEvaluations) { exhausted = true; break; }
    const chosen = rows.filter((_,i) => mask & 2**i);
    if (chosen.length !== n || chosen.length > maxBundleSize) continue;
    // No acquisition service establishes parallelism; add declared delays.
    const latest = extraction.evaluatedAt + chosen.reduce((sum,x)=>sum+x.declaredDelayMs,0);
    if (chosen.some(x => latest > x.deadlineAt)) continue;
    bundles.push({ ids: chosen.map(x=>x.id), declaredCost: chosen.reduce((sum,x)=>sum+x.declaredCost,0), expectedCompletionAt: latest,
      status:'CONDITIONAL', requiredOutcome:'VALID_NO_ADMISSION_FOR_EVERY_SCOPE', sourceRevisions: chosen.map(x=>({ id:x.id, revision:x.sourceRevision })),
      claim:'If these specific signed facts arrive with valid no-admission outcomes, and the non-evidence ownership and trust bindings remain current, independent verification may permit this assignment.' });
  }
  bundles.sort((a,b)=>a.declaredCost-b.declaredCost || a.expectedCompletionAt-b.expectedCompletionAt || a.ids.join('|').localeCompare(b.ids.join('|')));
  return freeze({ status: exhausted ? 'BUDGET_EXHAUSTED' : bundles.length ? 'COMPLETE' : 'INFEASIBLE', reasonCode: exhausted ? 'SEARCH_BUDGET_EXHAUSTED' : bundles.length ? null : 'DEADLINE_OR_BUNDLE_LIMIT', bundles, evaluations, optimality: exhausted ? 'NOT_ESTABLISHED' : 'EXHAUSTIVE_WITHIN_DECLARED_MODEL' });
}

// The caller supplies a newly composed context after V3 accepted actual signed
// evidence. A changed original source revision is expected; ownership and the
// declared candidate must remain bound. The M2 verifier decides feasibility.
export function verifyAfterEvidence({ extraction, candidate, currentTrustedEvidence, evaluatedAt }) {
  let context;
  try { context = assertTrustedEvidenceContext(currentTrustedEvidence); } catch { return freeze({ status:'DEFERRED', reasonCode:'TRUSTED_SNAPSHOT_UNAVAILABLE' }); }
  if (context.provenance !== 'LOCAL_REPOSITORY_QUEUE_SNAPSHOT' || extraction?.status !== 'COMPLETE' || hash(candidate) !== extraction.candidateDigest || context.revisions.ownership !== extraction.ownershipRevision || context.revisions.recoveryPool !== extraction.recoveryPoolRevision || context.revisions.trustAnchors !== extraction.trustAnchorRevision) return freeze({ status:'DEFERRED', reasonCode:'STALE_OR_CHANGED_CANDIDATE_OR_OWNERSHIP' });
  if (!Number.isSafeInteger(evaluatedAt) || extraction.obligations.some(x=>evaluatedAt>x.deadlineAt)) return freeze({ status:'DEFERRED', reasonCode:'EVIDENCE_DEADLINE_EXPIRED' });
  const facts = new Map(context.evidence.facts.filter(f=>f.type==='ORIGINAL_ENTITLEMENT_INACTIVE').map(f=>[f.scope,f]));
  // A known accepted admission is decisive even if a different required
  // scope is missing. Check every bound passenger before returning on a gap.
  if(extraction.obligations.some(obligation=>obligation.passengerIds.some(passengerId=>facts.get(passengerId)?.details?.decision==='CONSUMED')))return freeze({status:'DEFERRED',reasonCode:'ORIGINAL_ENTITLEMENT_CONSUMED'});
  for (const obligation of extraction.obligations) {
    for (const passengerId of obligation.passengerIds) {
      if (facts.get(passengerId)?.details?.decision === 'CONSUMED') return freeze({ status:'DEFERRED', reasonCode:'ORIGINAL_ENTITLEMENT_CONSUMED' });
      const scope = facts.get(passengerId)?.details?.scopeResults?.find(x=>x.departureId===obligation.departureId && x.gateId===obligation.gateId);
      const device = scope?.devices?.find(x=>x.deviceId===obligation.deviceId);
      if (!scope || scope.status !== 'VERIFIED_INACTIVE' || scope.matchingAdmission !== 'ABSENT_IN_VALID_FINAL_SET' || !device || device.deviceStatus !== 'ACTIVE' || device.keyId !== obligation.keyId || device.epoch !== obligation.epoch || device.acceptedSequence < obligation.acceptedSequence || device.acceptedSequence === obligation.acceptedSequence && device.acceptedHistoryHead !== obligation.acceptedHistoryHead || device.checkpoint.status !== 'VALID' || device.closure.status !== 'ACCEPTED') return freeze({ status:'DEFERRED', reasonCode:'REQUIRED_SIGNED_OUTCOME_NOT_ESTABLISHED' });
    }
  }
  try {
    const certificate = buildRecoveryCertificate({ trustedEvidence:context, candidate });
    const verification = verifyRecoveryCertificate({ certificate, trustedEvidence:context, evaluatedAt });
    return freeze({ status:verification.status === 'VERIFIED_FEASIBLE' ? 'VERIFIED' : 'DEFERRED', reasonCode:verification.status, verification, certificateDigest:certificate.certificateDigest });
  } catch (error) { return freeze({ status:'DEFERRED', reasonCode:error.code ?? 'CERTIFICATE_CONSTRUCTION_FAILED' }); }
}
