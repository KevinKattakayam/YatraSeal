import { deliverV2GateContext } from '/v2-gate-delivery.js';
import { loadV2GateContext, verifyV2GateContext } from '/v2-gate-context.js';
import { canonical, validPayload, DEPARTURE as DEFAULT_DEPARTURE } from '/shared.js';
import { departure } from '/config.js';
import { gateAccounting, admissionDecision, departureAccounting } from '/accounting.js';
import { syncPending } from '/sync-client.js';
import { workspaceKey, keyCacheKey, validateWorkspace, readiness, decisionCode, storedEventsUsable, bindOnlineScopeToWorkspace } from '/workspace.js';
import { qrSvg, encodePass, decodePass } from '/qr.js';
import { apiFetch, backendStatus } from '/backend.js';
import { makeCheckpoint } from '/assurance.js';
import { printableReport } from '/report-html.js';
import { admissionFeedback } from '/presentation.js';
import { selectCentralEvents } from '/console-data.js';
import { effectiveCapacity, localSurrender, localActivate, verifyGrant } from '/capacity-transfer.js';
import { createGateKeys, proveEnrollment, signHistoryEvent, localHistoryConsistent, localAdmissionHistoryConsistent } from '/gate-identity.js';
import { verifyRecoveryPassWeb, verifyRecoveryHandoffGrantWeb, recoveryGrantMatchesPass, recoveryRightMatchesPass, RECOVERY_PASS_PROTOCOL } from '/recovery-protocol.js';

const $ = id => document.getElementById(id);
const path = location.pathname;
const configuredGate = /^\/recovery-online\/(DEMO-[A-Z0-9-]+)\/(A|B)$/.exec(path);
const gateId = configuredGate?.[2] || /^\/(?:gate|recovery-original)\/(A|B)$/.exec(path)?.[1] || null;
const DEPARTURE = configuredGate?.[1] || (path.startsWith('/recovery-original/') ? 'DEMO-RECOVERY-001' : DEFAULT_DEPARTURE);
const isRecoveryGate=Boolean(configuredGate)||path.startsWith('/recovery-original/');
let gateConfig;
if(configuredGate){
  try{const response=await apiFetch('/api/v5/config',{cache:'no-store'});if(!response.ok)throw Error('CONFIGURATION_UNAVAILABLE');const result=await response.json();gateConfig=result.configuration;const selected=gateConfig?.departures?.filter(d=>d.id===DEPARTURE);if(result.status!=='CURRENT'||gateConfig?.schema!=='YATRASEAL_V5_DURABLE_DEPARTURES'||selected?.length!==1||!Number.isSafeInteger(selected[0].recoveryPool)||selected[0].recoveryPool<1||selected[0].gates?.filter(g=>g.id===gateId).length!==1)throw Error('CONFIGURATION_SCOPE_UNSUPPORTED');}catch(error){document.body.textContent=`Gate configuration unavailable: ${error.message}`;throw error;}
}
const view = gateId ? 'gate' : path === '/dashboard' ? 'dashboard' : path === '/issuer' ? 'issuer' : 'overview';
if(isRecoveryGate){const note=document.createElement('p');note.id='recoveryModesNote';note.textContent='V3 admission requires the server. V2 offline use may be unresolved and V2 boarding is blocked. V1 retains its existing device-clock and offline assumptions.';$('recoveryHandoffState').after(note);}
if(configuredGate){$('boardingModeHint').textContent='Online recovery requires a server decision';$('boardingDecisionNote').textContent='An admission is recorded centrally before the gate confirms it. Other offline evidence can remain unknown.';}
document.body.classList.add(`view-${view}`);
if (isRecoveryGate) document.body.classList.add('view-original-recovery');
$('overviewView').hidden = view !== 'overview'; $('issuerView').hidden = view !== 'issuer'; $('gateView').hidden = view !== 'gate'; $('dashboardView').hidden = view !== 'dashboard'; if (view === 'dashboard') window.YatraDashboard?.select();
for (const link of document.querySelectorAll('.nav-inner a')) if (new URL(link.href).pathname === path && (link.hash ? location.hash === link.hash : !location.hash)) link.setAttribute('aria-current', 'page');
window.addEventListener('hashchange', () => { for (const link of document.querySelectorAll('.nav-inner a')) { link.removeAttribute('aria-current'); if (new URL(link.href).pathname === location.pathname && (link.hash ? location.hash === link.hash : !location.hash)) link.setAttribute('aria-current', 'page'); } });
if (view === 'overview') {
  const d = departure(), allocated = d.gates.reduce((n, g) => n + g.allocation, 0);
  $('overviewDeparture').textContent = d.id; $('overviewVersion').textContent = `Allocation version ${d.allocationVersion}`;
  for (const [label, value, note] of [['Departure capacity', d.capacity, 'Configured seats'], ['Gate A allocation', d.gates.find(g => g.id === 'A')?.allocation ?? '—', 'Bounded offline'], ['Gate B allocation', d.gates.find(g => g.id === 'B')?.allocation ?? '—', 'Bounded offline'], ['Pending sync', '—', 'Local browser queue']]) { const metric = document.createElement('div'); metric.className = 'metric'; const name = document.createElement('span'), number = document.createElement('strong'), caption = document.createElement('small'); name.className = 'metric-label'; number.className = 'metric-value'; if (label === 'Pending sync') number.id = 'overviewPendingValue'; caption.className = 'metric-note'; name.textContent = label; number.textContent = value; caption.textContent = note; metric.append(name, number, caption); $('overviewMetrics').append(metric); }
  for (const g of d.gates) { const segment = document.createElement('span'); segment.style.width = `${d.capacity ? g.allocation / d.capacity * 100 : 0}%`; segment.title = `Gate ${g.id}: ${g.allocation}`; $('overviewCapacity').append(segment); const legend = document.createElement('span'); legend.textContent = `Gate ${g.id}: ${g.allocation}`; $('overviewLegend').append(legend); }
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
let db;
try { db = await new Promise((resolve, reject) => { const r = indexedDB.open('yatraseal-prototype', 4); r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('events')) d.createObjectStore('events', { keyPath: 'eventId' }); if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings'); if (!d.objectStoreNames.contains('history')) d.createObjectStore('history', { keyPath: 'eventId' }); for (const name of ['ownedWorkspaces', 'ownedKeys', 'ownedGrants']) if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath: name === 'ownedGrants' ? 'grantId' : 'ownershipKey' }); for (const name of ['ownedEvents', 'ownedHistory']) if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath: 'eventId' }); if (!d.objectStoreNames.contains('recoveryRights')) d.createObjectStore('recoveryRights', { keyPath: 'recoveryPassId' }); if (!d.objectStoreNames.contains('recoveryAdmissions')) d.createObjectStore('recoveryAdmissions', { keyPath: 'eventId' }); }; r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); r.onblocked = () => reject(Error('Close older YatraSeal tabs before the storage upgrade')); }); }
catch { if (gateId) { $('result').textContent = 'STORAGE_UNAVAILABLE: local admissions blocked'; $('readiness').textContent = 'STORAGE UNAVAILABLE'; $('readiness').dataset.tone = 'danger'; } }
const store = (name, mode = 'readonly') => db.transaction(name, mode).objectStore(name);
const request = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
const events = () => request(store('events').getAll());
if (view === 'overview' && db) events().then(rows => { const node = $('overviewPendingValue'); if (node) node.textContent = rows.filter(e => e.departureId === DEFAULT_DEPARTURE && !e.synced).length; }).catch(() => { const node = $('overviewPendingValue'); if (node) node.textContent = 'Unavailable'; });
const setting = key => request(store('settings').get(key));
const putSetting = (key, value) => request(store('settings', 'readwrite').put(value, key));
const offline = () => (gateId && $('offline').checked) || !navigator.onLine;
const status = message => { if (gateId) { $('result').textContent = message; $('result').dataset.tone = 'neutral'; } };
const bytes = base64 => Uint8Array.from(atob(base64), c => c.charCodeAt(0));
const scoped = rows => rows.filter(e => e.gateId === gateId && e.departureId === DEPARTURE && (e.allocationVersion ?? 1) === departure(gateConfig, DEPARTURE).allocationVersion);
const metaKey = () => workspaceKey(gateId, DEPARTURE, departure(gateConfig, DEPARTURE).allocationVersion);
const keyKey = () => keyCacheKey(gateId, DEPARTURE, departure(gateConfig, DEPARTURE).allocationVersion);
let workspace = null, cachedKey = null, deviceIdentity = null, syncing = false, scanBusy = false, stream = null, frame = null, syncStatus = 'Not synced', storageWritable = false, configuredScopeReady = false;
const deviceStorageKey = () => `device:${metaKey()}`;
const offlineStorageKey = () => configuredGate ? `offline:${DEPARTURE}:${gateId}` : `offline:${gateId}`;
async function probeStorage() { try { const key = `probe:${gateId}`; await putSetting(key, 'ok'); await request(store('settings', 'readwrite').delete(key)); storageWritable = true; } catch { storageWritable = false; } return storageWritable; }

async function assetsReady() {
  if (!navigator.serviceWorker?.controller || !('caches' in window)) return false;
  return (await Promise.all(['/gate/A', '/gate/B', '/app.js', '/presentation.js', '/console-data.js', '/capacity-transfer.js', '/gate-identity.js', '/recovery-protocol.js', '/v2-gate-context.js', '/v2-gate-delivery.js', '/styles.css', '/brand.svg', '/workspace.js', '/qr.js', '/vendor/qrcode.mjs', '/vendor/jsQR.js', '/shared.js', '/config.js', '/accounting.js', '/assurance.js', '/report-html.js'].map(p => caches.match(p)))).every(Boolean);
}
async function loadKey() {
  cachedKey = await setting(keyKey()) || await setting('publicKey');
  if (!offline()) { try { const r = await apiFetch('/api/public-key'); if (r.ok) { cachedKey = await r.json(); await putSetting(keyKey(), cachedKey); } } catch {} }
  return cachedKey;
}
async function verifiedConfiguredScope(meta,device) {
  if(!configuredGate||!meta||!device?.storeId||!device.configurationIdentity)throw Error('ONLINE_GATE_SCOPE_UNAVAILABLE');
  const expected={deviceId:device.deviceId,devicePublicKey:device.publicKey,enrollmentEpoch:device.enrollmentRevision,gateId,departureId:DEPARTURE,storeId:device.storeId,configurationIdentity:device.configurationIdentity};
  const response=await apiFetch('/api/v3/online/gate-scope',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(expected)}),result=await response.json();
  if(!response.ok||!result.accepted||result.authority!=='CENTRAL_READ_ONLY_NOT_ADMISSION_AUTHORIZATION')throw Error(result.errorCode||'ONLINE_GATE_SCOPE_UNAVAILABLE');
  if(result.scope?.currentConfigurationIdentity?.revision!==gateConfig.revision)throw Error('ONLINE_GATE_CONFIGURATION_CHANGED_RELOAD');
  for(const [field,value] of Object.entries(expected))if(canonical(result.scope?.[field])!==canonical(value))throw Error('ONLINE_GATE_SCOPE_MISMATCH');
  return bindOnlineScopeToWorkspace(meta,device,result.scope,meta.workspaceId);
}
async function loadWorkspace() {
  workspace = await setting(metaKey());
  const old = (await events()).filter(e => e.gateId === gateId && e.departureId === DEPARTURE);
  if (!configuredGate && !workspace && old.length && old.every(e => (e.allocationVersion ?? 1) === departure(gateConfig, DEPARTURE).allocationVersion)) {
    workspace = { workspaceId: crypto.randomUUID(), gateId, departureId: DEPARTURE, allocationVersion: departure(gateConfig, DEPARTURE).allocationVersion, assigned: departure(gateConfig, DEPARTURE).gates.find(g => g.id === gateId).allocation, revision: old.length, closed: false, checkpointPending: true, migrated: true, lastSync: null };
    await putSetting(metaKey(), workspace);
  }
  if (workspace && !validateWorkspace(workspace, gateId, gateConfig)) throw Error('ACCOUNTING_INCONSISTENT');
  if (workspace && !Number.isSafeInteger(workspace.revision)) { workspace = { ...workspace, revision: old.length, closed: false, checkpointPending: true }; await putSetting(metaKey(), workspace); }
  deviceIdentity = await setting(deviceStorageKey());
  if(configuredGate && workspace?.deviceId){const checked=await verifiedConfiguredScope(workspace,deviceIdentity),expectedId=workspace.workspaceId;await new Promise((resolve,reject)=>{const tx=db.transaction('settings','readwrite'),os=tx.objectStore('settings');os.get(metaKey()).onsuccess=({target})=>{try{os.put(bindOnlineScopeToWorkspace(target.result,deviceIdentity,checked.onlineScope,expectedId),metaKey());}catch{tx.abort();}};tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('ONLINE_GATE_SCOPE_STORAGE_FAILED'));});workspace=await setting(metaKey());configuredScopeReady=true;}
  await loadKey();
}
async function refresh() {
  if (!db) return;
  try {
    if (gateId) workspace = await setting(metaKey()) || workspace;
    const rows = await events();
    if (!storedEventsUsable(rows, gateConfig)) throw Error('Corrupt event store');
    let central = null, fresh = 'Unavailable';
    if (!configuredGate && !offline()) { try { const r = await apiFetch('/api/summary'); if (r.ok) { central = await r.json(); await putSetting('summary', { value: central, at: new Date().toISOString() }); fresh = 'Current'; } } catch {} }
    if (!configuredGate && !central) { const prior = await setting('summary'); if (prior?.value) { central = prior.value; fresh = `Last known ${prior.at}`; } }
    if (view === 'dashboard') {
      const d = departureAccounting(rows, central);
      $('dashboardFreshness').textContent = `Central data: ${fresh}; local counts cover this browser profile only.`;
      window.YatraDashboard?.renderProvisional(d, fresh, departure().allocationVersion);
      $('dashboardStats').innerHTML = `<span>Departure capacity: <b>${d.capacity}</b></span><span>Allocated: <b>${d.allocated}</b></span><span>Local physical (provisional): <b>${d.localPhysical}</b></span><span>Local manual: <b>${d.localManual}</b></span><span>Observations: <b>${d.observations}</b></span><span>Pending: <b>${d.pending}</b></span><span>Central physical: <b>${d.centralPhysical ?? 'Unavailable'}</b></span><span>Central unique verified: <b>${d.centralUniqueVerified ?? 'Unavailable'}</b></span><span>Gate/epoch conflicts: <b>${d.conflicts ?? 'Unavailable'}</b></span>`;
    }
    if (gateId) {
      const g = gateAccounting(rows, gateId, gateConfig, DEPARTURE, workspace ? effectiveCapacity(workspace) : null);
      const checkedReadiness = readiness(workspace, cachedKey, rows, await assetsReady(), storageWritable, gateId, deviceIdentity, await request(store('history').getAll()), gateConfig, Boolean(configuredGate));
      const ready = configuredGate && workspace && !configuredScopeReady ? 'ONLINE GATE SCOPE UNAVAILABLE' : configuredGate && checkedReadiness==='READY FOR ONLINE RECOVERY' ? (offline() ? 'ONLINE RECOVERY UNAVAILABLE OFFLINE' : 'ONLINE-ONLY RECOVERY GATE') : checkedReadiness;
      $('readiness').textContent = ready;
      $('initialize').hidden = Boolean(workspace);
      if (['Ready for the next scan after initialization.', 'Initialize this gate before scanning.', 'Ready for online recovery; a server decision is required.', 'Online recovery is unavailable while offline.'].includes($('result').textContent)) $('result').textContent = ready === 'READY FOR OFFLINE BOARDING' ? 'Ready for the next scan.' : ready === 'ONLINE-ONLY RECOVERY GATE' ? 'Ready for online recovery; a server decision is required.' : ready === 'ONLINE RECOVERY UNAVAILABLE OFFLINE' ? 'Online recovery is unavailable while offline.' : ready.includes('CLOSED') ? 'Gate closed. Further admissions are blocked.' : 'Initialize this gate before scanning.';
      $('readiness').dataset.tone = ready === 'READY FOR OFFLINE BOARDING' || ready === 'ONLINE-ONLY RECOVERY GATE' ? 'success' : ready.includes('CLOSED') || ready === 'INITIALIZATION REQUIRED' ? 'warning' : 'danger';
      $('remainingHero').textContent = g.remaining;
      $('gateAllocationLine').textContent = `${g.physical} physical admissions recorded locally · ${g.assigned} seats assigned to Gate ${gateId}`;
      $('workspaceMeta').textContent = workspace ? `Workspace ${workspace.workspaceId} · ${DEPARTURE} · allocation v${workspace.allocationVersion} · ${workspace.closed ? 'CLOSED: admissions blocked' : 'OPEN'} · checkpoint ${workspace.checkpointPending ? 'pending' : 'reported'}` : 'Initialize this gate online before boarding.';
      $('connectivity').textContent = `${navigator.onLine ? 'Browser reports online' : 'Browser reports offline'} · ${$('offline').checked ? 'Simulated gate offline' : 'No simulated partition'}`;
      $('syncState').textContent = `Sync: ${syncStatus} · Last successful: ${workspace?.lastSync || 'Never'}`;
      if (isRecoveryGate) {
        const v2Rights=(await request(store('recoveryRights').getAll())).filter(right=>right.version===2 && right.packet?.grant?.payload?.recoveryDepartureId===DEPARTURE && right.packet?.grant?.payload?.gateId===gateId);
        const admissions=await request(store('recoveryAdmissions').getAll()),v2Admissions=admissions.filter(admission=>admission.version===2&&admission.departureId===DEPARTURE&&admission.gateId===gateId),onlineAdmissions=admissions.filter(admission=>admission.version===3&&admission.departureId===DEPARTURE&&admission.gateId===gateId);
        const line=$('v2RecoveryState');line.hidden=!v2Rights.length&&!onlineAdmissions.length;
        if(!line.hidden)line.textContent=`${v2Rights.length?`V2 rights ${v2Rights.length} · local admissions pending sync ${v2Admissions.filter(admission=>!admission.synced).length} · centrally reconciled ${v2Admissions.filter(admission=>admission.synced).length}. Device event time is unverified; V2 activation and admission are blocked. `:''}${onlineAdmissions.length?`Online-only centrally recorded admissions ${onlineAdmissions.length}; server clock assumed. `:''}Offline evidence on other devices remains unknown.`;
      }
      $('deviceStatus').textContent = deviceIdentity ? `Device ${deviceIdentity.deviceId} · ${deviceIdentity.status} · signed history sequence ${workspace?.historySequence ?? 0}. Private key stays in IndexedDB as a non-extractable CryptoKey.` : 'Legacy unsigned workspace. Existing records are not device-signed.';
      $('stats').innerHTML = `<span>Assigned: <b>${g.assigned}</b></span><span>Physical admissions: <b>${g.physical}</b></span><span>Remaining: <b>${g.remaining}</b></span><span>Verified: <b>${g.verified}</b></span><span>Manual physical: <b>${g.manual}</b></span><span>Unreadable observations: <b>${g.observations}</b></span><span>Pending sync: <b>${g.pending}</b></span><span>Central gate/epoch conflicts: <b>${central?.conflicts ?? 'Unavailable'}</b></span><span>Central freshness: <b>${fresh}</b></span>`;
      if (isRecoveryGate) {
        const evidence = document.getElementById('originalInvestigation'); evidence.hidden = false;
        const histories = (await request(store('history').getAll())).filter(h => h.gateId === gateId && h.departureId === DEPARTURE);
        const pendingHistory = histories.filter(h => !h.synced).length;
        $('originalWorkspace').textContent = workspace?.workspaceId || 'Not initialized';
        $('originalDevice').textContent = deviceIdentity?.deviceId || 'Unenrolled legacy workspace';
        $('originalEpoch').textContent = workspace?.enrollmentRevision ?? 'Unknown';
        $('originalHistory').textContent = `${histories.length} local signed records · ${pendingHistory} pending`;
        $('originalCheckpoint').textContent = workspace ? workspace.checkpointPending ? 'Pending central acceptance' : 'Locally marked reported' : 'No workspace';
        $('originalSync').textContent = workspace?.lastSync || 'Never'; $('recoveryBoardingCount').textContent = `${await recoveryCount()} locally recorded recovery admission(s); ordinary gate allocation is unchanged.`;
      }
    }
  } catch { if (gateId) { status('STORAGE_UNAVAILABLE: admission blocked until local accounting is readable'); $('readiness').textContent = 'STORAGE UNAVAILABLE'; } else if (view === 'dashboard') $('dashboardFreshness').textContent = 'Local storage unavailable; local counts cannot be established.'; }
}
function showDecision(message, passId = null) { const g = gateId && db ? gateAccountingCache : null; const feedback = admissionFeedback(decisionCode(message, !offline()), { passId, remaining: g?.remaining, pending: g?.pending }); status(feedback.text); $('result').dataset.tone = feedback.tone; }
let gateAccountingCache = null;
async function decision(message, passId = null) { try { gateAccountingCache = gateAccounting(await events(), gateId, gateConfig, DEPARTURE, workspace ? effectiveCapacity(workspace) : null); } catch { gateAccountingCache = null; } showDecision(message, passId); }
async function addEvent(kind, envelope = null, reason = null) {
  if(configuredGate)return status('ONLINE_ONLY_RECOVERY_GATE');
  if (!storageWritable || !workspace || !validateWorkspace(workspace, gateId, gateConfig)) return decision('STORAGE_UNAVAILABLE');
  if (workspace.deviceId && (deviceIdentity?.status !== 'ACTIVE' || deviceIdentity.deviceId !== workspace.deviceId || !deviceIdentity.privateKey)) return status('DEVICE_KEY_UNAVAILABLE: admission blocked');
  if (deviceIdentity?.status === 'PENDING') return status('Device enrollment pending: admission blocked until enrollment is confirmed');
  const passId = kind === 'VERIFIED' ? envelope.payload.passId : null;
  const event = { eventId: crypto.randomUUID(), departureId: DEPARTURE, gateId, allocationVersion: departure(gateConfig, DEPARTURE).allocationVersion, kind, passId, occurredAt: new Date().toISOString(), envelope, reason, synced: false };
  try {
    let result = 'RETRY_HISTORY';
    for (let attempt = 0; attempt < 5 && result === 'RETRY_HISTORY'; attempt++) {
      const expected = await setting(metaKey());
      if (!expected || expected.workspaceId !== workspace.workspaceId) throw Error('Workspace changed');
      if (expected.deviceId && !localAdmissionHistoryConsistent(expected, await request(store('history').getAll()), await events())) throw Error('HISTORY_INCONSISTENT');
      const signed = deviceIdentity?.status === 'ACTIVE' ? await signHistoryEvent(deviceIdentity, deviceIdentity.privateKey, (expected.historySequence ?? 0) + 1, expected.historyDigest ?? null, kind, event, expected.allocationRevision ?? 0) : null;
      result = await new Promise((resolve, reject) => {
        const tx = db.transaction(['events', 'settings', 'history'], 'readwrite'), os = tx.objectStore('events'), settings = tx.objectStore('settings'), history = tx.objectStore('history'); let outcome = 'recorded';
        settings.get(metaKey()).onsuccess = ({ target }) => {
          const current = target.result;
          if (!current || current.workspaceId !== expected.workspaceId || !Number.isSafeInteger(current.revision)) { outcome = 'ACCOUNTING_INCONSISTENT'; return; }
          if (current.deviceId && (!signed || current.deviceId !== deviceIdentity?.deviceId)) { outcome = 'DEVICE_KEY_UNAVAILABLE'; return; }
          if ((current.historySequence ?? 0) !== (expected.historySequence ?? 0) || (current.historyDigest ?? null) !== (expected.historyDigest ?? null)) { outcome = 'RETRY_HISTORY'; return; }
          if (current.closed) { outcome = 'GATE_CLOSED'; return; }
          os.getAll().onsuccess = ({ target: all }) => {
            const rows = all.result;
            if (!storedEventsUsable(rows, gateConfig) || rows.some(e => e.gateId === gateId && e.departureId === DEPARTURE && (e.allocationVersion ?? 1) !== current.allocationVersion)) { outcome = 'ACCOUNTING_INCONSISTENT'; return; }
            outcome = admissionDecision(rows, event, gateConfig, effectiveCapacity(current)) || 'recorded';
            if (outcome === 'recorded') {
              os.add(event);
              if (signed) history.add({ eventId: event.eventId, gateId, departureId: DEPARTURE, record: signed, synced: false });
              settings.put({ ...current, revision: current.revision + 1, checkpointPending: true, checkpointDraft: null, ...(signed ? { historySequence: signed.body.sequence, historyDigest: signed.digest } : {}) }, metaKey());
            }
          };
        };
        tx.oncomplete = () => resolve(outcome); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
      });
    }
    workspace = await setting(metaKey()); await refresh();
    if (result === 'recorded') { const g = gateAccounting(await events(), gateId, gateConfig, DEPARTURE, effectiveCapacity(workspace)); const code = kind === 'VERIFIED' ? offline() ? 'ACCEPTED_OFFLINE' : 'ACCEPTED_ONLINE' : kind === 'MANUAL' ? 'MANUAL_PHYSICAL_RECORDED' : 'OBSERVATION_RECORDED'; const feedback = admissionFeedback(code, { passId, remaining: g.remaining, pending: g.pending }); status(feedback.text); $('result').dataset.tone = feedback.tone; }
    else if (result === 'RETRY_HISTORY') status('Concurrent history update; admission was not recorded. Retry the scan.');
    else await decision(result, passId);
  } catch (error) { status(`Admission not recorded: ${error.message || 'local storage unavailable'}`); $('result').dataset.tone = 'danger'; }
}
async function admitText(text) {
  if (scanBusy) return;
  scanBusy = true;
  try {
    if (!workspace) return decision('INITIALIZATION REQUIRED');
    const rows = await events(); const ready = readiness(workspace, cachedKey, rows, await assetsReady(), storageWritable, gateId, deviceIdentity, await request(store('history').getAll()), gateConfig, Boolean(configuredGate));
    if (offline() && ready !== 'READY FOR OFFLINE BOARDING') return decision(ready);
    const envelope = decodePass(text); if (envelope?.payload?.protocol === RECOVERY_PASS_PROTOCOL) return await admitRecoveryPass(envelope); if(configuredGate)return status('ONLINE_ONLY_RECOVERY_GATE'); const error = validPayload(envelope.payload, gateId, Date.now(), DEPARTURE);
    if (error) return decision(error, envelope.payload?.passId);
    const keyInfo = await loadKey(); if (!keyInfo?.spki || keyInfo.keyId !== envelope.payload.keyId) return decision('VERIFICATION KEY UNAVAILABLE', envelope.payload.passId);
    const key = await crypto.subtle.importKey('spki', bytes(keyInfo.spki), 'Ed25519', false, ['verify']);
    if (!await crypto.subtle.verify('Ed25519', key, bytes(envelope.signature), new TextEncoder().encode(canonical(envelope.payload)))) return decision('Invalid signature', envelope.payload.passId);
    await addEvent('VERIFIED', envelope);
  } catch (error) { if (error.message?.startsWith('RECOVERY_') || error.message === 'GATE_CLOSED') { status(`Recovery boarding rejected: ${error.message}`); $('result').dataset.tone = 'danger'; } else await decision(!db || !storageWritable ? 'STORAGE UNAVAILABLE' : error instanceof SyntaxError || error.message?.includes('QR does not') ? 'Malformed pass' : 'Invalid signature'); }
  finally { scanBusy = false; }
}
async function recoveryCount() {
  const rows = await request(store('recoveryAdmissions').getAll());
  return rows.filter(row => row.departureId === DEPARTURE && row.gateId === gateId).length;
}
async function activateRecoveryGrant(grant, suppliedPass) {
  if (!workspace || !deviceIdentity?.privateKey || deviceIdentity.status !== 'ACTIVE' || workspace.closed || workspace.gateId !== gateId || workspace.departureId !== DEPARTURE || workspace.deviceId !== deviceIdentity.deviceId || !localHistoryConsistent(workspace, await request(store('history').getAll()))) throw Error('RECOVERY_DEVICE_NOT_READY');
  const keyInfo = await loadKey(), checked = await verifyRecoveryHandoffGrantWeb(grant, keyInfo);
  if (!checked.authentic) throw Error(checked.errorCode || 'RECOVERY_GRANT_INVALID');
  const p = grant.payload;
  if (p.deviceId !== deviceIdentity.deviceId || p.gateId !== gateId || p.recoveryDepartureId !== DEPARTURE || p.enrollmentEpoch !== deviceIdentity.enrollmentRevision) throw Error('RECOVERY_GRANT_SCOPE_MISMATCH');
  const pass = suppliedPass?.payload?.recoveryPassId === p.recoveryPassId ? suppliedPass : null;
  const passCheck = pass && await verifyRecoveryPassWeb(pass, keyInfo, Date.now());
  if (!pass || !passCheck?.authentic || !passCheck.currentlyValid || !recoveryGrantMatchesPass(grant, pass, deviceIdentity)) throw Error(passCheck?.errorCode || 'RECOVERY_PASS_BINDING_MISMATCH');
  const already = await request(store('recoveryRights').get(p.recoveryPassId));
  if (already) {
    if (already.grant?.payload?.handoffId === p.handoffId && already.status === 'ACTIVATED') return already;
    throw Error('RECOVERY_RIGHT_CONFLICT');
  }
  const priorHistory = await request(store('history').getAll());
  if (priorHistory.some(row => row.record?.body?.type === 'RECOVERY_ACTIVATION' && row.record.body.payload?.handoffId === p.handoffId)) throw Error('RECOVERY_RIGHT_RECORD_MISSING');
  const expected = await setting(metaKey()), eventId = crypto.randomUUID();
  const event = { eventId, kind: 'RECOVERY_ACTIVATION', departureId: DEPARTURE, gateId, deviceId: deviceIdentity.deviceId, enrollmentRevision: deviceIdentity.enrollmentRevision, handoffId: p.handoffId, recoveryPassId: p.recoveryPassId, authorizationId: p.authorizationId, capacityCommitmentId: p.capacityCommitmentId, ownershipId: p.ownershipId, occurredAt: new Date().toISOString() };
  const signed = await signHistoryEvent(deviceIdentity, deviceIdentity.privateKey, (expected.historySequence ?? 0) + 1, expected.historyDigest ?? null, 'RECOVERY_ACTIVATION', event, expected.allocationRevision ?? 0);
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['recoveryRights', 'history', 'settings'], 'readwrite'), rights = tx.objectStore('recoveryRights'), history = tx.objectStore('history'), settings = tx.objectStore('settings'); let failure = null;
    settings.get(metaKey()).onsuccess = ({ target }) => { const current = target.result;
      if (!current || current.workspaceId !== expected.workspaceId || current.gateId !== gateId || current.departureId !== DEPARTURE || current.enrollmentRevision !== deviceIdentity.enrollmentRevision || current.closed || current.deviceId !== deviceIdentity.deviceId || current.historySequence !== expected.historySequence || current.historyDigest !== expected.historyDigest) { failure = 'RECOVERY_ACTIVATION_STATE_CHANGED'; tx.abort(); return; }
      history.getAll().onsuccess = ({ target: historyRows }) => { if (historyRows.result.some(row => row.record?.body?.type === 'RECOVERY_ACTIVATION' && row.record.body.payload?.handoffId === p.handoffId)) { failure = 'RECOVERY_RIGHT_RECORD_MISSING'; tx.abort(); return; }
        rights.get(p.recoveryPassId).onsuccess = ({ target: get }) => { if (get.result) { failure = 'RECOVERY_RIGHT_ALREADY_EXISTS'; tx.abort(); return; }
          rights.add({ recoveryPassId: p.recoveryPassId, authorizationId: p.authorizationId, capacityCommitmentId: p.capacityCommitmentId, handoffId: p.handoffId, ownershipId: p.ownershipId, grant, pass, status: 'ACTIVATED', consumedEventId: null, activatedAt: event.occurredAt });
          history.add({ eventId, gateId, departureId: DEPARTURE, record: signed, synced: false });
          settings.put({ ...current, historySequence: signed.body.sequence, historyDigest: signed.digest, checkpointPending: true, checkpointDraft: null }, metaKey());
        };
      };
    };
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(Error(failure || tx.error?.message || 'RECOVERY_ACTIVATION_PERSISTENCE_FAILED'));
  }).catch(async error => { const row = await request(store('recoveryRights').get(p.recoveryPassId)); if (row?.grant?.payload?.handoffId === p.handoffId && row.status === 'ACTIVATED') return; throw error; });
  workspace = await setting(metaKey()); await refresh(); return request(store('recoveryRights').get(p.recoveryPassId));
}
const V2_HISTORY_DOMAIN = 'YATRASEAL:V2_RECOVERY_HISTORY:V1';
// No rollback-resistant time source is available to the browser runtime.
function trustedV2TimeAvailable() { return false; }
async function commitV2Recovery(type, packet) {
  if (!workspace || workspace.closed || !deviceIdentity?.privateKey || deviceIdentity.status !== 'ACTIVE') throw Error('V2_GATE_NOT_READY');
  // A signed context authenticates its timestamp, but a browser has no
  // rollback-resistant elapsed-time source across suspension and restart.
  // Do not create or consume V2 rights until a trusted time source exists.
  if (!trustedV2TimeAvailable()) throw Error('V2_TRUSTED_TIME_UNAVAILABLE: activation and admission are disabled');
  const keyInfo=await loadKey();
  const trust={device:deviceIdentity,storeId:deviceIdentity.storeId,issuerKeyId:keyInfo?.recoveryKeyId,spki:keyInfo?.spki};
  if (!await verifyV2GateContext(packet,trust,Date.now())) throw Error('V2_GATE_CONTEXT_INVALID');
  const binding=packet.context.payload.binding, passId=binding.recoveryPassId;
  const expected=await setting(metaKey()), existing=await request(store('recoveryRights').get(passId));
  if(type==='ACTIVATION' && existing){
    if(existing.version!==2 || existing.consumedEventId || canonical(existing.packet?.pass)!==canonical(packet.pass) ||
       canonical(existing.packet?.grant)!==canonical(packet.grant) ||
       canonical(existing.packet?.context?.payload?.binding)!==canonical(binding)) throw Error('V2_RIGHT_CONFLICT');
    if(canonical(existing.packet)===canonical(packet))return existing;
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('recoveryRights','readwrite'),rights=tx.objectStore('recoveryRights');
      rights.get(passId).onsuccess=({target})=>{
        const current=target.result;
        if(!current || current.consumedEventId || canonical(current.packet)!==canonical(existing.packet)){tx.abort();return;}
        rights.put({...current,packet});
      };
      tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(Error('V2_RIGHT_CONFLICT'));
    });
    return request(store('recoveryRights').get(passId));
  }
  if(type==='ADMISSION' && (!existing || existing.version!==2 || existing.consumedEventId || canonical(existing.packet)!==canonical(packet))) throw Error('V2_RIGHT_ALREADY_CONSUMED_OR_MISSING');
  if(!localHistoryConsistent(expected,await request(store('history').getAll())))throw Error('V2_HISTORY_INCONSISTENT');
  const body={version:1,domain:V2_HISTORY_DOMAIN,eventId:crypto.randomUUID(),type,sequence:(expected.historySequence??0)+1,previousDigest:expected.historyDigest??null,occurredAt:Date.now(),activationEventId:type==='ACTIVATION'?null:existing.activationEventId,deviceId:deviceIdentity.deviceId,gateId,departureId:DEPARTURE,enrollmentRevision:deviceIdentity.enrollmentRevision,context:packet.context,pass:packet.pass,grant:packet.grant};
  const signature=btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('Ed25519',deviceIdentity.privateKey,new TextEncoder().encode(`${V2_HISTORY_DOMAIN}\n${canonical(body)}`)))));
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical({body,signature})))),x=>x.toString(16).padStart(2,'0')).join('');
  const record={body,signature,digest};
  await new Promise((resolve,reject)=>{
    const tx=db.transaction(['recoveryRights','recoveryAdmissions','history','settings'],'readwrite'),rights=tx.objectStore('recoveryRights'),admissions=tx.objectStore('recoveryAdmissions'),history=tx.objectStore('history'),settings=tx.objectStore('settings');let failure='V2_TRANSACTION_ABORTED';
    settings.get(metaKey()).onsuccess=({target})=>{const current=target.result;
      if(!current||current.closed||current.workspaceId!==expected.workspaceId||current.deviceId!==deviceIdentity.deviceId||current.historySequence!==expected.historySequence||current.historyDigest!==expected.historyDigest){failure='V2_HISTORY_CHANGED';tx.abort();return;}
      rights.get(passId).onsuccess=({target:found})=>{const prior=found.result;
        if(type==='ACTIVATION'&&prior || type==='ADMISSION'&&(!prior||prior.version!==2||prior.consumedEventId||canonical(prior.packet)!==canonical(packet))){failure='V2_RIGHT_CONFLICT';tx.abort();return;}
        if(type==='ACTIVATION')rights.add({recoveryPassId:passId,version:2,status:'ACTIVATED',activationEventId:body.eventId,packet});
        else{rights.put({...prior,status:'LOCALLY_ADMITTED_PENDING_RECONCILIATION',consumedEventId:body.eventId});admissions.add({version:2,eventId:body.eventId,recoveryPassId:passId,authorizationId:binding.authorizationId,handoffId:binding.handoffId,departureId:DEPARTURE,gateId,deviceId:deviceIdentity.deviceId,ownershipId:binding.ownershipId,occurredAt:new Date(body.occurredAt).toISOString(),synced:false});}
        history.add({eventId:body.eventId,gateId,departureId:DEPARTURE,record,synced:false});settings.put({...current,historySequence:body.sequence,historyDigest:digest,checkpointPending:true,checkpointDraft:null},metaKey());
      };
    };
    tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(Error(failure));
  });
  workspace=await setting(metaKey());await refresh();return request(store('recoveryRights').get(passId));
}

async function loadRecoveryHandoffs() {
  if (isRecoveryGate !== true || !deviceIdentity?.deviceId || deviceIdentity.status !== 'ACTIVE') throw Error('ACTIVE_ORIGINAL_RECOVERY_DEVICE_REQUIRED');
  const response = await apiFetch(`/api/passenger-recovery/handoffs/device/${deviceIdentity.deviceId}`), body = await response.json();
  if (!response.ok) throw Error(body.errorCode || `HTTP ${response.status}`);
  const list = $('recoveryHandoffList'); list.replaceChildren(); let activated = 0;
  for (const item of body.grants || []) {
    const result = document.createElement('div'), p = item.grant?.payload; result.className = 'recovery-handoff-row';
    const label = document.createElement('span'); label.textContent = `${p?.passengerId || 'Unknown member'} · ${item.status}`;
    const button = document.createElement('button'); button.type = 'button'; button.className = 'button-secondary'; button.textContent = 'Verify and activate';
    if(p?.version===3&&p.mode==='ONLINE_ONLY'){
      button.textContent='Prepare online-only right';button.onclick=async()=>{try{if(p.deviceId!==deviceIdentity.deviceId||p.enrollmentEpoch!==deviceIdentity.enrollmentRevision||p.gateId!==gateId||p.recoveryDepartureId!==DEPARTURE||item.pass?.payload?.recoveryPassId!==p.recoveryPassId)throw Error('ONLINE_RIGHT_SCOPE_INVALID');await putSetting(`onlineRight:${deviceIdentity.deviceId}:${p.recoveryPassId}`,item);$('recoveryHandoffState').textContent='Online-only right prepared. Every admission requires a fresh server decision; offline boarding is unavailable.';}catch(error){$('recoveryHandoffState').textContent=`Online right unavailable: ${error.message}`;}};result.append(label,button);list.append(result);continue;
    }
    if (p?.version === 2) {
      button.textContent = 'Verify and retain context';
      button.onclick = async () => {
        button.disabled = true;
        try {
          const keyInfo = await loadKey();
          if (!deviceIdentity.storeId || !deviceIdentity.configurationIdentity || !keyInfo?.recoveryKeyId || !keyInfo?.spki) throw Error('V2_ENROLLMENT_CONTEXT_UNAVAILABLE');
          const packet=await deliverV2GateContext({handoffId:p.handoffId,trust:{device:deviceIdentity,storeId:deviceIdentity.storeId,issuerKeyId:keyInfo.recoveryKeyId,spki:keyInfo.spki},privateKey:deviceIdentity.privateKey,apiFetch});
          await commitV2Recovery('ACTIVATION',packet);
          button.textContent = 'Activated';
          $('recoveryHandoffState').textContent = 'V2 right activated locally. Synchronization is pending.';
        } catch(error) { button.disabled=false; $('recoveryHandoffState').textContent=error.message.includes('V2_TRUSTED_TIME_UNAVAILABLE')?'Context retained. V2 activation and admission blocked: trusted offline time is unavailable.':`Context delivery rejected: ${error.message}`; }
      };
      result.append(label,button);list.append(result);continue;
    }
    button.onclick = async () => { button.disabled = true; try { await activateRecoveryGrant(item.grant, item.pass); activated++; $('recoveryHandoffState').textContent = 'Signed recovery right activated locally. It remains separate from ordinary gate allocation.'; button.textContent = 'Activated'; await refresh(); } catch (error) { button.disabled = false; $('recoveryHandoffState').textContent = `Activation rejected: ${error.message}`; } };
    if (await request(store('recoveryRights').get(p.recoveryPassId))) { button.textContent = 'Already activated'; button.disabled = true; activated++; }
    result.append(label, button); list.append(result);
  }
  $('recoveryHandoffState').textContent = `${body.grants?.length || 0} signed grant(s) fetched; ${activated} matching local right(s) already activated.`;
}
async function admitOnlineRecovery(envelope,item){
  if(offline())throw Error('ONLINE_RECOVERY_SERVER_UNAVAILABLE');
  const onlinePost=async(path,body)=>{try{const response=await apiFetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),result=await response.json();return {response,result};}catch{throw Error('ONLINE_RECOVERY_SERVER_UNAVAILABLE');}};
  const passId=envelope.payload.recoveryPassId,key=`onlinePending:${deviceIdentity.deviceId}:${passId}`;
  const existing=(await request(store('recoveryAdmissions').getAll())).find(row=>row.version===3&&row.recoveryPassId===passId);if(existing)throw Error('ONLINE_RECOVERY_ALREADY_ADMITTED');
  let pending=await setting(key);
  if(!pending){
    const expectedScope={deviceId:deviceIdentity.deviceId,devicePublicKey:deviceIdentity.publicKey,enrollmentEpoch:deviceIdentity.enrollmentRevision,gateId,departureId:DEPARTURE,storeId:deviceIdentity.storeId,configurationIdentity:deviceIdentity.configurationIdentity};
    if(!expectedScope.storeId||!expectedScope.configurationIdentity)throw Error('ONLINE_GATE_SCOPE_UNAVAILABLE');
    const {response:scopeResponse,result:scopeResult}=await onlinePost('/api/v3/online/gate-scope',expectedScope);if(!scopeResponse.ok||!scopeResult.accepted||scopeResult.authority!=='CENTRAL_READ_ONLY_NOT_ADMISSION_AUTHORIZATION')throw Error(scopeResult.errorCode||'ONLINE_GATE_SCOPE_UNAVAILABLE');
    if(configuredGate&&scopeResult.scope?.currentConfigurationIdentity?.revision!==gateConfig.revision)throw Error('ONLINE_GATE_CONFIGURATION_CHANGED_RELOAD');
    for(const [field,value] of Object.entries(expectedScope))if(canonical(scopeResult.scope?.[field])!==canonical(value))throw Error('ONLINE_GATE_SCOPE_MISMATCH');
    await new Promise((resolve,reject)=>{const tx=db.transaction('settings','readwrite'),settings=tx.objectStore('settings');settings.get(metaKey()).onsuccess=({target})=>{try{const bound=bindOnlineScopeToWorkspace(target.result,deviceIdentity,scopeResult.scope,workspace.workspaceId);settings.put(bound,metaKey());}catch{tx.abort();}};tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('ONLINE_GATE_SCOPE_STORAGE_FAILED'));});workspace=await setting(metaKey());
    const {response:challengeResponse,result:body}=await onlinePost('/api/v3/online/challenge',{deviceId:deviceIdentity.deviceId,handoffId:item.grant.payload.handoffId});if(!challengeResponse.ok||!body.accepted)throw Error(body.errorCode||'ONLINE_RECOVERY_SERVER_UNAVAILABLE');
    const challenge=body.challenge;if(challenge.deviceId!==deviceIdentity.deviceId||challenge.handoffId!==item.grant.payload.handoffId||challenge.enrollmentEpoch!==deviceIdentity.enrollmentRevision||challenge.devicePublicKey!==deviceIdentity.publicKey||challenge.gateId!==gateId||challenge.departureId!==DEPARTURE)throw Error('ONLINE_CHALLENGE_SCOPE_INVALID');
    const operationId=crypto.randomUUID(),message=`YATRASEAL:ONLINE_RECOVERY_ADMISSION:V1\n${canonical({challenge,operationId,pass:envelope})}`,signature=new Uint8Array(await crypto.subtle.sign('Ed25519',deviceIdentity.privateKey,new TextEncoder().encode(message))),candidate={operationId,challengeId:challenge.challengeId,pass:envelope,signature:btoa(String.fromCharCode(...signature))};
    pending=await new Promise((resolve,reject)=>{const tx=db.transaction('settings','readwrite'),settings=tx.objectStore('settings'),q=settings.get(key);let chosen;q.onsuccess=()=>{chosen=q.result||candidate;if(!q.result)settings.put(candidate,key);};tx.oncomplete=()=>resolve(chosen);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('ONLINE_PENDING_STORAGE_FAILED'));});
  }
  if(canonical(pending.pass)!==canonical(envelope))throw Error('ONLINE_PENDING_REQUEST_CONFLICT');
  const {response,result}=await onlinePost('/api/v3/online/admissions',pending);if(!response.ok||!result.accepted)throw Error(result.errorCode||'ONLINE_RECOVERY_SERVER_UNAVAILABLE');
  const receipt=result.receipt,p=receipt?.payload,keyInfo=await loadKey(),grant=item.grant.payload;
  if(p?.domain!=='YATRASEAL:ONLINE_RECOVERY_RECEIPT:V1'||p.version!==1||p.operationId!==pending.operationId||p.handoffId!==grant.handoffId||p.recoveryPassId!==passId||p.originalPassId!==grant.originalPassId||p.passengerId!==grant.passengerId||p.capacityCommitmentId!==grant.capacityCommitmentId||p.deviceId!==deviceIdentity.deviceId||p.gateId!==gateId||p.enrollmentEpoch!==deviceIdentity.enrollmentRevision||p.ownershipId!==grant.ownershipId||p.authorizationId!==grant.authorizationId||!Number.isSafeInteger(p.serverTime)||canonical(p.configurationIdentity)!==canonical(grant.configurationIdentity)||p.issuerKeyId!==keyInfo?.recoveryKeyId)throw Error('ONLINE_RECEIPT_SCOPE_INVALID');
  const issuerKey=await crypto.subtle.importKey('spki',bytes(keyInfo.spki),'Ed25519',false,['verify']);if(!await crypto.subtle.verify('Ed25519',issuerKey,bytes(receipt.signature),new TextEncoder().encode(`YATRASEAL:ONLINE_RECOVERY_RECEIPT:V1\n${canonical(p)}`)))throw Error('ONLINE_RECEIPT_SIGNATURE_INVALID');
  await new Promise((resolve,reject)=>{const tx=db.transaction(['settings','recoveryAdmissions'],'readwrite');tx.objectStore('settings').delete(key);tx.objectStore('recoveryAdmissions').put({version:3,eventId:p.admissionId,recoveryPassId:passId,authorizationId:p.authorizationId,deviceId:p.deviceId,gateId:p.gateId,departureId:DEPARTURE,receipt,synced:true});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('ONLINE_RECEIPT_STORAGE_FAILED'));});
  status(result.retry?'RECOVERY_ONLINE_ALREADY_RECORDED · receipt recovered; check the prior physical admission before boarding':'RECOVERY_ADMITTED_ONLINE · centrally recorded; server clock assumed');await refresh();
}
async function admitRecoveryPass(envelope) {
  if (!isRecoveryGate || (!configuredGate && DEPARTURE !== 'DEMO-RECOVERY-001')) return status('Recovery entitlement is not valid at this boarding workspace.');
  if (configuredGate && !configuredScopeReady) return status('ONLINE_GATE_SCOPE_UNAVAILABLE');
  if (!workspace || workspace.closed || !deviceIdentity?.privateKey || deviceIdentity.status !== 'ACTIVE' || workspace.deviceId !== deviceIdentity.deviceId || workspace.gateId !== gateId || workspace.departureId !== DEPARTURE) return status('Recovery boarding blocked: initialize an open enrolled recovery gate first.');
  if(envelope?.payload?.version===2){
    try {
      const onlineRight=await setting(`onlineRight:${deviceIdentity.deviceId}:${envelope.payload.recoveryPassId}`);if(onlineRight){if(canonical(onlineRight.pass)!==canonical(envelope))throw Error('ONLINE_PASS_MISMATCH');await admitOnlineRecovery(envelope,onlineRight);return;}
      if(!trustedV2TimeAvailable())throw Error('V2_TRUSTED_TIME_UNAVAILABLE: admission is disabled');
      const right=await request(store('recoveryRights').get(envelope.payload.recoveryPassId));
      if(!right?.packet || canonical(right.packet.pass)!==canonical(envelope))throw Error('V2_PASS_BINDING_INVALID');
      await commitV2Recovery('ADMISSION',right.packet);
      $('result').textContent='RECOVERY_ADMITTED_LOCALLY · synchronization pending';$('result').dataset.tone='success';
    }catch(error){const pending=await setting(`onlinePending:${deviceIdentity.deviceId}:${envelope.payload.recoveryPassId}`).catch(()=>null);status(pending&&error.message==='ONLINE_RECOVERY_SERVER_UNAVAILABLE'?`Recovery outcome unknown: ${error.message}. Do not board again; reconnect and scan the same pass on this enrolled browser profile, or ask an operator to check assurance by authorization ID.`:`Recovery boarding rejected: ${error.message}`);}return;
  }
  const keyInfo = await loadKey(), verified = await verifyRecoveryPassWeb(envelope, keyInfo, Date.now());
  if (!verified.authentic || !verified.currentlyValid) return status(`Recovery pass rejected: ${verified.errorCode || 'invalid or expired'}.`);
  if (!localHistoryConsistent(workspace, await request(store('history').getAll()))) return status('Recovery boarding blocked: signed local history is inconsistent.');
  const p = envelope.payload, right = await request(store('recoveryRights').get(p.recoveryPassId));
  if (right?.consumedEventId || right?.status === 'LOCALLY_ADMITTED_PENDING_RECONCILIATION') return status('Recovery boarding rejected: RECOVERY_RIGHT_ALREADY_CONSUMED');
  const deviceScope = { gateId, departureId: DEPARTURE, deviceId: deviceIdentity.deviceId, enrollmentRevision: deviceIdentity.enrollmentRevision };
  if (!recoveryRightMatchesPass(right, envelope, deviceScope)) return status('Recovery boarding rejected: no matching activated entitlement-specific right exists on this device.');
  const grantCheck = await verifyRecoveryHandoffGrantWeb(right.grant, keyInfo); if (!grantCheck.authentic) return status('Recovery boarding rejected: activated grant signature is invalid.');
  const expected = await setting(metaKey()), eventId = crypto.randomUUID(), at = new Date().toISOString();
  const event = { eventId, kind: 'RECOVERY_VERIFIED', departureId: DEPARTURE, gateId, deviceId: deviceIdentity.deviceId, enrollmentRevision: deviceIdentity.enrollmentRevision, recoveryPassId: p.recoveryPassId, passId: p.recoveryPassId, authorizationId: p.authorizationId, handoffId: right.handoffId, capacityCommitmentId: p.capacityCommitmentId, ownershipId: right.ownershipId, envelope, occurredAt: at, synced: false };
  const signed = await signHistoryEvent(deviceIdentity, deviceIdentity.privateKey, (expected.historySequence ?? 0) + 1, expected.historyDigest ?? null, 'RECOVERY_VERIFIED', event, expected.allocationRevision ?? 0);
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['recoveryRights', 'recoveryAdmissions', 'history', 'settings'], 'readwrite'), rights = tx.objectStore('recoveryRights'), admissions = tx.objectStore('recoveryAdmissions'), history = tx.objectStore('history'), settings = tx.objectStore('settings'); let failure = null;
    settings.get(metaKey()).onsuccess = ({ target }) => { const current = target.result;
      if (!current || current.workspaceId !== expected.workspaceId || current.closed || current.deviceId !== deviceIdentity.deviceId || current.historySequence !== expected.historySequence || current.historyDigest !== expected.historyDigest) { failure = current?.closed ? 'GATE_CLOSED' : 'RECOVERY_HISTORY_CHANGED'; tx.abort(); return; }
      rights.get(p.recoveryPassId).onsuccess = ({ target: get }) => { const present = get.result;
        if (!present || present.consumedEventId || !recoveryRightMatchesPass(present, envelope, deviceScope) || canonical(present.grant) !== canonical(right.grant) || canonical(present.pass) !== canonical(right.pass)) { failure = present?.consumedEventId ? 'RECOVERY_RIGHT_ALREADY_CONSUMED_OR_CHANGED' : 'RECOVERY_RIGHT_RECORD_INCONSISTENT'; tx.abort(); return; }
        admissions.getAll().onsuccess = ({ target: all }) => { if (all.result.some(row => row.recoveryPassId === p.recoveryPassId)) { failure = 'RECOVERY_PASS_ALREADY_ADMITTED'; tx.abort(); return; }
          rights.put({ ...present, status: 'LOCALLY_ADMITTED_PENDING_RECONCILIATION', consumedEventId: eventId, consumedAt: at }); admissions.add({ eventId, recoveryPassId: p.recoveryPassId, authorizationId: p.authorizationId, handoffId: right.handoffId, capacityCommitmentId: p.capacityCommitmentId, departureId: DEPARTURE, gateId, deviceId: deviceIdentity.deviceId, ownershipId: right.ownershipId, envelope, occurredAt: at, synced: false });
          history.add({ eventId, gateId, departureId: DEPARTURE, record: signed, synced: false }); settings.put({ ...current, historySequence: signed.body.sequence, historyDigest: signed.digest, checkpointPending: true, checkpointDraft: null }, metaKey());
        };
      };
    };
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(Error(failure || tx.error?.message || 'RECOVERY_ADMISSION_PERSISTENCE_FAILED'));
  });
  workspace = await setting(metaKey()); await refresh(); $('result').textContent = `RECOVERY_ADMITTED_LOCALLY · ${p.recoveryPassId}. Central reconciliation is pending; physical admission is not yet a unique central claim.`; $('result').dataset.tone = 'success';
}
async function syncSigned() {
  if (!workspace || syncing || offline()) return;
  syncing = true; syncStatus = 'Signed history sync in progress'; await refresh();
  try {
    const uploadPendingHistory = async () => {
      for (let batchIndex = 0; batchIndex < 30; batchIndex++) {
        const pending = (await request(store('history').getAll())).filter(h => h.gateId === gateId && h.departureId === DEPARTURE && !h.synced).sort((a, b) => a.record.body.sequence - b.record.body.sequence).slice(0, 20);
        if (!pending.length) return;
        const response = await apiFetch('/api/sync/signed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ records: pending.map(h => h.record) }) });
        const data = await response.json(); if (!response.ok) throw Error(data.error || `HTTP ${response.status}`);
        const successes = (data.results || []).filter(r => ['SYNCED_OK', 'DUPLICATE_AFTER_SYNC'].includes(r.status));
        if (successes.length !== pending.length) throw Error((data.results || []).find(r => !['SYNCED_OK', 'DUPLICATE_AFTER_SYNC'].includes(r.status))?.verification || 'History event rejected');
        await new Promise((resolve, reject) => { const tx = db.transaction(['history', 'events', 'settings', 'recoveryAdmissions'], 'readwrite'), hs = tx.objectStore('history'), es = tx.objectStore('events'), rs = tx.objectStore('recoveryAdmissions'), settings = tx.objectStore('settings');
          for (const row of pending) { if (row.record.body.type === 'RECOVERY_VERIFIED' || row.record.body.type === 'ADMISSION' && row.record.body.domain === V2_HISTORY_DOMAIN) rs.get(row.eventId).onsuccess = ({ target }) => { if (target.result) rs.put({ ...target.result, synced: true, syncResult: successes.find(r => r.eventId === row.eventId)?.status }); }; hs.get(row.eventId).onsuccess = ({ target }) => { if (target.result?.record.digest === row.record.digest) hs.put({ ...target.result, synced: true }); else tx.abort(); }; es.get(row.eventId).onsuccess = ({ target }) => { if (target.result) es.put({ ...target.result, synced: true, syncResult: successes.find(r => r.eventId === row.eventId)?.status }); }; }
          settings.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (!current || current.workspaceId !== workspace.workspaceId) { tx.abort(); return; } settings.put({ ...current, revision: current.revision + (pending.some(row => ['VERIFIED', 'MANUAL', 'OBSERVATION'].includes(row.record.body.type)) ? 1 : 0), checkpointPending: true, lastSync: new Date().toISOString() }, metaKey()); };
          tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || Error('Signed acknowledgement storage failed')); });
      }
      throw Error('History queue exceeds bounded sync limit');
    };
    await uploadPendingHistory();
    workspace = await setting(metaKey());
    if (workspace.checkpointPending && !workspace.checkpointDraft?.signed) {
      const expected = workspace, checkpoint = makeCheckpoint(expected, await events()), eventId = crypto.randomUUID();
      const signed = await signHistoryEvent(deviceIdentity, deviceIdentity.privateKey, (expected.historySequence ?? 0) + 1, expected.historyDigest ?? null, 'CHECKPOINT', { eventId, checkpoint }, expected.allocationRevision ?? 0);
      await new Promise((resolve, reject) => { const tx = db.transaction(['history', 'settings'], 'readwrite'), history = tx.objectStore('history'), settings = tx.objectStore('settings'); settings.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (!current || current.workspaceId !== expected.workspaceId || current.revision !== expected.revision || (current.historySequence ?? 0) !== (expected.historySequence ?? 0) || (current.historyDigest ?? null) !== (expected.historyDigest ?? null)) { tx.abort(); return; } history.add({ eventId, gateId, departureId: DEPARTURE, record: signed, synced: false }); settings.put({ ...current, historySequence: signed.body.sequence, historyDigest: signed.digest, checkpointDraft: { signed: true, checkpoint, eventId, sequence: signed.body.sequence, digest: signed.digest } }, metaKey()); }; tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || Error('Checkpoint history changed')); });
    }
    await uploadPendingHistory();
    workspace = await setting(metaKey());
    const draft = workspace.checkpointDraft;
    if (draft?.signed && workspace.checkpointPending) {
      const submitted = { ...draft.checkpoint, deviceId: deviceIdentity.deviceId, enrollmentRevision: deviceIdentity.enrollmentRevision, historyEventId: draft.eventId, historySequence: draft.sequence, historyDigest: draft.digest };
      const response = await apiFetch('/api/checkpoint', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(submitted) });
      const body = await response.json(); if (!response.ok || body.status !== 'CHECKPOINT_STORED') throw Error(body.error || body.status || 'Signed checkpoint failed');
      await new Promise((resolve, reject) => { const tx = db.transaction('settings', 'readwrite'), settings = tx.objectStore('settings'); settings.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (current?.workspaceId === workspace.workspaceId && current.revision === draft.checkpoint.revision && current.checkpointDraft?.eventId === draft.eventId) settings.put({ ...current, checkpointPending: false, checkpointDraft: null, lastSync: new Date().toISOString() }, metaKey()); }; tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });
    }
    workspace = await setting(metaKey()); syncStatus = workspace.checkpointPending ? 'Signed history synced; checkpoint still pending' : 'Signed history and checkpoint anchored';
  } catch (error) { syncStatus = `Signed sync failed: ${error.message}; local records retained`; }
  finally { syncing = false; await refresh(); }
}
async function sync() {
  if (workspace?.deviceId) { if (deviceIdentity?.status !== 'ACTIVE' || !deviceIdentity.privateKey) return status('DEVICE_KEY_UNAVAILABLE: signed sync blocked'); return syncSigned(); }
  if (!gateId || !workspace || syncing || offline()) { if (offline()) { status('Sync unavailable while disconnected; pending events kept'); $('result').dataset.tone = 'warning'; } return; }
  syncing = true; syncStatus = 'In progress'; await refresh();
  let eventsUploaded = false;
  try {
    const currentId = workspace.workspaceId;
    const data = await syncPending(async () => scoped(await events()), async e => { if (workspace.workspaceId !== currentId) return; await new Promise((resolve, reject) => { const tx = db.transaction(['events', 'settings'], 'readwrite'), os = tx.objectStore('events'), settings = tx.objectStore('settings'); settings.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (!current || current.workspaceId !== currentId) { tx.abort(); return; } os.put(e); settings.put({ ...current, revision: current.revision + 1, checkpointPending: true, checkpointDraft: null }, metaKey()); }; tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || Error('Workspace changed')); }); }, async pending => { const r = await apiFetch('/api/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ events: pending }) }); const body = await r.json(); if (!r.ok) throw Error(body.error || body.results?.[0]?.error || 'Sync failed'); return body; });
    eventsUploaded = true;
    workspace = await setting(metaKey());
    if (!workspace.checkpointPending) { syncStatus = 'Reconciled'; status('No pending events or checkpoint'); return; }
    const checkpoint = workspace.checkpointDraft?.revision === workspace.revision ? workspace.checkpointDraft : makeCheckpoint(workspace, await events());
    if (!workspace.checkpointDraft || workspace.checkpointDraft.revision !== workspace.revision) await new Promise((resolve, reject) => { const tx = db.transaction('settings', 'readwrite'), os = tx.objectStore('settings'); os.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (current?.revision !== checkpoint.revision || current.workspaceId !== currentId) { tx.abort(); return; } os.put({ ...current, checkpointDraft: checkpoint }, metaKey()); }; tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || Error('Workspace changed')); });
    const checkpointResponse = await apiFetch('/api/checkpoint', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(checkpoint) });
    if (!checkpointResponse.ok) throw Error((await checkpointResponse.json()).error || 'Checkpoint upload failed');
    await new Promise((resolve, reject) => { const tx = db.transaction('settings', 'readwrite'), os = tx.objectStore('settings'); os.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (current?.revision === checkpoint.revision && current.closed === checkpoint.closed) os.put({ ...current, lastSync: new Date().toISOString(), checkpointPending: false }, metaKey()); }; tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });
    workspace = await setting(metaKey());
    syncStatus = data.results.some(r => r.status === 'DUPLICATE_AFTER_SYNC') ? 'Review required' : 'Reconciled';
    status(data.results.length ? `${data.results.length} event result(s); ${data.results.filter(r => r.status === 'DUPLICATE_AFTER_SYNC').length} gate or epoch conflict(s)` : 'No pending events');
  } catch (error) { syncStatus = eventsUploaded ? `Checkpoint failed: ${error.message}; local records retained` : `Event sync failed: ${error.message}; pending events retained`; status(syncStatus); $('result').dataset.tone = 'danger'; }
  finally { syncing = false; await refresh(); }
}
async function closeSignedGate() {
  if (!deviceIdentity?.privateKey || deviceIdentity.status !== 'ACTIVE') throw Error('DEVICE_KEY_UNAVAILABLE');
  const expected = await setting(metaKey()); if (!expected || expected.closed) return;
  if (!localAdmissionHistoryConsistent(expected, await request(store('history').getAll()), await events())) throw Error('HISTORY_INCONSISTENT');
  const eventId = crypto.randomUUID(), record = await signHistoryEvent(deviceIdentity, deviceIdentity.privateKey, (expected.historySequence ?? 0) + 1, expected.historyDigest ?? null, 'GATE_CLOSURE', { eventId, closed: true, workspaceRevision: expected.revision + 1 }, expected.allocationRevision ?? 0);
  await new Promise((resolve, reject) => { const tx = db.transaction(['settings', 'history'], 'readwrite'), settings = tx.objectStore('settings'), history = tx.objectStore('history'); settings.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (!current || current.workspaceId !== expected.workspaceId || current.revision !== expected.revision || (current.historySequence ?? 0) !== (expected.historySequence ?? 0) || (current.historyDigest ?? null) !== (expected.historyDigest ?? null) || current.closed) { tx.abort(); return; } history.add({ eventId, gateId, departureId: DEPARTURE, record, synced: false }); settings.put({ ...current, revision: current.revision + 1, closed: true, historySequence: record.body.sequence, historyDigest: record.digest, checkpointPending: true, checkpointDraft: null }, metaKey()); }; tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || Error('Concurrent gate activity; retry closure')); });
  workspace = await setting(metaKey()); await refresh(); if (!offline()) await syncSigned();
}
function renderPass(envelope) {
  $('pass').value = JSON.stringify(envelope, null, 2);
  $('passMeta').textContent = `${envelope.payload.passId} · ${envelope.payload.departureId} · gates ${envelope.payload.allowedGates.join(', ')} · expires ${new Date(envelope.payload.expiresAt).toLocaleString()} · allocation v${envelope.payload.allocationVersion ?? 1}`;
  $('passId').textContent = envelope.payload.passId;
  $('passDeparture').textContent = envelope.payload.departureId;
  $('passGates').textContent = envelope.payload.allowedGates.map(g => `Gate ${g}`).join(' + ');
  $('passExpiry').textContent = new Date(envelope.payload.expiresAt).toLocaleString();
  $('passVersion').textContent = `v${envelope.payload.allocationVersion ?? 1}`;
  $('issuerStatus').textContent = `Signed synthetic pass ${envelope.payload.passId} is ready to scan or print.`; $('issuerStatus').dataset.tone = 'success';
  $('qr').innerHTML = qrSvg(envelope); $('download').disabled = false; $('print').disabled = false;
}
async function decodeImage(source) {
  const bitmap = await createImageBitmap(source); const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height; const ctx = canvas.getContext('2d', { willReadFrequently: true }); ctx.drawImage(bitmap, 0, 0); bitmap.close(); const data = ctx.getImageData(0, 0, canvas.width, canvas.height); const found = window.jsQR?.(data.data, data.width, data.height); if (!found) throw Error('No readable QR found'); return found.data;
}
function stopCamera() { if (frame) cancelAnimationFrame(frame); frame = null; stream?.getTracks().forEach(t => t.stop()); stream = null; $('camera').hidden = true; }
async function cameraLoop() { if (!stream) return; try { const canvas = document.createElement('canvas'), video = $('camera'); if (video.videoWidth) { canvas.width = video.videoWidth; canvas.height = video.videoHeight; const ctx = canvas.getContext('2d', { willReadFrequently: true }); ctx.drawImage(video, 0, 0); const image = ctx.getImageData(0, 0, canvas.width, canvas.height); const found = window.jsQR?.(image.data, image.width, image.height); if (found) { stopCamera(); $('gatePass').value = found.data; await admitText(found.data); return; } } } catch {} frame = requestAnimationFrame(cameraLoop); }

if (view === 'issuer') {
  const selectedDeparture = () => departure(undefined, $('issueDeparture').value);
  const showIssuerDeparture = () => { const d = selectedDeparture(); $('issuerDeparture').textContent = `${d.id} · ${d.capacity} configured seats · allocation v${d.allocationVersion}`; };
  $('issueDeparture').onchange = showIssuerDeparture; showIssuerDeparture();
  $('issue').onclick = async () => { $('issuerStatus').textContent = 'Signing synthetic pass…'; $('issuerStatus').dataset.tone = 'neutral'; try { const d = selectedDeparture(), gates = d.gateGroups[$('gateGroup').value]; const validityMinutes = Number($('validityMinutes').value); const r = await apiFetch('/api/issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ departureId: d.id, allowedGates: gates, validityMinutes, ...($('recoveryPassengerId')?.value.trim() ? { recoveryPassengerId: $('recoveryPassengerId').value.trim().toUpperCase() } : {}) }) }); if (!r.ok) throw Error(`Issuer returned HTTP ${r.status}`); const envelope = await r.json(); renderPass(envelope); try { await putSetting('passDraft', $('pass').value); } catch { $('issuerStatus').textContent = 'Pass issued, but this browser could not save the draft. Download or print it now.'; $('issuerStatus').dataset.tone = 'warning'; } } catch (error) { $('issuerStatus').textContent = `Pass could not be issued: ${error.message}`; $('issuerStatus').dataset.tone = 'danger'; } };
  $('download').onclick = () => { const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); const qr = $('qr').innerHTML; const image = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="560" viewBox="0 0 900 560"><rect width="900" height="560" fill="white"/><rect x="20" y="20" width="860" height="520" rx="10" fill="none" stroke="#14283b" stroke-width="4"/><text x="55" y="75" fill="#14283b" font-family="sans-serif" font-size="32" font-weight="700">YATRASEAL</text><text x="55" y="112" fill="#81520b" font-family="sans-serif" font-size="18" font-weight="700">SYNTHETIC DEMO PASS</text><text x="55" y="175" fill="#14283b" font-family="monospace" font-size="22" font-weight="700">${esc($('passId').textContent)}</text><text x="55" y="235" fill="#536675" font-family="sans-serif" font-size="15">DEPARTURE</text><text x="55" y="266" fill="#14283b" font-family="sans-serif" font-size="21">${esc($('passDeparture').textContent)}</text><text x="55" y="320" fill="#536675" font-family="sans-serif" font-size="15">AUTHORIZED GATES</text><text x="55" y="350" fill="#14283b" font-family="sans-serif" font-size="21">${esc($('passGates').textContent)}</text><text x="55" y="403" fill="#536675" font-family="sans-serif" font-size="15">VALID UNTIL</text><text x="55" y="433" fill="#14283b" font-family="sans-serif" font-size="18">${esc($('passExpiry').textContent)}</text><text x="55" y="500" fill="#536675" font-family="sans-serif" font-size="14">Prototype · No real booking or identity integration</text><svg x="535" y="110" width="310" height="310">${qr}</svg></svg>`; const url = URL.createObjectURL(new Blob([image], { type: 'image/svg+xml' })); const a = document.createElement('a'); a.href = url; a.download = 'yatraseal-synthetic-pass.svg'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); };
  $('print').onclick = () => window.print();
  $('seed').onclick = async () => {
    try {
      const issue = async () => { const r = await apiFetch('/api/issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ allowedGates: ['A', 'B'] }) }); if (!r.ok) throw Error('Issuer unavailable'); return r.json(); };
      const [one, two] = await Promise.all([issue(), issue()]);
      const keyResponse = await apiFetch('/api/public-key'); if (!keyResponse.ok) throw Error('Verification key unavailable');
      const keyInfo = await keyResponse.json(), key = await crypto.subtle.importKey('spki', bytes(keyInfo.spki), 'Ed25519', false, ['verify']);
      for (const envelope of [one, two]) if (validPayload(envelope.payload, 'A') || !await crypto.subtle.verify('Ed25519', key, bytes(envelope.signature), new TextEncoder().encode(canonical(envelope.payload)))) throw Error('Fixture signature invalid');
      const make = (gateId, kind, envelope = null) => ({ eventId: crypto.randomUUID(), departureId: DEPARTURE, allocationVersion: departure(gateConfig, DEPARTURE).allocationVersion, gateId, kind, passId: envelope?.payload?.passId ?? null, occurredAt: new Date().toISOString(), envelope, synced: false, demo: true });
      const fixtures = [make('A', 'VERIFIED', one), make('B', 'VERIFIED', one), make('B', 'VERIFIED', two), make('A', 'MANUAL')];
      const outcome = await new Promise((resolve, reject) => { const tx = db.transaction(['events', 'settings'], 'readwrite'), os = tx.objectStore('events'), settings = tx.objectStore('settings'); let blocked = null; settings.get(workspaceKey('A')).onsuccess = ({ target: aMeta }) => { settings.get(workspaceKey('B')).onsuccess = ({ target: bMeta }) => { if (aMeta.result?.closed || bMeta.result?.closed) { blocked = 'GATE_CLOSED'; tx.abort(); return; } os.getAll().onsuccess = ({ target }) => { const rows = [...target.result]; for (const e of fixtures) { blocked = admissionDecision(rows, e, undefined, (e.gateId === 'A' ? aMeta.result : bMeta.result) ? effectiveCapacity(e.gateId === 'A' ? aMeta.result : bMeta.result) : null); if (blocked) { tx.abort(); return; } rows.push(e); os.add(e); const key = workspaceKey(e.gateId); const current = e.gateId === 'A' ? aMeta.result : bMeta.result; if (current) { current.revision = (current.revision ?? 0) + 1; current.checkpointPending = true; current.checkpointDraft = null; settings.put(current, key); } } }; }; }; tx.oncomplete = () => resolve(null); tx.onabort = () => resolve(blocked || 'Storage transaction failed'); tx.onerror = () => reject(tx.error); });
      $('passMeta').textContent = outcome ? `Fixture blocked: ${outcome}` : 'Signed synthetic fixture queued for both gates. Initialize gate workspaces and sync each gate to reconcile.';
    } catch { $('passMeta').textContent = 'Fixture unavailable; existing gate records were kept.'; }
  };
  $('reset').onclick = async () => { try { await new Promise((resolve, reject) => { const tx = db.transaction('events', 'readwrite'), os = tx.objectStore('events'); os.getAll().onsuccess = ({ target }) => target.result.filter(e => e.demo === true && !e.synced).forEach(e => os.delete(e.eventId)); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); }); $('passMeta').textContent = 'Unsynced synthetic fixtures removed. Synchronized events and normal admissions remain.'; } catch { $('passMeta').textContent = 'Fixture reset failed; no event was intentionally removed.'; } };
  try { const draft = await setting('passDraft'); if (draft) { const saved = JSON.parse(draft); renderPass(saved); if (saved.payload.expiresAt <= Date.now()) { $('issuerStatus').textContent = 'Previously generated pass has expired. Issue a new pass before boarding.'; $('issuerStatus').dataset.tone = 'warning'; } } } catch {}
}
async function transactWorkspace(transform) {
  if (!db || !storageWritable || !workspace || offline()) throw Error('Gate must be initialized and connected');
  const result = await new Promise((resolve, reject) => {
    const tx = db.transaction(['events', 'settings'], 'readwrite');
    const settings = tx.objectStore('settings'), eventStore = tx.objectStore('events'); let result, failure;
    settings.get(metaKey()).onsuccess = ({ target }) => {
      const current = target.result;
      if (!validateWorkspace(current, gateId, gateConfig) || current.workspaceId !== workspace.workspaceId) { failure = Error('Workspace changed or inconsistent'); tx.abort(); return; }
      eventStore.getAll().onsuccess = ({ target: all }) => {
        if (!storedEventsUsable(all.result, gateConfig)) { failure = Error('Local event store inconsistent'); tx.abort(); return; }
        try { result = transform(current, all.result); if (!result.retry) settings.put(result.workspace, metaKey()); }
        catch (error) { failure = error; tx.abort(); }
      };
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(failure || tx.error);
    tx.onabort = () => reject(failure || tx.error || Error('Storage transaction aborted'));
  });
  workspace = await setting(metaKey()); await refresh(); return result;
}
async function transactSignedTransfer(row, kind) {
  if (!workspace?.deviceId || deviceIdentity?.status !== 'ACTIVE' || !deviceIdentity.privateKey || offline()) throw Error('Enrolled gate must be connected with its device key');
  if (kind === 'GRANT_ACTIVATION' && !await verifyGrant(row.grant, cachedKey)) throw Error('Signed grant verification failed');
  const transferId = row.transferId, prior = workspace.capacityTransfers?.[transferId];
  if (prior) { if (!prior.historyEventId) throw Error('SIGNED_TRANSFER_HISTORY_MISSING'); return { receipt: prior.receipt, acknowledgement: prior.acknowledgement, historyEventId: prior.historyEventId, retry: true }; }
  const expected = await setting(metaKey()), rows = await events();
  if (!localAdmissionHistoryConsistent(expected, await request(store('history').getAll()), rows)) throw Error('HISTORY_INCONSISTENT');
  const produce = (current, events) => kind === 'CAPACITY_SURRENDER' ? localSurrender(current, events, row) : localActivate(current, events, row.grant, true);
  const preview = produce(expected, rows), eventId = crypto.randomUUID();
  const payload = { eventId, transferId, ...(kind === 'CAPACITY_SURRENDER' ? { receipt: preview.receipt } : { acknowledgement: preview.acknowledgement }) };
  const signed = await signHistoryEvent(deviceIdentity, deviceIdentity.privateKey, (expected.historySequence ?? 0) + 1, expected.historyDigest ?? null, kind, payload, preview.workspace.allocationRevision);
  const result = await new Promise((resolve, reject) => { const tx = db.transaction(['events', 'settings', 'history'], 'readwrite'), settings = tx.objectStore('settings'), eventsStore = tx.objectStore('events'), history = tx.objectStore('history'); let result;
    settings.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (!current || current.workspaceId !== expected.workspaceId || current.revision !== expected.revision || (current.historySequence ?? 0) !== (expected.historySequence ?? 0) || (current.historyDigest ?? null) !== (expected.historyDigest ?? null)) { tx.abort(); return; }
      eventsStore.getAll().onsuccess = ({ target: all }) => { if (!storedEventsUsable(all.result, gateConfig)) { tx.abort(); return; } try { result = produce(current, all.result); if (result.retry || canonical(result.receipt ?? result.acknowledgement) !== canonical(preview.receipt ?? preview.acknowledgement)) { tx.abort(); return; } const next = result.workspace; next.capacityTransfers[transferId] = { ...next.capacityTransfers[transferId], historyEventId: eventId }; history.add({ eventId, gateId, departureId: DEPARTURE, record: signed, synced: false }); settings.put({ ...next, historySequence: signed.body.sequence, historyDigest: signed.digest }, metaKey()); } catch { tx.abort(); } };
    }; tx.oncomplete = () => resolve({ ...result, historyEventId: eventId }); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || Error('Concurrent gate activity; retry transfer')); });
  workspace = await setting(metaKey()); await refresh(); return result;
}
async function refreshGateTransfers() {
  const holder = $('gateTransferList'); holder.replaceChildren();
  if (offline()) { $('gateTransferStatus').textContent = 'Disconnected: transfer instructions are unavailable. Existing admissions and surrendered capacity remain stored.'; return; }
  $('gateTransferStatus').textContent = 'Loading transfer instructions…';
  try {
    const response = await apiFetch(`/api/gate-transfers/${gateId}`); if (!response.ok) throw Error(`HTTP ${response.status}`);
    const rows = (await response.json()).transfers;
    for (const row of rows) {
      const item = document.createElement('div'); item.className = 'subsection';
      const title = document.createElement('strong'); title.textContent = `${row.transferId} · ${row.amount} seats · Gate ${row.sourceGateId} → Gate ${row.targetGateId} · ${row.state}`; item.append(title);
      const local = workspace?.capacityTransfers?.[row.transferId];
      if (row.sourceGateId === gateId && row.state === 'REQUESTED') {
        const button = document.createElement('button'); button.className = 'button-secondary'; button.textContent = local?.state === 'SURRENDERED' ? 'Retry surrender upload' : 'Surrender unused seats';
        button.onclick = async () => { button.disabled = true; try { const { receipt, historyEventId } = workspace?.deviceId ? await transactSignedTransfer(row, 'CAPACITY_SURRENDER') : await transactWorkspace((current, events) => localSurrender(current, events, row)); if (historyEventId) { await syncSigned(); if (!(await request(store('history').get(historyEventId)))?.synced) throw Error('Signed surrender history is pending sync'); } $('gateTransferStatus').textContent = `Capacity surrendered locally for ${row.transferId}; uploading receipt…`; const uploaded = await apiFetch(`/api/gate-transfers/${row.transferId}/surrender`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(historyEventId ? { receipt, historyEventId } : receipt) }); const body = await uploaded.json(); if (!uploaded.ok) throw Error(body.error || `HTTP ${uploaded.status}`); $('gateTransferStatus').textContent = `Signed grant committed for ${row.transferId}. Source capacity remains reduced.`; await refreshGateTransfers(); } catch (error) { $('gateTransferStatus').textContent = `Surrender upload pending: ${error.message}. Locally surrendered units remain unavailable; retry when connected.`; button.disabled = false; await refresh(); } }; item.append(button);
      }
      if (row.targetGateId === gateId && row.grant && (row.state === 'GRANT_COMMITTED' || local?.state === 'ACTIVATED')) {
        const button = document.createElement('button'); button.className = 'button-secondary'; button.textContent = local?.state === 'ACTIVATED' ? 'Retry activation acknowledgement' : 'Verify and activate grant';
        button.onclick = async () => { button.disabled = true; try { if (!await verifyGrant(row.grant, cachedKey)) throw Error('Signed grant verification failed'); const { acknowledgement, historyEventId } = workspace?.deviceId ? await transactSignedTransfer(row, 'GRANT_ACTIVATION') : await transactWorkspace((current, events) => localActivate(current, events, row.grant, true)); if (historyEventId) { await syncSigned(); if (!(await request(store('history').get(historyEventId)))?.synced) throw Error('Signed activation history is pending sync'); } $('gateTransferStatus').textContent = `Grant active locally for ${row.transferId}; acknowledging…`; const acknowledged = await apiFetch(`/api/gate-transfers/${row.transferId}/activate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(historyEventId ? { acknowledgement, historyEventId } : acknowledgement) }); const body = await acknowledged.json(); if (!acknowledged.ok) throw Error(body.error || `HTTP ${acknowledged.status}`); $('gateTransferStatus').textContent = `Transfer ${row.transferId} completed. Activated capacity remains in this workspace.`; await refreshGateTransfers(); } catch (error) { $('gateTransferStatus').textContent = `Activation needs review or retry: ${error.message}. Local records were kept.`; button.disabled = false; await refresh(); } }; item.append(button);
      }
      if (row.targetGateId === gateId && row.state === 'COMPLETED' && !local) { const warning = document.createElement('p'); warning.textContent = 'Central transfer completed on another workspace. This device cannot activate it again.'; item.append(warning); }
      holder.append(item);
    }
    if (!rows.length) holder.textContent = 'No transfer instructions for this gate.';
    $('gateTransferStatus').textContent = `${rows.length} transfer instruction(s) loaded. A request or committed grant is not spendable until this gate has a durable local activation.`;
  } catch (error) { $('gateTransferStatus').textContent = `Transfer instructions unavailable: ${error.message}. No capacity was added.`; }
}
if (view === 'gate') {
  $('enrollDevice').onclick = async () => {
    if (!workspace || offline() || !storageWritable) return status('Initialize this gate and connect before enrollment');
    try {
      const pending = (await events()).filter(e => e.gateId === gateId && e.departureId === DEPARTURE && !e.synced);
      if (pending.length || Object.keys(workspace.capacityTransfers || {}).length) throw Error('Synchronize existing admissions and finish transfers before enrollment');
      if (deviceIdentity?.status === 'ACTIVE') throw Error('This workspace is already enrolled');
      if (!deviceIdentity) { const keys = await createGateKeys(); deviceIdentity = { deviceId: crypto.randomUUID(), gateId, departureId: DEPARTURE, enrollmentRevision: 1, privateKey: keys.privateKey, publicKey: keys.publicKey, status: 'PENDING' }; await putSetting(deviceStorageKey(), deviceIdentity); }
      const listed = await apiFetch('/api/devices'); if (!listed.ok) throw Error('Operator device lookup failed');
      const devices = (await listed.json()).devices, existing = devices.find(d => d.departureId === DEPARTURE && d.gateId === gateId);
      if (existing && (existing.deviceId !== deviceIdentity.deviceId || existing.publicKey !== deviceIdentity.publicKey || existing.status !== 'ACTIVE')) throw Error('Gate already has a different or inactive enrolled device; allocation cannot be replaced here');
      let registered = existing;
      if (!registered) {
        const challengeResponse = await apiFetch('/api/devices/challenge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: deviceIdentity.deviceId, gateId, departureId: DEPARTURE }) });
        const challenge = await challengeResponse.json(); if (!challengeResponse.ok) throw Error(challenge.error || 'Challenge failed');
        const proof = await proveEnrollment(challenge, deviceIdentity.privateKey);
        const enrolled = await apiFetch('/api/devices/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challengeId: challenge.challengeId, publicKey: deviceIdentity.publicKey, proof }) });
        registered = await enrolled.json(); if (!enrolled.ok) throw Error(registered.error || 'Enrollment failed');
      }
      const activeDevice={ ...deviceIdentity, keyId: registered.keyId, status: 'ACTIVE', ...(registered.storeId ? {storeId:registered.storeId, configurationIdentity:registered.configurationIdentity} : {}) };
      const candidate={...workspace,deviceId:registered.deviceId,enrollmentRevision:registered.enrollmentRevision};
      const checked=configuredGate?await verifiedConfiguredScope(candidate,activeDevice):null;
      await new Promise((resolve, reject) => { const tx = db.transaction('settings', 'readwrite'), os = tx.objectStore('settings'); os.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (!current || current.workspaceId !== workspace.workspaceId || current.deviceId && current.deviceId !== registered.deviceId) { tx.abort(); return; } let next={ ...current, deviceId: registered.deviceId, enrollmentRevision: registered.enrollmentRevision, historySequence: current.historySequence ?? 0, historyDigest: current.historyDigest ?? null, checkpointPending: true, checkpointDraft: null };try{if(configuredGate)next=bindOnlineScopeToWorkspace(next,activeDevice,checked.onlineScope,workspace.workspaceId);}catch{tx.abort();return;}os.put(next, metaKey()); os.put(activeDevice, deviceStorageKey()); }; tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || Error('Workspace changed')); });
      deviceIdentity = await setting(deviceStorageKey()); workspace = await setting(metaKey()); if(configuredGate)configuredScopeReady=true;await refresh(); status(`Device ${deviceIdentity.deviceId} enrolled; future admissions use signed history.`);
    } catch (error) { status(`Device enrollment incomplete: ${error.message}. Existing capacity is not restored.`); }
  };
  $('loadGateTransfers').onclick = refreshGateTransfers;
  $('gateTitle').textContent = isRecoveryGate ? `Original recovery Gate ${gateId}` : `Gate ${gateId} boarding terminal`;
  if (isRecoveryGate) { document.getElementById('terminalKind').textContent = 'FIELD TERMINAL / ORIGINAL DEVICE INVESTIGATION'; document.querySelector('.terminal-side details:has(#enrollDevice)').open = true; }
  $('gate').innerHTML = `<option value="${gateId}">${gateId}</option>`;
  try { await loadWorkspace(); } catch { status('ACCOUNTING_INCONSISTENT: workspace cannot be used'); }
  $('initialize').onclick = async () => { if (offline()) return status('INITIALIZATION REQUIRED: connect first'); try { if (!await probeStorage()) throw Error('STORAGE_UNAVAILABLE'); await loadKey(); if (!cachedKey?.spki) return status('VERIFICATION KEY UNAVAILABLE'); const old = await setting(metaKey()); if (old) { if (!validateWorkspace(old, gateId, gateConfig)) throw Error('ACCOUNTING_INCONSISTENT'); workspace = old; } else { const rows = await events(); if (rows.some(e => e.gateId === gateId && e.departureId === DEPARTURE)) throw Error('ACCOUNTING_INCONSISTENT'); workspace = { workspaceId: crypto.randomUUID(), gateId, departureId: DEPARTURE, allocationVersion: departure(gateConfig, DEPARTURE).allocationVersion, assigned: departure(gateConfig, DEPARTURE).gates.find(g => g.id === gateId).allocation, revision: 0, closed: false, checkpointPending: true, lastSync: null }; await putSetting(metaKey(), workspace); } await refresh(); } catch (error) { status(error.message || 'STORAGE_UNAVAILABLE'); } };
  $('closeGate').onclick = async () => { if (!workspace) return; if (workspace.deviceId) { if (!confirm('Close this signed synthetic gate? Further admissions will be blocked locally.')) return; try { await closeSignedGate(); } catch (error) { status(`Signed closure was not recorded: ${error.message}`); } return; } if (!confirm('Close this synthetic gate? Further physical admissions will be blocked in this workspace.')) return; try { await new Promise((resolve, reject) => { const tx = db.transaction('settings', 'readwrite'), os = tx.objectStore('settings'); os.get(metaKey()).onsuccess = ({ target }) => { const current = target.result; if (current && !current.closed) os.put({ ...current, revision: current.revision + 1, closed: true, checkpointPending: true, checkpointDraft: null }, metaKey()); }; tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); }); workspace = await setting(metaKey()); await refresh(); if (!offline()) await sync(); } catch { status('Storage unavailable; gate closure was not confirmed'); } };
  $('scan').onclick = () => admitText($('gatePass').value);
  $('manual').onclick = async () => { if (!confirm('Record one physical boarding admission? This consumes one allocated seat and is not cryptographic verification.')) return; await addEvent('MANUAL', null, $('manualReason').value); };
  $('observation').onclick = () => addEvent('OBSERVATION', null, 'UNREADABLE_PASS');
  $('sync').onclick = sync; if ($('loadRecoveryHandoffs')) $('loadRecoveryHandoffs').onclick = async () => { try { await loadRecoveryHandoffs(); } catch (error) { $('recoveryHandoffState').textContent = `Unable to load recovery grants: ${error.message}`; } };
  $('offline').onchange = async () => { await putSetting(offlineStorageKey(), $('offline').checked); await refresh(); if (!offline()) sync(); };
  $('imageFile').onchange = async () => { try { const file = $('imageFile').files[0]; if (!file) return; const text = await decodeImage(file); $('gatePass').value = text; await admitText(text); } catch (error) { status(`QR image could not be decoded: ${error.message}`); } finally { $('imageFile').value = ''; } };
  $('cameraStart').onclick = async () => { if (!navigator.mediaDevices?.getUserMedia) return status('Camera unavailable; use image upload or paste JSON'); try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }); $('camera').srcObject = stream; $('camera').hidden = false; await $('camera').play(); cameraLoop(); } catch { stopCamera(); status('Camera permission denied or unavailable; use image upload or paste JSON'); } };
  $('cameraStop').onclick = stopCamera;
  window.addEventListener('pagehide', stopCamera);
  window.addEventListener('online', () => { refresh(); if (!$('offline').checked) sync(); }); window.addEventListener('offline', refresh);
  try { $('offline').checked = !!(await setting(offlineStorageKey())); await probeStorage(); } catch {}
  navigator.serviceWorker?.ready.then(refresh).catch(() => {});
  navigator.serviceWorker?.addEventListener('controllerchange', refresh);
  await refresh();
}
if (view === 'dashboard') {
  $('loadDevices').onclick = async () => {
    const holder = $('deviceList'); holder.replaceChildren(); $('deviceListStatus').textContent = 'Loading enrolled devices…';
    try { const response = await apiFetch('/api/devices'); if (!response.ok) throw Error(`HTTP ${response.status}`); const rows = (await response.json()).devices; const picker = $('recoveryDevice'); picker.replaceChildren();
      for (const d of rows) { const option = document.createElement('option'); option.value = d.deviceId; option.textContent = `Gate ${d.gateId} · ${d.deviceId}`; option.dataset.gate = d.gateId; option.dataset.departure = d.departureId; picker.append(option); }
      for (const d of rows) { const item = document.createElement('div'); item.className = 'subsection'; const line = document.createElement('p'); line.textContent = `Gate ${d.gateId} · ${d.deviceId} · key ${d.keyId} · ${d.status} · sequence ${d.sequence} · head ${d.digest || 'genesis'} · checkpoint ${d.lastCheckpoint?.sequence ?? 'none'} (${d.lastCheckpoint?.eventId ?? 'no event ID'}) · last sync ${d.lastSync || 'never'}`; item.append(line);
        if (d.status !== 'RETIRED') { const select = document.createElement('select'); select.setAttribute('aria-label', `Lifecycle action for gate ${d.gateId}`); for (const value of ['REVIEW_REQUIRED', 'QUARANTINED', 'RETIRED']) { const option = document.createElement('option'); option.value = value; option.textContent = value; select.append(option); } const button = document.createElement('button'); button.className = 'button-secondary'; button.textContent = 'Apply device status'; button.onclick = async () => { if (!confirm(`Set device ${d.deviceId} to ${select.value}? A disconnected gate may keep admitting locally.`)) return; try { const changed = await apiFetch(`/api/devices/${d.deviceId}/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: select.value }) }); if (!changed.ok) throw Error((await changed.json()).error || `HTTP ${changed.status}`); await $('loadDevices').onclick(); } catch (error) { $('deviceListStatus').textContent = `Device action failed: ${error.message}`; } }; item.append(select, button); }
        holder.append(item); }
      if (!rows.length) holder.textContent = 'No enrolled devices. Existing admission records are legacy unsigned.';
      $('deviceListStatus').textContent = `${rows.length} enrolled device record(s). Central quarantine cannot instantly stop an offline gate.`;
    } catch (error) { $('deviceListStatus').textContent = `Device records unavailable: ${error.message}`; }
  };
  $('openRecovery').onclick = async () => { const selected = $('recoveryDevice').selectedOptions[0]; if (!selected?.value) { $('recoveryStatus').textContent = 'Load enrolled devices first.'; return; } if (!confirm('Open a recovery case? This does not release or transfer any capacity.')) return; try { const response = await apiFetch('/api/recovery-cases', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recoveryId: crypto.randomUUID(), deviceId: selected.value, gateId: selected.dataset.gate, departureId: selected.dataset.departure, failureClass: $('failureClass').value }) }); const result = await response.json(); if (!response.ok) throw Error(result.error || `HTTP ${response.status}`); $('assuranceDeparture').value = result.departureId; $('recoveryStatus').textContent = `Case ${result.recoveryId} opened. Allocation remains with the original gate.`; await $('loadRecovery').onclick(); } catch (error) { $('recoveryStatus').textContent = `Recovery case not opened: ${error.message}`; } };
  $('loadRecovery').onclick = async () => { const holder = $('recoveryCases'); holder.replaceChildren(); try { const response = await apiFetch($('assuranceDeparture').value === 'DEMO-RECOVERY-001' ? '/api/recovery-cases/recovery' : '/api/recovery-cases'); const result = await response.json(); if (!response.ok) throw Error(result.error || `HTTP ${response.status}`); const picker = $('recoveryCase'); const previous = picker.value; picker.replaceChildren(); for (const c of result.cases) { const option = document.createElement('option'); option.value = c.recoveryId; option.textContent = `Gate ${c.gateId} · ${c.recoveryId} · ${c.status}`; picker.append(option); } if (previous && result.cases.some(c => c.recoveryId === previous)) picker.value = previous; const b = result.capacity; $('recoverySummary').textContent = `${b.departureId}: confirmed physical ${b.confirmedPhysical}; possible physical ${b.minimumPhysical}–${b.maximumPhysical}; uncertain ${b.uncertain}; stranded ${b.stranded}; activated replacement ${b.replacementAssigned}; reserved pending ${b.pendingReplacementGrants}; in transfer ${b.inTransfer}; centrally unallocated ${b.unallocated}; safely recoverable without a new grant ${b.safelyRecoverable}. Conservation ${b.invariant}.`; for (const c of result.cases) { const item = document.createElement('div'); item.className = 'subsection'; const heading = document.createElement('h3'); heading.textContent = `Gate ${c.gateId} · ${c.failureClass} · ${c.status}`; item.append(heading); paragraph(item, `Case ${c.recoveryId} · device ${c.deviceId} · accepted sequence ${c.lastAcceptedSequence} · known physical ${c.knownPhysical} · possible ${c.possiblePhysical.minimum}–${c.possiblePhysical.maximum} · uncertain at opening ${c.uncertainCapacity} · anchored checkpoint ${c.lastTrustedCheckpoint?.eventId || 'none'}. No automatic reclaim.`); paragraph(item, `History: ${c.history.map(h => h.action).join(' → ')}`); holder.append(item); } if (!result.cases.length) paragraph(holder, 'No recovery cases for this departure. An offline gate may still have unreported admissions.', 'muted'); for (const action of result.recommendations) paragraph(holder, `${action.gateId ? `Gate ${action.gateId}: ` : ''}${action.action} — ${action.reason}`, 'muted'); $('recoveryStatus').textContent = `${result.cases.length} case(s) loaded for ${b.departureId}.`; } catch (error) { $('recoveryStatus').textContent = `Recovery accounting unavailable: ${error.message}`; $('recoverySummary').textContent = ''; } };
  const recoveryOperationIds = new Map();
  const recoveryAction = async (suffix, payload, confirmation) => {
    const id = $('recoveryCase').value;
    if (!id) { $('recoveryStatus').textContent = 'Load a recovery case first.'; return; }
    if (!confirm(confirmation)) return;
    const key = `${id}:${suffix}:${JSON.stringify(payload)}`, operationId = recoveryOperationIds.get(key) || crypto.randomUUID(); recoveryOperationIds.set(key, operationId);
    try { const response = await apiFetch(`/api/recovery-cases/${id}/${suffix}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId, ...payload }) }); const row = await response.json(); if (!response.ok) throw Error(row.error || `HTTP ${response.status}`); recoveryOperationIds.delete(key); await $('loadRecovery').onclick(); $('recoveryStatus').textContent = `Recovery case ${id}: ${row.status}. No capacity was released.`; }
    catch (error) { $('recoveryStatus').textContent = `Recovery action rejected: ${error.message}. Allocation remains unchanged.`; }
  };
  $('submitRecoveryEvidence').onclick = () => recoveryAction('evidence', { kind: 'SIGNED_CLOSURE_RECONCILED', referenceId: $('recoveryReference').value.trim() }, 'Record this centrally anchored final checkpoint reference? The server will validate it.');
  $('authorizeRecovery').onclick = () => recoveryAction('authorize', { action: 'AUTHORIZE_REVIEWED_RECOVERY' }, 'Authorize reviewed recovery? This records review only and releases zero seats.');
  $('completeRecovery').onclick = () => recoveryAction('complete', { action: 'COMPLETE_ORIGINAL_RECONCILIATION' }, 'Complete original-device reconciliation? This does not release or transfer capacity.');
  $('loadReplacement').onclick = async () => { const holder = $('replacementGrants'); holder.replaceChildren(); try { const response = await apiFetch('/api/replacement/grants'); const body = await response.json(); if (!response.ok) throw Error(body.error || `HTTP ${response.status}`); for (const grant of body.grants) { const item = document.createElement('div'); item.className = 'subsection'; const p = grant.payload; paragraph(item, `Gate ${p.gateId} · epoch ${p.enrollmentEpoch} · device ${p.deviceId} · ownership ${p.ownershipId} · ${p.amount} reserved seats from ${p.source.kind} · ${grant.status} · grant ${p.grantId}. Not spendable before a durable device-scoped activation.`); holder.append(item); } if (!body.grants.length) paragraph(holder, 'No replacement allocation grants have been reserved.', 'muted'); $('replacementStatus').textContent = `${body.grants.length} grant record(s). Historical uncertainty remains separate.`; } catch (error) { $('replacementStatus').textContent = `Replacement ownership unavailable: ${error.message}`; } };
  const listTransfers = async () => {
    const holder = $('transferHistory'); holder.replaceChildren(); $('transferStatus').textContent = 'Loading central transfer records…';
    try {
      const response = await apiFetch('/api/transfers'); if (!response.ok) throw Error(`HTTP ${response.status}`);
      const rows = (await response.json()).transfers;
      const committed = rows.filter(row => ['GRANT_COMMITTED', 'COMPLETED'].includes(row.state));
      const inTransit = rows.filter(row => row.state === 'GRANT_COMMITTED').reduce((n, row) => n + row.amount, 0);
      $('transferSummary').textContent = `Departure ${DEPARTURE} · ${departure().capacity} total seats · ${committed.reduce((n, row) => n + row.amount, 0)} surrendered · ${inTransit} centrally awaiting activation acknowledgement · ${rows.filter(row => row.state === 'REQUESTED').length} requests not surrendered. Gate-local use may be newer than central records.`;
      for (const row of rows) { const item = document.createElement('div'); item.className = 'transfer-record'; const title = document.createElement('strong'); title.textContent = `Gate ${row.sourceGateId} → Gate ${row.targetGateId} · ${row.amount} seats`; const ref = document.createElement('small'); ref.textContent = `${row.transferId} · ${row.state}`; const stages = document.createElement('ol'); stages.className = 'transfer-stages'; for (const [label, complete] of [['Request recorded', true], ['Surrender and grant committed', ['GRANT_COMMITTED', 'COMPLETED'].includes(row.state)], ['Destination activation acknowledged', row.state === 'COMPLETED']]) { const stage = document.createElement('li'); stage.textContent = label; stage.dataset.state = complete ? 'recorded' : 'pending'; stages.append(stage); } item.append(title, ref, stages); holder.append(item); }
      if (!rows.length) holder.textContent = 'No central transfer records. Fixed gate allocations remain in use.';
      $('transferStatus').textContent = `${rows.length} central transfer record(s). A request does not alter spendable capacity.`;
    } catch (error) { $('transferStatus').textContent = `Transfer records unavailable: ${error.message}. Capacity ownership is unknown.`; }
  };
  $('loadTransfers').onclick = listTransfers;
  $('requestTransfer').onclick = async () => {
    const sourceGateId = $('transferSource').value, targetGateId = $('transferTarget').value, amount = Number($('transferAmount').value);
    if (sourceGateId === targetGateId || !Number.isSafeInteger(amount) || amount < 1) { $('transferStatus').textContent = 'Choose different gates and a positive whole-seat amount.'; return; }
    let draft; try { draft = JSON.parse(sessionStorage.getItem('yatraseal-transfer-draft') || 'null'); } catch {}
    if (!draft || draft.sourceGateId !== sourceGateId || draft.targetGateId !== targetGateId || draft.amount !== amount) draft = { transferId: crypto.randomUUID(), departureId: DEPARTURE, sourceGateId, targetGateId, amount, allocationVersion: departure(gateConfig, DEPARTURE).allocationVersion };
    sessionStorage.setItem('yatraseal-transfer-draft', JSON.stringify(draft));
    $('requestTransfer').disabled = true; $('transferStatus').textContent = 'Submitting transfer request…';
    try { const response = await apiFetch('/api/transfers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft) }); const body = await response.json(); if (!response.ok) throw Error(body.error || `HTTP ${response.status}`); sessionStorage.removeItem('yatraseal-transfer-draft'); await listTransfers(); $('transferStatus').textContent = `Request ${body.transferId} recorded. Source gate must surrender unused capacity before any grant exists.`; }
    catch (error) { $('transferStatus').textContent = `Request status uncertain: ${error.message}. Retry uses the same transfer ID; no destination capacity is granted by this request.`; }
    finally { $('requestTransfer').disabled = false; }
  };
  await refresh();
  let assuranceReport = null, assuranceBundle = null;
  const download = (name, type, content) => { const url = URL.createObjectURL(new Blob([content], { type })), link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); };
  const paragraph = (holder, value, className = '') => { const p = document.createElement('p'); p.textContent = value; if (className) p.className = className; holder.append(p); return p; };
  const rowCell = (row, value) => { const cell = document.createElement('td'); cell.textContent = value; row.append(cell); return cell; };
  const renderEvents = () => {
    const holder = $('eventsTableBody'); holder.replaceChildren();
    if (!assuranceBundle) { const row = document.createElement('tr'); const cell = rowCell(row, 'Load current accounting to see central events.'); cell.colSpan = 6; holder.append(row); return; }
    const content = assuranceBundle.content, selected = selectCentralEvents(content.events.filter(e => e.departureId === content.report.departureId), $('eventFilter').value, $('eventSort').value);
    const reviews = new Map(content.conflicts.map(c => [c.secondEventId, c]));
    const firstClaims = new Set(content.claims.map(c => c.eventId));
    for (const event of selected) {
      const row = document.createElement('tr');
      const ref = rowCell(row, event.eventId); ref.title = `Synthetic pass ${event.passId || 'not applicable'}`;
      rowCell(row, `Gate ${event.gateId}`);
      rowCell(row, event.kind === 'MANUAL' ? 'Manual physical' : event.kind === 'OBSERVATION' ? 'Observation only' : 'Verified pass');
      rowCell(row, event.occurredAt || 'Unavailable');
      rowCell(row, `${event.syncResult || 'Outcome unavailable'}${firstClaims.has(event.eventId) ? ' · first claim' : ''}${event.reconciledAt ? ` · ${event.reconciledAt}` : ''}`);
      rowCell(row, reviews.get(event.eventId)?.reviewStatus || (event.syncResult === 'DUPLICATE_AFTER_SYNC' ? 'Conflict review unavailable' : '—'));
      holder.append(row);
    }
    if (!selected.length) { const row = document.createElement('tr'); const cell = rowCell(row, content.events.length ? 'No events match this filter.' : 'No central events have been received. Gate state may still be unknown.'); cell.colSpan = 6; holder.append(row); }
  };
  $('eventFilter').onchange = renderEvents; $('eventSort').onchange = renderEvents;
  const renderAllocation = report => {
    const holder = $('allocationRows'); holder.replaceChildren();
    for (const gate of [...report.gates, ...(report.capacityBounds?.replacements || []).map(r => ({ gateId: `${r.gateId} replacement ${r.deviceId}`, assigned: r.assigned, central: { physical: r.confirmedPhysical }, checkpoint: r.finalCheckpoint ? { closed: true } : null }))]) {
      const row = document.createElement('div'); row.className = 'gate-row';
      const name = document.createElement('strong'); name.textContent = `Gate ${gate.gateId}`;
      const progress = document.createElement('meter'); progress.min = 0; progress.max = gate.assigned || 1; progress.value = Math.min(gate.assigned, gate.central.physical); progress.setAttribute('aria-label', `Gate ${gate.gateId} central physical admissions, ${gate.central.physical} of ${gate.assigned}`);
      const note = document.createElement('span'); note.textContent = `${gate.central.physical}/${gate.assigned} received centrally · ${gate.checkpoint ? gate.checkpoint.closed ? 'closed checkpoint' : 'open checkpoint' : 'gate state unknown'}${gate.checkpoint?.at ? ` · ${gate.checkpoint.at}` : ''}`;
      row.append(name, progress, note); holder.append(row);
    }
  };
  const renderAssurance = (bundle) => {
    assuranceBundle = bundle; assuranceReport = bundle.content.report; const report = assuranceReport;
    const mode = bundle.content.metadata?.backendMode || 'unknown';
    $('assuranceVerdict').textContent = `${report.verdict} · ${report.completeness} · ${report.freshness.status} · ${mode.toUpperCase()} backend · generated ${report.generatedAt}`;
    $('assuranceVerdict').dataset.tone = report.verdict === 'RECONCILED' ? 'success' : ['CAPACITY_INCONSISTENT', 'CONFIGURATION_MISMATCH'].includes(report.verdict) ? 'danger' : 'warning';
    const holder = $('assuranceDetails'); holder.replaceChildren();
    paragraph(holder, `Configured ${report.capacity}; allocated ${report.allocated}; central physical ${report.recordedPhysical}; unique verified ${report.centrallyUniqueVerified}; manual physical ${report.manual}; observations ${report.observations}; known pending ${report.knownPending}; surrendered ${report.capacitySurrendered}; in transfer ${report.capacityInTransfer}; conflicts ${report.crossGateConflicts}.`);
    if (report.capacityBounds) paragraph(holder, `Central physical admission bounds ${report.capacityBounds.minimumPhysical}–${report.capacityBounds.maximumPhysical}; uncertain capacity ${report.capacityBounds.uncertain}; stranded ${report.capacityBounds.stranded}; centrally unallocated ${report.capacityBounds.unallocated}. An open gate may have unreported admissions.`);
    const deviceHeading = document.createElement('h3'); deviceHeading.textContent = 'Device history evidence'; holder.append(deviceHeading);
    if (!report.deviceIntegrity?.length) paragraph(holder, 'Legacy unsigned mode: no enrolled device history is available.', 'muted');
    for (const device of report.deviceIntegrity || []) paragraph(holder, `Gate ${device.gateId} · ${device.status} · key ${device.keyId} · sequence ${device.sequence} · history ${device.historyContinuous ? 'continuous from accepted records' : 'inconsistent'} · checkpoint ${device.lastCheckpoint?.sequence ?? 'not anchored'}. Key possession does not attest physical boarding.`);
    const heading = document.createElement('h3'); heading.textContent = 'Why this verdict'; holder.append(heading);
    if (!report.discrepancies.length) paragraph(holder, 'No discrepancies were detected from the available closed gate reports and central records.', 'muted');
    for (const d of report.discrepancies) { const item = document.createElement('div'); item.className = 'discrepancy'; item.dataset.severity = d.severity; const title = document.createElement('strong'); title.textContent = `${d.code} · ${d.severity}`; item.append(title); paragraph(item, `${d.explanation} Action: ${d.action}`); holder.append(item); }
    const checks = document.createElement('h3'); checks.textContent = 'Executable accounting checks'; holder.append(checks);
    const list = document.createElement('ul'); list.className = 'check-list'; for (const c of report.invariants) { const item = document.createElement('li'); item.textContent = `${c.status} · ${c.id}`; list.append(item); } holder.append(list);
    paragraph(holder, 'A reconciled accounting verdict does not reverse a physical duplicate or authorize departure.', 'muted');
    renderAllocation(report); renderEvents(); window.YatraDashboard?.render(report); window.YatraAssurance?.render(report, bundle);
  };
  $('loadAssurance').onclick = async () => {
    $('assuranceVerdict').textContent = 'Loading current repository accounting…'; $('assuranceVerdict').dataset.tone = 'warning';
    try { const response = await apiFetch($('assuranceDeparture').value === 'DEMO-RECOVERY-001' ? '/api/evidence/recovery' : '/api/evidence'); if (!response.ok) throw Error(`HTTP ${response.status}`); renderAssurance(await response.json()); }
    catch (error) { assuranceBundle = null; assuranceReport = null; $('assuranceVerdict').textContent = `Accounting unavailable: ${error.message}. Gate state remains unknown.`; $('assuranceVerdict').dataset.tone = 'danger'; $('assuranceDetails').replaceChildren(); $('allocationRows').textContent = 'Gate reporting unavailable.'; renderEvents(); }
  };
  $('downloadReport').onclick = () => { if (assuranceReport) download('yatraseal-accounting.json', 'application/json', JSON.stringify(assuranceReport, null, 2)); else $('assuranceVerdict').textContent = 'Load current accounting first.'; };
  $('printReport').onclick = () => { if (assuranceReport) download('yatraseal-accounting.html', 'text/html', printableReport(assuranceReport)); else $('assuranceVerdict').textContent = 'Load current accounting first.'; };
  $('downloadEvidence').onclick = () => { if (assuranceBundle) download('yatraseal-evidence.json', 'application/json', JSON.stringify(assuranceBundle, null, 2)); else $('assuranceVerdict').textContent = 'Load current accounting first.'; };
  $('loadConflicts').onclick = async () => {
    const holder = $('conflictList'); holder.replaceChildren(); paragraph(holder, 'Loading central conflicts…', 'muted');
    try {
      const response = await apiFetch('/api/conflicts'); if (!response.ok) throw Error(`HTTP ${response.status}`);
      const data = await response.json(); holder.replaceChildren();
      for (const c of data.conflicts) {
        const card = document.createElement('article'); card.className = 'conflict-card';
        const title = document.createElement('h3'); title.textContent = `${c.passId} · ${c.reviewStatus}`; card.append(title);
        paragraph(card, `${c.departureId} · conflict ${c.conflictId} · ${c.reason} · workflow ${c.workflowStatus}`);
        const compare = document.createElement('div'); compare.className = 'event-compare';
        for (const [label, gate, id, at] of [['First central claim', c.firstGateId, c.firstEventId, c.firstOccurredAt], ['Subsequent conflicting event', c.secondGateId, c.secondEventId, c.secondOccurredAt]]) { const panel = document.createElement('div'), h = document.createElement('h3'); h.textContent = label; panel.append(h); paragraph(panel, `Gate ${gate} · ${id}`); paragraph(panel, `Local admission time: ${at || 'unavailable'}`); compare.append(panel); }
        card.append(compare); paragraph(card, `Central conflict recorded: ${c.recordedAt || 'unavailable'}. Both physical admissions remain recorded; review does not restore capacity.`, 'notice warning');
        if (c.history?.length) paragraph(card, `Review history: ${c.history.map(h => `${h.action} (${h.reason}) at ${h.at}`).join(' · ')}`, 'muted');
        const label = document.createElement('label'); label.textContent = 'Synthetic review reason'; const reason = document.createElement('select'); for (const value of ['DUPLICATE_PRESENTATION', 'GATE_PROCESS_REVIEW', 'DEMO_EXCEPTION']) { const option = document.createElement('option'); option.value = option.textContent = value; reason.append(option); } label.append(reason); card.append(label);
        const actions = document.createElement('div'); actions.className = 'actions';
        for (const [action, allowed] of [['ACKNOWLEDGED', c.reviewStatus === 'UNREVIEWED'], ['REVIEWED', c.reviewStatus === 'ACKNOWLEDGED']]) { const button = document.createElement('button'); button.className = 'button-secondary'; button.textContent = action === 'ACKNOWLEDGED' ? 'Acknowledge conflict' : 'Mark reviewed'; button.disabled = !allowed; button.onclick = async () => { try { button.disabled = true; const result = await apiFetch(`/api/conflicts/${c.conflictId}/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, reason: reason.value }) }); if (!result.ok) throw Error(`HTTP ${result.status}`); $('loadConflicts').click(); $('loadAssurance').click(); } catch (error) { paragraph(card, `Review update failed: ${error.message}`, 'status-line'); button.disabled = false; } }; actions.append(button); } card.append(actions); holder.append(card);
      }
      if (!data.conflicts.length) paragraph(holder, 'No cross-gate conflict records have been received. An offline gate may still have unreported admissions.', 'muted');
    } catch (error) { holder.replaceChildren(); paragraph(holder, `Conflict records unavailable: ${error.message}`, 'notice warning'); }
  };
}
const showBackendStatus = () => backendStatus().then(x => { $('backendStatus').textContent = x; });
window.addEventListener('online', showBackendStatus);
window.addEventListener('offline', showBackendStatus);
showBackendStatus();
