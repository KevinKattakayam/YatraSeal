import { canonical } from './shared.js';
import { departure } from './config.js';

const encoder = new TextEncoder();
const eventDomain = 'YATRASEAL:GATE_EVENT:2\n';
const enrollmentDomain = 'YATRASEAL:DEVICE_ENROLLMENT:1\n';
const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
const base64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unbase64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const digest = value => crypto.subtle.digest('SHA-256', encoder.encode(value)).then(hex);
const publicKey = spki => crypto.subtle.importKey('spki', unbase64(spki), 'Ed25519', false, ['verify']);
export const historyTypes = Object.freeze(['VERIFIED', 'MANUAL', 'OBSERVATION', 'CAPACITY_SURRENDER', 'GRANT_ACTIVATION', 'REPLACEMENT_ACTIVATION', 'RECOVERY_ACTIVATION', 'RECOVERY_VERIFIED', 'GATE_CLOSURE', 'CHECKPOINT']);
export async function createGateKeys() {
  const keys = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  return { privateKey: keys.privateKey, publicKey: base64(await crypto.subtle.exportKey('spki', keys.publicKey)) };
}
export const enrollmentMessage = challenge => enrollmentDomain + canonical({ challengeId: challenge.challengeId, nonce: challenge.nonce, deviceId: challenge.deviceId, gateId: challenge.gateId, departureId: challenge.departureId, enrollmentRevision: challenge.enrollmentRevision, ...(challenge.configurationIdentity ? { configurationIdentity:challenge.configurationIdentity } : {}), ...(challenge.storeId ? { storeId:challenge.storeId } : {}), ...(challenge.enrollmentRevision > 1 ? { recoveryId: challenge.recoveryId, ownershipId: challenge.ownershipId } : {}) });
export async function proveEnrollment(challenge, privateKey) { return base64(await crypto.subtle.sign('Ed25519', privateKey, encoder.encode(enrollmentMessage(challenge)))); }
export async function verifyEnrollment(challenge, proof, spki) { try { return await crypto.subtle.verify('Ed25519', await publicKey(spki), unbase64(proof), encoder.encode(enrollmentMessage(challenge))); } catch { return false; } }
export function validChallenge(c, config) {
  const d = config ? config.departures?.find(x=>x.id===c?.departureId) : departure(undefined, c?.departureId);
  return !!(c && uuid(c.challengeId) && uuid(c.deviceId) && d?.gates.some(g => g.id === c.gateId) && Number.isSafeInteger(c.enrollmentRevision) && c.enrollmentRevision >= 1 && (c.enrollmentRevision === 1 || uuid(c.recoveryId) && uuid(c.ownershipId)) && typeof c.nonce === 'string' && /^[0-9a-f]{64}$/.test(c.nonce) && Number.isFinite(Date.parse(c.expiresAt)));
}
export const eventBody = (identity, sequence, previousDigest, type, payload, allocationRevision) => ({ schemaVersion: 2, deviceId: identity.deviceId, keyId: identity.keyId, gateId: identity.gateId, departureId: identity.departureId, enrollmentRevision: identity.enrollmentRevision, eventId: payload.eventId, sequence, type, allocationRevision, payload, previousDigest });
export function validEventBody(body) {
  return !!(body?.schemaVersion === 2 && uuid(body.deviceId) && /^gate-[0-9a-f]{24}$/.test(body.keyId || '') && uuid(body.eventId) && departure(undefined, body.departureId)?.gates.some(g => g.id === body.gateId) && Number.isSafeInteger(body.enrollmentRevision) && body.enrollmentRevision >= 1 && Number.isSafeInteger(body.sequence) && body.sequence >= 1 && Number.isSafeInteger(body.allocationRevision) && body.allocationRevision >= 0 && historyTypes.includes(body.type) && (body.sequence === 1 ? body.previousDigest === null : /^[0-9a-f]{64}$/.test(body.previousDigest)) && body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) && body.payload.eventId === body.eventId);
}
export async function signHistoryEvent(identity, privateKey, sequence, previousDigest, type, payload, allocationRevision = 0) {
  const body = eventBody(identity, sequence, previousDigest, type, payload, allocationRevision);
  if (!validEventBody(body)) throw Error('MALFORMED_SIGNED_EVENT');
  const eventDigest = await digest(eventDomain + canonical(body));
  const signature = base64(await crypto.subtle.sign('Ed25519', privateKey, encoder.encode(eventDomain + eventDigest)));
  return { body, digest: eventDigest, signature };
}
export async function verifyHistoryEvent(record, device, { allowInactive = false } = {}) {
  const body = record?.body;
  if (!validEventBody(body) || typeof record.signature !== 'string' || !/^[0-9a-f]{64}$/.test(record.digest || '')) return 'MALFORMED_SIGNED_EVENT';
  if (!device) return 'UNKNOWN_DEVICE';
  if (device.status !== 'ACTIVE' && !allowInactive) return 'DEVICE_NOT_ACTIVE';
  if (body.deviceId !== device.deviceId || body.gateId !== device.gateId || body.departureId !== device.departureId || body.keyId !== device.keyId) return 'DEVICE_SCOPE_MISMATCH';
  if (body.enrollmentRevision !== device.enrollmentRevision) return 'ENROLLMENT_MISMATCH';
  if (await digest(eventDomain + canonical(body)) !== record.digest) return 'IMMUTABLE_EVENT_CONFLICT';
  try { return await crypto.subtle.verify('Ed25519', await publicKey(device.publicKey), unbase64(record.signature), encoder.encode(eventDomain + record.digest)) ? null : 'INVALID_SIGNATURE'; } catch { return 'INVALID_SIGNATURE'; }
}
export function historyDecision(head, record) {
  const b = record.body;
  if (b.sequence === head.sequence + 1 && b.previousDigest === head.digest) return 'VALID_EVENT';
  if (b.sequence > head.sequence + 1) return 'SEQUENCE_GAP';
  return 'HISTORY_DIVERGENCE';
}
export function localHistoryConsistent(workspace, records) {
  if (!workspace?.deviceId) return true;
  if (!Array.isArray(records)) return false;
  const chain = records.filter(r => r.gateId === workspace.gateId && r.departureId === workspace.departureId).sort((a, b) => a.record?.body?.sequence - b.record?.body?.sequence);
  if (chain.length !== (workspace.historySequence ?? 0)) return false;
  let head = null;
  for (let index = 0; index < chain.length; index++) { const r = chain[index]; if (r.record?.body?.deviceId !== workspace.deviceId || r.record.body.sequence !== index + 1 || r.record.body.previousDigest !== head || r.eventId !== r.record.body.eventId || !/^[0-9a-f]{64}$/.test(r.record.digest || '')) return false; head = r.record.digest; }
  return head === (workspace.historyDigest ?? null);
}
export function localAdmissionHistoryConsistent(workspace, history, events) {
  if (!workspace?.deviceId) return true;
  if (!localHistoryConsistent(workspace, history) || !Array.isArray(events)) return false;
  const scopedHistory = history.filter(r => r.gateId === workspace.gateId && r.departureId === workspace.departureId && ['VERIFIED', 'MANUAL', 'OBSERVATION'].includes(r.record?.body?.type));
  const scopedEvents = events.filter(e => e.gateId === workspace.gateId && e.departureId === workspace.departureId);
  return scopedHistory.every(r => scopedEvents.some(e => e.eventId === r.eventId)) && scopedEvents.filter(e => !e.synced).every(e => scopedHistory.some(r => r.eventId === e.eventId));
}
