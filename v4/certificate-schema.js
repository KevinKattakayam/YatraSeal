import { CERTIFICATE_LIMITS, assertCertificateSize } from './certificate-canonical.js';

export const PCPR_SCHEMA = 'YATRASEAL_V4_PCPR_FEASIBILITY_CERTIFICATE';
export const PCPR_VERSION = 1;
export const MAX_CERTIFICATE_VALIDITY_MS = 30 * 60 * 1000;
export const PCPR_VERIFIER_VERSION = 'v4-m2.1';
const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PASSENGER = /^PAX-[A-Z0-9][A-Z0-9_-]{0,59}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hasExactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join('|') === [...keys].sort().join('|');
const sorted = (items, key) => items.every((x, i) => i === 0 || key(items[i - 1]) < key(x));

export function validateCandidate(candidate) {
  if (!hasExactKeys(candidate, ['decisionId','departureId','assignments','groups','unassignedPassengerIds','constraints','deviceScope','validUntil'])) return 'CERTIFICATE_MALFORMED';
  if (!UUID.test(candidate.decisionId || '') || !IDENT.test(candidate.departureId || '') || !Array.isArray(candidate.assignments) || candidate.assignments.length > CERTIFICATE_LIMITS.assignments || !Array.isArray(candidate.groups) || candidate.groups.length > CERTIFICATE_LIMITS.groups || !Array.isArray(candidate.unassignedPassengerIds) || candidate.unassignedPassengerIds.length > CERTIFICATE_LIMITS.assignments || !Array.isArray(candidate.constraints) || candidate.constraints.length > CERTIFICATE_LIMITS.constraints) return 'CERTIFICATE_MALFORMED';
  const seenPassengers = new Set(), seenEntitlements = new Set();
  for (const row of candidate.assignments) {
    if (!hasExactKeys(row, ['passengerId','originalEntitlementRef','recoveryDepartureId','groupId']) || !PASSENGER.test(row.passengerId || '') || !IDENT.test(row.originalEntitlementRef || '') || !IDENT.test(row.recoveryDepartureId || '') || row.groupId !== null && !IDENT.test(row.groupId || '') || seenPassengers.has(row.passengerId) || seenEntitlements.has(row.originalEntitlementRef)) return 'CERTIFICATE_MALFORMED';
    seenPassengers.add(row.passengerId); seenEntitlements.add(row.originalEntitlementRef);
  }
  if (new Set(candidate.unassignedPassengerIds).size !== candidate.unassignedPassengerIds.length || candidate.unassignedPassengerIds.some(x => !PASSENGER.test(x) || seenPassengers.has(x))) return 'CERTIFICATE_MALFORMED';
  if (!sorted(candidate.assignments, x => x.passengerId) || !sorted(candidate.groups, x => x.groupId) || !sorted(candidate.unassignedPassengerIds, x => x)) return 'CERTIFICATE_MALFORMED';
  const groupMembers = new Set();
  for (const group of candidate.groups) {
    if (!hasExactKeys(group, ['groupId','policy','members']) || !IDENT.test(group.groupId || '') || !['KEEP_TOGETHER','SPLIT_ALLOWED'].includes(group.policy) || !Array.isArray(group.members) || group.members.length < 1 || group.members.length > CERTIFICATE_LIMITS.groupMembers || new Set(group.members).size !== group.members.length || !sorted(group.members, x => x)) return 'CERTIFICATE_MALFORMED';
    for (const member of group.members) { if (!PASSENGER.test(member) || groupMembers.has(member)) return 'CERTIFICATE_MALFORMED'; groupMembers.add(member); }
  }
  if (candidate.assignments.some(x => !groupMembers.has(x.passengerId)) || candidate.unassignedPassengerIds.some(x => !groupMembers.has(x)) || [...groupMembers].some(x => !seenPassengers.has(x) && !candidate.unassignedPassengerIds.includes(x))) return 'GROUP_CONSTRAINT_VIOLATION';
  const constraintIds = new Set();
  for (const c of candidate.constraints) {
    if (!hasExactKeys(c, ['passengerId','readyAt','departureAt','deadline','maxWaitMs','requiredAssistance','availableAssistance'])) return 'CERTIFICATE_MALFORMED';
    if (!PASSENGER.test(c.passengerId || '') || constraintIds.has(c.passengerId) || ![c.readyAt,c.departureAt,c.deadline,c.maxWaitMs].every(Number.isSafeInteger) || c.readyAt < 0 || c.departureAt < 0 || c.deadline < 0 || c.maxWaitMs < 0 || !Array.isArray(c.requiredAssistance) || !Array.isArray(c.availableAssistance) || c.requiredAssistance.length > 64 || c.availableAssistance.length > 64 || [...c.requiredAssistance,...c.availableAssistance].some(x => !IDENT.test(x)) || new Set(c.requiredAssistance).size !== c.requiredAssistance.length || new Set(c.availableAssistance).size !== c.availableAssistance.length) return 'CERTIFICATE_MALFORMED';
    constraintIds.add(c.passengerId);
  }
  if (candidate.assignments.some(x => !constraintIds.has(x.passengerId))) return 'INSUFFICIENT_EVIDENCE';
  if (candidate.deviceScope !== null && (!hasExactKeys(candidate.deviceScope, ['gateId','deviceId','epoch','ownershipId']) || !IDENT.test(candidate.deviceScope.gateId || '') || !UUID.test(candidate.deviceScope.deviceId || '') || !Number.isSafeInteger(candidate.deviceScope.epoch) || candidate.deviceScope.epoch < 1 || candidate.deviceScope.ownershipId !== null && !UUID.test(candidate.deviceScope.ownershipId || ''))) return 'CERTIFICATE_MALFORMED';
  if (!Number.isSafeInteger(candidate.validUntil) || candidate.validUntil < 0) return 'CERTIFICATE_MALFORMED';
  try { assertCertificateSize(candidate); } catch (e) { return e.code === 'RESOURCE_LIMIT_EXCEEDED' ? e.code : 'CERTIFICATE_MALFORMED'; }
  return null;
}

export function validateCertificateShape(certificate) {
  if (!hasExactKeys(certificate, ['schema','version','decisionId','departureId','issuedAt','validUntil','assignment','assignmentDigest','groups','unassignedPassengerIds','constraints','capacityBinding','evidenceBinding','deviceScope','verificationScope','certificateDigest'])) return 'CERTIFICATE_MALFORMED';
  if (certificate.schema !== PCPR_SCHEMA) return 'CERTIFICATE_MALFORMED';
  if (certificate.version !== PCPR_VERSION) return 'UNSUPPORTED_VERSION';
  if (!UUID.test(certificate.decisionId || '') || !IDENT.test(certificate.departureId || '') || !Number.isSafeInteger(certificate.issuedAt) || certificate.issuedAt < 0 || !Number.isSafeInteger(certificate.validUntil) || certificate.validUntil <= certificate.issuedAt || certificate.validUntil - certificate.issuedAt > MAX_CERTIFICATE_VALIDITY_MS || !DIGEST.test(certificate.certificateDigest || '')) return 'CERTIFICATE_MALFORMED';
  const candidateError = validateCandidate({ decisionId: certificate.decisionId, departureId: certificate.departureId, assignments: certificate.assignment, groups: certificate.groups, unassignedPassengerIds: certificate.unassignedPassengerIds, constraints: certificate.constraints, deviceScope: certificate.deviceScope, validUntil: certificate.validUntil });
  if (candidateError) return candidateError;
  if (!DIGEST.test(certificate.assignmentDigest || '')) return 'CERTIFICATE_MALFORMED';
  if (!hasExactKeys(certificate.capacityBinding, ['ownershipRevision','recoveryPoolRevision','availableLowerBound','assignedSeats']) || !DIGEST.test(certificate.capacityBinding.ownershipRevision || '') || !DIGEST.test(certificate.capacityBinding.recoveryPoolRevision || '') || !Number.isSafeInteger(certificate.capacityBinding.availableLowerBound) || certificate.capacityBinding.availableLowerBound < 0 || !Number.isSafeInteger(certificate.capacityBinding.assignedSeats) || certificate.capacityBinding.assignedSeats < 0) return 'CERTIFICATE_MALFORMED';
  if (!hasExactKeys(certificate.evidenceBinding, ['evidenceDigest','repositoryRevision','operationalRevision','evidenceRevision','trustAnchorRevision']) || Object.values(certificate.evidenceBinding).some(x => !DIGEST.test(x || ''))) return 'CERTIFICATE_MALFORMED';
  if (!hasExactKeys(certificate.verificationScope, ['kind','limitations']) || certificate.verificationScope.kind !== 'READ_ONLY_FEASIBILITY' || !Array.isArray(certificate.verificationScope.limitations) || certificate.verificationScope.limitations.some(x => typeof x !== 'string')) return 'CERTIFICATE_MALFORMED';
  return null;
}

export { DIGEST, IDENT, PASSENGER, UUID };
