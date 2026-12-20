import { generateKeyPairSync, sign, verify, randomUUID } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import qrcode from '../web/vendor/qrcode.mjs';
import { encodePass } from '../web/qr.js';
import { canonical, DEPARTURE } from '../shared.js';
import { CONFIG } from '../config.js';
import { gateAccounting } from '../accounting.js';
import { departureAssurance, makeCheckpoint } from '../assurance.js';
import { createEvidence } from '../evidence.js';
import { LocalRepository } from '../local-repository.js';
import { measure } from './stats.js';
import { validateTransfer, localSurrender, localActivate, verifyGrant, grantPayload, effectiveCapacity } from '../capacity-transfer.js';
import { requestTransfer, commitSurrender, completeTransfer } from '../transfer-ledger.js';
import { admissionDecision } from '../accounting.js';
import { createGateKeys, signHistoryEvent, verifyHistoryEvent, historyDecision } from '../gate-identity.js';
import { deviceKeyId } from '../device-registry.js';
import { capacityUncertainty, openRecovery, recordRecoveryEvidence, authorizeRecovery, continuityPlan } from '../recovery.js';
import { replacementPayload, commitReplacement, unallocatedBalance, verifyReplacementGrant } from '../replacement.js';
import { ownershipKey, replacementWorkspace, replacementGrantDecision, ownedAccounting } from '../ownership.js';
import { applySignedRecord } from '../signed-reconciliation.js';
import { optimize as optimizeCapacity, generateScenarios as generateOptimizationScenarios } from '../optimization.js';
import { runCounterfactualBenchmark } from './counterfactual.js';

const sizes = (process.env.YATRASEAL_BENCH_SIZES || '20,100,500,1000').split(',').map(Number);
const startedAt = new Date().toISOString();
if (sizes.some(n => !Number.isSafeInteger(n) || n < 1 || n > 1000)) throw Error('Benchmark sizes must be integers 1..1000');
const keys = generateKeyPairSync('ed25519');
const payload = { version: 1, keyId: 'demo-1', passId: 'YS-BENCH-QR', departureId: DEPARTURE, allocationVersion: 1, allowedGates: ['A'], expiresAt: Date.now() + 60000 };
const signature = sign(null, Buffer.from(canonical(payload)), keys.privateKey);
const envelope = { payload, signature: signature.toString('base64') };
const qr = qrcode(0, 'L'); qr.addData(encodePass(envelope)); qr.make();
const scale = 5, margin = 4, size = (qr.getModuleCount() + margin * 2) * scale, pixels = new Uint8ClampedArray(size * size * 4);
for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { const dark = x >= margin * scale && y >= margin * scale && x < (margin + qr.getModuleCount()) * scale && y < (margin + qr.getModuleCount()) * scale && qr.isDark(Math.floor(y / scale) - margin, Math.floor(x / scale) - margin); const i = (y * size + x) * 4; pixels[i] = pixels[i + 1] = pixels[i + 2] = dark ? 0 : 255; pixels[i + 3] = 255; }
const sandbox = { module: { exports: {} }, exports: {} }; vm.runInNewContext(readFileSync(new URL('../web/vendor/jsQR.js', import.meta.url), 'utf8'), sandbox); const decode = sandbox.module.exports;
const timed = async fn => { const started = performance.now(); const result = await fn(); return { ms: performance.now() - started, result }; };
verify(null, Buffer.from(canonical(payload)), keys.publicKey, signature); decode(pixels, size, size);
const results = [];
for (const n of sizes) {
  const samples = Object.fromEntries(['ed25519', 'qrDecode', 'accounting', 'localSync', 'exactRetry', 'conflict', 'evidence', 'transferValidation', 'sourceSurrender', 'grantActivation', 'transferRetry', 'transferRecovery', 'mixedTransfer', 'deviceSign', 'deviceVerify', 'eventHash', 'historyValidation', 'checkpointVerify', 'signedTransferVerify', 'uncertaintyBounds', 'recoveryCase', 'recoveryEvidence', 'continuityPlan', 'recoveryAuthorization', 'replacementValidation', 'replacementReserve', 'replacementRetry', 'replacementSignature', 'replacementOwnership', 'replacementGrantDecision', 'replacementLocalAccounting', 'replacementCentralActivation', 'allocationOptimization'].map(k => [k, []]));
  const failures = Object.fromEntries(Object.keys(samples).map(k => [k, 0]));
  let optimizerWorkload = null;
  const rows = Array.from({ length: n }, (_, i) => ({ eventId: randomUUID(), passId: `YS-BENCH-${i}`, departureId: DEPARTURE, gateId: 'A', allocationVersion: 1, kind: 'VERIFIED', occurredAt: new Date().toISOString(), synced: true }));
  const config = { departures: [{ id: DEPARTURE, capacity: n + 1, allocationVersion: 1, gates: [{ id: 'A', allocation: n }, { id: 'B', allocation: 1 }], gateGroups: { A: ['A'], B: ['B'], BOTH: ['A', 'B'] } }] };
  const optimizerConfig={capacity:20,maxDemand:40,deadlineMinutes:60,gates:[{id:'A',meanDemand:12,demandSigma:3,processingRate:1,failureProbability:.05,connectivityAvailability:.95,arrivalConcentration:.3,minAllocation:0,maxAllocation:20,minServiceShare:0},{id:'B',meanDemand:8,demandSigma:2,processingRate:1,failureProbability:.05,connectivityAvailability:.95,arrivalConcentration:.3,minAllocation:0,maxAllocation:20,minServiceShare:0}],minReserve:0,maxReserve:5,commonCauseProbability:.08,reserveRecoveryProbability:.8,riskAlpha:.9,riskAversion:.5,weights:{unserved:10,stranded:1,reserve:.5,delay:2,fairness:2,recovery:2},optimizationScenarios:Math.max(20,n),maxCandidates:100000,seed:190001+n,evaluationSeed:290001+n};
  const optimizerScenarios=generateOptimizationScenarios(optimizerConfig,optimizerConfig.optimizationScenarios,optimizerConfig.seed);const optimizerWarmup=optimizeCapacity(optimizerConfig,optimizerScenarios);optimizerWorkload={scenarioCount:optimizerScenarios.length,seed:optimizerConfig.seed,candidateCount:optimizerWarmup.candidateCount,feasibleCandidateCount:optimizerWarmup.feasibleCandidateCount,searchComplete:optimizerWarmup.searchComplete,exact:optimizerWarmup.exact};
  for(let i=0;i<20;i++){const x=await timed(()=>optimizeCapacity(optimizerConfig,optimizerScenarios));samples.allocationOptimization.push(x.ms);if(!x.result.searchComplete||x.result.violations!==0)failures.allocationOptimization++;}
  for (let i = 0; i < n; i++) { const x = await timed(() => verify(null, Buffer.from(canonical(payload)), keys.publicKey, signature)); samples.ed25519.push(x.ms); if (!x.result) failures.ed25519++; }
  for (let i = 0; i < Math.min(n, 20); i++) { const x = await timed(() => decode(pixels, size, size)); samples.qrDecode.push(x.ms); if (!x.result?.data) failures.qrDecode++; }
  for (let i = 0; i < 20; i++) { const x = await timed(() => gateAccounting(rows, 'A', config)); samples.accounting.push(x.ms); if (x.result.physical !== n) failures.accounting++; }
  const dir = mkdtempSync(join(tmpdir(), 'ys-bench-')), repo = new LocalRepository(join(dir, 'sync.json'));
  try {
    for (let i = 0; i < n; i += 20) { const chunk = rows.slice(i, i + 20); const x = await timed(() => repo.applyBatch(chunk)); samples.localSync.push(x.ms); if (x.result.results.some(r => r.status !== 'SYNCED_OK')) failures.localSync++; }
    for (let i = 0; i < n; i += 20) { const chunk = rows.slice(i, i + 20); const x = await timed(() => repo.applyBatch(chunk)); samples.exactRetry.push(x.ms); if (x.result.results.some(r => !r.retry)) failures.exactRetry++; }
    const conflict = { ...rows[0], eventId: randomUUID(), gateId: 'B' }; const x = await timed(() => repo.applyBatch([conflict])); samples.conflict.push(x.ms); if (x.result.results[0].status !== 'DUPLICATE_AFTER_SYNC') failures.conflict++;
    const data = await repo.getAssuranceData();
    const checkpoints = n <= 500 ? [makeCheckpoint({ gateId: 'A', departureId: DEPARTURE, allocationVersion: 1, assigned: n, revision: n, closed: true }, rows, new Date().toISOString(), config), makeCheckpoint({ gateId: 'B', departureId: DEPARTURE, allocationVersion: 1, assigned: 1, revision: 1, closed: true }, [conflict], new Date().toISOString(), config)] : [];
    const report = departureAssurance({ config, events: data.events, claims: data.claims, conflicts: data.conflicts, checkpoints, now: new Date().toISOString() });
    for (let i = 0; i < 20; i++) { const y = await timed(() => createEvidence({ config, data: { ...data, checkpoints }, report })); samples.evidence.push(y.ms); if (!y.result.sha256) failures.evidence++; }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const publicKeyInfo = { keyId: 'demo-1', spki: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
  const deviceKeys = await createGateKeys(), device = { deviceId: randomUUID(), gateId: 'A', departureId: DEPARTURE, enrollmentRevision: 1, keyId: deviceKeyId(deviceKeys.publicKey), publicKey: deviceKeys.publicKey, status: 'ACTIVE', sequence: 0, digest: null };
  const replacementConfig = { departures: [{ ...CONFIG.departures[0], capacity: 22 }] };
  const replacementVerifyKey = await crypto.subtle.importKey('spki', keys.publicKey.export({ type: 'spki', format: 'der' }), 'Ed25519', false, ['verify']);
  for (let i = 0; i < n; i++) {
    const replacementDevice = { deviceId: randomUUID(), gateId: 'A', departureId: DEPARTURE, enrollmentRevision: 2, ownershipId: randomUUID(), status: 'PENDING_REPLACEMENT' };
    const replacementRecovery = { recoveryId: randomUUID(), gateId: 'A', departureId: DEPARTURE, deviceId: randomUUID(), status: 'RECOVERY_BLOCKED', replacement: { deviceId: replacementDevice.deviceId, ownershipId: replacementDevice.ownershipId, status: 'ENROLLED_ZERO_ALLOCATION', grantId: null } };
    const replacementRequest = { grantId: randomUUID(), ownershipId: replacementDevice.ownershipId, deviceId: replacementDevice.deviceId, recoveryId: replacementRecovery.recoveryId, departureId: DEPARTURE, gateId: 'A', source: { kind: 'UNALLOCATED' }, amount: 2, allocationRevision: 1 };
    const validation = await timed(() => replacementPayload(replacementRequest, replacementDevice, replacementRecovery, replacementConfig)); samples.replacementValidation.push(validation.ms); if (validation.result.grantId !== replacementRequest.grantId) failures.replacementValidation++;
    const replacementState = { replacementGrants: {} };
    const reserve = await timed(() => commitReplacement(replacementState, replacementRequest, replacementDevice, replacementRecovery, keys.privateKey, startedAt, replacementConfig)); samples.replacementReserve.push(reserve.ms); if (reserve.result.status !== 'COMMITTED_UNACTIVATED') failures.replacementReserve++;
    const exact = await timed(() => commitReplacement(replacementState, replacementRequest, replacementDevice, replacementRecovery, keys.privateKey, startedAt, replacementConfig)); samples.replacementRetry.push(exact.ms); if (!exact.result.retry) failures.replacementRetry++;
    const sig = await timed(() => verifyReplacementGrant(reserve.result, replacementVerifyKey)); samples.replacementSignature.push(sig.ms); if (!sig.result) failures.replacementSignature++;
    const ownership = await timed(() => unallocatedBalance(replacementConfig, DEPARTURE, Object.values(replacementState.replacementGrants))); samples.replacementOwnership.push(ownership.ms); if (!ownership.result.conserved || ownership.result.available !== 0) failures.replacementOwnership++;
    const scope = { departureId: DEPARTURE, gateId: 'A', deviceId: replacementDevice.deviceId, enrollmentEpoch: 2, ownershipId: replacementDevice.ownershipId };
    const activationIdentity = { ...replacementDevice, keyId: deviceKeyId(deviceKeys.publicKey), publicKey: deviceKeys.publicKey, privateKey: deviceKeys.privateKey, status: 'ACTIVE' };
    const replacementWorkspaceState = replacementWorkspace(scope, activationIdentity, publicKeyInfo);
    const grantDecision = await timed(() => replacementGrantDecision(replacementWorkspaceState, activationIdentity, reserve.result)); samples.replacementGrantDecision.push(grantDecision.ms); if (grantDecision.result !== null) failures.replacementGrantDecision++;
    const localCount = await timed(() => ownedAccounting([{ eventId: randomUUID(), ownershipKey: ownershipKey(scope), kind: 'MANUAL', synced: false }], { ...replacementWorkspaceState, assigned: 2 })); samples.replacementLocalAccounting.push(localCount.ms); if (localCount.result.physical !== 1 || localCount.result.remaining !== 1) failures.replacementLocalAccounting++;
    const activationState = { devices: { [replacementDevice.deviceId]: { ...activationIdentity, privateKey: undefined, status: 'PENDING_REPLACEMENT', sequence: 0, digest: null, allocationRevision: 0 } }, recoveryCases: { [replacementRecovery.recoveryId]: replacementRecovery }, replacementGrants: replacementState.replacementGrants, signedRecords: {}, events: {}, claims: {} };
    const activationRecord = await signHistoryEvent(activationIdentity, deviceKeys.privateKey, 1, null, 'REPLACEMENT_ACTIVATION', { eventId: randomUUID(), grantId: replacementRequest.grantId, ownershipId: replacementRequest.ownershipId, amount: 2, allocationRevision: 1 }, 1);
    const centralActivation = await timed(() => applySignedRecord(activationState, activationRecord, keys.privateKey, startedAt)); samples.replacementCentralActivation.push(centralActivation.ms); if (centralActivation.result.status !== 'SYNCED_OK') failures.replacementCentralActivation++;
    const recoveryDevice = { deviceId: randomUUID(), gateId: 'A', departureId: DEPARTURE, enrollmentRevision: 1, sequence: 2, digest: 'a'.repeat(64), status: 'ACTIVE' };
    const recoveryData = { events: [], transfers: [], checkpoints: [{ departureId: DEPARTURE, gateId: 'A', deviceId: recoveryDevice.deviceId, enrollmentRevision: 1, closed: true, pending: 0, eventIds: [], historyEventId: randomUUID(), historySequence: 2, historyDigest: recoveryDevice.digest }], devices: [recoveryDevice], signedHistory: [] };
    recoveryDevice.lastCheckpoint = { eventId: recoveryData.checkpoints[0].historyEventId, sequence: 2, digest: recoveryDevice.digest };
    const recoveryState = { recoveryCases: {} }, recoveryRequest = { recoveryId: randomUUID(), deviceId: recoveryDevice.deviceId, gateId: 'A', departureId: DEPARTURE, failureClass: 'DEVICE_UNAVAILABLE', source: 'OPERATOR_REPORTED' };
    const ub = await timed(() => capacityUncertainty(recoveryData)); samples.uncertaintyBounds.push(ub.ms); if (!ub.result.conserved) failures.uncertaintyBounds++;
    const rc = await timed(() => openRecovery(recoveryState, recoveryRequest, recoveryData, startedAt)); samples.recoveryCase.push(rc.ms); if (rc.result.status !== 'EVIDENCE_REQUIRED') failures.recoveryCase++;
    const re = await timed(() => recordRecoveryEvidence(recoveryState, recoveryRequest.recoveryId, { operationId: randomUUID(), kind: 'SIGNED_CLOSURE_RECONCILED', referenceId: recoveryData.checkpoints[0].historyEventId }, recoveryData, startedAt)); samples.recoveryEvidence.push(re.ms); if (re.result.status !== 'EVIDENCE_RECEIVED') failures.recoveryEvidence++;
    const cp = await timed(() => continuityPlan(ub.result, [re.result], recoveryData.devices)); samples.continuityPlan.push(cp.ms); if (!cp.result.length) failures.continuityPlan++;
    const ra = await timed(() => authorizeRecovery(recoveryState, recoveryRequest.recoveryId, { operationId: randomUUID(), action: 'AUTHORIZE_REVIEWED_RECOVERY' }, recoveryData, startedAt)); samples.recoveryAuthorization.push(ra.ms); if (ra.result.history.at(-1).releasedCapacity !== 0) failures.recoveryAuthorization++;
    const signedEvent = { eventId: randomUUID(), gateId: 'A', departureId: DEPARTURE, kind: 'MANUAL', passId: null, occurredAt: startedAt, reason: 'DEMO_SCENARIO', envelope: null };
    const signed = await timed(() => signHistoryEvent(device, deviceKeys.privateKey, 1, null, 'MANUAL', signedEvent)); samples.deviceSign.push(signed.ms); if (!signed.result.signature) failures.deviceSign++;
    const verified = await timed(() => verifyHistoryEvent(signed.result, device)); samples.deviceVerify.push(verified.ms); if (verified.result) failures.deviceVerify++;
    const hashed = await timed(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(signed.result.body)))); samples.eventHash.push(hashed.ms); if (hashed.result.byteLength !== 32) failures.eventHash++;
    const linked = await timed(() => historyDecision(device, signed.result)); samples.historyValidation.push(linked.ms); if (linked.result !== 'VALID_EVENT') failures.historyValidation++;
    const checkpointRecord = await signHistoryEvent(device, deviceKeys.privateKey, 1, null, 'CHECKPOINT', { eventId: randomUUID(), checkpoint: { physical: i } });
    const checkpointCheck = await timed(() => verifyHistoryEvent(checkpointRecord, device)); samples.checkpointVerify.push(checkpointCheck.ms); if (checkpointCheck.result) failures.checkpointVerify++;
    const transferRecord = await signHistoryEvent(device, deviceKeys.privateKey, 1, null, 'CAPACITY_SURRENDER', { eventId: randomUUID(), transferId: randomUUID(), amount: 1 }, 1);
    const transferCheck = await timed(() => verifyHistoryEvent(transferRecord, device)); samples.signedTransferVerify.push(transferCheck.ms); if (transferCheck.result) failures.signedTransferVerify++;
    const transfer = { transferId: randomUUID(), departureId: DEPARTURE, sourceGateId: 'A', targetGateId: 'B', amount: 2, allocationVersion: 1 };
    const source = { workspaceId: randomUUID(), gateId: 'A', departureId: DEPARTURE, assigned: 12, allocationVersion: 1, revision: 0 };
    const target = { workspaceId: randomUUID(), gateId: 'B', departureId: DEPARTURE, assigned: 8, allocationVersion: 1, revision: 0 };
    const v = await timed(() => validateTransfer(transfer)); samples.transferValidation.push(v.ms); if (v.result) failures.transferValidation++;
    const surrendered = await timed(() => localSurrender(source, [], transfer)); samples.sourceSurrender.push(surrendered.ms); if (effectiveCapacity(surrendered.result.workspace) !== 10) failures.sourceSurrender++;
    const grantBody = grantPayload(transfer, surrendered.result.receipt), grant = { payload: grantBody, signature: sign(null, Buffer.from(canonical(grantBody)), keys.privateKey).toString('base64') };
    const activation = await timed(async () => { const valid = await verifyGrant(grant, publicKeyInfo); return valid ? localActivate(target, [], grant, true) : null; }); samples.grantActivation.push(activation.ms); if (!activation.result || effectiveCapacity(activation.result.workspace) !== 10) failures.grantActivation++;
    const retry = await timed(() => ({ source: localSurrender(surrendered.result.workspace, [], transfer), target: localActivate(activation.result.workspace, [], grant, true) })); samples.transferRetry.push(retry.ms); if (!retry.result.source.retry || !retry.result.target.retry) failures.transferRetry++;
    const recovery = await timed(() => { const ledger = { transfers: {} }; requestTransfer(ledger, transfer, startedAt); commitSurrender(ledger, transfer.transferId, surrendered.result.receipt, grant, startedAt); const repeated = commitSurrender(ledger, transfer.transferId, surrendered.result.receipt, grant, startedAt); completeTransfer(ledger, transfer.transferId, activation.result.acknowledgement, startedAt); return { repeated, row: ledger.transfers[transfer.transferId] }; }); samples.transferRecovery.push(recovery.ms); if (!recovery.result.repeated.retry || recovery.result.row.state !== 'COMPLETED') failures.transferRecovery++;
    const mixed = await timed(() => { const physical = { eventId: randomUUID(), departureId: DEPARTURE, gateId: 'A', kind: 'MANUAL', passId: null, synced: false }; const before = admissionDecision([], physical, undefined, effectiveCapacity(source)); const after = admissionDecision([physical], { ...physical, eventId: randomUUID() }, undefined, effectiveCapacity(surrendered.result.workspace)); return { before, after }; }); samples.mixedTransfer.push(mixed.ms); if (mixed.result.before || mixed.result.after) failures.mixedTransfer++;
  }
  const operations = Object.fromEntries(Object.keys(samples).map(k => [k, measure(samples[k], k === 'localSync' || k === 'exactRetry' ? n : samples[k].length, failures[k])]));
  results.push({ workload: n, operations, optimizerWorkload });
  console.log(JSON.stringify({ workload: n, operations }));
}
const counterfactual = runCounterfactualBenchmark();
const evidence = { kind: 'local Node benchmark; not browser IndexedDB or AWS throughput', startedAt, generatedAt: new Date().toISOString(), node: process.version, platform: process.platform, arch: process.arch, memoryMb: Math.round(process.memoryUsage().rss / 1048576), workloads: results, counterfactual };
writeFileSync(process.env.YATRASEAL_BENCH_REPORT || new URL('../evidence/local-benchmark.json', import.meta.url), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ kind: evidence.kind, node: evidence.node, platform: evidence.platform, arch: evidence.arch, memoryMb: evidence.memoryMb, results: results.length }));
if (results.some(r => Object.values(r.operations).some(x => x.failures)) || counterfactual.workloads.some(w => w.failed || w.incomplete || w.conservationViolations)) process.exitCode = 1;
