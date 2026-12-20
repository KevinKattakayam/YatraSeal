import { canonical } from './shared.js';
import { validateEvent, reconcile } from './sync-core.js';
import { historyDecision, verifyHistoryEvent } from './gate-identity.js';
import { validateCheckpoint } from './assurance.js';
import { verifyRecoveryPass } from './recovery-pass.js';
import { verifyRecoveryHandoffGrant } from './recovery-handoff.js';

const boarding = new Set(['VERIFIED', 'MANUAL', 'OBSERVATION']);
export async function applySignedRecord(state, record, issuerPublicKey, now = new Date().toISOString()) {
  state.signedRecords ||= {}; state.devices ||= {};
  const id = record?.body?.eventId;
  const alert = reason => { state.integrityAlerts ||= {}; const alertId = `HISTORY#${id}#${record?.digest || 'unknown'}`; state.integrityAlerts[alertId] ||= { alertId, departureId: record?.body?.departureId, gateId: record?.body?.gateId, deviceId: record?.body?.deviceId, eventId: id, reason, attemptedDigest: record?.digest || null, at: now }; };
  const prior = state.signedRecords[id];
  if (prior) { if (canonical(prior.record) === canonical(record)) return { ...prior.result, verification: 'EXACT_RETRY', retry: true }; alert('IMMUTABLE_EVENT_CONFLICT'); return { eventId: id, status: 'PERMANENT_ERROR', verification: 'IMMUTABLE_EVENT_CONFLICT' }; }
  if (state.events?.[id]) { alert('IMMUTABLE_EVENT_CONFLICT'); return { eventId: id, status: 'PERMANENT_ERROR', verification: 'IMMUTABLE_EVENT_CONFLICT' }; }
  const device = state.devices[record?.body?.deviceId];
  const historical = device?.status !== 'ACTIVE' && Object.values(state.recoveryCases || {}).some(c => c.deviceId === device?.deviceId && c.replacement?.deviceId);
  const replacementActivation = device?.status === 'PENDING_REPLACEMENT' && record?.body?.type === 'REPLACEMENT_ACTIVATION';
  const failure = await verifyHistoryEvent(record, device, { allowInactive: historical || replacementActivation });
  if (failure) return { eventId: id ?? null, status: 'PERMANENT_ERROR', verification: failure };
  if (historical) { alert('HISTORICAL_EVIDENCE_REVIEW_REQUIRED'); return { eventId: id, status: 'PERMANENT_ERROR', verification: 'HISTORICAL_EVIDENCE_REVIEW_REQUIRED' }; }
  const decision = historyDecision(device, record);
  if (decision !== 'VALID_EVENT') { if (decision === 'HISTORY_DIVERGENCE') alert(decision); return { eventId: id, status: decision === 'SEQUENCE_GAP' ? 'RETRYABLE_ERROR' : 'PERMANENT_ERROR', verification: decision, expectedSequence: device.sequence + 1 }; }
  const body = record.body, event = body.payload;
  let recoveryActivationRow = null, recoveryAdmissionRow = null;
  if (device.gateClosed && (body.type === 'RECOVERY_VERIFIED' || boarding.has(body.type))) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'POST_CLOSURE_ADMISSION' };
  if (replacementActivation) {
    const grant = state.replacementGrants?.[event.grantId], p = grant?.payload;
    if (!grant || grant.status !== 'COMMITTED_UNACTIVATED' || p.deviceId !== device.deviceId || p.enrollmentEpoch !== device.enrollmentRevision || p.ownershipId !== device.ownershipId || p.departureId !== body.departureId || p.gateId !== body.gateId || event.ownershipId !== p.ownershipId || event.grantId !== p.grantId || event.amount !== p.amount || event.allocationRevision !== p.allocationRevision || body.allocationRevision !== p.allocationRevision || body.sequence !== 1 || body.previousDigest !== null) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'REPLACEMENT_ACTIVATION_INVALID' };
    const result = { eventId: id, status: 'SYNCED_OK' };
    state.signedRecords[id] = { record, result, acceptedAt: now };
    device.sequence = 1; device.digest = record.digest; device.allocationRevision = p.allocationRevision; device.baseAllocation = p.amount; device.status = 'ACTIVE'; device.lastSync = now;
    grant.status = 'ACTIVATION_CONFIRMED'; grant.activation = { eventId: id, deviceId: device.deviceId, at: now }; grant.consumed = 0;
    const recovery = state.recoveryCases?.[p.recoveryId]; if (recovery?.replacement) recovery.replacement.status = 'OPERATIONAL_CONTINUITY_RESTORED';
    return { ...result, verification: 'VALID_EVENT' };
  }
  if (body.type === 'RECOVERY_ACTIVATION') {
    const handoff = state.recoveryHandoffs?.[event.handoffId], p = handoff?.grant?.payload;
    const grantVerification = handoff && verifyRecoveryHandoffGrant(handoff.grant, { [p?.issuerKeyId]: issuerPublicKey });
    const storedPass = state.recoveryPasses?.[p?.recoveryPassId], passEnvelope = storedPass && { payload: storedPass.payload, signature: storedPass.signature }, passCheck = passEnvelope && verifyRecoveryPass(passEnvelope, { [passEnvelope.payload.issuerKeyId]: issuerPublicKey }, Date.parse(event.occurredAt));
    if (!handoff || handoff.status !== 'HANDOFF_COMMITTED' || !grantVerification?.authentic || !passCheck?.authentic || !passCheck.currentlyValid || passEnvelope.payload.authorizationId !== p.authorizationId || passEnvelope.payload.recoveryPassId !== p.recoveryPassId || passEnvelope.payload.passengerId !== p.passengerId || passEnvelope.payload.originalPassId !== p.originalPassId || passEnvelope.payload.capacityCommitmentId !== p.capacityCommitmentId || p.handoffId !== event.handoffId || p.deviceId !== device.deviceId || p.gateId !== body.gateId || p.recoveryDepartureId !== body.departureId || p.enrollmentEpoch !== body.enrollmentRevision || p.recoveryPassId !== event.recoveryPassId || p.authorizationId !== event.authorizationId || p.capacityCommitmentId !== event.capacityCommitmentId || p.ownershipId !== event.ownershipId || event.kind !== 'RECOVERY_ACTIVATION' || event.deviceId !== device.deviceId || event.gateId !== body.gateId || event.departureId !== body.departureId || event.enrollmentRevision !== device.enrollmentRevision || body.allocationRevision !== (device.allocationRevision ?? 0)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'RECOVERY_ACTIVATION_INVALID' };
    recoveryActivationRow = handoff;
  } else if (body.type === 'RECOVERY_VERIFIED') {
    const handoff = state.recoveryHandoffs?.[event.handoffId], p = handoff?.grant?.payload, pass = event.envelope, rp = pass?.payload;
    const passResult = pass && verifyRecoveryPass(pass, { [rp?.issuerKeyId]: issuerPublicKey }, Date.parse(event.occurredAt));
    const grantVerification = handoff && verifyRecoveryHandoffGrant(handoff.grant, { [p?.issuerKeyId]: issuerPublicKey });
    const duplicate = Object.values(state.recoveryAdmissions || {}).some(row => row.recoveryPassId === event.recoveryPassId);
    if (!handoff || handoff.status !== 'GATE_ACTIVATED' || !grantVerification?.authentic || !passResult?.authentic || !passResult.currentlyValid || duplicate || rp?.protocol !== 'YATRASEAL_PASSENGER_RECOVERY_ENTITLEMENT' || rp.recoveryPassId !== p.recoveryPassId || rp.authorizationId !== p.authorizationId || rp.passengerId !== p.passengerId || rp.originalPassId !== p.originalPassId || rp.recoveryDepartureId !== body.departureId || rp.capacityCommitmentId !== p.capacityCommitmentId || event.recoveryPassId !== p.recoveryPassId || event.authorizationId !== p.authorizationId || event.capacityCommitmentId !== p.capacityCommitmentId || event.ownershipId !== p.ownershipId || event.deviceId !== device.deviceId || event.gateId !== body.gateId || event.departureId !== body.departureId || event.enrollmentRevision !== device.enrollmentRevision || p.deviceId !== device.deviceId || p.gateId !== body.gateId || p.enrollmentEpoch !== body.enrollmentRevision || body.allocationRevision !== (device.allocationRevision ?? 0)) return { eventId: id, status: 'PERMANENT_ERROR', verification: duplicate ? 'RECOVERY_PASS_ALREADY_RECONCILED' : 'RECOVERY_ADMISSION_INVALID' };
    recoveryAdmissionRow = { handoff, admission: { eventId: id, recoveryPassId: p.recoveryPassId, authorizationId: p.authorizationId, handoffId: p.handoffId, capacityCommitmentId: p.capacityCommitmentId, departureId: body.departureId, gateId: body.gateId, deviceId: device.deviceId, ownershipId: p.ownershipId, occurredAt: event.occurredAt, status: 'CENTRALLY_RECONCILED' } };
  } else if (boarding.has(body.type)) {
    if (body.type !== event.kind || event.eventId !== id || event.gateId !== body.gateId || event.departureId !== body.departureId || validateEvent(event, issuerPublicKey)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'EVENT_PAYLOAD_INVALID' };
    if (device.enrollmentRevision > 1 && (event.ownershipId !== device.ownershipId || event.deviceId !== device.deviceId)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'OWNERSHIP_SCOPE_MISMATCH' };
    if (device.enrollmentRevision > 1 && ['VERIFIED', 'MANUAL'].includes(body.type)) { const grant = Object.values(state.replacementGrants || {}).find(g => g.payload?.deviceId === device.deviceId && g.status === 'ACTIVATION_CONFIRMED'); const used = Object.values(state.events || {}).filter(r => r.event?.ownershipId === device.ownershipId && ['VERIFIED', 'MANUAL'].includes(r.event.kind)).length; if (!grant || used >= grant.payload.amount) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'REPLACEMENT_ALLOCATION_EXHAUSTED' }; }
  } else if (body.type === 'CHECKPOINT' && (validateCheckpoint(event.checkpoint) || event.checkpoint.gateId !== body.gateId || event.checkpoint.departureId !== body.departureId || device.enrollmentRevision > 1 && (event.checkpoint.ownershipId !== device.ownershipId || event.checkpoint.grantId !== Object.values(state.replacementGrants || {}).find(g => g.payload?.deviceId === device.deviceId)?.payload.grantId))) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'CHECKPOINT_INVALID' };
  else if (body.type === 'GATE_CLOSURE' && event.closed !== true) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'EVENT_PAYLOAD_INVALID' };
  else if (body.type === 'CAPACITY_SURRENDER' && (!/^[0-9a-f-]{36}$/.test(event.transferId || '') || event.receipt?.transferId !== event.transferId || event.receipt?.sourceGateId !== body.gateId || event.receipt?.departureId !== body.departureId)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'EVENT_PAYLOAD_INVALID' };
  else if (body.type === 'GRANT_ACTIVATION' && (!/^[0-9a-f-]{36}$/.test(event.transferId || '') || event.acknowledgement?.transferId !== event.transferId || event.acknowledgement?.targetGateId !== body.gateId || event.acknowledgement?.departureId !== body.departureId)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'EVENT_PAYLOAD_INVALID' };
  const nextRevision = device.allocationRevision ?? 0;
  const changesAllocation = body.type === 'CAPACITY_SURRENDER' || body.type === 'GRANT_ACTIVATION';
  if (body.allocationRevision !== nextRevision + (changesAllocation ? 1 : 0)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'ALLOCATION_REVISION_MISMATCH' };
  const result = boarding.has(body.type) ? reconcile(state, event) : { eventId: id, status: 'SYNCED_OK' };
  if (recoveryActivationRow) { recoveryActivationRow.status = 'GATE_ACTIVATED'; recoveryActivationRow.activationEventId = id; recoveryActivationRow.activatedAt = now; }
  if (recoveryAdmissionRow) { state.recoveryAdmissions ||= {}; state.recoveryAdmissions[id] = recoveryAdmissionRow.admission; recoveryAdmissionRow.handoff.status = 'RECONCILED'; recoveryAdmissionRow.handoff.admissionEventId = id; recoveryAdmissionRow.handoff.reconciledAt = now; }
  state.signedRecords[id] = { record, result, acceptedAt: now };
  device.sequence = body.sequence; device.digest = record.digest; device.allocationRevision = body.allocationRevision; device.lastSync = now;
  if (body.type === 'GATE_CLOSURE') device.gateClosed = true;
  if (body.type === 'CHECKPOINT') device.lastCheckpoint = { eventId: id, sequence: body.sequence, digest: record.digest, at: now };
  return { ...result, verification: 'VALID_EVENT' };
}
