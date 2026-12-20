import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { reconcile, summary } from './sync-core.js';
import { canonical } from './shared.js';
import { requestTransfer, commitSurrender, completeTransfer } from './transfer-ledger.js';
import { newChallenge, newReplacementChallenge, enrollDevice, changeDeviceStatus, publicDevice } from './device-registry.js';
import { commitReplacement } from './replacement.js';
import { CONFIG } from './config.js';
import { applySignedRecord } from './signed-reconciliation.js';
import { checkpointContent } from './assurance.js';
import { openRecovery, recordRecoveryEvidence, authorizeRecovery, completeRecovery } from './recovery.js';
import { authorizePassengerRecovery, evaluatePassengerRecoveryEligibility, getPassengerRecoveryAuthorization } from './passenger-recovery/authorization.js';
import { RECOVERY_DEMO_CONFIG, validateConfig } from './config.js';
import { issueRecoveryPasses, getRecoveryPassIssuance } from './recovery-pass.js';
import { commitRecoveryCapacityHandoff, recoveryHandoffsForDevice, recoveryHandoffStatus } from './recovery-handoff.js';

const repositoryQueues = new Map();
const queueFor = path => { const key = resolve(path); if (!repositoryQueues.has(key)) repositoryQueues.set(key, { tail: Promise.resolve() }); return repositoryQueues.get(key); };
const recoveryConfig = validateConfig({ departures: [...CONFIG.departures.filter(d => d.id !== 'DEMO-RECOVERY-001'), ...RECOVERY_DEMO_CONFIG.departures] });
const CASE_REVISION_VERSION = 2;
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
// A repository-wide revision deliberately over-invalidates. Every accepted writer
// uses mutate/applyBatch, including writes to the original and recovery departures.
// The local queue is shared by instances in THIS process only.
const caseContent = state => Object.fromEntries(Object.entries(state).filter(([key]) => !['caseSnapshotSchemaVersion', 'caseRevision'].includes(key)));
export const caseDigest = state => hash(caseContent(state));
export function advanceCaseRevisions(before, after) {
  const previous = caseDigest(before), next = caseDigest(after);
  after.caseSnapshotSchemaVersion = CASE_REVISION_VERSION;
  after.caseRevision = { sequence: (before.caseRevision?.sequence ?? 0) + (previous === next ? 0 : 1), digest: next };
}
function freezeDeep(value) {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freezeDeep(child); Object.freeze(value); }
  return value;
}
const processBoundary = `${process.pid}:${process.uptime()}`;

const recoveryEvidence = state => ({ events: Object.values(state.events).map(r => r.event), transfers: Object.values(state.transfers), checkpoints: Object.values(state.checkpoints), devices: Object.values(state.devices), signedHistory: Object.values(state.signedRecords).map(r => ({ deviceId: r.record.body.deviceId, eventId: r.record.body.eventId })) });

// Repository contract: applyBatch(events) and getSummary(). DynamoDB can implement it later.
export class LocalRepository {
  constructor(path, config = CONFIG, { persistState } = {}) { this.path = path; this.config = config; this.capacityConfig = config === CONFIG ? recoveryConfig : config; this.queue = queueFor(path); this.snapshotConsistency='SINGLE_PROCESS_LOCAL_REPOSITORY_QUEUE'; this.snapshotBoundary=processBoundary; this.persistState = persistState ?? (async state => { await mkdir(dirname(this.path), { recursive: true }); const temp = `${this.path}.${process.pid}.tmp`; await writeFile(temp, JSON.stringify(state), { mode: 0o600 }); await rename(temp, this.path); }); }
  async read() { try { const state = JSON.parse(await readFile(this.path, 'utf8')); state.conflicts ||= {}; state.checkpoints ||= {}; state.integrityAlerts ||= {}; state.transfers ||= {}; state.devices ||= {}; state.challenges ||= {}; state.signedRecords ||= {}; state.recoveryCases ||= {}; state.replacementGrants ||= {}; state.passengerRecoveryAuthorizations ||= {}; state.passengerRecoveryOperations ||= {}; state.recoveryPasses ||= {}; state.recoveryPassOperations ||= {}; state.recoveryPassBindings ||= {}; state.recoveryHandoffs ||= {}; state.recoveryHandoffOperations ||= {}; state.recoveryHandoffBindings ||= {}; state.recoveryAdmissions ||= {}; return state; } catch (e) { if (e.code === 'ENOENT') return { events: {}, claims: {}, conflicts: {}, checkpoints: {}, integrityAlerts: {}, transfers: {}, devices: {}, challenges: {}, signedRecords: {}, recoveryCases: {}, replacementGrants: {}, passengerRecoveryAuthorizations: {}, passengerRecoveryOperations: {}, recoveryPasses: {}, recoveryPassOperations: {}, recoveryPassBindings: {}, recoveryHandoffs: {}, recoveryHandoffOperations: {}, recoveryHandoffBindings: {}, recoveryAdmissions: {} }; throw e; } }
  // Internal read boundary for V5 projections. The returned copy is detached
  // from persistence; callers must still fence their result before displaying it.
  async readConsistentJourneyState() {
    const task = this.queue.tail.then(() => this.read());
    this.queue.tail = task.catch(() => {});
    return task;
  }
  async mutate(fn) { const task = this.queue.tail.then(async () => { const state = await this.read(); const before=structuredClone(state); const value = await fn(state); advanceCaseRevisions(before,state,this.capacityConfig); await this.persistState(state); return value; }); this.queue.tail = task.catch(() => {}); return task; }
  async getRecoveryCaseSnapshot({ departureId = 'DEMO-WINTER-001', recoveryDepartureId = 'DEMO-RECOVERY-001', entitlements = [] } = {}) {
    const task = this.queue.tail.then(async () => {
      if (!this.capacityConfig.departures.some(d => d.id === departureId) || !this.capacityConfig.departures.some(d => d.id === recoveryDepartureId) || !Array.isArray(entitlements) || entitlements.length > 20) return { status:'UNSUPPORTED', reasonCode:'CASE_SCOPE_UNSUPPORTED' };
      const state = await this.read(), digest = caseDigest(state), recorded = state.caseRevision;
      if (state.caseSnapshotSchemaVersion && state.caseSnapshotSchemaVersion !== CASE_REVISION_VERSION) return { status:'UNSUPPORTED', reasonCode:'CASE_REVISION_SCHEMA_UNSUPPORTED' };
      if (recorded && (recorded.digest !== digest || !Number.isSafeInteger(recorded.sequence))) return { status:'CONTRADICTORY', reasonCode:'CASE_REVISION_DIGEST_MISMATCH' };
      const sourceKeys = ['events','claims','conflicts','checkpoints','integrityAlerts','transfers','devices','challenges','signedRecords','recoveryCases','replacementGrants','passengerRecoveryAuthorizations','passengerRecoveryOperations','recoveryPasses','recoveryPassOperations','recoveryPassBindings','recoveryHandoffs','recoveryHandoffOperations','recoveryHandoffBindings','recoveryAdmissions'];
      const sourceRevisions = Object.fromEntries(sourceKeys.map(key => [key, hash(state[key] ?? {})]));
      const scopes = [...new Set(entitlements.flatMap(x => x?.envelope?.payload?.departureId === departureId ? x.envelope.payload.allowedGates ?? [] : []))].sort();
      const devices = Object.values(state.devices).filter(d => d.departureId === departureId);
      const pending = scopes.flatMap(gateId => {
        const rows = devices.filter(d => d.gateId === gateId);
        if (!rows.length) return [{ gateId, reason:'AUTHORIZED_SCOPE_UNACCOUNTED' }];
        return rows.filter(d => !d.gateClosed || !d.lastCheckpoint?.eventId).map(d => ({ gateId, deviceId:d.deviceId, keyId:d.keyId, epoch:d.enrollmentRevision, reason:'OFFLINE_OR_FINAL_EVIDENCE_UNRESOLVED' }));
      });
      const snapshot = { schemaVersion:CASE_REVISION_VERSION, consistency:this.snapshotConsistency, processBoundary:this.snapshotBoundary, repositoryId:hash(resolve(this.path)), configDigest:hash(this.capacityConfig), configRevision:this.capacityConfig.revision??null, departureId, recoveryDepartureId, revision:{ sequence:recorded?.sequence ?? 0, digest }, sourceRevisions, createdAt:new Date().toISOString(), entitlements:entitlements.map(x => ({ passengerId:x?.passengerId ?? null, passId:x?.envelope?.payload?.passId ?? null, allowedGates:[...(x?.envelope?.payload?.allowedGates ?? [])] })), pending, status:pending.length ? 'INCOMPLETE' : 'CURRENT' };
      return freezeDeep({ ...snapshot, snapshotDigest:hash(snapshot) });
    });
    this.queue.tail = task.catch(() => {});
    return task;
  }
  async validateRecoveryCaseSnapshot(snapshot) {
    if (snapshot?.consistency !== this.snapshotConsistency || snapshot.processBoundary !== this.snapshotBoundary || snapshot.repositoryId !== hash(resolve(this.path))) return { status:'UNSUPPORTED', reasonCode:'CONSISTENCY_BOUNDARY_UNSUPPORTED' };
    if (snapshot.configDigest !== hash(this.capacityConfig)) return { status:'STALE', reasonCode:'DEPARTURE_CONFIGURATION_CHANGED' };
    if (snapshot.schemaVersion !== CASE_REVISION_VERSION || typeof snapshot.revision?.digest !== 'string' || !Array.isArray(snapshot.entitlements) || snapshot.snapshotDigest !== hash(Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'snapshotDigest')))) return { status:'UNSUPPORTED', reasonCode:'CASE_SNAPSHOT_INVALID' };
    const current = await this.getRecoveryCaseSnapshot({ departureId:snapshot.departureId, recoveryDepartureId:snapshot.recoveryDepartureId, entitlements:snapshot.entitlements.map(x => ({ passengerId:x.passengerId, envelope:{ payload:{ departureId:snapshot.departureId, passId:x.passId, allowedGates:x.allowedGates } } })) });
    if (current.status === 'UNSUPPORTED' || current.status === 'CONTRADICTORY') return current;
    if (current.revision.digest !== snapshot.revision.digest || current.revision.sequence !== snapshot.revision.sequence) return { status:'STALE', reasonCode:'REPOSITORY_REVISION_CHANGED', expected:snapshot.revision, observed:current.revision, changedSources:Object.keys(current.sourceRevisions).filter(key => current.sourceRevisions[key] !== snapshot.sourceRevisions?.[key]) };
    if (current.status === 'INCOMPLETE') return { status:'INCOMPLETE', reasonCode:'PENDING_OFFLINE_EVIDENCE_POSSIBLE', snapshot:current };
    return { status:'CURRENT', snapshot:current };
  }
  async applyBatch(events) {
    const task = this.queue.tail.then(async () => {
      const state = await this.read();
      const before=structuredClone(state);
      const results = events.map(event => Object.values(state.devices).some(d => d.departureId === event.departureId && d.gateId === event.gateId) ? { eventId: event.eventId, status: 'PERMANENT_ERROR', error: 'ENROLLED_DEVICE_REQUIRES_SIGNED_HISTORY' } : reconcile(state, event));
      advanceCaseRevisions(before,state,this.capacityConfig);
      await this.persistState(state);
      return { results, summary: summary(state) };
    });
    this.queue.tail = task.catch(() => {});
    return task;
  }
  async getSummary() { await this.queue.tail; return summary(await this.read()); }
  async putCheckpoint(checkpoint) { return this.mutate(state => {
    const key = `${checkpoint.departureId}#${checkpoint.gateId}${checkpoint.ownershipId ? `#${checkpoint.ownershipId}` : ''}`;
    const prior = state.checkpoints[key];
    const device = checkpoint.ownershipId ? state.devices[checkpoint.deviceId] : Object.values(state.devices).find(d => d.departureId === checkpoint.departureId && d.gateId === checkpoint.gateId && d.enrollmentRevision === 1);
    if (checkpoint.ownershipId && (device?.ownershipId !== checkpoint.ownershipId || device?.enrollmentRevision !== checkpoint.enrollmentRevision || !state.replacementGrants[checkpoint.grantId] || state.replacementGrants[checkpoint.grantId].status !== 'ACTIVATION_CONFIRMED')) return { status: 'CHECKPOINT_MISMATCH' };
    if (device) { const signed = state.signedRecords[checkpoint.historyEventId]; if (checkpoint.deviceId !== device.deviceId || checkpoint.enrollmentRevision !== device.enrollmentRevision || device.lastCheckpoint?.eventId !== checkpoint.historyEventId || device.lastCheckpoint?.digest !== checkpoint.historyDigest || device.lastCheckpoint?.sequence !== checkpoint.historySequence || canonical(signed?.record?.body?.payload?.checkpoint) !== canonical(checkpointContent(checkpoint))) return { status: 'CHECKPOINT_MISMATCH' }; }
    if (prior?.revision > checkpoint.revision) return { status: 'STALE_CHECKPOINT' };
    if (prior?.revision === checkpoint.revision) return canonical(prior) === canonical(checkpoint) ? { status: 'CHECKPOINT_STORED', retry: true } : { status: 'CHECKPOINT_MISMATCH' };
    state.checkpoints[key] = checkpoint; return { status: 'CHECKPOINT_STORED' };
  }); }
  async getAssuranceData() { await this.queue.tail; const state = await this.read(); return { events: Object.values(state.events).map(r => ({ ...r.event, syncResult: r.result?.status ?? null, reconciledAt: r.reconciledAt ?? null })), claims: Object.entries(state.claims).map(([key, c]) => ({ departureId: key.split('#')[0], passId: key.split('#')[1], ...c })), conflicts: Object.values(state.conflicts).map(({ taskToken, ...c }) => c), checkpoints: Object.values(state.checkpoints), integrityAlerts: Object.values(state.integrityAlerts), transfers: Object.values(state.transfers), devices: Object.values(state.devices).map(publicDevice), signedHistory: Object.values(state.signedRecords).map(r => ({ deviceId: r.record.body.deviceId, gateId: r.record.body.gateId, departureId: r.record.body.departureId, eventId: r.record.body.eventId, sequence: r.record.body.sequence, digest: r.record.digest, previousDigest: r.record.body.previousDigest, type: r.record.body.type, acceptedAt: r.acceptedAt })), recoveryCases: Object.values(state.recoveryCases), replacementGrants: Object.values(state.replacementGrants), recoveryAuthorizations: Object.values(state.passengerRecoveryAuthorizations), recoveryHandoffs: Object.values(state.recoveryHandoffs), recoveryAdmissions: Object.values(state.recoveryAdmissions) }; }
  async listReplacementGrants() { await this.queue.tail; return Object.values((await this.read()).replacementGrants); }
  async commitReplacement(request, privateKey, at) { return this.mutate(state => commitReplacement(state, request, state.devices[request.deviceId], state.recoveryCases[request.recoveryId], privateKey, at, this.capacityConfig)); }
  async listRecoveryCases() { await this.queue.tail; return Object.values((await this.read()).recoveryCases); }
  async openRecovery(input, at) { return this.mutate(state => openRecovery(state, input, recoveryEvidence(state), at)); }
  async recordRecoveryEvidence(id, input, at) { return this.mutate(state => recordRecoveryEvidence(state, id, input, recoveryEvidence(state), at)); }
  async authorizeRecovery(id, input, at) { return this.mutate(state => authorizeRecovery(state, id, input, recoveryEvidence(state), at)); }
  async completeRecovery(id, input, at) { return this.mutate(state => completeRecovery(state, id, input, recoveryEvidence(state), at)); }
  async listConflicts() { await this.queue.tail; return Object.values((await this.read()).conflicts); }
  async getConflict(id) { await this.queue.tail; return (await this.read()).conflicts[id] ?? null; }
  async updateConflict(id, patch) { return this.mutate(state => { const row = state.conflicts[id]; if (!row) return null; Object.assign(row, patch); return row; }); }
  async markWorkflowStarted(id, executionArn, at) { return this.mutate(state => { const row = state.conflicts[id]; if (!row) return null; row.executionArn = executionArn; row.workflowUpdatedAt = at; if (['PENDING_START', 'START_FAILED'].includes(row.workflowStatus)) row.workflowStatus = 'STARTED'; return row; }); }
  async markWorkflowStartFailed(id, at) { return this.mutate(state => { const row = state.conflicts[id]; if (!row) return null; if (['PENDING_START', 'START_FAILED'].includes(row.workflowStatus)) { row.workflowStatus = 'START_FAILED'; row.workflowAttempts = (row.workflowAttempts || 0) + 1; row.workflowUpdatedAt = at; } return row; }); }
  async reviewConflict(id, action, reason, at) { return this.mutate(state => { const row = state.conflicts[id]; if (!row) return null; if (row.reviewStatus !== (action === 'ACKNOWLEDGED' ? 'UNREVIEWED' : 'ACKNOWLEDGED')) return false; row.reviewStatus = action; row.history.push({ action, reason, at }); return row; }); }
  async requestTransfer(request, at) { return this.mutate(state => requestTransfer(state, request, at)); }
  async commitSurrender(id, receipt, grant, at) { return this.mutate(state => commitSurrender(state, id, receipt, grant, at)); }
  async completeTransfer(id, acknowledgement, at) { return this.mutate(state => completeTransfer(state, id, acknowledgement, at)); }
  async getTransfer(id) { await this.queue.tail; return (await this.read()).transfers[id] ?? null; }
  async listTransfers() { await this.queue.tail; return Object.values((await this.read()).transfers); }
  async createDeviceChallenge(scope, now = Date.now()) { return this.mutate(state => { const c = newChallenge(scope, now); state.challenges[c.challengeId] = c; return c; }); }
  async createReplacementChallenge(scope, now = Date.now()) { return this.mutate(state => { const c = newReplacementChallenge(state, scope, now); state.challenges[c.challengeId] = c; return c; }); }
  async enrollDevice(challengeId, publicKey, proof, now = Date.now()) { return this.mutate(state => enrollDevice(state, challengeId, publicKey, proof, now).then(publicDevice)); }
  async listDevices() { await this.queue.tail; return Object.values((await this.read()).devices).map(publicDevice); }
  async getDevice(id) { await this.queue.tail; return publicDevice((await this.read()).devices[id]); }
  async getDeviceForGate(departureId, gateId) { await this.queue.tail; return publicDevice(Object.values((await this.read()).devices).find(d => d.departureId === departureId && d.gateId === gateId)); }
  async getSignedHistory(id) { await this.queue.tail; return (await this.read()).signedRecords[id] ?? null; }
  async changeDeviceStatus(id, status) { return this.mutate(state => publicDevice(changeDeviceStatus(state, id, status))); }
  async applySignedBatch(records, issuerPublicKey) { return this.mutate(async state => { const results = []; for (const record of records) results.push(await applySignedRecord(state, record, issuerPublicKey)); return { results, summary: summary(state) }; }); }
  async evaluatePassengerRecoveryEligibility(input, issuerPublicKey, now = Date.now()) { await this.queue.tail; return evaluatePassengerRecoveryEligibility(await this.read(), input, issuerPublicKey, { config: this.capacityConfig, now }); }
  async authorizePassengerRecovery(input, issuerPublicKey, at = new Date().toISOString()) { return this.mutate(state => authorizePassengerRecovery(state, input, issuerPublicKey, { config: this.capacityConfig, now: Date.parse(at), at })); }
  async getPassengerRecoveryAuthorization(id) { await this.queue.tail; return getPassengerRecoveryAuthorization(await this.read(), id); }
  async issuePassengerRecoveryPasses(input, privateKey, issuerKeyId, issuerPublicKey, at = Date.now()) { return this.mutate(state => issueRecoveryPasses(state, input, privateKey, issuerKeyId, issuerPublicKey, at, this.capacityConfig)); }
  async getRecoveryPassIssuance(authorizationId, issuerPublicKey) { await this.queue.tail; return getRecoveryPassIssuance(await this.read(), authorizationId, issuerPublicKey); }
  async commitRecoveryCapacityHandoff(request, privateKey, issuerPublicKey, at = Date.now()) { return this.mutate(state => commitRecoveryCapacityHandoff(state, request, privateKey, issuerPublicKey, at, this.capacityConfig)); }
  async getRecoveryHandoffsForDevice(deviceId) { await this.queue.tail; return recoveryHandoffsForDevice(await this.read(), deviceId); }
  async getRecoveryHandoffStatus(authorizationId) { await this.queue.tail; return recoveryHandoffStatus(await this.read(), authorizationId); }
}
