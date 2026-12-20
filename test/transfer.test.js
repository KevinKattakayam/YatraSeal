import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync, createPublicKey, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonical, DEPARTURE } from '../shared.js';
import { gateAccounting, admissionDecision } from '../accounting.js';
import { effectiveCapacity, localSurrender, localActivate, ownershipReport, grantPayload, verifyGrant } from '../capacity-transfer.js';
import { LocalRepository } from '../local-repository.js';
import { departureAssurance, makeCheckpoint } from '../assurance.js';
import { createEvidence } from '../evidence.js';

const at = '2026-12-17T00:00:00.000Z';
const request = (amount = 3, transferId = randomUUID()) => ({ transferId, departureId: DEPARTURE, sourceGateId: 'A', targetGateId: 'B', amount, allocationVersion: 1 });
const workspace = gateId => ({ workspaceId: randomUUID(), departureId: DEPARTURE, gateId, allocationVersion: 1, assigned: gateId === 'A' ? 12 : 8, revision: 0, closed: false });
const event = (gateId, n) => ({ eventId: randomUUID(), departureId: DEPARTURE, gateId, kind: 'VERIFIED', passId: `YS-TRANSFER-${n}`, occurredAt: at, synced: false });
const signedGrant = (req, receipt, privateKey) => { const payload = grantPayload(req, receipt); return { payload, signature: sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64') }; };
const keys = generateKeyPairSync('ed25519');
const publicInfo = { keyId: 'demo-1', spki: createPublicKey(keys.privateKey).export({ type: 'spki', format: 'der' }).toString('base64') };

test('surrender, durable grant, activation, retry and accounting conserve 20 seats', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-transfer-'));
  try {
    const path = join(dir, 'repo.json'), repo = new LocalRepository(path), r = request();
    let a = workspace('A'), b = workspace('B'); const rows = [event('A', 1), event('B', 2)];
    assert.equal((await repo.requestTransfer(r, at)).state, 'REQUESTED');
    assert.equal((await repo.requestTransfer(r, at)).retry, true);
    const surrendered = localSurrender(a, rows, r); a = surrendered.workspace;
    assert.equal(effectiveCapacity(a), 9); assert.equal(gateAccounting(rows, 'A', undefined, DEPARTURE, effectiveCapacity(a)).remaining, 8);
    assert.equal(localSurrender(a, rows, r).retry, true);
    assert.equal(ownershipReport({ A: a, B: b }, [r], rows).conserved, true);
    assert.equal(ownershipReport({ A: a, B: b }, [r], rows).inTransfer, 3);
    const grant = signedGrant(r, surrendered.receipt, keys.privateKey);
    assert.equal(await verifyGrant(grant, publicInfo), true);
    assert.equal(await verifyGrant({ ...grant, signature: 'invalid' }, publicInfo), false);
    assert.equal((await repo.commitSurrender(r.transferId, surrendered.receipt, grant, at)).state, 'GRANT_COMMITTED');
    assert.equal((await repo.commitSurrender(r.transferId, surrendered.receipt, grant, at)).retry, true);
    assert.equal((await new LocalRepository(path).listTransfers()).length, 1);
    assert.throws(() => localActivate(b, rows, grant), /INVALID_GRANT_SIGNATURE/);
    const activated = localActivate(b, rows, grant, true); b = activated.workspace;
    assert.equal(effectiveCapacity(b), 11); assert.equal(localActivate(b, rows, grant, true).retry, true);
    assert.equal(ownershipReport({ A: a, B: b }, [await repo.getTransfer(r.transferId)], rows).conserved, true);
    assert.equal(ownershipReport({ A: a, B: b }, [await repo.getTransfer(r.transferId)], rows).inTransfer, 0);
    assert.equal((await repo.completeTransfer(r.transferId, activated.acknowledgement, at)).state, 'COMPLETED');
    assert.equal((await repo.completeTransfer(r.transferId, activated.acknowledgement, at)).retry, true);
    const stored = await new LocalRepository(path).getTransfer(r.transferId); assert.equal(stored.history.length, 3);
    assert.equal((await repo.getSummary()).uniqueVerified, 0);
    const report = departureAssurance({ transfers: [stored], checkpoints: [makeCheckpoint({ ...a, closed: true }, [], at), makeCheckpoint({ ...b, closed: true }, [], at)], now: at });
    assert.equal(report.verdict, 'RECONCILED'); assert.equal(report.gates[0].assigned, 9); assert.equal(report.gates[1].assigned, 11);
    const changedRevision = makeCheckpoint({ ...a, closed: true, allocationRevision: 0 }, [], at);
    const mismatch = departureAssurance({ transfers: [stored], checkpoints: [changedRevision, makeCheckpoint({ ...b, closed: true }, [], at)], now: at });
    assert.equal(mismatch.verdict, 'CONFIGURATION_MISMATCH');
    assert.equal(mismatch.discrepancies.some(x => x.code === 'CHECKPOINT_CONFIG_MISMATCH'), true);
    const evidence = createEvidence({ config: (await import('../config.js')).CONFIG, data: { events: [], claims: [], conflicts: [], checkpoints: [], transfers: [stored] }, report, generatedAt: at });
    assert.equal(evidence.content.transfers[0].state, 'COMPLETED'); assert.equal(JSON.stringify(evidence).includes('signature'), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('unactivated grant is not available and malformed acknowledgement cannot complete it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-transfer-'));
  try {
    const repo = new LocalRepository(join(dir, 'repo.json')), r = request(2);
    await repo.requestTransfer(r, at);
    const surrendered = localSurrender(workspace('A'), [], r);
    const grant = signedGrant(r, surrendered.receipt, keys.privateKey);
    await repo.commitSurrender(r.transferId, surrendered.receipt, grant, at);
    assert.rejects(repo.completeTransfer(r.transferId, { transferId: r.transferId, departureId: r.departureId, targetGateId: 'B', targetWorkspaceId: '', targetRevision: 0, targetCapacityAfter: -1 }, at), /INVALID_ACTIVATION/);
    assert.equal((await repo.getTransfer(r.transferId)).state, 'GRANT_COMMITTED');
    const report = departureAssurance({ transfers: [await repo.getTransfer(r.transferId)], now: at });
    assert.equal(report.capacityInTransfer, 2);
    assert.equal(report.remainingFromCentralEvidence, 18);
    assert.notEqual(report.verdict, 'RECONCILED');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('admission, closure, conflicting requests and lost acknowledgements never duplicate capacity', () => {
  const r = request(3), rows = Array.from({ length: 10 }, (_, i) => event('A', i)); let a = workspace('A'), b = workspace('B');
  assert.throws(() => localSurrender(a, rows, r), /INSUFFICIENT_UNUSED_CAPACITY/);
  rows.pop(); const surrender = localSurrender(a, rows, r); a = surrender.workspace;
  assert.equal(effectiveCapacity(a), 9);
  assert.throws(() => effectiveCapacity({ ...a, capacityTransfers: { ...a.capacityTransfers, [r.transferId]: { ...a.capacityTransfers[r.transferId], amount: 99 } } }), /TRANSFER_STATE_INCONSISTENT/);
  assert.equal(admissionDecision(rows, event('A', 15), undefined, effectiveCapacity(a)), 'Allocation full');
  assert.throws(() => localSurrender(a, rows, request(1)), /INSUFFICIENT_UNUSED_CAPACITY/);
  assert.equal(localSurrender(a, rows, r).receipt.transferId, r.transferId);
  assert.throws(() => localSurrender(a, rows, { ...r, amount: 2 }), /TRANSFER_ID_MISMATCH/);
  assert.throws(() => localSurrender({ ...a, closed: true }, rows, request(1)), /SOURCE_NOT_READY/);
  const grant = signedGrant(r, surrender.receipt, keys.privateKey);
  assert.throws(() => localActivate({ ...b, closed: true }, [], grant, true), /TARGET_NOT_READY/);
  b = localActivate(b, [], grant, true).workspace;
  assert.equal(ownershipReport({ A: a, B: b }, [r], rows).conserved, true);
});
