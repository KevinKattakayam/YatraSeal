import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { validChallenge, verifyEnrollment } from './gate-identity.js';

export const deviceKey = id => `DEVICE#${id}`;
export const challengeKey = id => `CHALLENGE#${id}`;
export const deviceKeyId = spki => `gate-${createHash('sha256').update(spki).digest('hex').slice(0, 24)}`;
export function newChallenge({ deviceId, gateId, departureId }, now = Date.now(), config, configurationIdentity) {
  const challenge = { challengeId: randomUUID(), deviceId, gateId, departureId, enrollmentRevision: 1, nonce: randomBytes(32).toString('hex'), expiresAt: new Date(now + 300000).toISOString(), status: 'ISSUED', ...(configurationIdentity ? { configurationIdentity } : {}) };
  if (!validChallenge(challenge,config)) throw Error('INVALID_ENROLLMENT_SCOPE');
  return challenge;
}
export function newReplacementChallenge(state, { deviceId, gateId, departureId, recoveryId, ownershipId }, now = Date.now()) {
  const recovery = state.recoveryCases?.[recoveryId], original = state.devices?.[recovery?.deviceId];
  if (!recovery || recovery.departureId !== departureId || recovery.gateId !== gateId || !original || original.status === 'ACTIVE' || ['RECOVERED', 'CLOSED'].includes(recovery.status) || Object.values(state.devices || {}).some(d => d.recoveryId === recoveryId)) throw Error('REPLACEMENT_ENROLLMENT_BLOCKED');
  const challenge = { ...newChallenge({ deviceId, gateId, departureId }, now), enrollmentRevision: original.enrollmentRevision + 1, recoveryId, ownershipId };
  if (!validChallenge(challenge)) throw Error('INVALID_ENROLLMENT_SCOPE');
  return challenge;
}
export async function enrollDevice(state, challengeId, publicKey, proof, now = Date.now(), config) {
  const c = state.challenges?.[challengeId];
  if (!c || c.status !== 'ISSUED' || !validChallenge(c,config) || Date.parse(c.expiresAt) <= now) throw Error('ENROLLMENT_CHALLENGE_UNAVAILABLE');
  if (typeof publicKey !== 'string' || publicKey.length > 256 || !await verifyEnrollment(c, proof, publicKey)) throw Error('ENROLLMENT_PROOF_INVALID');
  state.devices ||= {};
  if (state.devices[c.deviceId] || c.enrollmentRevision === 1 && Object.values(state.devices).some(d => d.departureId === c.departureId && d.gateId === c.gateId)) throw Error('GATE_DEVICE_ALREADY_ENROLLED');
  if (c.enrollmentRevision > 1) { const recovery = state.recoveryCases?.[c.recoveryId], original = state.devices?.[recovery?.deviceId]; if (!recovery || ['RECOVERED', 'CLOSED'].includes(recovery.status) || !original || original.status === 'ACTIVE' || recovery.gateId !== c.gateId || recovery.departureId !== c.departureId || c.enrollmentRevision !== original.enrollmentRevision + 1 || Object.values(state.devices).some(d => d.recoveryId === c.recoveryId)) throw Error('REPLACEMENT_ENROLLMENT_BLOCKED'); }
  const row = { deviceId: c.deviceId, gateId: c.gateId, departureId: c.departureId, enrollmentRevision: c.enrollmentRevision, ...(c.configurationIdentity ? { configurationIdentity:c.configurationIdentity } : {}), ...(c.storeId ? { storeId:c.storeId } : {}), ownershipId: c.ownershipId ?? null, recoveryId: c.recoveryId ?? null, baseAllocation: c.enrollmentRevision > 1 ? 0 : null, keyId: deviceKeyId(publicKey), publicKey, status: c.enrollmentRevision > 1 ? 'PENDING_REPLACEMENT' : 'ACTIVE', sequence: 0, digest: null, allocationRevision: 0, lastCheckpoint: null, lastSync: null, enrolledAt: new Date(now).toISOString() };
  state.devices[c.deviceId] = row; c.status = 'CONSUMED';
  if (c.enrollmentRevision > 1) state.recoveryCases[c.recoveryId].replacement = { deviceId: c.deviceId, ownershipId: c.ownershipId, enrollmentEpoch: c.enrollmentRevision, status: 'ENROLLED_ZERO_ALLOCATION', grantId: null };
  return { ...row };
}
export function changeDeviceStatus(state, deviceId, status) {
  if (!['REVIEW_REQUIRED', 'QUARANTINED', 'RETIRED'].includes(status)) throw Error('INVALID_DEVICE_STATUS');
  const row = state.devices?.[deviceId]; if (!row) throw Error('UNKNOWN_DEVICE');
  if (row.status === 'RETIRED' || (row.status === 'QUARANTINED' && status === 'REVIEW_REQUIRED')) throw Error('INVALID_DEVICE_TRANSITION');
  row.status = status; return { ...row };
}
export const publicDevice = device => device && { ...Object.fromEntries(['deviceId', 'gateId', 'departureId', 'enrollmentRevision', 'ownershipId', 'recoveryId', 'baseAllocation', 'keyId', 'publicKey', 'status', 'closed', 'sequence', 'digest', 'allocationRevision', 'lastCheckpoint', 'lastSync', 'enrolledAt'].map(k => [k, device[k] ?? null])), ...(device.configurationIdentity ? {configurationIdentity:device.configurationIdentity} : {}), ...(device.storeId ? {storeId:device.storeId} : {}) };
