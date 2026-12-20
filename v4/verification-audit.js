import { createHash } from 'node:crypto';
import { canonicalCertificateValue } from './certificate-canonical.js';

export const VERIFICATION_ARTIFACT_SCHEMA = 'YATRASEAL_V4_PCPR_VERIFICATION_ARTIFACT';
const DOMAIN = 'YATRASEAL:V4:PCPR:VERIFICATION-ARTIFACT:1\n';
export function createVerificationArtifact(result) {
  if (!result || result.schema !== 'YATRASEAL_V4_PCPR_VERIFICATION_RESULT' || typeof result.status !== 'string') throw Object.assign(new Error('VERIFICATION_RESULT_REQUIRED'),{code:'VERIFICATION_RESULT_REQUIRED'});
  const artifact = { schema:VERIFICATION_ARTIFACT_SCHEMA, version:1, certificateDigest:result.certificateDigest, trustedEvidenceDigest:result.trustedEvidenceDigest, status:result.status, verificationScope:result.verificationScope, evaluatedRevisions:result.evaluatedRevisions, evaluatedConstraints:result.evaluatedConstraints, failedConstraintIds:result.failedConstraintIds, missingEvidenceObligations:result.missingEvidenceObligations, verifierVersion:result.verifierVersion };
  const bytes = DOMAIN + canonicalCertificateValue(artifact);
  return Object.freeze({ ...artifact, artifactDigest:createHash('sha256').update(bytes,'utf8').digest('hex') });
}
export function verifyVerificationArtifact(artifact) {
  if (!artifact || artifact.schema !== VERIFICATION_ARTIFACT_SCHEMA || artifact.version !== 1 || !/^[0-9a-f]{64}$/.test(artifact.artifactDigest || '')) return { valid:false, errorCode:'VERIFICATION_ARTIFACT_MALFORMED' };
  const { artifactDigest, ...body } = artifact;
  const expected = createHash('sha256').update(DOMAIN + canonicalCertificateValue(body),'utf8').digest('hex');
  return expected === artifactDigest ? { valid:true, integrity:'DIGEST_MATCH_ONLY', authenticity:'NOT_ESTABLISHED' } : { valid:false, errorCode:'VERIFICATION_ARTIFACT_DIGEST_MISMATCH' };
}
