import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEPARTURE } from '../shared.js';
import { createGateKeys, proveEnrollment, signHistoryEvent, verifyHistoryEvent, localHistoryConsistent, localAdmissionHistoryConsistent } from '../gate-identity.js';
import { LocalRepository } from '../local-repository.js';
import { makeCheckpoint } from '../assurance.js';
import { localSurrender, localActivate, grantPayload, effectiveCapacity } from '../capacity-transfer.js';
import { canonical } from '../shared.js';
import { sign } from 'node:crypto';

const issuer = generateKeyPairSync('ed25519');
const at = '2026-12-17T00:00:00.000Z';
const manual = (gateId = 'A') => ({ eventId: randomUUID(), passId: null, departureId: DEPARTURE, gateId, allocationVersion: 1, kind: 'MANUAL', occurredAt: at, envelope: null, reason: 'DEMO_SCENARIO' });
test('authorized one-use enrollment and signed sequence survive repository reconstruction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-device-')); try {
    const path = join(dir, 'state.json'), repo = new LocalRepository(path), scope = { deviceId: randomUUID(), gateId: 'A', departureId: DEPARTURE };
    const keys = await createGateKeys(), challenge = await repo.createDeviceChallenge(scope, Date.parse(at));
    const proof = await proveEnrollment(challenge, keys.privateKey);
    const device = await repo.enrollDevice(challenge.challengeId, keys.publicKey, proof, Date.parse(at) + 1);
    assert.equal(device.status, 'ACTIVE'); assert.equal(device.privateKey, undefined);
    await assert.rejects(repo.enrollDevice(challenge.challengeId, keys.publicKey, proof, Date.parse(at) + 2), /ENROLLMENT_CHALLENGE_UNAVAILABLE/);
    const e1 = manual(), r1 = await signHistoryEvent(device, keys.privateKey, 1, null, 'MANUAL', e1);
    assert.equal(localHistoryConsistent({ ...device, historySequence: 1, historyDigest: r1.digest }, [{ eventId: e1.eventId, gateId: 'A', departureId: DEPARTURE, record: r1 }]), true);
    assert.equal(localHistoryConsistent({ ...device, historySequence: 1, historyDigest: r1.digest }, []), false);
    assert.equal(localAdmissionHistoryConsistent({ ...device, historySequence: 1, historyDigest: r1.digest }, [{ eventId: e1.eventId, gateId: 'A', departureId: DEPARTURE, record: r1 }], []), false);
    assert.equal(await verifyHistoryEvent(r1, device), null);
    const first = await repo.applySignedBatch([r1], issuer.privateKey);
    assert.equal(first.results[0].verification, 'VALID_EVENT'); assert.equal(first.summary.physical, 1);
    assert.equal((await new LocalRepository(path).applySignedBatch([r1], issuer.privateKey)).results[0].verification, 'EXACT_RETRY');
    assert.equal((await repo.applyBatch([manual()])).results[0].error, 'ENROLLED_DEVICE_REQUIRES_SIGNED_HISTORY');
    const r2 = await signHistoryEvent(device, keys.privateKey, 2, r1.digest, 'MANUAL', manual());
    const gap = await signHistoryEvent(device, keys.privateKey, 3, r2.digest, 'MANUAL', manual());
    assert.equal((await repo.applySignedBatch([gap], issuer.privateKey)).results[0].verification, 'SEQUENCE_GAP');
    assert.equal((await repo.applySignedBatch([r2], issuer.privateKey)).results[0].verification, 'VALID_EVENT');
    assert.equal((await repo.applySignedBatch([gap], issuer.privateKey)).results[0].verification, 'VALID_EVENT');
    assert.equal((await repo.getDevice(device.deviceId)).sequence, 3);
    assert.equal((await repo.getSummary()).physical, 3);
    const recorded = (await repo.getAssuranceData()).events.map(e => ({ ...e, synced: true }));
    const checkpoint = makeCheckpoint({ gateId: 'A', departureId: DEPARTURE, allocationVersion: 1, assigned: 12, revision: 3, closed: true }, recorded, at);
    const checkpointEventId = randomUUID(), anchor = await signHistoryEvent(device, keys.privateKey, 4, gap.digest, 'CHECKPOINT', { eventId: checkpointEventId, checkpoint });
    assert.equal((await repo.applySignedBatch([anchor], issuer.privateKey)).results[0].verification, 'VALID_EVENT');
    const anchored = { ...checkpoint, deviceId: device.deviceId, enrollmentRevision: 1, historyEventId: checkpointEventId, historySequence: 4, historyDigest: anchor.digest };
    assert.equal((await repo.putCheckpoint(anchored)).status, 'CHECKPOINT_STORED');
    assert.equal((await repo.putCheckpoint({ ...anchored, historyDigest: '0'.repeat(64) })).status, 'CHECKPOINT_MISMATCH');
    assert.equal((await repo.getDevice(device.deviceId)).lastCheckpoint.digest, anchor.digest);
    await repo.changeDeviceStatus(device.deviceId, 'QUARANTINED');
    const r5 = await signHistoryEvent(device, keys.privateKey, 5, anchor.digest, 'MANUAL', manual());
    assert.equal((await repo.applySignedBatch([r5], issuer.privateKey)).results[0].verification, 'DEVICE_NOT_ACTIVE');
    assert.equal((await repo.getSummary()).physical, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('signature, payload, scope and divergence failures do not advance history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-device-')); try {
    const repo = new LocalRepository(join(dir, 'state.json')), keys = await createGateKeys();
    const c = await repo.createDeviceChallenge({ deviceId: randomUUID(), gateId: 'A', departureId: DEPARTURE }, Date.parse(at));
    const d = await repo.enrollDevice(c.challengeId, keys.publicKey, await proveEnrollment(c, keys.privateKey), Date.parse(at) + 1);
    const good = await signHistoryEvent(d, keys.privateKey, 1, null, 'MANUAL', manual());
    assert.equal((await repo.applySignedBatch([{ ...good, signature: 'AAAA' }], issuer.privateKey)).results[0].verification, 'INVALID_SIGNATURE');
    assert.equal((await repo.applySignedBatch([{ ...good, body: { ...good.body, payload: { ...good.body.payload, reason: 'DEVICE_FAILURE' } } }], issuer.privateKey)).results[0].verification, 'IMMUTABLE_EVENT_CONFLICT');
    const wrong = await signHistoryEvent({ ...d, gateId: 'B' }, keys.privateKey, 1, null, 'MANUAL', manual('B'));
    assert.equal((await repo.applySignedBatch([wrong], issuer.privateKey)).results[0].verification, 'DEVICE_SCOPE_MISMATCH');
    assert.equal((await repo.applySignedBatch([good], issuer.privateKey)).results[0].verification, 'VALID_EVENT');
    const fork = await signHistoryEvent(d, keys.privateKey, 2, 'a'.repeat(64), 'MANUAL', manual());
    assert.equal((await repo.applySignedBatch([fork], issuer.privateKey)).results[0].verification, 'HISTORY_DIVERGENCE');
    assert.equal((await repo.getDevice(d.deviceId)).sequence, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('signed surrender and activation references accompany escrow capacity changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ys-signed-transfer-')); try {
    const repo = new LocalRepository(join(dir, 'state.json')), atMs = Date.parse(at);
    const enroll = async gateId => { const keys = await createGateKeys(), c = await repo.createDeviceChallenge({ deviceId: randomUUID(), gateId, departureId: DEPARTURE }, atMs); return { keys, device: await repo.enrollDevice(c.challengeId, keys.publicKey, await proveEnrollment(c, keys.privateKey), atMs + 1) }; };
    const source = await enroll('A'), target = await enroll('B');
    const transfer = { transferId: randomUUID(), departureId: DEPARTURE, sourceGateId: 'A', targetGateId: 'B', amount: 2, allocationVersion: 1 };
    await repo.requestTransfer(transfer, at);
    const sourceWorkspace = { workspaceId: randomUUID(), gateId: 'A', departureId: DEPARTURE, allocationVersion: 1, assigned: 12, revision: 0 };
    const surrendered = localSurrender(sourceWorkspace, [], transfer), sourceHistoryId = randomUUID();
    const sourceRecord = await signHistoryEvent(source.device, source.keys.privateKey, 1, null, 'CAPACITY_SURRENDER', { eventId: sourceHistoryId, transferId: transfer.transferId, receipt: surrendered.receipt }, 1);
    assert.equal((await repo.applySignedBatch([sourceRecord], issuer.privateKey)).results[0].verification, 'VALID_EVENT');
    const body = grantPayload(transfer, surrendered.receipt), grant = { payload: body, signature: sign(null, Buffer.from(canonical(body)), issuer.privateKey).toString('base64') };
    await repo.commitSurrender(transfer.transferId, surrendered.receipt, grant, at);
    const targetWorkspace = { workspaceId: randomUUID(), gateId: 'B', departureId: DEPARTURE, allocationVersion: 1, assigned: 8, revision: 0 };
    const activated = localActivate(targetWorkspace, [], grant, true), targetHistoryId = randomUUID();
    const targetRecord = await signHistoryEvent(target.device, target.keys.privateKey, 1, null, 'GRANT_ACTIVATION', { eventId: targetHistoryId, transferId: transfer.transferId, acknowledgement: activated.acknowledgement }, 1);
    assert.equal((await repo.applySignedBatch([targetRecord], issuer.privateKey)).results[0].verification, 'VALID_EVENT');
    await repo.completeTransfer(transfer.transferId, activated.acknowledgement, at);
    assert.equal(effectiveCapacity(surrendered.workspace), 10); assert.equal(effectiveCapacity(activated.workspace), 10);
    assert.equal((await repo.getAssuranceData()).signedHistory.length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
