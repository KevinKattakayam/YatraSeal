import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { LocalRepository } from '../local-repository.js';
import { CONFIG, departure } from '../config.js';
import { canonical } from '../shared.js';
import { createGateKeys, proveEnrollment, signHistoryEvent } from '../gate-identity.js';
import { planPassengerRecovery } from '../passenger-recovery.js';
import { recoveryIssuerKeyIdFor } from '../recovery-pass.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { loadOrCreateLocalIssuerKey } from '../issuer-key.js';

const root = resolve('.'), dir = await mkdtemp(join(tmpdir(), 'ys-m11c1-browser-')), port = 3201 + Math.floor(Math.random() * 800), statePath = join(dir, 'state.json'), keyPath = join(dir, 'issuer.pem');
const sourceFiles = ['web/app.js', 'web/backend.js', 'application.js', 'server.js', 'web/recovery-protocol.js', 'signed-reconciliation.js', 'recovery-handoff.js', 'test/browser-recovery-handoff.mjs'];
const sourceHashes = Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, createHash('sha256').update(await readFile(join(root, file))).digest('hex')])));
const issuerKey = await loadOrCreateLocalIssuerKey(keyPath), issuerPublic = (await import('node:crypto')).createPublicKey(issuerKey).export({ type: 'spki', format: 'pem' });
const operator = 'synthetic-operator-token-m11c1-browser-distinct';
const gate = 'synthetic-gate-token-m11c1-browser-distinct';
const expectField = (actual, expected, field) => assert.equal(actual, expected, `${field}: expected ${JSON.stringify(expected)}; observed ${JSON.stringify(actual)}`);
let server, browser, context, page, peer, serverOutput = '', centralDiagnostics = null;
const errors = [], consoleErrors = [], networkFailures = [], trackedPages = [];
const watchPage = target => { trackedPages.push(target); target.on('dialog', dialog => dialog.type() === 'prompt' ? dialog.accept(dialog.message().toLowerCase().includes('gate') ? gate : operator) : dialog.dismiss()); target.on('pageerror', e => errors.push(e.message)); target.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); }); target.on('requestfailed', r => networkFailures.push(`${r.url()} ${r.failure()?.errorText}`)); };
try {
  const repo = new LocalRepository(statePath, CONFIG), now = Date.now(), nowIso = new Date(now).toISOString(), passengerId = 'PAX-SYN-BROWSER-001';
  const closeKeys = await createGateKeys(), closeChallenge = await repo.createDeviceChallenge({ deviceId: randomUUID(), gateId: 'A', departureId: 'DEMO-WINTER-001' }, now);
  const closeDevice = await repo.enrollDevice(closeChallenge.challengeId, closeKeys.publicKey, await proveEnrollment(closeChallenge, closeKeys.privateKey), now + 1);
  const closeEvent = await signHistoryEvent(closeDevice, closeKeys.privateKey, 1, null, 'GATE_CLOSURE', { eventId: randomUUID(), closed: true });
  assert.equal((await repo.applySignedBatch([closeEvent], issuerPublic)).results[0].verification, 'VALID_EVENT');
  const checkpointValue = { gateId: 'A', departureId: 'DEMO-WINTER-001', allocationVersion: 1, allocationRevision: 0, assigned: 12, revision: 1, closed: true, physical: 0, verified: 0, manual: 0, observations: 0, pending: 0, pendingEventIds: [], eventIds: [], at: nowIso };
  const cp = await signHistoryEvent(closeDevice, closeKeys.privateKey, 2, closeEvent.digest, 'CHECKPOINT', { eventId: randomUUID(), checkpoint: checkpointValue });
  assert.equal((await repo.applySignedBatch([cp], issuerPublic)).results[0].verification, 'VALID_EVENT');
  await repo.putCheckpoint({ ...checkpointValue, deviceId: closeDevice.deviceId, enrollmentRevision: 1, historyEventId: cp.body.eventId, historySequence: 2, historyDigest: cp.digest });

  const originalPayload = { version: 1, keyId: 'demo-1', passId: `YS-${randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase()}`, departureId: 'DEMO-WINTER-001', allocationVersion: 1, allowedGates: ['A'], expiresAt: now + 86400000, recoveryPassengerId: passengerId };
  const originalEnvelope = { payload: originalPayload, signature: sign(null, Buffer.from(canonical(originalPayload)), issuerKey).toString('base64') };
  const eligibility = await repo.evaluatePassengerRecoveryEligibility({ entitlements: [{ passengerId, envelope: originalEnvelope }] }, issuerPublic, now);
  assert.equal(eligibility.entitlements[0].status, 'PROVABLY_INACTIVE');
  const network = { departures: [{ id: 'DEMO-RECOVERY-001', locationId: 'KEDARNATH', departureAt: 500, deadline: 700, status: 'CONFIRMED', capacity: eligibility.capacity.available, confirmed: eligibility.capacity.available, reserved: 0, used: 0, assistance: ['WHEELCHAIR', 'MEDICAL'], walkMinutes: 0, travelMinutes: 30, risk: 1 }] };
  const requests = [{ id: 'REQ-SYN-BROWSER-001', passengerIds: [passengerId], origin: 'KEDARNATH', originalDepartureId: 'DEMO-WINTER-001', readyAt: 100, maxWait: 1000, maxWalk: 0, maxTransferWait: 1000, reason: 'CANCELLED', groupPolicy: 'KEEP_TOGETHER', requiredAssistance: [] }];
  const plan = planPassengerRecovery(network, requests), input = { operationId: randomUUID(), expectedCapacityRevision: eligibility.capacity.revision, proposal: { network, requests, plan, evidenceRevisions: { [passengerId]: eligibility.entitlements[0].evidenceRevision } }, entitlements: [{ passengerId, envelope: originalEnvelope }] };
  const authorization = await repo.authorizePassengerRecovery(input, issuerPublic, nowIso); assert.equal(authorization.accepted, true);
  const issued = await repo.issuePassengerRecoveryPasses({ operationId: randomUUID(), authorizationId: authorization.authorizationId }, issuerKey, recoveryIssuerKeyIdFor(issuerKey), issuerPublic, now); assert.equal(issued.accepted, true);
  server = spawn(process.execPath, ['server.js'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: String(port), YATRASEAL_SYNC_FILE: statePath, YATRASEAL_PRIVATE_KEY_FILE: keyPath, YATRASEAL_OPERATOR_TOKEN: operator, YATRASEAL_GATE_TOKEN: gate } });
  server.stdout.on('data', chunk => { serverOutput = (serverOutput + chunk.toString()).slice(-20000); }); server.stderr.on('data', chunk => { serverOutput = (serverOutput + chunk.toString()).slice(-20000); });
  const base = `http://127.0.0.1:${port}`; let healthy = false;
  for (let i = 0; i < 100; i++) { try { healthy = (await fetch(`${base}/api/health`)).ok; if (healthy) break; } catch {} await delay(100); }
  assert.equal(healthy, true, 'temporary local server starts');
  const { chromium } = await import(pathToFileURL(join(process.env.HOME, '.local/yatraseal-browser-tools/node_modules/playwright/index.mjs')).href);
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  context = await browser.newContext({ serviceWorkers: 'allow' }); page = await context.newPage(); watchPage(page);
  await page.goto(`${base}/recovery-original/A`); await page.evaluate(() => navigator.serviceWorker.ready);
  await page.getByRole('button', { name: 'Initialize this gate online' }).click();
  await page.getByRole('button', { name: 'Enroll this gate device' }).click();
  await page.waitForFunction(() => document.querySelector('#result')?.textContent.includes('enrolled'), null, { timeout: 10000 }).catch(async () => { throw Error(JSON.stringify({ result: await page.locator('#result').textContent(), device: await page.locator('#deviceStatus').textContent(), errors, consoleErrors })); });
  const deviceId = await page.evaluate(async () => { const d = await new Promise((res, rej) => { const r = indexedDB.open('yatraseal-prototype', 4); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); }); return await new Promise((res,rej)=>{const q=d.transaction('settings').objectStore('settings').get('device:workspace:DEMO-RECOVERY-001:A:v1');q.onsuccess=()=>res(q.result.deviceId);q.onerror=()=>rej(q.error);}); });
  const handoffRequest = { operationId: randomUUID(), authorizationId: authorization.authorizationId, gateId: 'A', deviceId };
  const committedResponse = await fetch(`${base}/api/passenger-recovery/handoffs`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-demo-operator-token': operator }, body: JSON.stringify(handoffRequest) });
  const committed = await committedResponse.json(); assert.equal(committedResponse.ok, true, JSON.stringify(committed));
  peer = await context.newPage(); watchPage(peer);
  await peer.goto(`${base}/recovery-original/A`);
  await peer.waitForFunction(() => document.querySelector('#readiness')?.textContent === 'READY FOR OFFLINE BOARDING' && document.querySelector('#deviceStatus')?.textContent.includes('ACTIVE · signed history'), null, { timeout: 15000 });
  await Promise.all([page, peer].map(p => p.getByRole('button', { name: 'Load signed handoffs' }).click()));
  // Locator.click() waits for dispatch, not for the async handler. Wait for each
  // independent loader to finish rendering before scheduling the activation race.
  await Promise.all([page, peer].map(p => p.waitForFunction(() => document.querySelectorAll('.recovery-handoff-row').length === 1 && document.querySelector('#recoveryHandoffState')?.textContent.includes('signed grant(s) fetched'), null, { timeout: 15000 })));
  const beforeActivation = await page.evaluate(async () => { const d = await new Promise((res, rej) => { const r = indexedDB.open('yatraseal-prototype', 4); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); }); const read=(name)=>new Promise((res,rej)=>{const q=d.transaction(name).objectStore(name).getAll();q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error);}); const settings=await read('settings'); return { rights: await read('recoveryRights'), history: await read('history'), workspace: settings.find(x=>x.workspaceId)?.workspaceId }; });
  assert.equal(beforeActivation.rights.length, 0, 'both pages begin before any activation is durable');
  assert.equal(await peer.locator('.recovery-handoff-row button').textContent(), 'Verify and activate');
  assert.equal(await page.locator('.recovery-handoff-row button').textContent(), 'Verify and activate');
  // Two independent app runtimes race to activate the same signed grant.
  await Promise.all([page, peer].map(p => p.getByRole('button', { name: 'Verify and activate' }).click()));
  await Promise.all([page, peer].map(p => p.waitForFunction(() => ['Activated', 'Already activated'].includes(document.querySelector('.recovery-handoff-row button')?.textContent), null, { timeout: 15000 })));
  const activationState = await page.evaluate(async () => {
    const d = await new Promise((res, rej) => { const r = indexedDB.open('yatraseal-prototype', 4); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); });
    const readAll = name => new Promise((res, rej) => { const q=d.transaction(name).objectStore(name).getAll(); q.onsuccess=()=>res(q.result); q.onerror=()=>rej(q.error); });
    const readSetting = key => new Promise((res, rej) => { const q=d.transaction('settings').objectStore('settings').get(key); q.onsuccess=()=>res(q.result); q.onerror=()=>rej(q.error); });
    const workspace = await readSetting('workspace:DEMO-RECOVERY-001:A:v1');
    const identity = await readSetting('device:workspace:DEMO-RECOVERY-001:A:v1');
    const rights = await readAll('recoveryRights'), history = await readAll('history');
    return { rights, activations: history.filter(row => row.record?.body?.type === 'RECOVERY_ACTIVATION'), historySequence: workspace?.historySequence, historyDigest: workspace?.historyDigest, workspace: { workspaceId: workspace?.workspaceId, deviceId: workspace?.deviceId, gateId: workspace?.gateId, departureId: workspace?.departureId, epoch: identity?.enrollmentRevision } };
  });
  const right = activationState.rights[0], grantPayload = committed.handoffs[0].payload;
  expectField(activationState.rights.length, 1, 'recoveryRights.length'); expectField(activationState.activations.length, 1, 'RECOVERY_ACTIVATION history count');
  expectField(right.status, 'ACTIVATED', 'recoveryRights[0].status'); expectField(right.consumedEventId, null, 'recoveryRights[0].consumedEventId');
  expectField(right.authorizationId, authorization.authorizationId, 'recoveryRights[0].authorizationId'); expectField(right.recoveryPassId, issued.passes[0].payload.recoveryPassId, 'recoveryRights[0].recoveryPassId'); expectField(right.capacityCommitmentId, issued.passes[0].payload.capacityCommitmentId, 'recoveryRights[0].capacityCommitmentId');
  expectField(right.handoffId, grantPayload.handoffId, 'recoveryRights[0].handoffId'); expectField(right.ownershipId, grantPayload.ownershipId, 'recoveryRights[0].ownershipId');
  expectField(right.grant.payload.deviceId, deviceId, 'recoveryRights[0].grant.payload.deviceId'); expectField(right.grant.payload.enrollmentEpoch, activationState.workspace.epoch, 'recoveryRights[0].grant.payload.enrollmentEpoch');
  expectField(right.pass.payload.recoveryPassId, right.recoveryPassId, 'recoveryRights[0].pass.payload.recoveryPassId');
  const activationEvent = activationState.activations[0].record;
  expectField(activationEvent.body.sequence, 1, 'activation event body.sequence'); expectField(activationEvent.body.previousDigest, null, 'activation event body.previousDigest');
  expectField(activationEvent.body.payload.authorizationId, right.authorizationId, 'activation event payload.authorizationId'); expectField(activationEvent.body.payload.recoveryPassId, right.recoveryPassId, 'activation event payload.recoveryPassId');
  expectField(activationEvent.body.payload.capacityCommitmentId, right.capacityCommitmentId, 'activation event payload.capacityCommitmentId'); expectField(activationEvent.body.payload.ownershipId, right.ownershipId, 'activation event payload.ownershipId');
  expectField(activationEvent.body.deviceId, deviceId, 'activation event body.deviceId'); expectField(activationEvent.body.gateId, 'A', 'activation event body.gateId'); expectField(activationEvent.body.departureId, 'DEMO-RECOVERY-001', 'activation event body.departureId'); expectField(activationEvent.body.enrollmentRevision, activationState.workspace.epoch, 'activation event body.enrollmentRevision');
  expectField(activationState.historySequence, 1, 'workspace.historySequence'); expectField(activationState.historyDigest, activationEvent.digest, 'workspace.historyDigest');
  const activationOutcomes = await Promise.all([page, peer].map(async p => ({ state: await p.locator('#recoveryHandoffState').textContent(), button: await p.locator('.recovery-handoff-row button').textContent(), result: await p.locator('#result').textContent(), device: await p.locator('#deviceStatus').textContent() })));
  const activationRows = await page.evaluate(async ({ grant, pass }) => { const protocol = await import('/recovery-protocol.js'), device = { gateId: grant.payload.gateId, departureId: grant.payload.recoveryDepartureId, deviceId: grant.payload.deviceId, enrollmentRevision: grant.payload.enrollmentEpoch }; return { valid: protocol.recoveryGrantMatchesPass(grant, pass, device), wrongDevice: protocol.recoveryGrantMatchesPass(grant, pass, { ...device, deviceId: crypto.randomUUID() }), wrongEpoch: protocol.recoveryGrantMatchesPass(grant, pass, { ...device, enrollmentRevision: device.enrollmentRevision + 1 }), wrongDeparture: protocol.recoveryGrantMatchesPass(grant, pass, { ...device, departureId: 'DEMO-WINTER-001' }) }; }, { grant: committed.handoffs[0], pass: committed.handoffs[0] && issued.passes[0] });
  assert.deepEqual(activationRows, { valid: true, wrongDevice: false, wrongEpoch: false, wrongDeparture: false });
  const beforeCorruption = await page.evaluate(async () => { const d = await new Promise((res, rej) => { const r = indexedDB.open('yatraseal-prototype', 4); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); }); return await new Promise((res, rej) => { const q=d.transaction('recoveryRights').objectStore('recoveryRights').getAll(); q.onsuccess=()=>res(q.result); q.onerror=()=>rej(q.error); }); });
  await page.evaluate(async () => { const d = await new Promise((res, rej) => { const r = indexedDB.open('yatraseal-prototype', 4); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); }); await new Promise((res, rej) => { const tx=d.transaction('recoveryRights','readwrite'), s=tx.objectStore('recoveryRights'), q=s.getAll(); q.onsuccess=()=>{ q.result[0].ownershipId=crypto.randomUUID(); s.put(q.result[0]); }; tx.oncomplete=res; tx.onerror=()=>rej(tx.error); tx.onabort=()=>rej(tx.error); }); });
  await page.locator('.scanner-fallback summary').click(); await page.locator('#gatePass').fill(JSON.stringify(issued.passes[0])); await page.getByRole('button', { name: 'Verify pasted pass' }).click();
  await page.waitForFunction(() => document.querySelector('#result')?.textContent.includes('no matching activated entitlement-specific right'), null, { timeout: 10000 });
  const noCorruptAdmission = await page.evaluate(async () => { const d=await new Promise((res,rej)=>{const r=indexedDB.open('yatraseal-prototype',4);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);}); return await new Promise((res,rej)=>{const q=d.transaction('recoveryAdmissions').objectStore('recoveryAdmissions').getAll();q.onsuccess=()=>res(q.result.length);q.onerror=()=>rej(q.error);}); }); assert.equal(noCorruptAdmission, 0);
  await page.evaluate(async saved => { const d=await new Promise((res,rej)=>{const r=indexedDB.open('yatraseal-prototype',4);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);}); await new Promise((res,rej)=>{const tx=d.transaction('recoveryRights','readwrite');tx.objectStore('recoveryRights').put(saved[0]);tx.oncomplete=res;tx.onerror=()=>rej(tx.error);tx.onabort=()=>rej(tx.error);}); }, beforeCorruption);
  await page.reload(); await page.getByRole('button', { name: 'Load signed handoffs' }).click();
  await page.getByRole('button', { name: 'Already activated' }).waitFor();
  const activatedCount = await page.evaluate(async () => { const d = await new Promise((res,rej)=>{const r=indexedDB.open('yatraseal-prototype',4);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);}); return await new Promise((res,rej)=>{const q=d.transaction('recoveryRights').objectStore('recoveryRights').getAll();q.onsuccess=()=>res(q.result.length);q.onerror=()=>rej(q.error);}); });
  assert.equal(activatedCount, 1, 'activation is idempotent after reload');
  const scanners = [page];
  await peer.close();
  for (let i = 0; i < 9; i++) { const candidate = await context.newPage(); watchPage(candidate); await candidate.goto(`${base}/recovery-original/A`); await candidate.waitForFunction(() => document.querySelector('#readiness')?.textContent === 'READY FOR OFFLINE BOARDING' && document.querySelector('#deviceStatus')?.textContent.includes('ACTIVE · signed history'), null, { timeout: 15000 }); scanners.push(candidate); }
  const scannerScopes = await Promise.all(scanners.map(p => p.evaluate(async () => { const d=await new Promise((res,rej)=>{const r=indexedDB.open('yatraseal-prototype',4);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);}); const get=(key)=>new Promise((res,rej)=>{const q=d.transaction('settings').objectStore('settings').get(key);q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error);}); const workspace=await get('workspace:DEMO-RECOVERY-001:A:v1'), device=await get('device:workspace:DEMO-RECOVERY-001:A:v1'); return { workspaceId: workspace?.workspaceId, deviceId: device?.deviceId, epoch: device?.enrollmentRevision, historySequence: workspace?.historySequence, historyDigest: workspace?.historyDigest }; })));
  assert.ok(scannerScopes.every(s => s.workspaceId === scannerScopes[0].workspaceId && s.deviceId === deviceId && s.epoch === scannerScopes[0].epoch && s.historySequence === scannerScopes[0].historySequence && s.historyDigest === scannerScopes[0].historyDigest), 'all scan pages share the same enrolled device and durable state');
  await Promise.all(scanners.map(async p => { await p.locator('.scanner-fallback summary').click(); await p.locator('#gatePass').fill(JSON.stringify(issued.passes[0])); }));
  await context.setOffline(true);
  // Hold all ten real scans immediately before their signed-event hash, then
  // release them together so they contend at the IndexedDB transaction boundary.
  let signReadyCount = 0, releaseSigners;
  const allSignersReady = new Promise(resolve => { releaseSigners = resolve; });
  for (const candidate of scanners) {
    await candidate.exposeFunction('__m11RecoverySignReady', () => { signReadyCount++; if (signReadyCount === scanners.length) releaseSigners(); });
    await candidate.evaluate(() => {
      const subtle = crypto.subtle, digest = subtle.digest.bind(subtle);
      subtle.digest = async (algorithm, data) => {
        const bytes = typeof data === 'string' ? data : new TextDecoder().decode(data);
        if (bytes.includes('"type":"RECOVERY_VERIFIED"')) {
          let release;
          const parked = new Promise(resolve => { release = resolve; });
          window.__releaseM11RecoverySign = release;
          await window.__m11RecoverySignReady();
          await parked;
        }
        return digest(algorithm, data);
      };
    });
  }
  // Ten same-origin application instances reach the same pre-commit barrier.
  await Promise.all(scanners.map(p => p.getByRole('button', { name: 'Verify pasted pass' }).click()));
  let barrierTimer;
  try { await Promise.race([allSignersReady, new Promise((_, reject) => { barrierTimer = setTimeout(() => reject(Error(`Only ${signReadyCount}/${scanners.length} scans reached the signing barrier`)), 20000); })]); }
  finally { clearTimeout(barrierTimer); }
  assert.equal(signReadyCount, 10, 'all ten independent scan handlers overlap before signing/commit');
  await Promise.all(scanners.map(p => p.evaluate(() => window.__releaseM11RecoverySign?.())));
  // Promise.all is intentional: every page must reach a classified terminal result.
  await Promise.all(scanners.map(p => p.waitForFunction(() => /RECOVERY_ADMITTED_LOCALLY|Recovery boarding rejected:/.test(document.querySelector('#result')?.textContent || ''), null, { timeout: 15000 })));
  const scanOutcomes = await Promise.all(scanners.map(p => p.locator('#result').textContent()));
  assert.equal(scanOutcomes.filter(text => text.includes('RECOVERY_ADMITTED_LOCALLY')).length, 1, `one and only one scan may admit: ${JSON.stringify(scanOutcomes)}`);
  assert.equal(scanOutcomes.filter(text => text.startsWith('Recovery boarding rejected:')).length, 9, `the other nine scans must have explicit rejection results: ${JSON.stringify(scanOutcomes)}`);
  const localState = await page.evaluate(async () => { const d=await new Promise((res,rej)=>{const r=indexedDB.open('yatraseal-prototype',4);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);}); const read=name=>new Promise((res,rej)=>{const q=d.transaction(name).objectStore(name).getAll();q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error);}); return { rights: await read('recoveryRights'), admissions: await read('recoveryAdmissions'), history: await read('history'), events: await read('events') }; });
  expectField(localState.admissions.length, 1, 'recoveryAdmissions.length after ten scans'); expectField(localState.rights.length, 1, 'recoveryRights.length after ten scans');
  const localAdmission = localState.admissions[0], localRight = localState.rights[0], recoveryEvent = localState.history.find(row => row.record.body.type === 'RECOVERY_VERIFIED');
  expectField(localRight.status, 'LOCALLY_ADMITTED_PENDING_RECONCILIATION', 'consumed recovery right status'); expectField(localRight.consumedEventId, localAdmission.eventId, 'consumed right event binding');
  expectField(localAdmission.recoveryPassId, issued.passes[0].payload.recoveryPassId, 'local admission recoveryPassId'); expectField(localAdmission.authorizationId, authorization.authorizationId, 'local admission authorizationId');
  expectField(localAdmission.capacityCommitmentId, right.capacityCommitmentId, 'local admission capacityCommitmentId'); expectField(localAdmission.ownershipId, right.ownershipId, 'local admission ownershipId');
  expectField(recoveryEvent.eventId, localAdmission.eventId, 'signed recovery admission eventId'); expectField(recoveryEvent.record.body.sequence, 2, 'signed recovery admission sequence');
  expectField(localState.history.filter(r => r.record.body.type === 'RECOVERY_VERIFIED').length, 1, 'RECOVERY_VERIFIED history count'); expectField(localState.events.length, 0, 'ordinary admission event count');
  await page.reload(); await page.locator('.scanner-fallback summary').click(); await page.locator('#gatePass').fill(JSON.stringify(issued.passes[0])); await page.getByRole('button', { name: 'Verify pasted pass' }).click();
  await page.waitForFunction(() => /RECOVERY_RIGHT_ALREADY_CONSUMED|RECOVERY_PASS_ALREADY_ADMITTED/.test(document.querySelector('#result')?.textContent || ''), null, { timeout: 10000 });
  const afterReloadDuplicate = await page.evaluate(async () => { const d=await new Promise((res,rej)=>{const r=indexedDB.open('yatraseal-prototype',4);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);}); const read=n=>new Promise((res,rej)=>{const q=d.transaction(n).objectStore(n).getAll();q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error);}); return { rights: await read('recoveryRights'), admissions: await read('recoveryAdmissions'), history: await read('history'), events: await read('events') }; });
  expectField(afterReloadDuplicate.admissions.length, 1, 'recoveryAdmissions.length after duplicate reload scan'); expectField(afterReloadDuplicate.history.filter(row => row.record.body.type === 'RECOVERY_VERIFIED').length, 1, 'RECOVERY_VERIFIED history count after duplicate reload scan'); expectField(afterReloadDuplicate.events.length, 0, 'ordinary admission count after duplicate reload scan');
  // The scan race is complete. Close peer tabs before reconnecting so their
  // automatic online handlers do not compete to anchor the same checkpoint.
  await Promise.all(trackedPages.filter(target=>target!==page&&!target.isClosed()).map(target=>target.close()));
  await context.setOffline(false);
  await page.getByRole('button', { name: 'Sync queued events' }).click();
  await page.waitForFunction(() => document.querySelector('#syncState')?.textContent.includes('Signed history and checkpoint anchored'), null, { timeout: 20000 });
  const state = await repo.read(); expectField(Object.keys(state.recoveryAdmissions).length, 1, 'central recovery admission count'); expectField(Object.keys(state.events).length, 0, 'central ordinary admission event count'); expectField(Object.keys(state.claims).length, 0, 'central ordinary unique claim count');
  const handoffRow = Object.values(state.recoveryHandoffs)[0], centralAdmission = Object.values(state.recoveryAdmissions)[0]; expectField(handoffRow.status, 'RECONCILED', 'central handoff status');
  const centralAuthorizations = Object.values(state.passengerRecoveryAuthorizations), centralPasses = Object.values(state.recoveryPasses);
  expectField(centralAuthorizations.length, 1, 'durable recovery authorizations'); expectField(centralAuthorizations[0].capacity.owner, 'CENTRAL_RECOVERY', 'capacity commitment owner'); expectField(centralAuthorizations[0].capacity.seats, 1, 'committed recovery seats'); expectField(centralPasses.length, 1, 'durable recovery pass records'); expectField(Object.keys(state.recoveryHandoffs).length, 1, 'entitlement-specific handoffs');
  expectField(centralAdmission.recoveryPassId, issued.passes[0].payload.recoveryPassId, 'central recovery admission pass binding'); expectField(centralAdmission.authorizationId, authorization.authorizationId, 'central recovery admission authorization binding'); expectField(centralAdmission.capacityCommitmentId, right.capacityCommitmentId, 'central recovery admission capacity binding'); expectField(centralAdmission.ownershipId, right.ownershipId, 'central recovery admission ownership binding'); expectField(centralAdmission.status, 'CENTRALLY_RECONCILED', 'central recovery admission status');
  const recoveryDeparture = departure(repo.capacityConfig, 'DEMO-RECOVERY-001');
  const ordinaryDeparture = departure(CONFIG, 'DEMO-WINTER-001');
  const recoveryPool = recoveryPoolAvailability(state, repo.capacityConfig, 'DEMO-RECOVERY-001');
  const assuranceResponse = await fetch(`${base}/api/assurance/recovery`, { headers: { 'x-demo-operator-token': operator } }), assurance = await assuranceResponse.json();
  centralDiagnostics = { recoveryDeparture: { departureId: recoveryDeparture.id, capacity: recoveryDeparture.capacity, gateA: recoveryDeparture.gates.find(g => g.id === 'A')?.allocation, gateB: recoveryDeparture.gates.find(g => g.id === 'B')?.allocation, recoveryPool: recoveryDeparture.recoveryPool }, ordinaryDeparture: { departureId: ordinaryDeparture.id, capacity: ordinaryDeparture.capacity, gateA: ordinaryDeparture.gates.find(g => g.id === 'A')?.allocation, gateB: ordinaryDeparture.gates.find(g => g.id === 'B')?.allocation }, pool: recoveryPool, authorizations: centralAuthorizations.map(row => ({ authorizationId: row.authorizationId, status: row.status, passStatus: row.passStatus, capacity: row.capacity })), passes: centralPasses.map(row => ({ recoveryPassId: row.recoveryPassId, authorizationId: row.authorizationId })), handoffs: Object.values(state.recoveryHandoffs).map(row => ({ handoffId: row.handoffId, authorizationId: row.authorizationId, recoveryPassId: row.recoveryPassId, status: row.status })), recoveryAdmissions: Object.values(state.recoveryAdmissions).map(row => ({ eventId: row.eventId, recoveryPassId: row.recoveryPassId, authorizationId: row.authorizationId, status: row.status })), ordinaryEventCount: Object.keys(state.events).length, ordinaryClaimCount: Object.keys(state.claims).length, assuranceStatus: assuranceResponse.status, assuranceRecovery: assurance.report?.recovery, assuranceOrdinaryPhysical: assurance.report?.recordedPhysical };
  expectField(recoveryDeparture.capacity, 20, 'recovery departure configured total capacity'); expectField(recoveryDeparture.gates.find(g => g.id === 'A')?.allocation, 10, 'recovery departure Gate A allocation'); expectField(recoveryDeparture.gates.find(g => g.id === 'B')?.allocation, 7, 'recovery departure Gate B allocation'); expectField(recoveryDeparture.recoveryPool, 3, 'recovery departure configured recovery pool');
  expectField(ordinaryDeparture.capacity, 20, 'default departure configured total capacity'); expectField(ordinaryDeparture.gates.find(g => g.id === 'A')?.allocation, 12, 'default departure Gate A allocation'); expectField(ordinaryDeparture.gates.find(g => g.id === 'B')?.allocation, 8, 'default departure Gate B allocation');
  expectField(recoveryPool.capacity, 3, 'recovery pool configured capacity'); expectField(recoveryPool.committed, 1, 'recovery pool committed seats'); expectField(recoveryPool.available, 2, 'recovery pool available seats'); expectField(recoveryPool.conserved, true, 'recovery pool conservation');
  expectField(assuranceResponse.status, 200, 'assurance response status'); expectField(assurance.report.recovery.authorizationsCommitted, 1, 'assurance authorizationsCommitted'); expectField(assurance.report.recovery.passesIssued, 1, 'assurance passesIssued'); expectField(assurance.report.recovery.rightsHandedOff, 1, 'assurance rightsHandedOff'); expectField(assurance.report.recovery.rightsActivated, 1, 'assurance rightsActivated'); expectField(assurance.report.recovery.locallyRecordedAdmissions, 1, 'assurance locallyRecordedAdmissions'); expectField(assurance.report.recovery.centrallyReconciledAdmissions, 1, 'assurance centrallyReconciledAdmissions'); expectField(assurance.report.recovery.pendingEvidence, 0, 'assurance pendingEvidence'); expectField(assurance.report.recovery.uncertainOwnership, 0, 'assurance uncertainOwnership'); expectField(assurance.report.recordedPhysical, 0, 'ordinary recordedPhysical');
  assert.equal(errors.length, 0, errors.join('\n'));
  const evidence = { status: 'PASS', runAt: new Date().toISOString(), viewport: 'Playwright default desktop viewport; ten same-origin pages share one isolated browser context and IndexedDB database', flow: ['authorization', 'issuance', 'concurrent IndexedDB activation', 'corrupt ownership record rejected', '10 same-origin concurrent offline scans', 'single durable admission', 'duplicate rejection after reload', 'signed reconciliation', 'assurance accounting'], activationOutcomes, activationState: { recoveryRightCount: activationState.rights.length, activationEventCount: activationState.activations.length, authorizationId: right.authorizationId, recoveryPassId: right.recoveryPassId, deviceId: right.grant.payload.deviceId, enrollmentEpoch: right.grant.payload.enrollmentEpoch, ownershipId: right.ownershipId, historySequence: activationState.historySequence, historyDigest: activationState.historyDigest }, scannerScopes, scanOutcomes, sourceHashes, deviceId, recoveryPassId: issued.passes[0].payload.recoveryPassId, centralHandoffStatus: handoffRow.status, recoveryPool, capacityLedger: { configuredDeparture: { departureId: recoveryDeparture.id, capacity: recoveryDeparture.capacity, gateA: recoveryDeparture.gates.find(g => g.id === 'A').allocation, gateB: recoveryDeparture.gates.find(g => g.id === 'B').allocation, recoveryPool: recoveryDeparture.recoveryPool }, authorizationCount: centralAuthorizations.length, committedSeats: centralAuthorizations.reduce((n, row) => n + row.capacity.seats, 0), issuedPassCount: centralPasses.length, handoffCount: Object.keys(state.recoveryHandoffs).length, consumedRights: localState.rights.filter(row => row.status === 'LOCALLY_ADMITTED_PENDING_RECONCILIATION').length, durableRecoveryAdmissions: Object.keys(state.recoveryAdmissions).length, centrallyReconciledAdmissions: Object.values(state.recoveryAdmissions).filter(row => row.status === 'CENTRALLY_RECONCILED').length }, assurance: assurance.report.recovery, ordinaryAdmissionCount: Object.keys(state.events).length, ordinaryClaimCount: Object.keys(state.claims).length, recoveryAdmissionCount: Object.keys(state.recoveryAdmissions).length, pageErrors: errors, consoleErrors, networkFailures };
  await writeFile(join(root, process.env.YATRASEAL_RECOVERY_BROWSER_OUTPUT || 'evidence/m11c3-recovery-browser-acceptance.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
  await context.close();
} catch (error) {
  const reviewDir = join(root, '.local/ui-review/M11C3'); await mkdir(reviewDir, { recursive: true });
  const pages = [];
  for (let index = 0; index < trackedPages.length; index++) {
    const target = trackedPages[index];
    try {
      const state = await target.evaluate(async () => {
        const db = await new Promise((resolve, reject) => { const r = indexedDB.open('yatraseal-prototype', 4); r.onsuccess=()=>resolve(r.result); r.onerror=()=>reject(r.error); });
        const read = name => new Promise((resolve, reject) => { const q=db.transaction(name).objectStore(name).getAll(); q.onsuccess=()=>resolve(q.result); q.onerror=()=>reject(q.error); });
        const settings = await read('settings'), workspace = settings.find(row => row?.workspaceId), identity = settings.find(row => row?.deviceId && row?.status);
        return { recoveryHandoffState: document.querySelector('#recoveryHandoffState')?.textContent, result: document.querySelector('#result')?.textContent, deviceStatus: document.querySelector('#deviceStatus')?.textContent, readiness: document.querySelector('#readiness')?.textContent, workspace: workspace && { workspaceId: workspace.workspaceId, gateId: workspace.gateId, departureId: workspace.departureId, deviceId: workspace.deviceId, enrollmentRevision: workspace.enrollmentRevision, historySequence: workspace.historySequence, historyDigest: workspace.historyDigest, closed: workspace.closed }, identity: identity && { deviceId: identity.deviceId, status: identity.status, enrollmentRevision: identity.enrollmentRevision }, rights: await read('recoveryRights'), history: (await read('history')).map(row => ({ eventId: row.eventId, synced: row.synced, type: row.record?.body?.type, sequence: row.record?.body?.sequence, digest: row.record?.digest, payload: row.record?.body?.payload })) };
      });
      const screenshot = join(reviewDir, `activation-race-page-${index + 1}.png`); await target.screenshot({ path: screenshot, fullPage: true }).catch(() => {}); pages.push({ url: target.url(), screenshot, ...state });
    } catch (diagnosticError) { pages.push({ diagnosticError: diagnosticError.message }); }
  }
  const diagnostics = { status: 'FAIL', at: new Date().toISOString(), error: error.stack || error.message, pages, centralDiagnostics, pageErrors: errors, consoleErrors, networkFailures, serverOutput: serverOutput.replaceAll(operator, '[REDACTED]').replaceAll(gate, '[REDACTED]').replaceAll(keyPath, '[TEMP-KEY-PATH]') };
  await writeFile(join(reviewDir, 'recovery-handoff-failure.json'), `${JSON.stringify(diagnostics, null, 2)}\n`);
  console.error(JSON.stringify(diagnostics, null, 2)); throw error;
} finally {
  if (browser) await browser.close(); if (server) server.kill('SIGTERM'); await rm(dir, { recursive: true, force: true });
}
