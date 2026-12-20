import { sign } from 'node:crypto';
import { CONFIG, departure } from './config.js';
import { canonical } from './shared.js';
import { REPLACEMENT_DOMAIN, verifyReplacementGrant } from './replacement-format.js';

const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
export { REPLACEMENT_DOMAIN, verifyReplacementGrant };
export function replacementPayload(request, device, recovery, config = CONFIG) {
  const d = departure(config, request?.departureId);
  if (!d || !uuid(request?.grantId) || !uuid(request?.ownershipId) || !uuid(request?.deviceId) || !uuid(request?.recoveryId) || request?.gateId !== device?.gateId || request.departureId !== device.departureId || request.deviceId !== device.deviceId || request.recoveryId !== recovery?.recoveryId || request.gateId !== recovery.gateId || request.departureId !== recovery.departureId || recovery.deviceId === device.deviceId || recovery.replacement?.deviceId !== device.deviceId || recovery.replacement.ownershipId !== request.ownershipId || recovery.replacement.status !== 'ENROLLED_ZERO_ALLOCATION' && recovery.replacement.grantId !== request.grantId || device.status !== 'PENDING_REPLACEMENT' || device.enrollmentRevision < 2 || device.ownershipId !== request.ownershipId || !Number.isSafeInteger(request.amount) || request.amount < 1 || request.amount > d.capacity || !Number.isSafeInteger(request.allocationRevision) || request.allocationRevision !== 1 || request.source?.kind !== 'UNALLOCATED' || Object.keys(request.source).length !== 1) throw Error('INVALID_REPLACEMENT_REQUEST');
  if (['RECOVERED', 'CLOSED'].includes(recovery.status)) throw Error('RECOVERY_CASE_NOT_OPEN');
  return { schemaVersion: 2, grantId: request.grantId, departureId: request.departureId, gateId: request.gateId, deviceId: request.deviceId, enrollmentEpoch: device.enrollmentRevision, ownershipId: request.ownershipId, recoveryId: request.recoveryId, source: { kind: 'UNALLOCATED', poolId: request.departureId }, amount: request.amount, allocationRevision: request.allocationRevision, issuerKeyId: 'demo-1' };
}
export function unallocatedBalance(config = CONFIG, departureId = 'DEMO-WINTER-001', grants = []) {
  const d = departure(config, departureId); if (!d) throw Error('UNKNOWN_DEPARTURE');
  const original = d.gates.reduce((n, g) => n + g.allocation, 0);
  const reserved = grants.filter(g => g.payload?.departureId === departureId && ['COMMITTED_UNACTIVATED', 'ACTIVATION_CONFIRMED'].includes(g.status)).reduce((n, g) => n + g.payload.amount, 0);
  return { capacity: d.capacity, original, reserved, available: d.capacity - original - (d.recoveryPool || 0) - reserved, recoveryPool: d.recoveryPool || 0, conserved: original + (d.recoveryPool || 0) + reserved <= d.capacity };
}
export function commitReplacement(state, request, device, recovery, privateKey, at, config = CONFIG) {
  state.replacementGrants ||= {};
  const payload = replacementPayload(request, device, recovery, config);
  const prior = state.replacementGrants[payload.grantId];
  if (prior) { if (canonical(prior.payload) !== canonical(payload)) throw Error('REPLACEMENT_GRANT_ID_CONFLICT'); return { ...prior, retry: true }; }
  if (Object.values(state.replacementGrants).some(g => g.payload.deviceId === payload.deviceId || g.payload.ownershipId === payload.ownershipId)) throw Error('REPLACEMENT_DEVICE_ALREADY_FUNDED');
  if (unallocatedBalance(config, payload.departureId, Object.values(state.replacementGrants)).available < payload.amount) throw Error('INDEPENDENT_CAPACITY_UNAVAILABLE');
  if (!privateKey) throw Error('ISSUER_KEY_UNAVAILABLE');
  const signature = sign(null, Buffer.from(REPLACEMENT_DOMAIN + canonical(payload)), privateKey).toString('base64');
  const row = { payload, signature, status: 'COMMITTED_UNACTIVATED', committedAt: at, activation: null };
  state.replacementGrants[payload.grantId] = row;
  recovery.replacement = { deviceId: payload.deviceId, ownershipId: payload.ownershipId, enrollmentEpoch: payload.enrollmentEpoch, status: 'GRANT_COMMITTED_UNACTIVATED', grantId: payload.grantId };
  return row;
}
