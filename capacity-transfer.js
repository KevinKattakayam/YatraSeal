import { CONFIG, departure } from './config.js';
import { canonical } from './shared.js';

const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const physical = event => event.kind === 'VERIFIED' || event.kind === 'MANUAL';
export const transferFields = transfer => ({ transferId: transfer.transferId, departureId: transfer.departureId, sourceGateId: transfer.sourceGateId, targetGateId: transfer.targetGateId, amount: transfer.amount, allocationVersion: transfer.allocationVersion });
export function validateTransfer(transfer, config = CONFIG) {
  if (!transfer || typeof transfer !== 'object' || Array.isArray(transfer) || !uuid(transfer.transferId) || !Number.isSafeInteger(transfer.amount) || transfer.amount < 1) return 'MALFORMED_TRANSFER';
  const d = departure(config, transfer.departureId);
  if (!d || transfer.amount > d.capacity || transfer.allocationVersion !== d.allocationVersion || transfer.sourceGateId === transfer.targetGateId || !d.gates.some(g => g.id === transfer.sourceGateId) || !d.gates.some(g => g.id === transfer.targetGateId)) return 'TRANSFER_CONFIG_MISMATCH';
  return null;
}
export function effectiveCapacity(workspace, config = CONFIG) {
  if (!workspace || !Number.isSafeInteger(workspace.assigned) || workspace.assigned < 0) throw Error('WORKSPACE_UNAVAILABLE');
  const records = Object.entries(workspace.capacityTransfers || {});
  for (const [id, r] of records) {
    const t = r?.state === 'SURRENDERED' ? r.transfer : r?.grantPayload;
    if (!uuid(id) || !t || t.transferId !== id || r.amount !== t.amount || validateTransfer(t, config) || t.departureId !== workspace.departureId || t.allocationVersion !== workspace.allocationVersion || (r.state === 'SURRENDERED' ? t.sourceGateId !== workspace.gateId || validateSurrender(r.receipt, t) : r.state !== 'ACTIVATED' || t.targetGateId !== workspace.gateId || validateActivation(r.acknowledgement, t))) throw Error('TRANSFER_STATE_INCONSISTENT');
  }
  const assigned = workspace.assigned - records.filter(([, r]) => r.state === 'SURRENDERED').reduce((n, [, r]) => n + r.amount, 0) + records.filter(([, r]) => r.state === 'ACTIVATED').reduce((n, [, r]) => n + r.amount, 0);
  if (!Number.isSafeInteger(assigned) || assigned < 0 || assigned > departure(config, workspace.departureId)?.capacity) throw Error('TRANSFER_STATE_INCONSISTENT');
  return assigned;
}
export function localSurrender(workspace, events, request, config = CONFIG) {
  const error = validateTransfer(request, config); if (error) throw Error(error);
  if (!workspace || workspace.closed || !Number.isSafeInteger(workspace.revision) || workspace.gateId !== request.sourceGateId || workspace.departureId !== request.departureId || workspace.allocationVersion !== request.allocationVersion) throw Error('SOURCE_NOT_READY');
  const existing = workspace.capacityTransfers?.[request.transferId];
  if (existing) {
    if (existing.state !== 'SURRENDERED' || canonical(existing.transfer) !== canonical(transferFields(request))) throw Error('TRANSFER_ID_MISMATCH');
    return { workspace, receipt: existing.receipt, retry: true };
  }
  const rows = events.filter(e => e.departureId === workspace.departureId && e.gateId === workspace.gateId);
  const used = rows.filter(physical).length, before = effectiveCapacity(workspace, config), after = before - request.amount;
  if (after < used || after < 0) throw Error('INSUFFICIENT_UNUSED_CAPACITY');
  const next = { ...workspace, revision: workspace.revision + 1, allocationRevision: (workspace.allocationRevision ?? 0) + 1, checkpointPending: true, checkpointDraft: null };
  const receipt = { ...transferFields(request), sourceWorkspaceId: workspace.workspaceId, sourceRevision: next.revision, sourceCapacityAfter: after, physicalAtSurrender: used };
  next.capacityTransfers = { ...(workspace.capacityTransfers || {}), [request.transferId]: { state: 'SURRENDERED', amount: request.amount, transfer: transferFields(request), receipt } };
  return { workspace: next, receipt, retry: false };
}
export function validateSurrender(receipt, request, config = CONFIG) {
  if (validateTransfer(request, config) || !receipt || canonical(transferFields(receipt)) !== canonical(transferFields(request)) || typeof receipt.sourceWorkspaceId !== 'string' || !receipt.sourceWorkspaceId || !Number.isSafeInteger(receipt.sourceRevision) || receipt.sourceRevision < 1 || !Number.isSafeInteger(receipt.sourceCapacityAfter) || receipt.sourceCapacityAfter < 0 || !Number.isSafeInteger(receipt.physicalAtSurrender) || receipt.physicalAtSurrender < 0 || receipt.physicalAtSurrender > receipt.sourceCapacityAfter) return 'INVALID_SURRENDER';
  return null;
}
export function validateActivation(ack, request) {
  if (!ack || ack.transferId !== request.transferId || ack.departureId !== request.departureId || ack.targetGateId !== request.targetGateId || typeof ack.targetWorkspaceId !== 'string' || !ack.targetWorkspaceId || !Number.isSafeInteger(ack.targetRevision) || ack.targetRevision < 1 || !Number.isSafeInteger(ack.targetCapacityAfter) || ack.targetCapacityAfter < request.amount) return 'INVALID_ACTIVATION';
  return null;
}
export function grantPayload(request, receipt, config = CONFIG) {
  if (validateSurrender(receipt, request, config)) throw Error('INVALID_SURRENDER');
  return { version: 1, keyId: 'demo-1', ...transferFields(request), sourceWorkspaceId: receipt.sourceWorkspaceId, sourceRevision: receipt.sourceRevision, sourceCapacityAfter: receipt.sourceCapacityAfter };
}
export async function verifyGrant(grant, keyInfo) {
  if (!grant?.payload || typeof grant.signature !== 'string' || keyInfo?.keyId !== grant.payload.keyId || !keyInfo.spki) return false;
  try {
    const bytes = value => Uint8Array.from(atob(value), character => character.charCodeAt(0));
    const key = await crypto.subtle.importKey('spki', bytes(keyInfo.spki), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, bytes(grant.signature), new TextEncoder().encode(canonical(grant.payload)));
  } catch { return false; }
}
export function localActivate(workspace, events, grant, verified = false, config = CONFIG) {
  if (!verified) throw Error('INVALID_GRANT_SIGNATURE');
  const p = grant?.payload, error = validateTransfer(p, config); if (error || p.version !== 1 || p.keyId !== 'demo-1') throw Error('INVALID_GRANT');
  if (!workspace || workspace.closed || !Number.isSafeInteger(workspace.revision) || workspace.gateId !== p.targetGateId || workspace.departureId !== p.departureId || workspace.allocationVersion !== p.allocationVersion || typeof p.sourceWorkspaceId !== 'string' || !Number.isSafeInteger(p.sourceRevision) || !Number.isSafeInteger(p.sourceCapacityAfter)) throw Error('TARGET_NOT_READY');
  const existing = workspace.capacityTransfers?.[p.transferId];
  if (existing) {
    if (existing.state !== 'ACTIVATED' || canonical(existing.grantPayload) !== canonical(p)) throw Error('TRANSFER_ID_MISMATCH');
    return { workspace, acknowledgement: existing.acknowledgement, retry: true };
  }
  const next = { ...workspace, revision: workspace.revision + 1, allocationRevision: (workspace.allocationRevision ?? 0) + 1, checkpointPending: true, checkpointDraft: null };
  const acknowledgement = { transferId: p.transferId, departureId: p.departureId, targetGateId: p.targetGateId, targetWorkspaceId: workspace.workspaceId, targetRevision: next.revision, targetCapacityAfter: effectiveCapacity(workspace, config) + p.amount };
  next.capacityTransfers = { ...(workspace.capacityTransfers || {}), [p.transferId]: { state: 'ACTIVATED', amount: p.amount, grantPayload: p, acknowledgement } };
  return { workspace: next, acknowledgement, retry: false };
}
export function ownershipReport(workspaces, transfers, events, config = CONFIG, departureId = 'DEMO-WINTER-001') {
  const d = departure(config, departureId); if (!d) throw Error('Unknown departure');
  const allocated = d.gates.reduce((n, g) => n + g.allocation, 0), unallocated = d.capacity - allocated;
  const gateRows = d.gates.map(g => { const w = workspaces[g.id]; const used = events.filter(e => e.departureId === departureId && e.gateId === g.id && physical(e)).length; const assigned = w ? effectiveCapacity(w, config) : g.allocation; return { gateId: g.id, assigned, used, remaining: assigned - used, known: !!w }; });
  const inTransfer = transfers.filter(t => t.departureId === departureId && workspaces[t.sourceGateId]?.capacityTransfers?.[t.transferId]?.state === 'SURRENDERED' && workspaces[t.targetGateId]?.capacityTransfers?.[t.transferId]?.state !== 'ACTIVATED').reduce((n, t) => n + t.amount, 0);
  const conserved = gateRows.every(g => g.known && g.remaining >= 0) && gateRows.reduce((n, g) => n + g.assigned, 0) + inTransfer + unallocated === d.capacity;
  return { capacity: d.capacity, allocated, unallocated, physical: gateRows.reduce((n, g) => n + g.used, 0), inTransfer, gates: gateRows, conserved };
}
