import { analyzeCapacityBounds } from './capacity-bounds.js';
import { evaluateSafeAction } from './safe-action.js';
import { assertTrustedEvidenceContext } from './trusted-evidence.js';
import { certificateDigest, evidenceDigest } from './certificate-canonical.js';
import { validateCertificateShape, PCPR_SCHEMA, PCPR_VERSION, PCPR_VERIFIER_VERSION } from './certificate-schema.js';

const result = (status, certificate, context, failed = [], missing = [], extra = {}) => Object.freeze({
  schema: 'YATRASEAL_V4_PCPR_VERIFICATION_RESULT', version: 1, status,
  verificationScope: certificate?.verificationScope ?? null,
  certificateDigest: certificate?.certificateDigest ?? null,
  trustedEvidenceDigest: context?.evidenceDigest ?? null,
  evaluatedRevisions: context?.revisions ?? null,
  evaluatedConstraints: Object.freeze(extra.evaluatedConstraints ?? []),
  failedConstraintIds: Object.freeze(failed), missingEvidenceObligations: Object.freeze(missing),
  explanatoryFacts: Object.freeze(extra.explanatoryFacts ?? []),
  resourceBudget: Object.freeze({ status: extra.budgetStatus ?? 'WITHIN_BOUNDS', limits: { certificateBytes: 65536, assignments: 20, evidenceFacts: 256, worldNodes: 10000, worldCount: 10000 } }),
  verifierVersion: PCPR_VERIFIER_VERSION,
  ...(extra.reasonCode ? { reasonCode: extra.reasonCode } : {}),
  ...(extra.deterministic === false ? { durationMs: extra.durationMs ?? null } : {})
});

function fail(status, code, c, context, failed = []) { return result(status, c, context, failed, [], { reasonCode: code }); }

export function verifyRecoveryCertificate({ certificate, trustedEvidence, evaluatedAt, backend = 'local', maxWorldNodes = 10000, maxWorlds = 10000 }) {
  let context;
  try { context = assertTrustedEvidenceContext(trustedEvidence); }
  catch { return result(backend === 'aws' ? 'UNSUPPORTED_BACKEND_CAPABILITY' : 'INVALID_EVIDENCE', certificate, null, [], [], { reasonCode: backend === 'aws' ? 'V4_TRUSTED_SNAPSHOT_UNSUPPORTED_AWS' : 'TRUSTED_EVIDENCE_CONTEXT_REQUIRED' }); }
  if (backend !== 'local') return fail('UNSUPPORTED_BACKEND_CAPABILITY','V4_TRUSTED_SNAPSHOT_UNSUPPORTED_AWS',certificate,context);
  if (!Number.isSafeInteger(evaluatedAt) || evaluatedAt < 0) return fail('INVALID_CERTIFICATE','EVALUATION_TIME_INVALID',certificate,context);
  if (!Number.isSafeInteger(maxWorldNodes) || maxWorldNodes < 1 || maxWorldNodes > 1000000 || !Number.isSafeInteger(maxWorlds) || maxWorlds < 1 || maxWorlds > 100000) return result('RESOURCE_LIMIT_EXCEEDED',certificate,context,[],[],{reasonCode:'WORLD_BUDGET_INVALID',budgetStatus:'REJECTED'});
  const shape = validateCertificateShape(certificate);
  if (shape === 'UNSUPPORTED_VERSION') return fail('UNSUPPORTED_VERSION',shape,certificate,context);
  if (shape) return fail(shape === 'RESOURCE_LIMIT_EXCEEDED' ? 'RESOURCE_LIMIT_EXCEEDED' : 'INVALID_CERTIFICATE',shape,certificate,context);
  try {
    if (certificateDigest(certificate) !== certificate.certificateDigest) return fail('INVALID_CERTIFICATE','CERTIFICATE_DIGEST_MISMATCH',certificate,context);
  } catch (error) { return fail(error.code === 'RESOURCE_LIMIT_EXCEEDED' ? 'RESOURCE_LIMIT_EXCEEDED' : 'INVALID_CERTIFICATE',error.code ?? 'CERTIFICATE_CANONICALIZATION_FAILED',certificate,context); }
  if (certificate.schema !== PCPR_SCHEMA || certificate.version !== PCPR_VERSION) return fail('UNSUPPORTED_VERSION','CERTIFICATE_VERSION_UNSUPPORTED',certificate,context);
  if (certificate.departureId !== context.departureId) return fail('INVALID_CERTIFICATE','WRONG_DEPARTURE',certificate,context,['departure']);
  if (certificate.issuedAt !== context.evaluatedAt || certificate.issuedAt > evaluatedAt || evaluatedAt >= certificate.validUntil) return fail('STALE_CERTIFICATE','CERTIFICATE_EXPIRED_OR_NOT_YET_VALID',certificate,context,['validity']);
  const binding = certificate.evidenceBinding;
  if (binding.evidenceDigest !== context.evidenceDigest || binding.repositoryRevision !== context.revisions.repositorySnapshot || binding.operationalRevision !== context.revisions.operational || binding.evidenceRevision !== context.revisions.evidence || binding.trustAnchorRevision !== context.revisions.trustAnchors || evidenceDigest(context.evidence) !== context.evidenceDigest) return fail('STALE_CERTIFICATE','TRUSTED_EVIDENCE_REVISION_MISMATCH',certificate,context,['evidence-revision']);
  if (certificate.capacityBinding.ownershipRevision !== context.revisions.ownership || certificate.capacityBinding.recoveryPoolRevision !== context.revisions.recoveryPool) return fail('STALE_CERTIFICATE','CAPACITY_REVISION_MISMATCH',certificate,context,['capacity-revision']);
  if (certificate.assignmentDigest !== evidenceDigest({ assignment: certificate.assignment })) return fail('INVALID_CERTIFICATE','ASSIGNMENT_DIGEST_MISMATCH',certificate,context,['assignment-digest']);
  const constraints = [], failures = [], missing = [];
  const entitlementByPassenger = new Map(context.entitlements.map(x => [x.passengerId, x]));
  const bindings = new Map((context.evidence?.facts ?? []).filter(x => x.type === 'ORIGINAL_ENTITLEMENT_INACTIVE').map(x => [x.scope, x]));
  const authorized = new Set((context.entitlements ?? []).filter(x => x.alreadyAuthorized).map(x => x.passengerId));
  for (const assignment of certificate.assignment) {
    const trusted = entitlementByPassenger.get(assignment.passengerId), fact = bindings.get(assignment.passengerId);
    if (!trusted || trusted.passId !== assignment.originalEntitlementRef || trusted.departureId == null) failures.push(`entitlement-binding:${assignment.passengerId}`);
    if (!fact) missing.push(`original-entitlement:${assignment.passengerId}`);
    else if (fact.status !== 'VERIFIED' || fact.details?.decision !== 'PROVABLY_INACTIVE') failures.push(`entitlement-inactive:${assignment.passengerId}`);
    if (authorized.has(assignment.passengerId)) failures.push(`duplicate-recovery-commitment:${assignment.passengerId}`);
    if (assignment.recoveryDepartureId !== context.departureId) failures.push(`recovery-departure:${assignment.passengerId}`);
  }
  if (failures.some(x => x.startsWith('entitlement-binding:'))) return fail('ENTITLEMENT_VIOLATION','TRUSTED_ENTITLEMENT_BINDING_MISMATCH',certificate,context,failures);
  if (failures.some(x => x.startsWith('duplicate-recovery-commitment:'))) return fail('ENTITLEMENT_VIOLATION','ENTITLEMENT_ALREADY_COMMITTED',certificate,context,failures);
  if (failures.some(x => x.startsWith('entitlement-inactive:'))) return fail('ENTITLEMENT_VIOLATION','ORIGINAL_ENTITLEMENT_NOT_PROVABLY_INACTIVE',certificate,context,failures);
  if (missing.length) return result('INSUFFICIENT_EVIDENCE',certificate,context,[],missing,{reasonCode:'ORIGINAL_ENTITLEMENT_EVIDENCE_MISSING'});
  if (failures.some(x => x.startsWith('recovery-departure:'))) return fail('INVALID_CERTIFICATE','WRONG_RECOVERY_DEPARTURE',certificate,context,failures);

  const groupByMember = new Map();
  for (const group of certificate.groups) for (const member of group.members) groupByMember.set(member, group);
  const assignedByGroup = new Map();
  for (const assignment of certificate.assignment) {
    const group = groupByMember.get(assignment.passengerId);
    if (!group || group.groupId !== assignment.groupId) failures.push(`group-binding:${assignment.passengerId}`);
    if (group) { if (!assignedByGroup.has(group.groupId)) assignedByGroup.set(group.groupId, []); assignedByGroup.get(group.groupId).push(assignment); }
  }
  for (const group of certificate.groups) {
    const assigned = assignedByGroup.get(group.groupId) ?? [];
    const deferred = group.members.filter(p => certificate.unassignedPassengerIds.includes(p));
    if (group.policy === 'KEEP_TOGETHER' && assigned.length && (assigned.length !== group.members.length || deferred.length)) failures.push(`keep-together:${group.groupId}`);
    if (group.policy === 'KEEP_TOGETHER' && assigned.length && new Set(assigned.map(x => x.recoveryDepartureId)).size !== 1) failures.push(`keep-together-departure:${group.groupId}`);
    if (group.members.some(p => !assigned.some(x => x.passengerId === p) && !deferred.includes(p))) failures.push(`group-member-coverage:${group.groupId}`);
  }
  if (failures.some(x => x.startsWith('group-') || x.startsWith('keep-together:'))) return fail('GROUP_CONSTRAINT_VIOLATION','GROUP_INTEGRITY_INVALID',certificate,context,failures);

  for (const c of certificate.constraints) {
    if (!certificate.assignment.some(x => x.passengerId === c.passengerId)) continue;
    const okTime = c.departureAt >= c.readyAt && c.departureAt <= c.deadline && c.departureAt - c.readyAt <= c.maxWaitMs;
    const available = new Set(c.availableAssistance);
    const okAccess = c.requiredAssistance.every(x => available.has(x));
    constraints.push({ id:`temporal:${c.passengerId}`, passed:okTime },{ id:`accessibility:${c.passengerId}`, passed:okAccess });
    if (!okTime) failures.push(`temporal:${c.passengerId}`);
    if (!okAccess) failures.push(`accessibility:${c.passengerId}`);
  }
  if (failures.some(x => x.startsWith('accessibility:'))) return result('ACCESSIBILITY_VIOLATION',certificate,context,failures,[],{reasonCode:'ACCESSIBILITY_CONSTRAINT_FAILED',evaluatedConstraints:constraints});
  if (failures.some(x => x.startsWith('temporal:'))) return result('TEMPORAL_CONSTRAINT_VIOLATION',certificate,context,failures,[],{reasonCode:'TEMPORAL_CONSTRAINT_FAILED',evaluatedConstraints:constraints});

  if (certificate.deviceScope) {
    const device = context.v3.deviceScopes.find(d => d.deviceId === certificate.deviceScope.deviceId);
    if (!device || device.status !== 'ACTIVE' || device.closed || device.gateId !== certificate.deviceScope.gateId || device.epoch !== certificate.deviceScope.epoch || (device.ownershipId ?? null) !== certificate.deviceScope.ownershipId) return fail('DEVICE_SCOPE_VIOLATION','DEVICE_EPOCH_OR_SCOPE_INVALID',certificate,context,['device-scope']);
  }
  let analyzed;
  try { analyzed = analyzeCapacityBounds(context.model,{maxNodes:maxWorldNodes,maxWorlds}); }
  catch (error) { return result('RESOURCE_LIMIT_EXCEEDED',certificate,context,[],[],{reasonCode:error.code ?? 'CAPACITY_ANALYSIS_BUDGET_INVALID',budgetStatus:'REJECTED'}); }
  if (analyzed.status === 'INCONSISTENT') return fail('CONTRADICTORY_EVIDENCE','NO_CONSISTENT_OPERATIONAL_WORLD',certificate,context,['ownership-worlds']);
  if (analyzed.status === 'INCOMPLETE' && (!analyzed.worldModel.worldCount || !analyzed.centralRecoveryFree || analyzed.unresolvedDependencies.length)) return result('INCOMPLETE_ANALYSIS',certificate,context,['ownership-worlds'],[],{reasonCode:'CAPACITY_ANALYSIS_INCOMPLETE',budgetStatus:'EXHAUSTED'});
  const assigned = certificate.assignment.length;
  const action = { type:'RECOVERY_CAPACITY_ASSIGNMENT', departureId:certificate.departureId, quantity:assigned, passengerIds:certificate.assignment.map(x=>x.passengerId) };
  if (assigned) {
    const safe = evaluateSafeAction(context.model,action,analyzed);
    if (!safe.safe) {
      const status = safe.status === 'INSUFFICIENT_EVIDENCE' ? 'INSUFFICIENT_EVIDENCE' : safe.status === 'CONTRADICTORY_EVIDENCE' ? 'CONTRADICTORY_EVIDENCE' : safe.status === 'STALE_STATE' ? 'STALE_CERTIFICATE' : safe.status === 'INCOMPLETE_ANALYSIS' ? 'INCOMPLETE_ANALYSIS' : 'CAPACITY_VIOLATION';
      return result(status,certificate,context,[...safe.reasonCodes],safe.obligations ?? [],{reasonCode:safe.reasonCodes[0] ?? 'CAPACITY_NOT_ROBUST'});
    }
  }
  if (certificate.capacityBinding.availableLowerBound !== analyzed.centralRecoveryFree?.lower || certificate.capacityBinding.assignedSeats !== assigned) return fail('STALE_CERTIFICATE','CAPACITY_CLAIM_MISMATCH',certificate,context,['capacity-binding']);
  return result('VERIFIED_FEASIBLE',certificate,context,[],[],{evaluatedConstraints:constraints,explanatoryFacts:[`Assignments: ${assigned}.`, `Robust central recovery lower bound: ${analyzed.centralRecoveryFree?.lower ?? 0}.`, 'Certificate is read-only feasibility evidence; V3 authorization remains commit authority.']});
}
