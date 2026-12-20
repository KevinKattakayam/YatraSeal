import { createPublicKey, verify, createHash } from 'node:crypto';
import { canonical, validPayload } from './shared.js';
import { departure } from './config.js';

const id = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f-]{27,}$/.test(value);
const passId = value => typeof value === 'string' && /^YS-[A-Z0-9-]{4,40}$/.test(value);
export function validateEvent(e, publicKey) {
  const d = departure(undefined, e?.departureId);
  if (!e || typeof e !== 'object' || Array.isArray(e) || !id(e.eventId) || !d || (e.allocationVersion ?? 1) !== d.allocationVersion || !d.gates.some(g => g.id === e.gateId) || !['VERIFIED', 'MANUAL', 'OBSERVATION'].includes(e.kind) || typeof e.occurredAt !== 'string' || !Number.isFinite(Date.parse(e.occurredAt))) return 'Malformed event';
  if (e.kind === 'MANUAL' || e.kind === 'OBSERVATION') {
    const reasons = e.kind === 'MANUAL' ? ['UNREADABLE_PASS', 'DEVICE_FAILURE', 'OPERATOR_EXCEPTION', 'DEMO_SCENARIO'] : ['UNREADABLE_PASS'];
    return e.passId === null && e.envelope == null && (e.reason == null || reasons.includes(e.reason)) ? null : 'Malformed non-verified event';
  }
  const envelope = e.envelope;
  const p = envelope?.payload;
  if (e.reason != null || !passId(e.passId) || !p || p.passId !== e.passId || p.departureId !== e.departureId || p.version !== 1 || p.keyId !== 'demo-1' || (validPayload(p, e.gateId, Date.parse(e.occurredAt), e.departureId) !== null) || typeof envelope.signature !== 'string') return 'Malformed verified event';
  try { return verify(null, Buffer.from(canonical(p)), createPublicKey(publicKey), Buffer.from(envelope.signature, 'base64')) ? null : 'Invalid signature'; } catch { return 'Invalid signature'; }
}
export function reconcile(state, event) {
  const prior = state.events[event.eventId];
  const fingerprint = canonical({ eventId: event.eventId, passId: event.passId, departureId: event.departureId, allocationVersion: event.allocationVersion ?? 1, gateId: event.gateId, kind: event.kind, occurredAt: event.occurredAt, envelope: event.envelope ?? null, reason: event.reason ?? null, ...(event.ownershipId ? { ownershipId: event.ownershipId, deviceId: event.deviceId } : {}) });
  const previousFingerprint = canonical({ eventId: event.eventId, passId: event.passId, departureId: event.departureId, allocationVersion: event.allocationVersion ?? 1, gateId: event.gateId, kind: event.kind, occurredAt: event.occurredAt, envelope: event.envelope ?? null });
  const legacyFingerprint = canonical({ eventId: event.eventId, passId: event.passId, departureId: event.departureId, gateId: event.gateId, kind: event.kind, occurredAt: event.occurredAt, envelope: event.envelope ?? null });
  if (prior) {
    if (prior.fingerprint === fingerprint || (!event.ownershipId && prior.fingerprint === previousFingerprint) || (!event.ownershipId && event.allocationVersion == null && prior.fingerprint === legacyFingerprint)) return { ...prior.result, retry: true };
    const hash = value => createHash('sha256').update(value).digest('hex');
    state.integrityAlerts ||= {};
    const alertId = `${event.eventId}#${hash(fingerprint)}`;
    state.integrityAlerts[alertId] ||= { alertId, departureId: event.departureId, gateId: event.gateId, eventId: event.eventId, reason: 'EVENT_ID_CONTENT_MISMATCH', originalDigest: hash(prior.fingerprint), attemptedDigest: hash(fingerprint), at: new Date().toISOString() };
    return { eventId: event.eventId, status: 'PERMANENT_ERROR', error: 'Event ID reused with different data' };
  }
  let result = { eventId: event.eventId, status: 'SYNCED_OK' };
  if (event.kind === 'VERIFIED') {
    const key = `${event.departureId}#${event.passId}`;
    const claim = state.claims[key];
    if (!claim) state.claims[key] = { gateId: event.gateId, eventId: event.eventId, ...(event.ownershipId ? { ownershipId: event.ownershipId } : {}) };
    else if (claim.gateId !== event.gateId || !!event.ownershipId && claim.ownershipId !== event.ownershipId) result = { eventId: event.eventId, status: 'DUPLICATE_AFTER_SYNC', firstGateId: claim.gateId, firstEventId: claim.eventId, ...(event.ownershipId || claim.ownershipId ? { firstOwnershipId: claim.ownershipId ?? null } : {}) };
  }
  state.events[event.eventId] = { fingerprint, event: { eventId: event.eventId, passId: event.passId, departureId: event.departureId, allocationVersion: event.allocationVersion ?? 1, gateId: event.gateId, kind: event.kind, occurredAt: event.occurredAt, reason: event.reason ?? null, ...(event.ownershipId ? { ownershipId: event.ownershipId, deviceId: event.deviceId } : {}) }, reconciledAt: new Date().toISOString(), result };
  if (result.status === 'DUPLICATE_AFTER_SYNC') {
    state.conflicts ||= {};
    state.conflicts[event.eventId] = { conflictId: event.eventId, departureId: event.departureId, passId: event.passId, firstEventId: result.firstEventId, secondEventId: event.eventId, firstGateId: result.firstGateId, secondGateId: event.gateId, ...(event.ownershipId || result.firstOwnershipId ? { firstOwnershipId: result.firstOwnershipId ?? null, secondOwnershipId: event.ownershipId ?? null } : {}), firstOccurredAt: state.events[result.firstEventId]?.event.occurredAt ?? null, secondOccurredAt: event.occurredAt, recordedAt: new Date().toISOString(), reason: 'DUPLICATE_AFTER_SYNC', reviewStatus: 'UNREVIEWED', workflowStatus: 'PENDING_START', workflowAttempts: 0, history: [] };
  }
  return result;
}
export function summary(state) {
  const rows = Object.values(state.events);
  return { uniqueVerified: Object.keys(state.claims).length, conflicts: rows.filter(r => r.result.status === 'DUPLICATE_AFTER_SYNC').length, manual: rows.filter(r => r.event.kind === 'MANUAL').length, observations: rows.filter(r => r.event.kind === 'OBSERVATION').length, physical: rows.filter(r => r.event.kind === 'VERIFIED' || r.event.kind === 'MANUAL').length };
}
