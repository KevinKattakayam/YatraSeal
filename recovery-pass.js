import { createHash, randomUUID, sign, verify, createPublicKey } from 'node:crypto';
import { canonical } from './shared.js';
import { evaluatePassengerRecoveryEligibility, getPassengerRecoveryAuthorization } from './passenger-recovery/authorization.js';
import { recoveryPoolAvailability } from './recovery-pool.js';

export const RECOVERY_PASS_DOMAIN = 'YATRASEAL:PASSENGER-RECOVERY:V1';
export const RECOVERY_PASS_PROTOCOL = 'YATRASEAL_PASSENGER_RECOVERY_ENTITLEMENT';
export const RECOVERY_PASS_MAX_BYTES = 8192;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PASSENGER = /^PAX-[A-Z0-9][A-Z0-9_-]{0,59}$/;
const signable = payload => Buffer.from(`${RECOVERY_PASS_DOMAIN}\n${canonical(payload)}`);
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const opKey = id => `RECOVERY-PASS-OP#${id}`;
const passKey = id => `RECOVERY-PASS#${id}`;
const bindingKey = (authorizationId, passengerId) => `${authorizationId}#${passengerId}`;
const digestInput = input => hash({ operationId: input.operationId, authorizationId: input.authorizationId });
const asPublicKey = key => key?.type === 'public' ? key : createPublicKey(key);
export const recoveryIssuerKeyIdFor = privateOrPublicKey => `ed25519-${createHash('sha256').update(asPublicKey(privateOrPublicKey).export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 24)}`;

function result(errorCode, details = {}) { return { accepted: false, errorCode, ...details }; }
function maps(state) {
  state.recoveryPasses ||= {};
  state.recoveryPassOperations ||= {};
  state.recoveryPassBindings ||= {};
}
function expectedPayloadKeys() {
  return ['authorizationCommitRevision', 'authorizationId', 'capacityCommitmentId', 'domain', 'expiresAt', 'issuedAt', 'issuerKeyId', 'notBefore', 'originalDepartureId', 'originalPassId', 'passengerId', 'protocol', 'recoveryDepartureId', 'recoveryPassId', 'version'];
}
function validEnvelopeShape(envelope) {
  const p = envelope?.payload;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || !p || typeof p !== 'object' || Array.isArray(p) || typeof envelope.signature !== 'string') return false;
  if (Object.keys(p).sort().join('|') !== expectedPayloadKeys().sort().join('|')) return false;
  if (p.protocol !== RECOVERY_PASS_PROTOCOL || p.domain !== RECOVERY_PASS_DOMAIN || p.version !== 1 || !UUID.test(p.authorizationId || '') || !UUID.test(p.recoveryPassId || '') || !UUID.test(p.capacityCommitmentId?.replace(/^CAPACITYCOMMIT#/, '') || '') || p.capacityCommitmentId !== `CAPACITYCOMMIT#${p.authorizationId}` || !PASSENGER.test(p.passengerId || '') || typeof p.originalDepartureId !== 'string' || !/^DEMO-[A-Z0-9-]+$/.test(p.originalDepartureId) || typeof p.originalPassId !== 'string' || !/^YS-[A-Z0-9-]{4,40}$/.test(p.originalPassId) || p.recoveryDepartureId !== 'DEMO-RECOVERY-001' || typeof p.issuerKeyId !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(p.issuerKeyId) || !/^[0-9a-f]{64}$/.test(p.authorizationCommitRevision || '') || !Number.isSafeInteger(p.issuedAt) || !Number.isSafeInteger(p.notBefore) || !Number.isSafeInteger(p.expiresAt) || p.notBefore !== p.issuedAt || p.expiresAt <= p.notBefore || p.expiresAt - p.issuedAt > 24 * 60 * 60 * 1000) return false;
  try {
    if (Buffer.byteLength(canonical(envelope)) > RECOVERY_PASS_MAX_BYTES) return false;
    const signature = Buffer.from(envelope.signature, 'base64');
    return signature.length === 64 && signature.toString('base64') === envelope.signature;
  } catch { return false; }
}

export function issueRecoveryPasses(state, input, privateKey, issuerKeyId, issuerPublicKey, at = Date.now(), config) {
  maps(state);
  if (!input || typeof input !== 'object' || Array.isArray(input) || !UUID.test(input.operationId || '') || !UUID.test(input.authorizationId || '') || Object.keys(input).some(k => !['operationId', 'authorizationId'].includes(k)) || !Number.isSafeInteger(at) || !privateKey || typeof issuerKeyId !== 'string') return result('MALFORMED_RECOVERY_PASS_ISSUANCE');
  const requestDigest = digestInput(input), previous = state.recoveryPassOperations[input.operationId];
  if (previous) {
    if (previous.operationId !== input.operationId || previous.requestDigest !== requestDigest || previous.authorizationId !== input.authorizationId || !previous.result) return result('RECOVERY_PASS_OPERATION_ID_CONFLICT');
    const checked = validateIssuance(state, previous.authorizationId, previous.result, createPublicKey(privateKey));
    return checked.errorCode ? result('RECOVERY_PASS_STATE_INCONSISTENT') : { ...previous.result, retry: true };
  }
  const fetched = getPassengerRecoveryAuthorization(state, input.authorizationId);
  if (!fetched) return result('AUTHORIZATION_NOT_FOUND');
  if (!fetched.accepted) return result('AUTHORIZATION_STATE_INCONSISTENT');
  const authorization = state.passengerRecoveryAuthorizations[input.authorizationId];
  if (authorization.status !== 'AUTHORIZED_CAPACITY_COMMITTED' || authorization.passStatus !== 'NOT_ISSUED') return result(authorization.passStatus === 'ISSUED' ? 'RECOVERY_PASSES_ALREADY_ISSUED' : 'AUTHORIZATION_NOT_ISSUABLE');
  const operation = state.passengerRecoveryOperations[authorization.operationId];
  if (!operation || operation.authorizationId !== authorization.authorizationId || operation.requestDigest !== authorization.requestDigest || operation.result?.accepted !== true) return result('AUTHORIZATION_STATE_INCONSISTENT');
  const commitmentId = `CAPACITYCOMMIT#${authorization.authorizationId}`;
  if (authorization.capacity?.owner !== 'CENTRAL_RECOVERY' || authorization.capacity?.departureId !== authorization.recoveryDepartureId || authorization.capacity?.seats !== authorization.passengers.length || authorization.recoveryDepartureId !== 'DEMO-RECOVERY-001' || !authorization.commitRevision || !authorization.passengers.length || authorization.passengers.some(p => p.recoveryDepartureId !== authorization.recoveryDepartureId || p.entitlementStatus !== 'PROVABLY_INACTIVE')) return result('AUTHORIZATION_CAPACITY_COMMITMENT_INVALID');
  const members = authorization.passengers.map(p => p.passengerId), unique = new Set(members);
  if (unique.size !== members.length || authorization.groups.some(group => group.groupPolicy === 'KEEP_TOGETHER' && group.authorizedPassengerIds.length !== group.passengerIds.length) || authorization.groups.flatMap(g => g.authorizedPassengerIds).length !== members.length || authorization.passengers.some(person => !authorization.groups.some(group => group.authorizedPassengerIds.includes(person.passengerId) && group.requestId === person.groupId && group.groupPolicy === person.groupPolicy))) return result('AUTHORIZATION_GROUP_STATE_INVALID');
  if (Object.values(state.recoveryPassBindings).some(binding => binding.authorizationId === authorization.authorizationId || members.includes(binding.passengerId))) return result('RECOVERY_PASS_ALREADY_BOUND');
  if (authorization.passengers.some(person => !person.originalEnvelope)) return result('ORIGINAL_ENTITLEMENT_EVIDENCE_MISSING');
  const currentPool = recoveryPoolAvailability(state, config, authorization.recoveryDepartureId);
  if (!currentPool.eligible || !currentPool.conserved || currentPool.committed < authorization.capacity.seats) return result('RECOVERY_CAPACITY_NO_LONGER_ELIGIBLE');
  const currentEligibility = evaluatePassengerRecoveryEligibility(state, { entitlements: authorization.passengers.map(person => ({ passengerId: person.passengerId, envelope: person.originalEnvelope })) }, issuerPublicKey, { config, now: at });
  if (!currentEligibility.accepted) return result('ORIGINAL_ENTITLEMENT_REVALIDATION_UNAVAILABLE');
  const unsafe = currentEligibility.entitlements.find(person => person.status !== 'PROVABLY_INACTIVE');
  if (unsafe) return result(unsafe.status === 'CONSUMED' ? 'ORIGINAL_ENTITLEMENT_CONSUMED' : 'ORIGINAL_ENTITLEMENT_NOT_PROVABLY_INACTIVE', { passengerId: unsafe.passengerId, reasonCodes: unsafe.reasonCodes });
  const issuedAt = at, expiresAt = at + 24 * 60 * 60 * 1000;
  const passes = authorization.passengers.map(person => {
    const payload = {
      protocol: RECOVERY_PASS_PROTOCOL, version: 1, domain: RECOVERY_PASS_DOMAIN,
      recoveryPassId: randomUUID(), authorizationId: authorization.authorizationId,
      originalDepartureId: person.originalDepartureId, originalPassId: person.passId,
      recoveryDepartureId: person.recoveryDepartureId, passengerId: person.passengerId,
      capacityCommitmentId: commitmentId, authorizationCommitRevision: authorization.commitRevision,
      issuerKeyId, issuedAt, notBefore: issuedAt, expiresAt
    };
    return { payload, signature: sign(null, signable(payload), privateKey).toString('base64') };
  });
  if (passes.some(p => !validEnvelopeShape(p))) return result('RECOVERY_PASS_PAYLOAD_INVALID');
  const issued = { accepted: true, operationId: input.operationId, authorizationId: authorization.authorizationId, status: 'RECOVERY_PASSES_ISSUED_NOT_BOARDING', passStatus: 'ISSUED', issuedAt, passes };
  for (const envelope of passes) {
    const p = envelope.payload;
    state.recoveryPasses[p.recoveryPassId] = { schemaVersion: 1, recoveryPassId: p.recoveryPassId, authorizationId: p.authorizationId, passengerId: p.passengerId, operationId: input.operationId, payload: p, signature: envelope.signature };
    state.recoveryPassBindings[bindingKey(p.authorizationId, p.passengerId)] = { authorizationId: p.authorizationId, passengerId: p.passengerId, recoveryPassId: p.recoveryPassId, operationId: input.operationId };
  }
  state.recoveryPassOperations[input.operationId] = { operationId: input.operationId, authorizationId: input.authorizationId, requestDigest, result: issued };
  authorization.passStatus = 'ISSUED';
  operation.result.passStatus = 'ISSUED';
  const checked = validateIssuance(state, authorization.authorizationId, issued, createPublicKey(privateKey));
  if (checked.errorCode) throw Error(checked.errorCode);
  return issued;
}

function validateIssuance(state, authorizationId, resultValue, trustedIssuerKey = null) {
  const authorization = state.passengerRecoveryAuthorizations?.[authorizationId];
  if (!authorization || authorization.passStatus !== 'ISSUED' || resultValue?.authorizationId !== authorizationId || !Array.isArray(resultValue.passes) || resultValue.passes.length !== authorization.passengers.length || resultValue.status !== 'RECOVERY_PASSES_ISSUED_NOT_BOARDING') return { errorCode: 'RECOVERY_PASS_STATE_INCONSISTENT_HEADER' };
  const seen = new Set();
  for (const envelope of resultValue.passes) {
    if (!validEnvelopeShape(envelope)) return { errorCode: 'RECOVERY_PASS_STATE_INCONSISTENT_SHAPE' };
    const p = envelope.payload, person = authorization.passengers.find(x => x.passengerId === p.passengerId), record = state.recoveryPasses[p.recoveryPassId], binding = state.recoveryPassBindings[bindingKey(authorizationId, p.passengerId)];
    if (!person || seen.has(p.passengerId) || p.authorizationId !== authorizationId || p.originalDepartureId !== person.originalDepartureId || p.originalPassId !== person.passId || p.recoveryDepartureId !== person.recoveryDepartureId || p.capacityCommitmentId !== `CAPACITYCOMMIT#${authorizationId}` || p.authorizationCommitRevision !== authorization.commitRevision || record?.signature !== envelope.signature || canonical(record.payload) !== canonical(p) || binding?.recoveryPassId !== p.recoveryPassId || binding?.operationId !== resultValue.operationId || trustedIssuerKey && !verifyRecoveryPass(envelope, { [p.issuerKeyId]: trustedIssuerKey }, p.notBefore).authentic) return { errorCode: 'RECOVERY_PASS_STATE_INCONSISTENT' };
    seen.add(p.passengerId);
  }
  if (seen.size !== authorization.passengers.length) return { errorCode: 'RECOVERY_PASS_STATE_INCONSISTENT_COUNT' };
  return { authorization };
}

export function getRecoveryPassIssuance(state, authorizationId, trustedIssuerKey = null) {
  const authorization = state.passengerRecoveryAuthorizations?.[authorizationId];
  if (!authorization) return null;
  if (authorization.passStatus !== 'ISSUED') return { accepted: true, authorizationId, passStatus: 'NOT_ISSUED', passes: [] };
  const receipt = Object.values(state.recoveryPassOperations || {}).find(row => row.authorizationId === authorizationId);
  if (!trustedIssuerKey) return result('RECOVERY_PASS_ISSUER_KEY_REQUIRED');
  const checked = receipt && validateIssuance(state, authorizationId, receipt.result, asPublicKey(trustedIssuerKey));
  return checked && !checked.errorCode ? structuredClone(receipt.result) : result('RECOVERY_PASS_STATE_INCONSISTENT');
}

export function verifyRecoveryPass(envelope, trustedIssuerKeys, now = Date.now()) {
  if (!validEnvelopeShape(envelope)) return { authentic: false, admissionEligible: false, errorCode: 'MALFORMED_RECOVERY_PASS' };
  const { payload } = envelope, trusted = trustedIssuerKeys instanceof Map ? trustedIssuerKeys.get(payload.issuerKeyId) : trustedIssuerKeys?.[payload.issuerKeyId];
  if (!trusted) return { authentic: false, admissionEligible: false, errorCode: 'UNKNOWN_RECOVERY_ISSUER' };
  let authentic = false;
  try { authentic = verify(null, signable(payload), asPublicKey(trusted), Buffer.from(envelope.signature, 'base64')); } catch { /* fail closed */ }
  if (!authentic) return { authentic: false, admissionEligible: false, errorCode: 'RECOVERY_PASS_SIGNATURE_INVALID' };
  if (!Number.isSafeInteger(now)) return { authentic: true, currentlyValid: false, admissionEligible: false, errorCode: 'INVALID_VERIFICATION_TIME' };
  if (now < payload.notBefore) return { authentic: true, currentlyValid: false, admissionEligible: false, errorCode: 'RECOVERY_PASS_NOT_YET_VALID' };
  if (now >= payload.expiresAt) return { authentic: true, currentlyValid: false, admissionEligible: false, errorCode: 'RECOVERY_PASS_EXPIRED' };
  return { authentic: true, currentlyValid: true, admissionEligible: false, status: 'AUTHENTIC_RECOVERY_PASS_NOT_BOARDING_CREDENTIAL', recoveryPassId: payload.recoveryPassId, authorizationId: payload.authorizationId, passengerId: payload.passengerId, recoveryDepartureId: payload.recoveryDepartureId };
}
