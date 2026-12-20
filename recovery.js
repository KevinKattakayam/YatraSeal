import { CONFIG, departure } from './config.js';
import { canonical } from './shared.js';

export const FAILURE_CLASSES = Object.freeze(['TEMPORARILY_DISCONNECTED', 'DEVICE_UNAVAILABLE', 'LOCAL_STORAGE_UNAVAILABLE', 'SIGNING_KEY_UNAVAILABLE', 'HISTORY_INCOMPLETE', 'HISTORY_DIVERGENT', 'DEVICE_QUARANTINED', 'RECOVERY_PENDING', 'RECOVERED', 'RETIRED']);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const physical = event => ['VERIFIED', 'MANUAL'].includes(event.kind);
const closedAndComplete = (checkpoint, device, centralIds) => checkpoint?.closed === true && checkpoint.pending === 0 && checkpoint.deviceId === device?.deviceId && checkpoint.enrollmentRevision === device?.enrollmentRevision && checkpoint.historySequence === device?.sequence && checkpoint.historyDigest === device?.digest && checkpoint.historyEventId === device?.lastCheckpoint?.eventId && checkpoint.historySequence === device?.lastCheckpoint?.sequence && checkpoint.historyDigest === device?.lastCheckpoint?.digest && canonical([...(checkpoint.eventIds || [])].sort()) === canonical([...centralIds].sort());

// Bounds use central evidence as a lower bound. An open or unreachable gate can
// spend its entire allocation without contacting the server.
export function capacityUncertainty({ config = CONFIG, departureId = 'DEMO-WINTER-001', events = [], transfers = [], checkpoints = [], devices = [], recoveryCases = [], replacementGrants = [] }) {
  const d = departure(config, departureId); if (!d) throw Error('UNKNOWN_DEPARTURE');
  const relevant = transfers.filter(t => t.departureId === departureId);
  const committed = relevant.filter(t => ['GRANT_COMMITTED', 'COMPLETED'].includes(t.state));
  const inTransfer = relevant.filter(t => t.state === 'GRANT_COMMITTED').reduce((n, t) => n + t.amount, 0);
  const scopedGrants = replacementGrants.filter(g => g.payload?.departureId === departureId && ['COMMITTED_UNACTIVATED', 'ACTIVATION_CONFIRMED'].includes(g.status));
  const pendingReplacementGrants = scopedGrants.filter(g => g.status === 'COMMITTED_UNACTIVATED').reduce((n, g) => n + g.payload.amount, 0);
  const activatedReplacement = scopedGrants.filter(g => g.status === 'ACTIVATION_CONFIRMED');
  const replacementAssigned = activatedReplacement.reduce((n, g) => n + g.payload.amount, 0);
  const recoveryPool = d.recoveryPool || 0;
  const unallocated = d.capacity - d.gates.reduce((n, g) => n + g.allocation, 0) - recoveryPool - pendingReplacementGrants - replacementAssigned;
  const gates = d.gates.map(g => {
    const assigned = g.allocation - committed.filter(t => t.sourceGateId === g.id).reduce((n, t) => n + t.amount, 0) + relevant.filter(t => t.state === 'COMPLETED' && t.targetGateId === g.id).reduce((n, t) => n + t.amount, 0);
    const rows = events.filter(e => e.departureId === departureId && e.gateId === g.id && !e.ownershipId), confirmed = rows.filter(physical).length;
    const device = devices.find(x => x.departureId === departureId && x.gateId === g.id && x.enrollmentRevision === 1);
    const checkpoint = checkpoints.find(x => x.departureId === departureId && x.gateId === g.id && !x.ownershipId);
    const final = !!device && closedAndComplete(checkpoint, device, rows.map(e => e.eventId));
    const uncertain = final ? 0 : Math.max(0, assigned - confirmed);
    const caseOpen = recoveryCases.some(c => c.departureId === departureId && c.gateId === g.id && !['CLOSED', 'RECOVERED'].includes(c.status));
    return { gateId: g.id, assigned, confirmedPhysical: confirmed, minimumPhysical: confirmed, maximumPhysical: final ? confirmed : assigned, uncertain, stranded: caseOpen ? uncertain : 0, centrallyKnownSpendable: 0, finalCheckpoint: final, deviceId: device?.deviceId ?? null };
  });
  const replacements = activatedReplacement.map(grant => { const p = grant.payload, rows = events.filter(e => e.departureId === departureId && e.ownershipId === p.ownershipId), confirmedPhysical = rows.filter(physical).length, device = devices.find(x => x.deviceId === p.deviceId), checkpoint = checkpoints.find(x => x.ownershipId === p.ownershipId && x.deviceId === p.deviceId), finalCheckpoint = !!device && closedAndComplete(checkpoint, device, rows.map(e => e.eventId)); return { ownershipId: p.ownershipId, deviceId: p.deviceId, gateId: p.gateId, assigned: p.amount, confirmedPhysical, uncertain: finalCheckpoint ? 0 : Math.max(0, p.amount - confirmedPhysical), finalCheckpoint }; });
  const confirmedPhysical = gates.reduce((n, g) => n + g.confirmedPhysical, 0) + replacements.reduce((n, r) => n + r.confirmedPhysical, 0);
  const uncertain = gates.reduce((n, g) => n + g.uncertain, 0) + replacements.reduce((n, r) => n + r.uncertain, 0);
  const stranded = gates.reduce((n, g) => n + g.stranded, 0);
  const closedUnused = [...gates, ...replacements].filter(g => g.finalCheckpoint).reduce((n, g) => n + g.assigned - g.confirmedPhysical, 0);
  const safelyRecoverable = unallocated; // Closed unused still needs an explicit signed surrender protocol.
  const conserved = unallocated >= 0 && inTransfer >= 0 && [...gates, ...replacements].every(g => g.assigned >= 0 && g.confirmedPhysical <= g.assigned) && gates.reduce((n, g) => n + g.assigned, 0) + replacementAssigned + inTransfer + pendingReplacementGrants + recoveryPool + unallocated === d.capacity && confirmedPhysical + uncertain + closedUnused + inTransfer + pendingReplacementGrants + recoveryPool + unallocated === d.capacity;
  return { departureId, capacity: d.capacity, unallocated, pendingReplacementGrants, replacementAssigned, replacements, confirmedPhysical, minimumPhysical: confirmedPhysical, maximumPhysical: confirmedPhysical + uncertain, uncertain, stranded, inTransfer, closedUnusedNotReleased: closedUnused, safelyRecoverable, recoveryPool, gates, conserved, invariant: conserved ? 'PASS' : 'FAIL' };
}

export function openRecovery(state, input, evidence, at) {
  if (!uuid(input?.recoveryId) || !uuid(input?.deviceId) || !FAILURE_CLASSES.includes(input?.failureClass) || input?.source !== 'OPERATOR_REPORTED') throw Error('INVALID_RECOVERY_REQUEST');
  input = { recoveryId: input.recoveryId, deviceId: input.deviceId, gateId: input.gateId, departureId: input.departureId, failureClass: input.failureClass, source: input.source };
  state.recoveryCases ||= {};
  const device = evidence.devices.find(d => d.deviceId === input.deviceId);
  if (!device || device.departureId !== input.departureId || device.gateId !== input.gateId) throw Error('DEVICE_SCOPE_MISMATCH');
  const prior = state.recoveryCases[input.recoveryId];
  if (prior) {
    if (canonical(prior.request) !== canonical(input)) throw Error('RECOVERY_ID_CONFLICT');
    return { ...prior, retry: true };
  }
  if (Object.values(state.recoveryCases).some(c => c.deviceId === input.deviceId && !['CLOSED', 'RECOVERED'].includes(c.status))) throw Error('RECOVERY_ALREADY_OPEN');
  const bounds = capacityUncertainty({ ...evidence, departureId: input.departureId, recoveryCases: Object.values(state.recoveryCases) });
  const gate = bounds.gates.find(g => g.gateId === input.gateId);
  const row = { recoveryId: input.recoveryId, request: input, departureId: input.departureId, gateId: input.gateId, deviceId: input.deviceId, enrollmentRevision: device.enrollmentRevision, failureClass: input.failureClass, source: input.source, status: 'EVIDENCE_REQUIRED', lastAcceptedSequence: device.sequence, lastAcceptedDigest: device.digest, lastTrustedCheckpoint: device.lastCheckpoint ?? null, knownPhysical: gate.confirmedPhysical, possiblePhysical: { minimum: gate.minimumPhysical, maximum: gate.maximumPhysical }, uncertainCapacity: gate.uncertain, transferIds: evidence.transfers.filter(t => t.departureId === input.departureId && (t.sourceGateId === input.gateId || t.targetGateId === input.gateId)).map(t => t.transferId), history: [{ operationId: input.recoveryId, action: 'OPEN', at }] };
  state.recoveryCases[input.recoveryId] = row;
  return row;
}

export function recordRecoveryEvidence(state, recoveryId, input, evidence, at) {
  const row = state.recoveryCases?.[recoveryId]; if (!row) throw Error('RECOVERY_NOT_FOUND');
  if (!uuid(input?.operationId) || !['ORIGINAL_HISTORY_RECONCILED', 'SIGNED_CLOSURE_RECONCILED', 'DEVICE_UNREACHABLE', 'STORAGE_LOST', 'KEY_LOST', 'HISTORY_DIVERGENT'].includes(input?.kind) || typeof input.referenceId !== 'string' || input.referenceId.length > 128) throw Error('INVALID_RECOVERY_EVIDENCE');
  input = { operationId: input.operationId, kind: input.kind, referenceId: input.referenceId };
  const prior = row.history.find(h => h.operationId === input.operationId);
  if (prior) { if (canonical(prior.input) !== canonical(input)) throw Error('RECOVERY_OPERATION_CONFLICT'); return { ...row, retry: true }; }
  if (['CLOSED', 'RECOVERED'].includes(row.status)) throw Error('RECOVERY_FINAL');
  if (input.kind === 'SIGNED_CLOSURE_RECONCILED') {
    const device = evidence.devices.find(d => d.deviceId === row.deviceId);
    const checkpoint = evidence.checkpoints.find(c => c.departureId === row.departureId && c.gateId === row.gateId);
    const ids = evidence.events.filter(e => e.departureId === row.departureId && e.gateId === row.gateId).map(e => e.eventId);
    if (!device || !closedAndComplete(checkpoint, device, ids) || checkpoint.historyEventId !== input.referenceId) throw Error('SIGNED_FINAL_CHECKPOINT_REQUIRED');
  }
  if (input.kind === 'ORIGINAL_HISTORY_RECONCILED' && !evidence.signedHistory.some(h => h.eventId === input.referenceId && h.deviceId === row.deviceId)) throw Error('SIGNED_HISTORY_REFERENCE_REQUIRED');
  row.history.push({ operationId: input.operationId, action: 'EVIDENCE', input, at });
  row.status = ['DEVICE_UNREACHABLE', 'STORAGE_LOST', 'KEY_LOST', 'HISTORY_DIVERGENT'].includes(input.kind) ? 'RECOVERY_BLOCKED' : 'EVIDENCE_RECEIVED';
  return row;
}

export function authorizeRecovery(state, recoveryId, input, evidence, at) {
  const row = state.recoveryCases?.[recoveryId]; if (!row) throw Error('RECOVERY_NOT_FOUND');
  if (!uuid(input?.operationId) || input?.action !== 'AUTHORIZE_REVIEWED_RECOVERY') throw Error('INVALID_RECOVERY_ACTION');
  input = { operationId: input.operationId, action: input.action };
  const prior = row.history.find(h => h.operationId === input.operationId);
  if (prior) { if (canonical(prior.input) !== canonical(input)) throw Error('RECOVERY_OPERATION_CONFLICT'); return { ...row, retry: true }; }
  const finalEvidence = row.history.find(h => h.action === 'EVIDENCE' && h.input.kind === 'SIGNED_CLOSURE_RECONCILED');
  const device = evidence.devices.find(d => d.deviceId === row.deviceId);
  const checkpoint = evidence.checkpoints.find(c => c.departureId === row.departureId && c.gateId === row.gateId);
  const ids = evidence.events.filter(e => e.departureId === row.departureId && e.gateId === row.gateId).map(e => e.eventId);
  if (row.status !== 'EVIDENCE_RECEIVED' || !finalEvidence || !device || !closedAndComplete(checkpoint, device, ids) || checkpoint.historyEventId !== finalEvidence.input.referenceId) throw Error('RECOVERY_EVIDENCE_INCOMPLETE');
  // Authorization records review; it does not create a grant or restore an allocation.
  row.status = 'RECOVERY_AUTHORIZED'; row.history.push({ operationId: input.operationId, action: input.action, input, at, releasedCapacity: 0 });
  return row;
}

export function completeRecovery(state, recoveryId, input, evidence, at) {
  const row = state.recoveryCases?.[recoveryId]; if (!row) throw Error('RECOVERY_NOT_FOUND');
  if (!uuid(input?.operationId) || input?.action !== 'COMPLETE_ORIGINAL_RECONCILIATION') throw Error('INVALID_RECOVERY_ACTION');
  input = { operationId: input.operationId, action: input.action };
  const prior = row.history.find(h => h.operationId === input.operationId);
  if (prior) { if (canonical(prior.input) !== canonical(input)) throw Error('RECOVERY_OPERATION_CONFLICT'); return { ...row, retry: true }; }
  if (row.status !== 'RECOVERY_AUTHORIZED') throw Error('RECOVERY_NOT_AUTHORIZED');
  const device = evidence.devices.find(d => d.deviceId === row.deviceId);
  const checkpoint = evidence.checkpoints.find(c => c.departureId === row.departureId && c.gateId === row.gateId);
  const ids = evidence.events.filter(e => e.departureId === row.departureId && e.gateId === row.gateId).map(e => e.eventId);
  if (!device || !closedAndComplete(checkpoint, device, ids)) throw Error('RECOVERY_EVIDENCE_INCOMPLETE');
  row.status = 'RECOVERED'; row.history.push({ operationId: input.operationId, action: input.action, input, at, releasedCapacity: 0 });
  return row;
}

export function continuityPlan(bounds, recoveryCases = [], devices = []) {
  const actions = [];
  for (const gate of bounds.gates) {
    const device = devices.find(d => d.deviceId === gate.deviceId);
    const open = recoveryCases.find(c => c.gateId === gate.gateId && !['CLOSED', 'RECOVERED'].includes(c.status));
    if (open) actions.push({ gateId: gate.gateId, action: 'WAIT_FOR_ORIGINAL_RECONCILIATION', reason: 'Uncertain allocation remains with the original gate; no remote reclaim is safe.' });
    else if (device?.status === 'ACTIVE') actions.push({ gateId: gate.gateId, action: 'CONTINUE_WITH_LOCAL_LIMIT', reason: 'The trusted gate runtime may use only its own durable local allocation.' });
    else actions.push({ gateId: gate.gateId, action: 'REQUEST_DEVICE_EVIDENCE', reason: 'Central data cannot establish current local capacity.' });
  }
  if (bounds.unallocated > 0) actions.push({ gateId: null, action: 'REVIEW_UNALLOCATED_CAPACITY', amount: bounds.unallocated, reason: 'Independently unallocated capacity exists; assigning it requires a separate versioned grant and device workspace support.' });
  if (bounds.inTransfer > 0) actions.push({ gateId: null, action: 'COMPLETE_PENDING_TRANSFER', amount: bounds.inTransfer, reason: 'Surrendered capacity is reserved for its named destination and is not generally spendable.' });
  return actions;
}
