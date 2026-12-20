import { composeTrustedV3Evidence, assertTrustedEvidenceContext } from './trusted-evidence.js';
import { buildRecoveryCertificate } from './certificate-builder.js';
import { verifyRecoveryCertificate } from './certificate-verifier.js';
import { createVerificationArtifact, verifyVerificationArtifact } from './verification-audit.js';

export async function composeRecoveryVerification({ repository, departureId, entitlements, trustedIssuerKeys, trustedHandoffKeys, evaluatedAt }) {
  return composeTrustedV3Evidence({ repository, departureId, entitlements, trustedIssuerKeys, trustedHandoffKeys, evaluatedAt });
}
export function constructFeasibilityCertificate({ trustedEvidence, candidate }) {
  assertTrustedEvidenceContext(trustedEvidence);
  return buildRecoveryCertificate({ trustedEvidence, candidate });
}
export function independentlyVerifyCertificate(input) { return verifyRecoveryCertificate(input); }
export function exportVerificationEvidence(result) { return createVerificationArtifact(result); }
export { verifyVerificationArtifact };
