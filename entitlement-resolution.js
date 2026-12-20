import { createHash, createPublicKey, verify } from 'node:crypto';
import { CONFIG, departure } from './config.js';
import { canonical, validPayload } from './shared.js';
import { checkpointContent, validateCheckpoint } from './assurance.js';

const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const frozen = value => { if (value && typeof value === 'object') { for (const child of Object.values(value)) frozen(child); Object.freeze(value); } return value; };

function inspectScope(pass, gateId, state, events, config, now, maxCheckpointAgeMs, hasClaim, hasIntegrityAlert) {
  const reasons = [], references = [], deviceResults = [];
  if (hasIntegrityAlert) reasons.push('UNRESOLVED_HISTORY_ALERT');
  const gateEvents = events.filter(e => e.gateId === gateId);
  if (gateEvents.some(e => e.kind === 'MANUAL')) reasons.push('UNATTRIBUTED_MANUAL_ADMISSION');
  const devices = Object.values(state?.devices || {}).filter(x => x.departureId === pass.departureId && x.gateId === gateId);
  if (!devices.length) reasons.push('AUTHORIZED_SCOPE_UNACCOUNTED');
  if (devices.some(d => !d.keyId || !Number.isSafeInteger(d.enrollmentRevision) || d.enrollmentRevision < 1)) reasons.push('DEVICE_IDENTITY_UNSUPPORTED');
  for (const device of devices) {
    const deviceReasons = [];
    const chain = Object.values(state?.signedRecords || {}).filter(x => x.record?.body?.deviceId === device.deviceId).sort((a,b) => a.record.body.sequence - b.record.body.sequence);
    let head = null;
    for (let i=0;i<chain.length;i++) {
      const row = chain[i];
      if (row.result?.status !== 'SYNCED_OK' && row.result?.status !== 'DUPLICATE_AFTER_SYNC' || row.record.body.sequence !== i+1 || row.record.body.previousDigest !== head) deviceReasons.push('HISTORY_GAP_OR_DIVERGENCE');
      head = row.record.digest;
    }
    if (chain.length !== device.sequence || head !== device.digest) deviceReasons.push('HISTORY_GAP_OR_DIVERGENCE');
    const closure = chain.find(x => x.record.body.type === 'GATE_CLOSURE' && x.record.body.payload.closed === true);
    const checkpointRecord = chain.at(-1);
    const closureValid = !!closure && !deviceReasons.includes('HISTORY_GAP_OR_DIVERGENCE');
    const checkpointPresent = !!(closure && checkpointRecord && checkpointRecord.record.body.type === 'CHECKPOINT' && checkpointRecord.record.body.sequence > closure.record.body.sequence);
    if (!checkpointPresent) deviceReasons.push('SIGNED_CLOSURE_OR_CHECKPOINT_MISSING');
    const key = `${pass.departureId}#${gateId}${device.ownershipId ? `#${device.ownershipId}` : ''}`;
    const cp = state?.checkpoints?.[key];
    let checkpointValid = false, admissionSetValid = false;
    if (checkpointPresent) {
      checkpointValid = !!(cp && !validateCheckpoint(cp, config) && cp.departureId === pass.departureId && cp.gateId === gateId && cp.deviceId === device.deviceId && cp.historyEventId === checkpointRecord.record.body.eventId && cp.historyDigest === checkpointRecord.record.digest && cp.historySequence === device.sequence && device.lastCheckpoint?.eventId === cp.historyEventId && canonical(checkpointRecord.record.body.payload.checkpoint) === canonical(checkpointContent(cp)) && cp.closed && cp.pending === 0 && Date.parse(cp.at) <= now + 300000 && now - Date.parse(cp.at) <= maxCheckpointAgeMs);
      if (!checkpointValid) deviceReasons.push('CHECKPOINT_UNTRUSTED_OR_STALE');
      if (checkpointValid) {
        const ids = gateEvents.filter(e => device.ownershipId ? e.ownershipId === device.ownershipId : !e.ownershipId).map(e => e.eventId).sort();
        admissionSetValid = canonical(ids) === canonical([...cp.eventIds].sort());
        if (!admissionSetValid) deviceReasons.push('ADMISSION_SET_MISMATCH');
        references.push(closure.record.body.eventId, cp.historyEventId);
      }
    }
    reasons.push(...deviceReasons);
    deviceResults.push({ deviceId: device.deviceId, keyId: device.keyId ?? null, epoch: device.enrollmentRevision ?? null, deviceStatus: device.status ?? null, acceptedSequence: device.sequence ?? null, acceptedHistoryHead: device.digest ?? null, historyValidation: deviceReasons.includes('HISTORY_GAP_OR_DIVERGENCE') ? 'CONTRADICTORY' : 'CONTIGUOUS_ACCEPTED', closure: { status: closureValid ? 'ACCEPTED' : closure ? 'UNRESOLVED' : 'MISSING', eventId: closure?.record.body.eventId ?? null, digest: closure?.record.digest ?? null }, checkpoint: { status: checkpointValid && admissionSetValid && closureValid ? 'VALID' : !cp ? 'MISSING' : 'UNRESOLVED', eventId: cp?.historyEventId ?? null, digest: cp?.historyDigest ?? null, at: cp?.at ?? null }, sourceRevision: digest({ device, chain, checkpoint: cp ?? null, events: gateEvents }) });
  }
  const unsupportedDevice = devices.some(d => !d.keyId || !Number.isSafeInteger(d.enrollmentRevision) || d.enrollmentRevision < 1);
  const staleCheckpoint = deviceResults.some(d => d.checkpoint.at && (Date.parse(d.checkpoint.at) > now + 300000 || now - Date.parse(d.checkpoint.at) > maxCheckpointAgeMs));
  const matchingAdmission = gateEvents.some(e => e.passId === pass.passId && e.kind === 'VERIFIED') ? 'PRESENT_IN_SCOPE' : hasClaim ? 'PRESENT_CENTRAL_CLAIM_SCOPE_UNKNOWN' : reasons.length || unsupportedDevice ? 'UNRESOLVED' : 'ABSENT_IN_VALID_FINAL_SET';
  const status = matchingAdmission.startsWith('PRESENT_') ? 'CONSUMED' : !devices.length ? 'MISSING' : reasons.includes('UNRESOLVED_HISTORY_ALERT') || reasons.includes('HISTORY_GAP_OR_DIVERGENCE') || reasons.includes('ADMISSION_SET_MISMATCH') ? 'CONTRADICTORY' : devices.length > 1 && reasons.length ? 'AMBIGUOUS' : unsupportedDevice ? 'UNSUPPORTED' : staleCheckpoint ? 'STALE' : reasons.includes('SIGNED_CLOSURE_OR_CHECKPOINT_MISSING') ? 'MISSING' : reasons.length ? 'UNCERTAIN' : 'VERIFIED_INACTIVE';
  return frozen({ departureId: pass.departureId, gateId, status, matchingAdmission, devices: deviceResults, reasonCodes: [...new Set(reasons)], evidenceReferences: references, sourceRevision: digest({ gateId, deviceResults, gateEvents, hasClaim, hasIntegrityAlert }) });
}

// Read-only evaluation of centrally accepted evidence. A pass envelope is verified
// against the issuer key; caller-provided gate lists are never consulted.
export function resolveEntitlement(envelope, issuerPublicKey, state, { config = CONFIG, now = Date.now(), maxCheckpointAgeMs = 86400000 } = {}) {
  const reasons = [], references = [], scopes = []; let scopeResults = [];
  const result = status => ({ status, reasonCodes: [...new Set(reasons)], evidenceReferences: references, authorizedScopes: scopes, scopeResults });
  const p = envelope?.payload, d = departure(config, p?.departureId);
  if (!d || !p?.allowedGates?.length || !issuerPublicKey || typeof envelope?.signature !== 'string' || !p.allowedGates.every(g => validPayload(p, g, Math.min(now, p.expiresAt - 1), p.departureId) === null)) { reasons.push('ENTITLEMENT_UNVERIFIABLE'); return result('UNVERIFIABLE'); }
  try { if (!verify(null, Buffer.from(canonical(p)), createPublicKey(issuerPublicKey), Buffer.from(envelope.signature, 'base64'))) { reasons.push('INVALID_ISSUER_SIGNATURE'); return result('UNVERIFIABLE'); } } catch { reasons.push('INVALID_ISSUER_SIGNATURE'); return result('UNVERIFIABLE'); }
  scopes.push(...p.allowedGates.map(gateId => ({ departureId: p.departureId, gateId })));
  const events = Object.values(state?.events || {}).map(x => x.event).filter(e => e.departureId === p.departureId);
  const claims = state?.claims || {};
  const admissions = events.filter(e => e.passId === p.passId && e.kind === 'VERIFIED');
  const hasIntegrityAlert = Object.values(state?.integrityAlerts || {}).some(a => a.departureId === p.departureId);
  scopeResults = frozen(p.allowedGates.map(gateId => inspectScope(p, gateId, state, events, config, now, maxCheckpointAgeMs, !!claims[`${p.departureId}#${p.passId}`], hasIntegrityAlert)));
  if (admissions.length || claims[`${p.departureId}#${p.passId}`]) { references.push(...admissions.map(e => e.eventId)); reasons.push('ORIGINAL_ADMISSION_RECORDED'); return result('CONSUMED'); }
  if (hasIntegrityAlert) reasons.push('UNRESOLVED_HISTORY_ALERT');
  for (const scope of scopeResults) { reasons.push(...scope.reasonCodes); references.push(...scope.evidenceReferences); }
  if (reasons.length) return result(reasons.some(x => x === 'AUTHORIZED_SCOPE_UNACCOUNTED') ? 'ACTIVE' : 'UNCERTAIN');
  return result('PROVABLY_INACTIVE');
}
