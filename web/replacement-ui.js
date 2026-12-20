import { canonical, validPayload } from '/shared.js';
import { departure } from '/config.js';
import { createGateKeys, proveEnrollment } from '/gate-identity.js';
import { decodePass } from '/qr.js';
import { apiFetch } from '/backend.js';
import { verifyReplacementGrant } from '/replacement-format.js';
import { ownershipKey } from '/ownership.js';
import { openOwnedDatabase, ownedAll, ownedSnapshot, verifyOwnedHistory, saveEnrollment, setEnrollmentStatus, saveOwnedGrant, activateOwnedGrant, appendOwnedAdmission, acknowledgeOwnedHistory, closeOwnedWorkspace, prepareOwnedCheckpoint, acknowledgeOwnedCheckpoint, ownedAccounting } from '/owned-store.js';

const $ = id => document.getElementById(id), departureId = 'DEMO-RECOVERY-001', gateId = 'A';
let db, selected = null, grant = null, busy = false, issuerKey = null;
const say = (id, message) => { $(id).textContent = message; };
const bytes = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
async function loadIssuerKey() { if (issuerKey) return issuerKey; const response = await apiFetch('/api/public-key'); if (!response.ok) throw Error('Verification key unavailable'); const info = await response.json(); if (info.keyId !== 'demo-1') throw Error('Unknown issuer key'); issuerKey = info; return info; }
async function readyAssets() { if (!navigator.serviceWorker?.controller || !('caches' in window)) return false; return (await Promise.all(['/replacement/A', '/replacement-ui.js', '/owned-store.js', '/ownership.js', '/replacement-format.js', '/gate-identity.js', '/qr.js', '/vendor/jsQR.js', '/shared.js', '/config.js'].map(x => caches.match(x)))).every(Boolean); }
async function refreshChoices() { if (!db) return; const rows = (await ownedAll(db, 'ownedWorkspaces')).filter(w => w.departureId === departureId && w.gateId === gateId); const select = $('workspaces'), previous = selected ? ownershipKey(selected) : select.value; select.replaceChildren(new Option('Choose a stored workspace', '')); for (const row of rows) select.add(new Option(`Device ${row.deviceId} · epoch ${row.enrollmentEpoch} · ${row.status}`, row.ownershipKey)); if (rows.some(r => r.ownershipKey === previous)) select.value = previous; }
async function render() {
  await refreshChoices();
  if (!selected) { say('identity', 'No workspace selected. Existing original gate records remain separate.'); say('counts', 'Zero allocation until enrollment and grant activation.'); return; }
  const state = await ownedSnapshot(db, selected), { workspace, identity, events } = state;
  if (!workspace || !identity) { say('readiness', 'STORAGE_UNAVAILABLE: selected workspace is missing. Boarding blocked.'); return; }
  const count = ownedAccounting(events, workspace), consistent = await verifyOwnedHistory(state);
  say('identity', `Departure ${workspace.departureId} · gate ${workspace.gateId} · device ${workspace.deviceId} · epoch ${workspace.enrollmentEpoch} · ownership ${workspace.ownershipId} · ${workspace.status}.`);
  $('counts').textContent = `Assigned ${count.assigned} · Physical ${count.physical} · Verified ${count.verified} · Manual ${count.manual} · Observations ${count.observations} · Remaining ${count.remaining} · Pending ${state.history.filter(h => !h.synced).length}`;
  say('readiness', !consistent || !count.consistent ? 'ACCOUNTING INCONSISTENT — boarding blocked' : !identity.privateKey || identity.status !== 'ACTIVE' ? 'DEVICE KEY UNAVAILABLE — boarding blocked' : !workspace.grantId ? 'ZERO ALLOCATION — activate a signed grant' : !identity.publicVerificationKey?.spki ? 'VERIFICATION KEY UNAVAILABLE' : !await readyAssets() ? 'OFFLINE ASSETS NOT READY' : workspace.closed ? 'GATE CLOSED' : 'READY FOR OFFLINE BOARDING');
  say('syncStatus', `Pending signed records: ${state.history.filter(h => !h.synced).length}. Last successful sync: ${workspace.lastSync || 'never'}.`);
}
async function selectWorkspace(key) { const row = (await ownedAll(db, 'ownedWorkspaces')).find(w => w.ownershipKey === key); selected = row || null; issuerKey = null; grant = selected ? (await ownedSnapshot(db, selected)).grants[0]?.grant || null : null; if (selected && navigator.onLine) try { await loadIssuerKey(); } catch {} if (grant) say('grantStatus', `Cached signed grant ${grant.payload.grantId} · ${grant.payload.amount} seats · ${grant.status}`); await render(); }
async function withBusy(action, target = 'decision') { if (busy) return; busy = true; try { await action(); } catch (error) { say(target, error.message || 'Operation failed; records retained'); } finally { busy = false; try { await render(); } catch { say('readiness', 'STORAGE UNAVAILABLE — boarding blocked'); } } }

try { db = await openOwnedDatabase(); await refreshChoices(); } catch (error) { say('readiness', `STORAGE UNAVAILABLE — ${error.message}. Boarding blocked.`); for (const button of document.querySelectorAll('button')) button.disabled = true; }
if (db) {
  $('workspaces').onchange = () => withBusy(() => selectWorkspace($('workspaces').value));
  $('reload').onclick = () => withBusy(refreshChoices);
  $('enroll').onclick = () => withBusy(async () => {
    if (!navigator.onLine) throw Error('Connect before replacement enrollment');
    const pending = selected ? await ownedSnapshot(db, selected) : null;
    if (pending?.identity?.status === 'ACTIVE') throw Error('Selected device is already enrolled');
    const recoveryId = pending?.identity?.recoveryId || $('recoveryId').value.trim();
    if (!/^[0-9a-f-]{36}$/.test(recoveryId)) throw Error('Enter a recovery case UUID');
    const deviceId = pending?.identity?.deviceId || crypto.randomUUID(), ownershipId = pending?.identity?.ownershipId || crypto.randomUUID();
    if (pending?.identity?.status === 'ENROLLING') {
      const lookup = await apiFetch('/api/devices'), result = await lookup.json(); if (!lookup.ok) throw Error(result.error || 'Device status unavailable');
      const registered = result.devices.find(d => d.deviceId === deviceId);
      if (registered) {
        if (registered.publicKey !== pending.identity.publicKey || registered.ownershipId !== ownershipId || registered.enrollmentRevision !== selected.enrollmentEpoch || registered.recoveryId !== recoveryId) throw Error('ENROLLMENT_SCOPE_MISMATCH');
        await setEnrollmentStatus(db, selected, 'ACTIVE', registered.keyId); say('decision', 'Existing enrollment confirmed. Zero allocation remains until grant activation.'); return;
      }
    }
    const challengeResponse = await apiFetch('/api/replacement/challenge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId, ownershipId, gateId, departureId, recoveryId }) });
    const challenge = await challengeResponse.json(); if (!challengeResponse.ok) throw Error(challenge.error || 'Replacement challenge rejected');
    const scope = { departureId, gateId, deviceId, enrollmentEpoch: challenge.enrollmentRevision, ownershipId };
    if (selected && ownershipKey(selected) !== ownershipKey(scope)) throw Error('ENROLLMENT_EPOCH_MISMATCH');
    const keys = pending?.identity ? { privateKey: pending.identity.privateKey, publicKey: pending.identity.publicKey } : await createGateKeys();
    const keyInfo = pending?.identity?.publicVerificationKey || await loadIssuerKey();
    const identity = { deviceId, gateId, departureId, enrollmentRevision: challenge.enrollmentRevision, ownershipId, recoveryId, privateKey: keys.privateKey, publicKey: keys.publicKey, status: 'ENROLLING' };
    if (!pending) await saveEnrollment(db, scope, identity, keyInfo); selected = scope;
    const proof = await proveEnrollment(challenge, keys.privateKey);
    const response = await apiFetch('/api/devices/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challengeId: challenge.challengeId, publicKey: keys.publicKey, proof }) });
    const result = await response.json(); if (!response.ok) throw Error(`Enrollment unconfirmed: ${result.error || response.status}. Local key retained for review.`);
    if (result.deviceId !== deviceId || result.ownershipId !== ownershipId || result.enrollmentRevision !== scope.enrollmentEpoch) throw Error('ENROLLMENT_SCOPE_MISMATCH');
    await setEnrollmentStatus(db, scope, 'ACTIVE', result.keyId); say('decision', 'Replacement enrolled with zero allocation. Original device history and uncertain capacity remain separate.');
  });
  $('reserve').onclick = () => withBusy(async () => {
    if (!selected || !navigator.onLine) throw Error('Select an enrolled workspace while connected');
    const snap = await ownedSnapshot(db, selected); if (snap.identity?.status !== 'ACTIVE' || snap.workspace.grantId) throw Error('Replacement not eligible for a new grant');
    const amount = Number($('amount').value); if (!Number.isSafeInteger(amount) || amount < 1 || amount > 3) throw Error('Choose 1–3 independently available seats');
    const request = { grantId: crypto.randomUUID(), departureId, gateId, deviceId: selected.deviceId, ownershipId: selected.ownershipId, recoveryId: snap.identity.recoveryId, amount, allocationRevision: 1, source: { kind: 'UNALLOCATED' } };
    const response = await apiFetch('/api/replacement/grants', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) }); grant = await response.json(); if (!response.ok) throw Error(grant.error || 'Reservation rejected');
    await saveOwnedGrant(db, selected, grant); say('grantStatus', `Grant ${grant.payload.grantId} committed for ${grant.payload.amount} reserve seats. Not locally spendable until activation.`);
  }, 'grantStatus');
  $('loadGrant').onclick = () => withBusy(async () => {
    if (!selected || !navigator.onLine) throw Error('Select a workspace and reconnect to load its signed grant');
    const response = await apiFetch('/api/replacement/grants'); const data = await response.json(); if (!response.ok) throw Error(data.error || 'Grant retrieval failed');
    grant = data.grants.find(g => g.payload?.deviceId === selected.deviceId && g.payload?.ownershipId === selected.ownershipId) || null;
    if (grant) await saveOwnedGrant(db, selected, grant);
    say('grantStatus', grant ? `Signed grant ${grant.payload.grantId} · ${grant.payload.amount} seats · ${grant.status}` : 'No reserved grant for this device.');
  }, 'grantStatus');
  $('activate').onclick = () => withBusy(async () => {
    if (!selected || !grant) throw Error('Load this device’s signed grant first');
    const cached = (await ownedSnapshot(db, selected)).identity.publicVerificationKey;
    const info = cached || issuerKey; if (!info?.spki) throw Error('VERIFICATION_KEY_UNAVAILABLE');
    const key = await crypto.subtle.importKey('spki', bytes(info.spki), 'Ed25519', false, ['verify']);
    if (!await verifyReplacementGrant(grant, key)) throw Error('INVALID_GRANT_SIGNATURE');
    const outcome = await activateOwnedGrant(db, selected, grant);
    say('grantStatus', `${outcome.status}: ${grant.payload.amount} seats assigned to this device. Original uncertain capacity unchanged. Sync the activation record when connected.`);
  }, 'grantStatus');
  async function admit(kind, envelope = null, reason = null) { if (!selected) throw Error('Select a device workspace first'); const state = await ownedSnapshot(db, selected); if (!await verifyOwnedHistory(state)) throw Error('HISTORY_INCONSISTENT'); if (kind === 'VERIFIED') { const error = validPayload(envelope?.payload, gateId, Date.now(), departureId); if (error) throw Error(error); const info = state.identity.publicVerificationKey; if (!info?.spki || info.keyId !== envelope.payload.keyId) throw Error('VERIFICATION_KEY_UNAVAILABLE'); const key = await crypto.subtle.importKey('spki', bytes(info.spki), 'Ed25519', false, ['verify']); if (!await crypto.subtle.verify('Ed25519', key, bytes(envelope.signature), new TextEncoder().encode(canonical(envelope.payload)))) throw Error('INVALID_SIGNATURE'); }
    const result = await appendOwnedAdmission(db, selected, { kind, envelope, reason }); say('decision', result.status === 'ACCEPTED' ? `${kind === 'VERIFIED' ? 'Verified' : kind === 'MANUAL' ? 'Manual physical' : 'Observation'} recorded durably in this device workspace. Pending central sync.` : `${result.status}: no capacity consumed.`);
  }
  $('scan').onclick = () => withBusy(() => admit('VERIFIED', decodePass($('payload').value)));
  $('manual').onclick = () => withBusy(async () => { if (confirm('Record one manual physical admission? It consumes a seat but is not cryptographic verification.')) await admit('MANUAL', null, 'OPERATOR_EXCEPTION'); });
  $('observe').onclick = () => withBusy(() => admit('OBSERVATION', null, 'UNREADABLE_PASS'));
  $('qrFile').onchange = () => withBusy(async () => { const file = $('qrFile').files?.[0]; if (!file) return; const bitmap = await createImageBitmap(file), canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height; const ctx = canvas.getContext('2d', { willReadFrequently: true }); ctx.drawImage(bitmap, 0, 0); bitmap.close(); const data = ctx.getImageData(0, 0, canvas.width, canvas.height), decoded = window.jsQR?.(data.data, data.width, data.height); if (!decoded) throw Error('No QR code found'); $('payload').value = decoded.data; await admit('VERIFIED', decodePass(decoded.data)); });
  $('sync').onclick = () => withBusy(async () => {
    if (!selected || !navigator.onLine) throw Error('Reconnect before sync; pending records retained');
    const sendPending = async () => {
      const state = await ownedSnapshot(db, selected); if (!await verifyOwnedHistory(state)) throw Error('HISTORY_INCONSISTENT');
      for (const row of state.history.filter(h => !h.synced).sort((a, b) => a.record.body.sequence - b.record.body.sequence)) {
        const response = await apiFetch('/api/sync/signed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ records: [row.record] }) });
        const data = await response.json(), result = data.results?.[0];
        if (!response.ok || !['SYNCED_OK', 'DUPLICATE_AFTER_SYNC'].includes(result?.status)) throw Error(`Sync stopped at sequence ${row.record.body.sequence}: ${result?.verification || data.error || response.status}. Pending records retained.`);
        await acknowledgeOwnedHistory(db, selected, row, result.status);
      }
    };
    await sendPending();
    let state = await ownedSnapshot(db, selected);
    if (state.workspace.closed && state.workspace.checkpointPending) {
      const draft = await prepareOwnedCheckpoint(db, selected);
      await sendPending();
      const checkpoint = { ...draft.checkpoint, deviceId: selected.deviceId, enrollmentRevision: selected.enrollmentEpoch, historyEventId: draft.eventId, historySequence: draft.sequence, historyDigest: draft.digest };
      const response = await apiFetch('/api/checkpoint', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(checkpoint) });
      const result = await response.json(); if (!response.ok || result.status !== 'CHECKPOINT_STORED') throw Error(result.error || result.status || 'Checkpoint rejected; local draft retained');
      await acknowledgeOwnedCheckpoint(db, selected, draft); state = await ownedSnapshot(db, selected);
    }
    say('syncStatus', `Signed history acknowledged. ${state.workspace.closed && !state.workspace.checkpointPending ? 'Ownership-scoped final checkpoint anchored.' : 'Gate remains open; accounting remains provisional.'} Original device recovery remains unresolved.`);
  }, 'syncStatus');
  $('close').onclick = () => withBusy(async () => { if (!selected) throw Error('Select a workspace first'); if (!confirm('Close this replacement workspace? Further admissions will be blocked locally.')) return; await closeOwnedWorkspace(db, selected); say('decision', 'Replacement workspace closed durably. Sync the closure and final checkpoint.'); });
  await render();
}
