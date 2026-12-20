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
import { validateRecoveryAuthorizationLedger } from './authorization.js';

const ISSUER = generateKeyPairSync('ed25519');
const ISSUER_PUBLIC = ISSUER.publicKey.export({ type: 'spki', format: 'pem' });
const BASE_SEEDS = Object.freeze([0x11b101, 0x11b102, 0x11b103, 0x11b104, 0x11b105, 0x11b106, 0x11b107, 0x11b108, 0x11b109, 0x11b10a]);
const at = '2026-12-19T12:00:00.000Z', now = Date.parse(at);
const id = n => `PAX-H${String(n).padStart(3, '0')}`;

function makePass(passengerId, gate = 'A') {
  const payload = { version: 1, keyId: 'demo-1', passId: `YS-${randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase()}`, departureId: 'DEMO-WINTER-001', allocationVersion: 1, allowedGates: [gate], expiresAt: now + 86400000, recoveryPassengerId: passengerId };
  return { payload, signature: sign(null, Buffer.from(canonical(payload)), ISSUER.privateKey).toString('base64') };
}
function network(capacity) { return { departures: [{ id: 'DEMO-RECOVERY-001', locationId: 'KEDARNATH', departureAt: 500, deadline: 700, status: 'CONFIRMED', capacity, confirmed: capacity, reserved: 0, used: 0, assistance: ['WHEELCHAIR'], walkMinutes: 0, travelMinutes: 30, risk: 1 }] }; }

async function closeGate(repo) {
  const keys = await createGateKeys(), c = await repo.createDeviceChallenge({ deviceId: randomUUID(), gateId: 'A', departureId: 'DEMO-WINTER-001' }, now), d = await repo.enrollDevice(c.challengeId, keys.publicKey, await proveEnrollment(c, keys.privateKey), now + 1);
  const closure = await signHistoryEvent(d, keys.privateKey, 1, null, 'GATE_CLOSURE', { eventId: randomUUID(), closed: true });
  const allocation = CONFIG.departures[0].gates[0].allocation;
  const cp = { gateId: 'A', departureId: d.departureId, allocationVersion: 1, allocationRevision: 0, assigned: allocation, revision: 1, closed: true, physical: 0, verified: 0, manual: 0, observations: 0, pending: 0, pendingEventIds: [], eventIds: [], at };
  const checkpoint = await signHistoryEvent(d, keys.privateKey, 2, closure.digest, 'CHECKPOINT', { eventId: randomUUID(), checkpoint: cp });
  await repo.applySignedBatch([closure, checkpoint], ISSUER_PUBLIC);
  await repo.putCheckpoint({ ...cp, deviceId: d.deviceId, enrollmentRevision: 1, historyEventId: checkpoint.body.eventId, historySequence: 2, historyDigest: checkpoint.digest });
}

async function proposal(repo, passengerId, envelope = makePass(passengerId)) {
  const input = { entitlements: [{ passengerId, envelope }] }, evaluation = await repo.evaluatePassengerRecoveryEligibility(input, ISSUER_PUBLIC, now);
  const net = network(evaluation.capacity.available), requests = [{ id: `REQ-${passengerId}`, passengerIds: [passengerId], origin: 'KEDARNATH', originalDepartureId: 'DEMO-WINTER-001', readyAt: 100, maxWait: 1000, maxWalk: 0, maxTransferWait: 1000, reason: 'CANCELLED', groupPolicy: 'KEEP_TOGETHER', requiredAssistance: [] }];
  const plan = planPassengerRecovery(net, requests);
  return { operationId: randomUUID(), expectedCapacityRevision: evaluation.capacity.revision, proposal: { network: net, requests, plan, evidenceRevisions: Object.fromEntries(evaluation.entitlements.map(e => [e.passengerId, e.evidenceRevision])) }, entitlements: Object.entries(plan.memberAssignments).filter(([, d]) => d).map(([p]) => input.entitlements.find(e => e.passengerId === p)) };
}

function rng(seed) { let state = seed >>> 0; return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x100000000; }; }

export async function runSeededAuthorizationHarness(seedSchedule = BASE_SEEDS) {
  const outcomes = [], failures = [], checks = { conservation: 0, uniqueEntitlements: 0, idempotency: 0, atomicGroups: 0, uncertainExcluded: 0, capacityRevisionFencing: 0, restartRetry: 0, injectedPrecommitFailure: 0 };
  for (const seed of seedSchedule) {
    const dir = await mkdtemp(join(tmpdir(), 'ys-auth-invariant-')), path = join(dir, 'repository.json'), repo = new LocalRepository(path);
    try {
      await closeGate(repo);
      const persist = repo.persistState;
      repo.persistState = async state => {
        if (!validateRecoveryAuthorizationLedger(state, repo.capacityConfig)) throw Error(`SEED_${seed}_PERSISTED_LEDGER_INVARIANT`);
        const pool = recoveryPoolAvailability(state, repo.capacityConfig);
        if (!pool.conserved || pool.available < 0 || pool.available + pool.committed !== pool.capacity) throw Error(`SEED_${seed}_PERSISTED_CONSERVATION_INVARIANT`);
        checks.conservation++;
        return persist(state);
      };
      const uncertain = await proposal(repo, `${id(seed % 900 + 1)}-U`, makePass(`${id(seed % 900 + 1)}-U`, 'B'));
      const uncertainResult = await repo.authorizePassengerRecovery(uncertain, ISSUER_PUBLIC, at);
      if (uncertainResult.accepted || !['ORIGINAL_ENTITLEMENT_ACTIVE', 'ORIGINAL_ENTITLEMENT_UNCERTAIN'].includes(uncertainResult.errorCode)) throw Error(`SEED_${seed}_UNCERTAIN_NOT_REJECTED`);
      checks.uncertainExcluded++;

      const random = rng(seed), order = Array.from({ length: 5 }, (_, i) => i + 1).sort(() => random() - 0.5), initial = await Promise.all(order.map(n => proposal(repo, `${id(seed % 800 + n)}-${seed.toString(16).toUpperCase()}`)));
      const checkedPersist = repo.persistState;
      repo.persistState = async () => { throw Error('INJECTED_PRECOMMIT_FAILURE'); };
      let failedAsExpected = false;
      try { await repo.authorizePassengerRecovery(initial[0], ISSUER_PUBLIC, at); } catch (error) { failedAsExpected = error.message === 'INJECTED_PRECOMMIT_FAILURE'; }
      repo.persistState = checkedPersist;
      if (!failedAsExpected || Object.keys((await repo.read()).passengerRecoveryAuthorizations).length) throw Error(`SEED_${seed}_PRECOMMIT_FAILURE_MUTATED`);
      checks.injectedPrecommitFailure++;

      const raced = await Promise.all(initial.map(input => repo.authorizePassengerRecovery(input, ISSUER_PUBLIC, at)));
      const winners = raced.filter(x => x.accepted);
      if (winners.length !== 1 || raced.filter(x => x.errorCode === 'STALE_CAPACITY_REVISION').length !== 4) throw Error(`SEED_${seed}_CONCURRENT_ORDERING_INVALID`);
      checks.capacityRevisionFencing++;
      const rebuilt = new LocalRepository(path), winnerInput = initial.find(input => raced[initial.indexOf(input)].accepted), retry = await rebuilt.authorizePassengerRecovery(winnerInput, ISSUER_PUBLIC, at);
      if (!retry.retry || retry.authorizationId !== winners[0].authorizationId) throw Error(`SEED_${seed}_RESTART_RETRY_INVALID`);
      checks.restartRetry++;
      const conflict = await rebuilt.authorizePassengerRecovery({ ...winnerInput, proposal: { ...winnerInput.proposal, weights: { wait: 2 } } }, ISSUER_PUBLIC, at);
      if (conflict.errorCode !== 'OPERATION_ID_CONFLICT') throw Error(`SEED_${seed}_OPERATION_CONFLICT_MISSED`);
      checks.idempotency++;

      for (const n of order) {
        if (Object.values((await repo.read()).passengerRecoveryAuthorizations).length >= 3) break;
        const candidate = await proposal(repo, `${id(seed % 800 + n + 50)}-${seed.toString(16).toUpperCase()}`);
        const outcome = await repo.authorizePassengerRecovery(candidate, ISSUER_PUBLIC, at);
        if (!outcome.accepted && outcome.errorCode !== 'NO_AUTHORIZABLE_ASSIGNMENTS') throw Error(`SEED_${seed}_FOLLOWUP_UNEXPECTED_${outcome.errorCode}`);
        if (!validateRecoveryAuthorizationLedger(await repo.read(), repo.capacityConfig)) throw Error(`SEED_${seed}_LEDGER_INVARIANT`);
        const pool = recoveryPoolAvailability(await repo.read(), repo.capacityConfig);
        if (!pool.conserved || pool.available < 0 || pool.available + pool.committed !== pool.capacity) throw Error(`SEED_${seed}_CONSERVATION`);
        checks.conservation++;
      }
      const state = await repo.read(), committed = Object.values(state.passengerRecoveryAuthorizations), passengerIds = committed.flatMap(x => x.passengers.map(p => p.passengerId));
      if (committed.length !== 3 || passengerIds.length !== new Set(passengerIds).size) throw Error(`SEED_${seed}_UNIQUE_OR_CAPACITY`);
      checks.uniqueEntitlements += passengerIds.length; checks.atomicGroups += committed.every(row => row.passengers.length === row.capacity.seats) ? 1 : 0;
      outcomes.push({ seed, status: 'PASS', commits: committed.length, capacityRemaining: recoveryPoolAvailability(state, repo.capacityConfig).available, rejectedConcurrent: raced.filter(x => !x.accepted).length });
    } catch (error) {
      failures.push({ seed, error: error.message, stack: error.stack }); outcomes.push({ seed, status: 'FAIL', error: error.message });
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  return { schemaVersion: 1, kind: 'SEEDED_LOCAL_AUTHORIZATION_INVARIANT_HARNESS', generatedAt: new Date().toISOString(), seedSchedule: [...seedSchedule], runs: outcomes, failures, checks, status: failures.length ? 'FAIL' : 'PASS', limitations: ['Deterministic synthetic local repository scenarios; not cross-process or power-loss testing.'] };
}

if (process.argv[1]?.endsWith('authorization-harness.mjs')) {
  const report = await runSeededAuthorizationHarness();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.failures.length) process.exitCode = 1;
}
