import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { CONFIG, departure } from '../config.js';
import { canonical, DEPARTURE } from '../shared.js';
import { departureAccounting } from '../accounting.js';
import { reconcile, summary } from '../sync-core.js';
import { GateRuntime } from './runtime.js';
import { makeCheckpoint, departureAssurance } from '../assurance.js';
import { createEvidence, verifyEvidence } from '../evidence.js';
import { LocalRepository } from '../local-repository.js';
import { ConflictWorkflow } from '../workflow.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRANSFER_SCENARIOS, runTransferScenario } from './transfer-lab.js';
import { DEVICE_SCENARIOS, runDeviceScenario } from './device-lab.js';
import { RECOVERY_SCENARIOS, runRecoveryScenario } from './recovery-lab.js';
import { REPLACEMENT_SCENARIOS, runReplacementScenario } from './replacement-lab.js';

export const SCENARIOS = Object.freeze(['normal', 'outage', 'local_duplicate', 'cross_gate', 'lost_ack', 'manual', 'wrong_gate', 'recovery', 'mixed', 'independent_partition', 'custom_partition', 'assurance_one_gate_offline', 'assurance_stale_checkpoint', 'assurance_retry', 'assurance_review', 'assurance_workflow_failure', 'assurance_event_mismatch', 'assurance_version_mismatch', 'assurance_evidence_tamper', ...TRANSFER_SCENARIOS, ...DEVICE_SCENARIOS, ...RECOVERY_SCENARIOS, ...REPLACEMENT_SCENARIOS]);
function snapshot(lab, checkpoints = []) { const state = lab.central; return { events: Object.values(state.events).map(x => x.event), claims: Object.entries(state.claims).map(([key, c]) => ({ departureId: key.split('#')[0], passId: key.split('#')[1], ...c })), conflicts: Object.values(state.conflicts || {}), checkpoints }; }
function assurance(lab, checkpoints = []) { return departureAssurance({ ...snapshot(lab, checkpoints), now: '2026-12-17T12:00:00.000Z' }); }
function checkpoint(lab, gateId, closed = true) { const rows = lab.storage.get(gateId); return makeCheckpoint({ gateId, departureId: DEPARTURE, allocationVersion: 1, assigned: gateId === 'A' ? 12 : 8, revision: rows.length, closed }, rows, '2026-12-17T00:00:00.000Z'); }
export function createLab(seed = 4171) {
  let tick = 0, serial = 0, rng = seed >>> 0;
  const next = () => ((rng = (rng * 1664525 + 1013904223) >>> 0) % 100);
  const clock = () => new Date(Date.UTC(2026, 11, 17, 0, 0, tick++)).toISOString();
  const idFactory = () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`;
  const keys = generateKeyPairSync('ed25519');
  const storage = new Map([['A', []], ['B', []]]), timeline = [], central = { events: {}, claims: {} };
  const makeGate = gateId => new GateRuntime({ gateId, storage, publicKey: keys.publicKey, timeline, clock, idFactory });
  let a = makeGate('A'), b = makeGate('B');
  const pass = (gates = ['A', 'B']) => { const payload = { version: 1, keyId: 'demo-1', passId: `YS-LAB-${String(++serial).padStart(6, '0')}`, departureId: DEPARTURE, allocationVersion: departure().allocationVersion, allowedGates: gates, expiresAt: Date.UTC(2026, 11, 18) }; return { payload, signature: sign(null, Buffer.from(canonical(payload)), keys.privateKey).toString('base64') }; };
  const transport = async events => events.map(e => reconcile(central, e));
  const report = () => departureAccounting([...storage.values()].flat(), summary(central));
  const checks = [];
  const check = (id, condition, detail = '') => checks.push({ id, status: condition ? 'PASS' : 'FAIL', detail });
  const invariant = () => { const r = report(); check('I1_ALLOCATION_BOUNDS', r.allocated <= r.capacity); for (const g of r.gates) check(`I2_${g.gateId}_CAPACITY`, g.physical <= g.assigned); check('I7_PHYSICAL_RECORDS_PRESERVED', r.localPhysical >= r.centralPhysical); return r; };
  return { seed, storage, timeline, central, next, pass, transport, report, check, invariant, checks, get a() { return a; }, get b() { return b; }, reconstruct(gate) { if (gate === 'A') return (a = makeGate('A')); return (b = makeGate('B')); } };
}
export async function runScenario(name, seed = 4171, options = {}) {
  if (TRANSFER_SCENARIOS.includes(name)) return runTransferScenario(name, seed);
  if (DEVICE_SCENARIOS.includes(name)) return runDeviceScenario(name, seed);
  if (RECOVERY_SCENARIOS.includes(name)) return runRecoveryScenario(name, seed);
  if (REPLACEMENT_SCENARIOS.includes(name)) return runReplacementScenario(name, seed);
  if (!SCENARIOS.includes(name)) throw Error('Unknown scenario');
  const started = performance.now(), lab = createLab(seed), { check, invariant, pass, transport } = lab;
  const a = () => lab.a, b = () => lab.b;
  const sync = gate => gate.sync(transport);
  if (name === 'normal') { a().admit('VERIFIED', pass(['A'])); b().admit('VERIFIED', pass(['B'])); await sync(a()); await sync(b()); check('NORMAL_RECONCILED', lab.report().centralUniqueVerified === 2 && lab.report().localPhysical === 2); check('I11_SCENARIO_ISOLATION', createLab(seed).report().localPhysical === 0); }
  if (name === 'outage') { a().connect(false); b().connect(false); for (let i = 0; i < 12; i++) a().admit('VERIFIED', pass()); for (let i = 0; i < 8; i++) b().admit('VERIFIED', pass()); const before = lab.report(); check('EXHAUSTION', !a().admit('MANUAL').accepted && !b().admit('MANUAL').accepted); a().connect(true); b().connect(true); await sync(b()); await sync(a()); check('PARTITION_CAPACITY', before.localPhysical === 20 && lab.report().centralPhysical === 20); }
  if (name === 'local_duplicate') { const p = pass(); a().admit('VERIFIED', p); const before = a().counts().physical; check('I4_DUPLICATE_ZERO', !a().admit('VERIFIED', p).accepted && a().counts().physical === before); lab.reconstruct('A'); check('I12_RECONSTRUCTION', !a().admit('VERIFIED', p).accepted && a().counts().physical === before); }
  if (name === 'cross_gate') { const p = pass(); a().connect(false); b().connect(false); a().admit('VERIFIED', p); b().admit('VERIFIED', p); const before = lab.report().localPhysical; a().connect(true); b().connect(true); await sync(b()); await sync(a()); check('CROSS_GATE_ACCOUNTING', lab.report().localPhysical === 2 && lab.report().centralPhysical === 2 && lab.report().centralUniqueVerified === 1 && lab.report().conflicts === 1); check('I10_SYNC_NO_CAPACITY_RESTORE', lab.report().localPhysical === before && a().counts().remaining === 11 && b().counts().remaining === 7); }
  if (name === 'lost_ack') { a().admit('VERIFIED', pass()); try { await a().sync(async events => { await transport(events); throw Error('Acknowledgement lost'); }); } catch {} const before = lab.report(); check('I6_FAILED_SYNC_PRESERVED', a().counts().pending === 1); await sync(a()); check('I5_RETRY_IDEMPOTENT', lab.report().centralUniqueVerified === before.centralUniqueVerified && a().counts().pending === 0); }
  if (name === 'manual') { a().admit('MANUAL'); const before = a().counts().physical; check('I8_MANUAL_CONSUMES_CAPACITY', before === 1 && a().counts().remaining === 11); a().admit('OBSERVATION'); check('I9_OBSERVATION_ZERO_CAPACITY', a().counts().physical === before && a().counts().observations === 1); await sync(a()); }
  if (name === 'wrong_gate') { const before = b().counts().physical; check('I3_REJECTION_ZERO_CAPACITY', !b().admit('VERIFIED', pass(['A'])).accepted && b().counts().physical === before); }
  if (name === 'independent_partition') { a().connect(false); a().admit('VERIFIED', pass(['A'])); b().admit('VERIFIED', pass(['B'])); await sync(b()); check('INDEPENDENT_PARTITION', a().counts().pending === 1 && b().counts().pending === 0 && lab.report().centralUniqueVerified === 1); a().connect(true); await sync(a()); check('DELAYED_RECONNECTION', lab.report().centralUniqueVerified === 2 && lab.report().pending === 0); }
  if (name === 'custom_partition') { if (options.offlineA) a().connect(false); if (options.offlineB) b().connect(false); a().admit('VERIFIED', pass(['A'])); b().admit('VERIFIED', pass(['B'])); if (a().connected) await sync(a()); if (b().connected) await sync(b()); check('PARTITION_PENDING', a().counts().pending === (options.offlineA ? 1 : 0) && b().counts().pending === (options.offlineB ? 1 : 0)); if (!a().connected) { a().connect(true); await sync(a()); } if (!b().connected) { b().connect(true); await sync(b()); } check('PARTITION_RECOVERY', lab.report().pending === 0 && lab.report().centralUniqueVerified === 2); }
  if (name === 'recovery') { a().admit('VERIFIED', pass()); a().admit('VERIFIED', pass()); try { await a().sync(async () => { throw Error('Network failure'); }); } catch {} check('RECOVERY_PENDING', a().counts().pending === 2); await sync(a()); check('RECOVERY_RECONCILED', a().counts().pending === 0 && lab.report().centralUniqueVerified === 2); }
  if (name === 'mixed') { for (let i = 0; i < 80; i++) { const gate = lab.next() < 50 ? a() : b(); const choice = lab.next(); if (choice < 12) gate.connect(false); else if (choice < 24) gate.connect(true); else if (choice < 42) gate.admit('OBSERVATION'); else if (choice < 58) gate.admit('MANUAL'); else gate.admit('VERIFIED', pass()); invariant(); } a().connect(true); b().connect(true); await sync(a()); await sync(b()); check('MIXED_RECONCILED', lab.report().pending === 0); }
  if (name === 'assurance_one_gate_offline') { a().connect(false); a().admit('VERIFIED', pass(['A'])); b().admit('VERIFIED', pass(['B'])); await sync(b()); const verdict = assurance(lab, [checkpoint(lab, 'B')]); check('MISSING_GATE_BLOCKS_RECONCILIATION', verdict.verdict === 'ACCOUNTING_INCOMPLETE' && verdict.discrepancies.some(d => d.code === 'GATE_REPORT_MISSING')); }
  if (name === 'assurance_stale_checkpoint') { a().admit('VERIFIED', pass(['A'])); await sync(a()); const old = checkpoint(lab, 'A', false); a().admit('VERIFIED', pass(['A'])); const verdict = assurance(lab, [old, checkpoint(lab, 'B')]); check('OPEN_CHECKPOINT_NOT_FINAL', verdict.verdict === 'ACCOUNTING_INCOMPLETE' && verdict.discrepancies.some(d => d.code === 'GATE_NOT_CLOSED')); }
  if (name === 'assurance_retry') { a().admit('VERIFIED', pass(['A'])); try { await a().sync(async events => { await transport(events); throw Error('Lost acknowledgement'); }); } catch {} const before = summary(lab.central); await sync(a()); check('EXACT_RETRY_COUNTS_STABLE', summary(lab.central).uniqueVerified === before.uniqueVerified && summary(lab.central).physical === before.physical); }
  if (name === 'assurance_review' || name === 'assurance_workflow_failure') { const p = pass(); const one = a().admit('VERIFIED', p).event, two = b().admit('VERIFIED', p).event; const dir = await mkdtemp(join(tmpdir(), 'ys-lab-review-')); try { const repo = new LocalRepository(join(dir, 'state.json')); await repo.applyBatch([one, two]); if (name === 'assurance_review') { await repo.reviewConflict(two.eventId, 'ACKNOWLEDGED', 'DEMO_EXCEPTION', '2026-12-17T00:00:00.000Z'); check('REVIEW_PRESERVES_BOTH_EVENTS', (await repo.getSummary()).physical === 2 && (await repo.getConflict(two.eventId)).reviewStatus === 'ACKNOWLEDGED'); } else { let fail = true; const flow = new ConflictWorkflow(repo, { startExecution: async () => { if (fail) throw Error('Synthetic network failure'); return { executionArn: 'synthetic' }; } }, 'synthetic'); try { await flow.start(two.eventId); } catch {} const retained = await repo.getConflict(two.eventId); fail = false; await flow.recover(10); check('FAILED_WORKFLOW_RECOVERABLE', retained.workflowStatus === 'START_FAILED' && (await repo.getConflict(two.eventId)).workflowStatus === 'STARTED' && (await repo.getSummary()).physical === 2); } } finally { await rm(dir, { recursive: true, force: true }); } }
  if (name === 'assurance_event_mismatch') { const one = a().admit('VERIFIED', pass(['A'])).event; const original = reconcile(lab.central, one); const changed = reconcile(lab.central, { ...one, passId: 'YS-MISMATCH-1' }); check('IMMUTABLE_EVENT_ID_REJECTED', original.status === 'SYNCED_OK' && changed.status === 'PERMANENT_ERROR' && summary(lab.central).physical === 1); }
  if (name === 'assurance_version_mismatch') { const one = a().admit('VERIFIED', pass(['A'])).event; reconcile(lab.central, { ...one, allocationVersion: 2 }); const verdict = assurance(lab, [checkpoint(lab, 'A'), checkpoint(lab, 'B')]); check('VERSION_MISMATCH_REPORTED', verdict.verdict === 'CONFIGURATION_MISMATCH' && verdict.discrepancies.some(d => d.code === 'ALLOCATION_VERSION_MISMATCH')); }
  if (name === 'assurance_evidence_tamper') { const data = snapshot(lab); const verdict = assurance(lab); const bundle = createEvidence({ config: CONFIG, data, report: verdict, generatedAt: '2026-12-17T00:00:00.000Z' }); const trusted = bundle.sha256; bundle.content.report.capacity++; check('DIGEST_TAMPER_DETECTED', !verifyEvidence(bundle, trusted)); }
  const result = invariant();
  return { scenario: name, seed, status: lab.checks.every(c => c.status === 'PASS') ? 'PASS' : 'FAIL', checks: lab.checks, report: result, gates: [a(), b()].map(g => ({ gateId: g.gateId, state: g.state, connected: g.connected, lastSync: g.lastSync, ...g.counts() })), timeline: lab.timeline, durationMs: Number((performance.now() - started).toFixed(3)), simulation: true };
}
