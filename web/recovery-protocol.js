import { canonical } from '../shared.js';

export const RECOVERY_PASS_DOMAIN = 'YATRASEAL:PASSENGER-RECOVERY:V1';
export const RECOVERY_PASS_PROTOCOL = 'YATRASEAL_PASSENGER_RECOVERY_ENTITLEMENT';
export const RECOVERY_HANDOFF_DOMAIN = 'YATRASEAL:RECOVERY_BOARDING_HANDOFF:V1';
export const RECOVERY_HANDOFF_PROTOCOL = 'YATRASEAL_RECOVERY_BOARDING_GRANT';
const passKeys = ['authorizationCommitRevision','authorizationId','capacityCommitmentId','domain','expiresAt','issuedAt','issuerKeyId','notBefore','originalDepartureId','originalPassId','passengerId','protocol','recoveryDepartureId','recoveryPassId','version'];
const grantKeys = ['authorizationCommitRevision','authorizationId','capacityCommitmentId','deviceId','domain','enrollmentEpoch','gateId','handoffId','issuerKeyId','issuedAt','operationId','originalDepartureId','originalPassId','ownershipId','ownershipRevision','passengerId','protocol','quantity','recoveryDepartureId','recoveryPassId','version'];
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const decode = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
const keyFrom = info => crypto.subtle.importKey('spki', decode(info.spki), 'Ed25519', false, ['verify']);
function keysAre(payload, keys) { return payload && typeof payload === 'object' && !Array.isArray(payload) && Object.keys(payload).sort().join('|') === keys.slice().sort().join('|'); }
async function signatureOk(envelope, info, domain) {
  if (!info?.spki || typeof envelope?.signature !== 'string') return false;
  try { return await crypto.subtle.verify('Ed25519', await keyFrom(info), decode(envelope.signature), new TextEncoder().encode(`${domain}\n${canonical(envelope.payload)}`)); } catch { return false; }
}
export async function verifyRecoveryPassWeb(envelope, keyInfo, now = Date.now()) {
  const p = envelope?.payload;
  if (!keysAre(p, passKeys) || p.protocol !== RECOVERY_PASS_PROTOCOL || p.domain !== RECOVERY_PASS_DOMAIN || p.version !== 1 || !uuid(p.authorizationId) || !uuid(p.recoveryPassId) || p.capacityCommitmentId !== `CAPACITYCOMMIT#${p.authorizationId}` || p.recoveryDepartureId !== 'DEMO-RECOVERY-001' || p.originalDepartureId !== 'DEMO-WINTER-001' || !/^PAX-[A-Z0-9][A-Z0-9_-]{0,59}$/.test(p.passengerId || '') || !/^YS-[A-Z0-9-]{4,40}$/.test(p.originalPassId || '') || p.issuerKeyId !== keyInfo?.recoveryKeyId || !Number.isSafeInteger(p.issuedAt) || p.notBefore !== p.issuedAt || !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= p.notBefore || !/^[0-9a-f]{64}$/.test(p.authorizationCommitRevision || '') || !Number.isSafeInteger(now)) return { authentic: false, errorCode: 'MALFORMED_OR_OUT_OF_SCOPE_RECOVERY_PASS' };
  if (!await signatureOk(envelope, keyInfo, RECOVERY_PASS_DOMAIN)) return { authentic: false, errorCode: 'RECOVERY_PASS_SIGNATURE_INVALID' };
  if (now < p.notBefore) return { authentic: true, currentlyValid: false, errorCode: 'RECOVERY_PASS_NOT_YET_VALID' };
  if (now >= p.expiresAt) return { authentic: true, currentlyValid: false, errorCode: 'RECOVERY_PASS_EXPIRED' };
  return { authentic: true, currentlyValid: true, admissionEligible: false };
}
export async function verifyRecoveryHandoffGrantWeb(grant, keyInfo) {
  const p = grant?.payload;
  if (!keysAre(p, grantKeys) || p.protocol !== RECOVERY_HANDOFF_PROTOCOL || p.domain !== RECOVERY_HANDOFF_DOMAIN || p.version !== 1 || !uuid(p.handoffId) || !uuid(p.operationId) || !uuid(p.authorizationId) || !uuid(p.deviceId) || !uuid(p.ownershipId) || !uuid(p.recoveryPassId) || p.capacityCommitmentId !== `CAPACITYCOMMIT#${p.authorizationId}` || p.originalDepartureId !== 'DEMO-WINTER-001' || p.recoveryDepartureId !== 'DEMO-RECOVERY-001' || !/^PAX-[A-Z0-9][A-Z0-9_-]{0,59}$/.test(p.passengerId || '') || !/^YS-[A-Z0-9-]{4,40}$/.test(p.originalPassId || '') || !/^[A-Z][A-Z0-9-]*$/.test(p.gateId || '') || !Number.isSafeInteger(p.enrollmentEpoch) || p.enrollmentEpoch < 1 || p.quantity !== 1 || !/^[0-9a-f]{64}$/.test(p.authorizationCommitRevision || '') || !/^[0-9a-f]{64}$/.test(p.ownershipRevision || '') || p.issuerKeyId !== keyInfo?.recoveryKeyId || !Number.isSafeInteger(p.issuedAt)) return { authentic: false, errorCode: 'MALFORMED_RECOVERY_HANDOFF_GRANT' };
  if (!await signatureOk(grant, keyInfo, RECOVERY_HANDOFF_DOMAIN)) return { authentic: false, errorCode: 'RECOVERY_HANDOFF_SIGNATURE_INVALID' };
  return { authentic: true };
}
export function recoveryGrantMatchesPass(grant, pass, device) {
  const p = grant?.payload, q = pass?.payload;
  return !!(p && q && p.authorizationId === q.authorizationId && p.recoveryPassId === q.recoveryPassId && p.originalPassId === q.originalPassId && p.passengerId === q.passengerId && p.recoveryDepartureId === q.recoveryDepartureId && p.capacityCommitmentId === q.capacityCommitmentId && p.gateId === device?.gateId && p.deviceId === device?.deviceId && p.recoveryDepartureId === device?.departureId && p.enrollmentEpoch === device?.enrollmentRevision);
}

// An activated right is durable browser state, not a trust anchor. Re-check
// every binding against both signed envelopes before it can authorize a scan.
export function recoveryRightMatchesPass(right, scannedPass, device) {
  const grant = right?.grant, p = grant?.payload, q = scannedPass?.payload;
  return !!(right && right.status === 'ACTIVATED' && p && q &&
    right.recoveryPassId === q.recoveryPassId &&
    right.authorizationId === p.authorizationId && q.authorizationId === p.authorizationId &&
    right.capacityCommitmentId === p.capacityCommitmentId && q.capacityCommitmentId === p.capacityCommitmentId &&
    right.handoffId === p.handoffId && right.ownershipId === p.ownershipId &&
    p.recoveryPassId === q.recoveryPassId && p.passengerId === q.passengerId &&
    p.originalPassId === q.originalPassId && p.recoveryDepartureId === q.recoveryDepartureId &&
    recoveryGrantMatchesPass(grant, scannedPass, device) &&
    canonical(right.pass) === canonical(scannedPass));
}
