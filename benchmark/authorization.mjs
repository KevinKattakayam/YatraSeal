import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalRepository } from '../local-repository.js';
import { CONFIG } from '../config.js';
import { canonical } from '../shared.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { planPassengerRecovery } from '../passenger-recovery.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { validateRecoveryAuthorizationLedger } from '../passenger-recovery/authorization.js';

const issuer = generateKeyPairSync('ed25519'), publicKey = issuer.publicKey.export({ type: 'spki', format: 'pem' });
const instant = new Date().toISOString(), now = Date.parse(instant);
const pct = (values, p) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]; };
const ms = start => Number(process.hrtime.bigint() - start) / 1e6;

function pass(passengerId) {
  const payload = { version: 1, keyId: 'demo-1', passId: `YS-${randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase()}`, departureId: 'DEMO-WINTER-001', allocationVersion: 1, allowedGates: ['A'], expiresAt: now + 86400000, recoveryPassengerId: passengerId };
  return { payload, signature: sign(null, Buffer.from(canonical(payload)), issuer.privateKey).toString('base64') };
}
async function closeGate(repo) {
  const keys = await createGateKeys(), c = await repo.createDeviceChallenge({ deviceId: randomUUID(), gateId: 'A', departureId: 'DEMO-WINTER-001' }, now), d = await repo.enrollDevice(c.challengeId, keys.publicKey, await proveEnrollment(c, keys.privateKey), now + 1);
  const closure = await signHistoryEvent(d, keys.privateKey, 1, null, 'GATE_CLOSURE', { eventId: randomUUID(), closed: true });
  const cp = { gateId: 'A', departureId: d.departureId, allocationVersion: 1, allocationRevision: 0, assigned: 12, revision: 1, closed: true, physical: 0, verified: 0, manual: 0, observations: 0, pending: 0, pendingEventIds: [], eventIds: [], at: instant };
  const checkpoint = await signHistoryEvent(d, keys.privateKey, 2, closure.digest, 'CHECKPOINT', { eventId: randomUUID(), checkpoint: cp });
  await repo.applySignedBatch([closure, checkpoint], publicKey);
  await repo.putCheckpoint({ ...cp, deviceId: d.deviceId, enrollmentRevision: 1, historyEventId: checkpoint.body.eventId, historySequence: 2, historyDigest: checkpoint.digest });
}
async function inputFor(repo, n) {
  const passengerId = `PAX-BENCH-${String(n).padStart(3, '0')}`, envelope = pass(passengerId), evaluation = await repo.evaluatePassengerRecoveryEligibility({ entitlements: [{ passengerId, envelope }] }, publicKey, now);
  const network = { departures: [{ id: 'DEMO-RECOVERY-001', locationId: 'KEDARNATH', departureAt: 500, deadline: 700, status: 'CONFIRMED', capacity: evaluation.capacity.available, confirmed: evaluation.capacity.available, reserved: 0, used: 0, assistance: [], walkMinutes: 0, travelMinutes: 30, risk: 1 }] };
  const requests = [{ id: `REQ-${passengerId}`, passengerIds: [passengerId], origin: 'KEDARNATH', originalDepartureId: 'DEMO-WINTER-001', readyAt: 100, maxWait: 1000, maxWalk: 0, maxTransferWait: 1000, reason: 'CANCELLED', groupPolicy: 'KEEP_TOGETHER', requiredAssistance: [] }], plan = planPassengerRecovery(network, requests);
  return { operationId: randomUUID(), expectedCapacityRevision: evaluation.capacity.revision, proposal: { network, requests, plan, evidenceRevisions: Object.fromEntries(evaluation.entitlements.map(e => [e.passengerId, e.evidenceRevision])) }, entitlements: plan.memberAssignments[passengerId] ? [{ passengerId, envelope }] : [] };
}
async function runWorkload(count) {
  const dir = await mkdtemp(join(tmpdir(), 'ys-auth-bench-')), repo = new LocalRepository(join(dir, 'state.json'));
  try {
    await closeGate(repo);
    const latencies = [], statuses = {}, failures = []; let committed = 0;
    for (let n = 1; n <= count; n++) {
      const input = await inputFor(repo, n), start = process.hrtime.bigint();
      try {
        const result = await repo.authorizePassengerRecovery(input, publicKey, instant), elapsed = ms(start);
        latencies.push(elapsed); statuses[result.errorCode ?? result.status] = (statuses[result.errorCode ?? result.status] || 0) + 1;
        if (result.accepted) committed++;
        if (!validateRecoveryAuthorizationLedger(await repo.read(), repo.capacityConfig)) failures.push(`LEDGER_INVARIANT_AFTER_${n}`);
        const pool = recoveryPoolAvailability(await repo.read(), repo.capacityConfig);
        if (!pool.conserved || pool.available < 0 || pool.available + pool.committed !== pool.capacity) failures.push(`CAPACITY_INVARIANT_AFTER_${n}`);
      } catch (error) { failures.push(`OP_${n}:${error.message}`); latencies.push(ms(start)); }
    }
    const state = await repo.read();
    return { attempts: count, completedOperations: latencies.length, successfulCommitments: committed, expectedBusinessRejections: count - committed, unexpectedFailures: failures.length, failureDetails: failures, rejectionAndOutcomeCodes: statuses, medianLatencyMs: Number(pct(latencies, 0.5).toFixed(3)), ...(latencies.length >= 20 ? { p95LatencyMs: Number(pct(latencies, 0.95).toFixed(3)) } : {}), conservationViolations: failures.filter(x => x.startsWith('CAPACITY_INVARIANT')).length, duplicateAuthorizationViolations: failures.filter(x => x.startsWith('LEDGER_INVARIANT')).length, retainedCommitments: Object.keys(state.passengerRecoveryAuthorizations).length, measurementScope: 'Single-process local JSON repository; synthetic, no DynamoDB performance claim.' };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function runRetryWorkload(count = 25) {
  const dir = await mkdtemp(join(tmpdir(), 'ys-auth-retry-bench-')), repo = new LocalRepository(join(dir, 'state.json'));
  try {
    await closeGate(repo); const input = await inputFor(repo, 9000), first = await repo.authorizePassengerRecovery(input, publicKey, instant);
    if (!first.accepted) throw Error('RETRY_BENCH_SETUP_FAILED');
    const samples = [], ids = new Set();
    for (let i = 0; i < count; i++) { const start = process.hrtime.bigint(), result = await repo.authorizePassengerRecovery(input, publicKey, instant); samples.push(ms(start)); ids.add(result.authorizationId); if (!result.retry) throw Error('RETRY_BENCH_NOT_IDEMPOTENT'); }
    return { workload: 'EXACT_RETRY', attempts: count, sameAuthorizationResults: ids.size === 1, medianLatencyMs: Number(pct(samples, .5).toFixed(3)), ...(samples.length >= 20 ? { p95LatencyMs: Number(pct(samples, .95).toFixed(3)) } : {}), additionalCommittedSeats: recoveryPoolAvailability(await repo.read(), repo.capacityConfig).committed - 1 };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function runContentionWorkload(count = 25) {
  const dir = await mkdtemp(join(tmpdir(), 'ys-auth-contention-bench-')), repo = new LocalRepository(join(dir, 'state.json'));
  try {
    await closeGate(repo);
    for (const n of [9100, 9101]) { const input = await inputFor(repo, n); if (!(await repo.authorizePassengerRecovery(input, publicKey, instant)).accepted) throw Error('CONTENTION_BENCH_SETUP_FAILED'); }
    const inputs = await Promise.all(Array.from({ length: count }, (_, i) => inputFor(repo, 9200 + i))), starts = inputs.map(() => process.hrtime.bigint());
    const results = await Promise.all(inputs.map((input, i) => repo.authorizePassengerRecovery(input, publicKey, instant).then(result => ({ result, elapsedMs: ms(starts[i]) }))));
    const elapsed = results.map(x => x.elapsedMs), committed = results.filter(x => x.result.accepted).length, state = await repo.read(), pool = recoveryPoolAvailability(state, repo.capacityConfig);
    return { workload: 'CONTENDED_FINAL_SEAT', attempts: count, successfulCommitments: committed, staleBusinessRejections: results.filter(x => x.result.errorCode === 'STALE_CAPACITY_REVISION').length, unexpectedOutcomes: results.filter(x => !x.result.accepted && x.result.errorCode !== 'STALE_CAPACITY_REVISION').length, medianLatencyMs: Number(pct(elapsed, .5).toFixed(3)), ...(elapsed.length >= 20 ? { p95LatencyMs: Number(pct(elapsed, .95).toFixed(3)) } : {}), remainingPool: pool.available, conserved: pool.conserved, ledgerValid: validateRecoveryAuthorizationLedger(state, repo.capacityConfig) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const report = { schemaVersion: 1, kind: 'LOCAL_PASSENGER_RECOVERY_AUTHORIZATION_BENCHMARK', generatedAt: new Date().toISOString(), runtime: { node: process.version, platform: process.platform, arch: process.arch }, workloads: [] };
for (const count of [10, 25, 50, 100]) report.workloads.push(await runWorkload(count));
report.retryWorkload = await runRetryWorkload();
report.contentionWorkload = await runContentionWorkload();
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.workloads.some(x => x.unexpectedFailures || x.conservationViolations || x.duplicateAuthorizationViolations || x.completedOperations !== x.attempts || x.retainedCommitments !== Math.min(x.attempts, 3)) || !report.retryWorkload.sameAuthorizationResults || report.retryWorkload.additionalCommittedSeats || report.contentionWorkload.successfulCommitments !== 1 || report.contentionWorkload.unexpectedOutcomes || !report.contentionWorkload.conserved || !report.contentionWorkload.ledgerValid) process.exitCode = 1;
