import { departure } from './config.js';

const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x);
export function ownershipScope(input) {
  const d = departure(undefined, input?.departureId);
  if (!d || !d.gates.some(g => g.id === input.gateId) || !uuid(input.deviceId) || !uuid(input.ownershipId) || !Number.isSafeInteger(input.enrollmentEpoch) || input.enrollmentEpoch < 2) throw Error('INVALID_OWNERSHIP_SCOPE');
  return { departureId: input.departureId, gateId: input.gateId, deviceId: input.deviceId, enrollmentEpoch: input.enrollmentEpoch, ownershipId: input.ownershipId };
}
export const ownershipKey = input => { const s = ownershipScope(input); return JSON.stringify([s.departureId, s.gateId, s.deviceId, s.enrollmentEpoch, s.ownershipId]); };
export const belongsToOwnership = (row, scope) => row?.ownershipKey === ownershipKey(scope);
export function replacementWorkspace(scope, identity, key) {
  const s = ownershipScope(scope);
  if (identity?.deviceId !== s.deviceId || identity.enrollmentRevision !== s.enrollmentEpoch || identity.gateId !== s.gateId || identity.departureId !== s.departureId || identity.ownershipId !== s.ownershipId || !identity.privateKey || !key?.spki) throw Error('WORKSPACE_IDENTITY_MISMATCH');
  return { ownershipKey: ownershipKey(s), ...s, workspaceId: crypto.randomUUID(), allocationVersion: departure(undefined, s.departureId).allocationVersion, assigned: 0, allocationRevision: 0, revision: 0, historySequence: 0, historyDigest: null, closed: false, checkpointPending: true, lastSync: null, grantId: null, status: 'ENROLLED_ZERO_ALLOCATION' };
}
export function validateReplacementWorkspace(workspace, identity) {
  try {
    const s = ownershipScope(workspace);
    return workspace.ownershipKey === ownershipKey(s) && identity?.deviceId === s.deviceId && identity.enrollmentRevision === s.enrollmentEpoch && identity.ownershipId === s.ownershipId && identity.gateId === s.gateId && identity.departureId === s.departureId && !!identity.privateKey && Number.isSafeInteger(workspace.assigned) && workspace.assigned >= 0 && Number.isSafeInteger(workspace.revision) && workspace.revision >= 0 && Number.isSafeInteger(workspace.historySequence) && workspace.historySequence >= 0 && (workspace.historySequence === 0 ? workspace.historyDigest === null : /^[0-9a-f]{64}$/.test(workspace.historyDigest));
  } catch { return false; }
}
export function replacementGrantDecision(workspace, identity, grant) {
  if (!validateReplacementWorkspace(workspace, identity)) return 'WORKSPACE_IDENTITY_MISMATCH';
  const p = grant?.payload;
  if (!p || p.schemaVersion !== 2 || p.issuerKeyId !== 'demo-1' || grant.status !== 'COMMITTED_UNACTIVATED' && grant.status !== 'ACTIVATION_CONFIRMED' || !uuid(p.grantId) || p.departureId !== workspace.departureId || p.gateId !== workspace.gateId || p.deviceId !== workspace.deviceId || p.enrollmentEpoch !== workspace.enrollmentEpoch || p.ownershipId !== workspace.ownershipId || p.source?.kind !== 'UNALLOCATED' || p.source.poolId !== workspace.departureId || !Number.isSafeInteger(p.amount) || p.amount < 1 || !Number.isSafeInteger(p.allocationRevision) || p.allocationRevision !== 1) return 'GRANT_SCOPE_MISMATCH';
  if (workspace.grantId === p.grantId && workspace.assigned === p.amount && workspace.allocationRevision === p.allocationRevision) return 'EXACT_RETRY';
  if (workspace.grantId || workspace.assigned !== 0 || workspace.historySequence !== 0 || workspace.allocationRevision !== 0 || workspace.closed) return 'WORKSPACE_ALREADY_ACTIVE';
  return null;
}
export function ownedRows(rows, scope) { return rows.filter(row => belongsToOwnership(row, scope)); }
export function ownedAccounting(rows, workspace) {
  const events = ownedRows(rows, workspace), verified = events.filter(e => e.kind === 'VERIFIED').length, manual = events.filter(e => e.kind === 'MANUAL').length, observations = events.filter(e => e.kind === 'OBSERVATION').length, physical = verified + manual;
  return { assigned: workspace.assigned, physical, verified, manual, observations, pending: events.filter(e => !e.synced).length, remaining: workspace.assigned - physical, consistent: physical <= workspace.assigned && physical >= 0 };
}
export function ownedAdmissionDecision(rows, workspace, candidate) {
  if (!workspace || candidate.ownershipKey !== workspace.ownershipKey || candidate.deviceId !== workspace.deviceId || candidate.gateId !== workspace.gateId || candidate.departureId !== workspace.departureId) return 'WORKSPACE_IDENTITY_MISMATCH';
  if (workspace.closed) return 'GATE_CLOSED';
  if (!workspace.grantId || workspace.assigned === 0) return 'ZERO_ALLOCATION';
  const count = ownedAccounting(rows, workspace);
  if (!count.consistent) return 'ACCOUNTING_INCONSISTENT';
  if (candidate.kind === 'VERIFIED' && ownedRows(rows, workspace).some(e => e.kind === 'VERIFIED' && e.passId === candidate.passId)) return 'DUPLICATE_LOCAL';
  if (['VERIFIED', 'MANUAL'].includes(candidate.kind) && count.remaining === 0) return 'ALLOCATION_EXHAUSTED';
  return null;
}
