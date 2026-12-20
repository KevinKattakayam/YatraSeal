import { randomUUID, verify } from 'node:crypto';
import { gateAccounting, admissionDecision } from '../accounting.js';
import { canonical, validPayload, DEPARTURE } from '../shared.js';
import { departure } from '../config.js';

export const TRANSITIONS = Object.freeze({
  UNINITIALIZED: ['READY_ONLINE', 'READY_OFFLINE', 'STORAGE_UNAVAILABLE'],
  READY_ONLINE: ['READY_OFFLINE', 'SYNC_PENDING', 'RECONCILED', 'STORAGE_UNAVAILABLE'],
  READY_OFFLINE: ['READY_ONLINE', 'SYNC_PENDING', 'STORAGE_UNAVAILABLE'],
  SYNC_PENDING: ['SYNC_IN_PROGRESS', 'READY_OFFLINE', 'STORAGE_UNAVAILABLE'],
  SYNC_IN_PROGRESS: ['SYNC_FAILED', 'RECONCILED', 'REVIEW_REQUIRED', 'STORAGE_UNAVAILABLE'],
  SYNC_FAILED: ['SYNC_IN_PROGRESS', 'READY_OFFLINE', 'STORAGE_UNAVAILABLE'],
  RECONCILED: ['READY_OFFLINE', 'SYNC_PENDING', 'STORAGE_UNAVAILABLE'],
  REVIEW_REQUIRED: ['READY_OFFLINE', 'SYNC_PENDING', 'STORAGE_UNAVAILABLE'],
  STORAGE_UNAVAILABLE: []
});
export class GateRuntime {
  constructor({ gateId, storage, publicKey, timeline, clock, idFactory = randomUUID }) {
    if (!departure().gates.some(g => g.id === gateId)) throw Error('Unknown gate');
    this.gateId = gateId; this.departureId = DEPARTURE; this.allocationVersion = departure().allocationVersion;
    this.assigned = departure().gates.find(g => g.id === gateId).allocation;
    this.storage = storage; this.publicKey = publicKey; this.timeline = timeline; this.clock = clock; this.idFactory = idFactory;
    storage.metadata ||= new Map(); this.metadata = storage.metadata;
    const prior = this.metadata.get(gateId) || {};
    this.connected = prior.connected ?? true; this.state = 'UNINITIALIZED'; this.lastSync = prior.lastSync ?? null;
    try { this.records(); this.move(this.connected ? 'READY_ONLINE' : 'READY_OFFLINE'); if (this.connected && this.counts().pending) this.move('SYNC_PENDING'); this.log('GATE_INITIALIZED'); }
    catch { this.state = 'STORAGE_UNAVAILABLE'; this.log('STORAGE_UNAVAILABLE'); }
  }
  records() { const rows = this.storage.get(this.gateId); if (!Array.isArray(rows)) { this.state = 'STORAGE_UNAVAILABLE'; throw Error('Gate storage unavailable'); } return rows; }
  move(next) { if (!TRANSITIONS[this.state]?.includes(next)) throw Error(`Invalid gate transition ${this.state} -> ${next}`); this.state = next; }
  counts() { return gateAccounting(this.records(), this.gateId); }
  log(type, reason = null) { this.timeline.push({ sequence: this.timeline.length + 1, at: this.clock(), gateId: this.gateId, departureId: this.departureId, type, reason, state: this.state, accounting: this.state === 'STORAGE_UNAVAILABLE' ? null : this.counts() }); }
  connect(value) { if (this.state === 'STORAGE_UNAVAILABLE') throw Error('Storage unavailable'); if (this.connected === value) return; this.connected = value; this.metadata.set(this.gateId, { connected: value, lastSync: this.lastSync }); this.move(value ? (this.counts().pending ? 'SYNC_PENDING' : 'READY_ONLINE') : 'READY_OFFLINE'); this.log(value ? 'NETWORK_RESTORED' : 'NETWORK_PARTITION_STARTED'); }
  admit(kind, envelope = null) {
    if (this.state === 'STORAGE_UNAVAILABLE') return { accepted: false, reason: 'STORAGE_UNAVAILABLE' };
    const rows = this.records(); let reason = null;
    if (kind === 'VERIFIED') {
      reason = validPayload(envelope?.payload, this.gateId, Date.parse(this.clock()));
      if (!reason) { try { if (!verify(null, Buffer.from(canonical(envelope.payload)), this.publicKey, Buffer.from(envelope.signature, 'base64'))) reason = 'Invalid signature'; } catch { reason = 'Invalid signature'; } }
    }
    const candidate = { eventId: this.idFactory(), departureId: this.departureId, allocationVersion: this.allocationVersion, gateId: this.gateId, kind, passId: kind === 'VERIFIED' ? envelope?.payload?.passId : null, occurredAt: this.clock(), envelope, synced: false };
    reason ||= admissionDecision(rows, candidate);
    if (reason) { this.log(reason === 'Allocation full' ? 'ALLOCATION_EXHAUSTED' : 'PASS_REJECTED', reason); return { accepted: false, reason }; }
    rows.push(candidate);
    if (this.connected && this.state !== 'SYNC_PENDING') this.move('SYNC_PENDING');
    this.log('PASS_ACCEPTED_LOCALLY', kind); this.log('EVENT_QUEUED', candidate.eventId);
    return { accepted: true, event: candidate };
  }
  async sync(transport) {
    if (!this.connected) throw Error('Gate disconnected');
    const pending = this.records().filter(e => !e.synced);
    if (!pending.length) return [];
    this.move('SYNC_IN_PROGRESS'); this.log('SYNC_ATTEMPTED');
    try {
      const results = await transport(pending);
      for (const result of results) { const event = pending.find(e => e.eventId === result.eventId); if (event && ['SYNCED_OK', 'DUPLICATE_AFTER_SYNC'].includes(result.status)) { event.synced = true; event.syncResult = result.status; this.log(result.retry ? 'IDEMPOTENT_RETRY_RECOGNIZED' : result.status === 'DUPLICATE_AFTER_SYNC' ? 'CROSS_GATE_CONFLICT_IDENTIFIED' : 'SYNC_ACKNOWLEDGED', result.status); } }
      this.lastSync = this.clock(); this.metadata.set(this.gateId, { connected: this.connected, lastSync: this.lastSync }); this.move(results.some(r => r.status === 'DUPLICATE_AFTER_SYNC') ? 'REVIEW_REQUIRED' : 'RECONCILED'); this.log('ACCOUNTING_RECONCILED');
      return results;
    } catch (error) { this.move('SYNC_FAILED'); this.log('SYNC_FAILED', error.message); throw error; }
  }
}
