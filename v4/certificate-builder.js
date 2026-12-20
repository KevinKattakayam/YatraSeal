import { certificateDigest, evidenceDigest, canonicalCertificateValue, assertCertificateSize } from './certificate-canonical.js';
import { PCPR_SCHEMA, PCPR_VERSION, MAX_CERTIFICATE_VALIDITY_MS, validateCandidate } from './certificate-schema.js';
import { assertTrustedEvidenceContext } from './trusted-evidence.js';

const hashAssignment = assignment => evidenceDigest({ assignment });
const sorted = rows => [...rows].sort((a, b) => a.passengerId.localeCompare(b.passengerId));

export function buildRecoveryCertificate({ trustedEvidence, candidate }) {
  const context = assertTrustedEvidenceContext(trustedEvidence);
  const error = validateCandidate(candidate);
  if (error) throw Object.assign(new Error(error), { code: error });
  if (candidate.departureId !== context.departureId) throw Object.assign(new Error('WRONG_DEPARTURE'), { code: 'WRONG_DEPARTURE' });
  if (candidate.validUntil <= context.evaluatedAt || candidate.validUntil - context.evaluatedAt > MAX_CERTIFICATE_VALIDITY_MS) throw Object.assign(new Error('CERTIFICATE_VALIDITY_POLICY_INVALID'), { code: 'CERTIFICATE_VALIDITY_POLICY_INVALID' });
  const assignments = sorted(candidate.assignments.map(x => ({ ...x })));
  const groups = [...candidate.groups].map(g => ({ groupId: g.groupId, policy: g.policy, members: [...g.members].sort() })).sort((a,b)=>a.groupId.localeCompare(b.groupId));
  const unassignedPassengerIds = [...candidate.unassignedPassengerIds].sort();
  const constraints = [...candidate.constraints].map(c => ({ ...c, requiredAssistance: [...c.requiredAssistance].sort(), availableAssistance: [...c.availableAssistance].sort() })).sort((a,b)=>a.passengerId.localeCompare(b.passengerId));
  const capacityBinding = {
    ownershipRevision: context.revisions.ownership,
    recoveryPoolRevision: context.revisions.recoveryPool,
    availableLowerBound: context.v3.pool.available,
    assignedSeats: assignments.length
  };
  const evidenceBinding = {
    evidenceDigest: context.evidenceDigest,
    repositoryRevision: context.revisions.repositorySnapshot,
    operationalRevision: context.revisions.operational,
    evidenceRevision: context.revisions.evidence,
    trustAnchorRevision: context.revisions.trustAnchors
  };
  const certificate = {
    schema: PCPR_SCHEMA, version: PCPR_VERSION, decisionId: candidate.decisionId,
    departureId: candidate.departureId, issuedAt: context.evaluatedAt,
    validUntil: candidate.validUntil, assignment: assignments,
    assignmentDigest: hashAssignment(assignments), groups, unassignedPassengerIds,
    constraints, capacityBinding, evidenceBinding, deviceScope: candidate.deviceScope,
    verificationScope: {
      kind: 'READ_ONLY_FEASIBILITY',
      limitations: [
        'Feasibility is bound to one queue-serialized LocalRepository snapshot and is not a commit authorization.',
        'Accessibility and temporal constraints are checked as declared scenario constraints; V3 has no authoritative passenger-needs source.',
        'Passenger identity/group membership is synthetic and structurally checked, not physically authenticated.',
        'No optimality, admission, travel, or distributed snapshot guarantee is established.'
      ]
    }
  };
  assertCertificateSize(certificate);
  certificate.certificateDigest = certificateDigest(certificate);
  return Object.freeze(JSON.parse(canonicalCertificateValue(certificate)));
}
