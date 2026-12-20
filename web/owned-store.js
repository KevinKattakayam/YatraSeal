import { ownershipKey, replacementWorkspace, validateReplacementWorkspace, replacementGrantDecision, ownedAdmissionDecision, ownedAccounting, ownedRows } from '/ownership.js';
import { signHistoryEvent, verifyHistoryEvent } from '/gate-identity.js';
import { makeCheckpoint } from '/assurance.js';
import { canonical } from '/shared.js';

export function openOwnedDatabase() {
  return new Promise((resolve, reject) => { const r = indexedDB.open('yatraseal-prototype', 4);
    r.onupgradeneeded = () => { const d = r.result;
      if (!d.objectStoreNames.contains('events')) d.createObjectStore('events', { keyPath: 'eventId' });
      if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings');
      if (!d.objectStoreNames.contains('history')) d.createObjectStore('history', { keyPath: 'eventId' });
      for (const name of ['ownedWorkspaces', 'ownedKeys', 'ownedGrants']) if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath: name === 'ownedGrants' ? 'grantId' : 'ownershipKey' });
      for (const name of ['ownedEvents', 'ownedHistory']) if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath: 'eventId' });
      if (!d.objectStoreNames.contains('recoveryRights')) d.createObjectStore('recoveryRights', { keyPath: 'recoveryPassId' });
      if (!d.objectStoreNames.contains('recoveryAdmissions')) d.createObjectStore('recoveryAdmissions', { keyPath: 'eventId' });
    };
    r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); r.onblocked = () => reject(Error('Close older YatraSeal tabs to upgrade local storage'));
  });
}
const req = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
export const ownedRead = (db, table, key) => req(db.transaction(table).objectStore(table).get(key));
export const ownedAll = (db, table) => req(db.transaction(table).objectStore(table).getAll());
export async function ownedSnapshot(db, scope) {
  const key = ownershipKey(scope), workspace = await ownedRead(db, 'ownedWorkspaces', key), identity = await ownedRead(db, 'ownedKeys', key);
  const events = ownedRows(await ownedAll(db, 'ownedEvents'), scope), history = ownedRows(await ownedAll(db, 'ownedHistory'), scope), grants = (await ownedAll(db, 'ownedGrants')).filter(g => g.ownershipKey === key);
  return { workspace, identity, events, history, grants };
}
export function ownedHistoryConsistent(snapshot) {
  const { workspace, identity, events, history, grants } = snapshot;
  if (!validateReplacementWorkspace(workspace, identity) || history.length !== workspace.historySequence) return false;
  history.sort((a, b) => a.record.body.sequence - b.record.body.sequence); let digest = null;
  for (let i = 0; i < history.length; i++) { const h = history[i]; if (h.record.body.sequence !== i + 1 || h.record.body.previousDigest !== digest || h.record.body.deviceId !== workspace.deviceId || h.record.body.enrollmentRevision !== workspace.enrollmentEpoch || h.ownershipKey !== workspace.ownershipKey) return false; digest = h.record.digest; }
  if (digest !== workspace.historyDigest || new Set(events.map(e => e.eventId)).size !== events.length) return false;
  const boarding = history.filter(h => ['VERIFIED', 'MANUAL', 'OBSERVATION'].includes(h.record.body.type));
  const immutable = event => { const { synced, syncResult, ...content } = event; return canonical(content); };
  if (boarding.length !== events.length || !boarding.every(h => events.some(e => e.eventId === h.eventId && immutable(e) === immutable(h.record.body.payload)))) return false;
  if (!workspace.grantId) return workspace.assigned === 0 && workspace.historySequence === 0 && (grants.length === 0 || grants.length === 1 && grants[0].status === 'LOADED' && grants[0].grant?.payload?.ownershipId === workspace.ownershipId);
  const activation = history[0]?.record;
  return grants.length === 1 && grants[0].grantId === workspace.grantId && grants[0].grant?.payload?.amount === workspace.assigned && activation?.body.type === 'REPLACEMENT_ACTIVATION' && activation.body.payload.grantId === workspace.grantId && activation.body.payload.ownershipId === workspace.ownershipId && activation.body.payload.amount === workspace.assigned;
}
export async function verifyOwnedHistory(snapshot) {
  if (!ownedHistoryConsistent(snapshot)) return false;
  for (const row of snapshot.history) if (await verifyHistoryEvent(row.record, { ...snapshot.identity, status: 'ACTIVE' })) return false;
  return true;
}
export async function saveEnrollment(db, scope, identity, keyInfo) {
  const key = ownershipKey(scope), workspace = replacementWorkspace(scope, identity, keyInfo);
  return new Promise((resolve, reject) => { const tx = db.transaction(['ownedWorkspaces', 'ownedKeys'], 'readwrite'), ws = tx.objectStore('ownedWorkspaces'), ks = tx.objectStore('ownedKeys'); let result = workspace;
    ws.get(key).onsuccess = e => { const old = e.target.result; if (old) { result = old; if (!validateReplacementWorkspace(old, identity)) { tx.abort(); return; } } else { ws.add(workspace); ks.add({ ownershipKey: key, ...identity, publicVerificationKey: keyInfo }); } };
    tx.oncomplete = () => resolve(result); tx.onabort = () => reject(tx.error || Error('WORKSPACE_IDENTITY_MISMATCH')); tx.onerror = () => reject(tx.error);
  });
}
export async function setEnrollmentStatus(db, scope, status, keyId) {
  const key = ownershipKey(scope); return new Promise((resolve, reject) => { const tx = db.transaction('ownedKeys', 'readwrite'), os = tx.objectStore('ownedKeys'); os.get(key).onsuccess = e => { const current = e.target.result; if (!current || current.deviceId !== scope.deviceId || current.ownershipId !== scope.ownershipId || !/^gate-[0-9a-f]{24}$/.test(keyId)) { tx.abort(); return; } os.put({ ...current, status, keyId }); }; tx.oncomplete = resolve; tx.onabort = () => reject(tx.error || Error('DEVICE_KEY_UNAVAILABLE')); tx.onerror = () => reject(tx.error); });
}
export async function saveOwnedGrant(db, scope, grant) {
  const key = ownershipKey(scope), p = grant?.payload;
  if (!p || p.ownershipId !== scope.ownershipId || p.deviceId !== scope.deviceId || p.enrollmentEpoch !== scope.enrollmentEpoch || p.departureId !== scope.departureId || p.gateId !== scope.gateId) throw Error('GRANT_SCOPE_MISMATCH');
  return new Promise((resolve, reject) => { const tx = db.transaction(['ownedWorkspaces', 'ownedGrants'], 'readwrite'), ws = tx.objectStore('ownedWorkspaces'), gs = tx.objectStore('ownedGrants');
    ws.get(key).onsuccess = e => { const current = e.target.result; if (!current || current.ownershipKey !== key) { tx.abort(); return; } gs.get(p.grantId).onsuccess = g => { const prior = g.target.result; if (prior && (prior.ownershipKey !== key || canonical(prior.grant.payload) !== canonical(p) || prior.grant.signature !== grant.signature)) { tx.abort(); return; } if (!prior) gs.add({ grantId: p.grantId, ownershipKey: key, grant, status: 'LOADED' }); }; };
    tx.oncomplete = resolve; tx.onabort = () => reject(tx.error || Error('GRANT_STORAGE_FAILED')); tx.onerror = () => reject(tx.error);
  });
}
export async function activateOwnedGrant(db, scope, grant) {
  const before = await ownedSnapshot(db, scope), { workspace, identity } = before;
  if (!await verifyOwnedHistory(before)) throw Error('HISTORY_INCONSISTENT');
  const decision = replacementGrantDecision(workspace, identity, grant);
  if (decision === 'EXACT_RETRY') return { status: 'EXACT_RETRY', workspace };
  if (decision) throw Error(decision);
  const eventId = crypto.randomUUID(), payload = { eventId, grantId: grant.payload.grantId, ownershipId: workspace.ownershipId, amount: grant.payload.amount, allocationRevision: grant.payload.allocationRevision };
  const record = await signHistoryEvent(identity, identity.privateKey, 1, null, 'REPLACEMENT_ACTIVATION', payload, grant.payload.allocationRevision);
  return new Promise((resolve, reject) => { const tx = db.transaction(['ownedWorkspaces', 'ownedGrants', 'ownedHistory'], 'readwrite'), ws = tx.objectStore('ownedWorkspaces'), gs = tx.objectStore('ownedGrants'), hs = tx.objectStore('ownedHistory'); let result;
    ws.get(workspace.ownershipKey).onsuccess = e => { const current = e.target.result, d = replacementGrantDecision(current, identity, grant);
      if (d === 'EXACT_RETRY') { result = { status: 'EXACT_RETRY', workspace: current }; return; }
      if (d || current.revision !== workspace.revision || current.historyDigest !== workspace.historyDigest) { tx.abort(); return; }
      const updated = { ...current, assigned: grant.payload.amount, allocationRevision: grant.payload.allocationRevision, grantId: grant.payload.grantId, revision: current.revision + 1, historySequence: 1, historyDigest: record.digest, status: 'ACTIVATED_LOCALLY', checkpointPending: true };
      gs.put({ grantId: grant.payload.grantId, ownershipKey: workspace.ownershipKey, grant, activationEventId: eventId, status: 'ACTIVATED_LOCALLY' });
      hs.add({ eventId, ownershipKey: workspace.ownershipKey, record, synced: false }); ws.put(updated); result = { status: 'ACTIVATED_LOCALLY', workspace: updated, record };
    };
    tx.oncomplete = () => resolve(result); tx.onabort = () => reject(tx.error || Error('CONCURRENT_ACTIVATION_RETRY')); tx.onerror = () => reject(tx.error);
  });
}
export async function appendOwnedAdmission(db, scope, candidate) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await ownedSnapshot(db, scope), { workspace, identity } = before;
    if (!await verifyOwnedHistory(before)) throw Error('HISTORY_INCONSISTENT');
    if (identity.status !== 'ACTIVE' || !workspace.grantId) throw Error('ZERO_ALLOCATION');
    const event = { eventId: crypto.randomUUID(), departureId: workspace.departureId, gateId: workspace.gateId, deviceId: workspace.deviceId, ownershipId: workspace.ownershipId, allocationVersion: workspace.allocationVersion, kind: candidate.kind, passId: candidate.kind === 'VERIFIED' ? candidate.envelope.payload.passId : null, occurredAt: new Date().toISOString(), envelope: candidate.envelope ?? null, reason: candidate.reason ?? null, synced: false, ownershipKey: workspace.ownershipKey };
    const preDecision = ownedAdmissionDecision(before.events, workspace, event); if (preDecision) return { status: preDecision, workspace };
    const record = await signHistoryEvent(identity, identity.privateKey, workspace.historySequence + 1, workspace.historyDigest, event.kind, event, workspace.allocationRevision);
    const result = await new Promise((resolve, reject) => { const tx = db.transaction(['ownedWorkspaces', 'ownedEvents', 'ownedHistory'], 'readwrite'), ws = tx.objectStore('ownedWorkspaces'), es = tx.objectStore('ownedEvents'), hs = tx.objectStore('ownedHistory'); let outcome = 'RETRY';
      ws.get(workspace.ownershipKey).onsuccess = e => { const current = e.target.result;
        if (!validateReplacementWorkspace(current, identity) || current.historySequence !== workspace.historySequence || current.historyDigest !== workspace.historyDigest || current.revision !== workspace.revision) return;
        es.getAll().onsuccess = all => { const decision = ownedAdmissionDecision(all.target.result, current, event); if (decision) { outcome = decision; return; } es.add(event); hs.add({ eventId: event.eventId, ownershipKey: current.ownershipKey, record, synced: false }); ws.put({ ...current, revision: current.revision + 1, historySequence: record.body.sequence, historyDigest: record.digest, checkpointPending: true }); outcome = 'ACCEPTED'; };
      };
      tx.oncomplete = () => resolve(outcome); tx.onabort = () => reject(tx.error || Error('STORAGE_UNAVAILABLE')); tx.onerror = () => reject(tx.error);
    });
    if (result === 'ACCEPTED') return { status: result, event, record };
    if (result !== 'RETRY') return { status: result };
  }
  throw Error('CONCURRENT_ADMISSION_RETRY');
}
export async function acknowledgeOwnedHistory(db, scope, row, outcome) {
  const key = ownershipKey(scope); return new Promise((resolve, reject) => { const tx = db.transaction(['ownedHistory', 'ownedEvents', 'ownedWorkspaces'], 'readwrite'), hs = tx.objectStore('ownedHistory'), es = tx.objectStore('ownedEvents'), ws = tx.objectStore('ownedWorkspaces');
    hs.get(row.eventId).onsuccess = e => { const current = e.target.result; if (!current || current.ownershipKey !== key || current.record.digest !== row.record.digest) { tx.abort(); return; } hs.put({ ...current, synced: true, syncResult: outcome }); };
    es.get(row.eventId).onsuccess = e => { if (e.target.result) es.put({ ...e.target.result, synced: true, syncResult: outcome }); };
    ws.get(key).onsuccess = e => { const current = e.target.result; if (!current) { tx.abort(); return; } ws.put({ ...current, status: current.status === 'ACTIVATED_LOCALLY' ? 'ACTIVATION_CONFIRMED' : current.status, lastSync: new Date().toISOString() }); };
    tx.oncomplete = resolve; tx.onabort = () => reject(tx.error || Error('ACKNOWLEDGEMENT_STORAGE_FAILED')); tx.onerror = () => reject(tx.error);
  });
}
export async function closeOwnedWorkspace(db, scope) {
  const before = await ownedSnapshot(db, scope), { workspace, identity } = before;
  if (!await verifyOwnedHistory(before) || workspace.closed) throw Error('HISTORY_INCONSISTENT_OR_CLOSED');
  const eventId = crypto.randomUUID(), record = await signHistoryEvent(identity, identity.privateKey, workspace.historySequence + 1, workspace.historyDigest, 'GATE_CLOSURE', { eventId, closed: true, ownershipId: workspace.ownershipId }, workspace.allocationRevision);
  return new Promise((resolve, reject) => { const tx = db.transaction(['ownedWorkspaces', 'ownedHistory'], 'readwrite'), ws = tx.objectStore('ownedWorkspaces'), hs = tx.objectStore('ownedHistory');
    ws.get(workspace.ownershipKey).onsuccess = e => { const current = e.target.result; if (!current || current.revision !== workspace.revision || current.historyDigest !== workspace.historyDigest || current.closed) { tx.abort(); return; } hs.add({ eventId, ownershipKey: workspace.ownershipKey, record, synced: false }); ws.put({ ...current, closed: true, revision: current.revision + 1, historySequence: record.body.sequence, historyDigest: record.digest, checkpointPending: true, checkpointDraft: null }); };
    tx.oncomplete = () => resolve(record); tx.onabort = () => reject(tx.error || Error('CONCURRENT_CLOSURE_RETRY')); tx.onerror = () => reject(tx.error);
  });
}
export async function prepareOwnedCheckpoint(db, scope) {
  const before = await ownedSnapshot(db, scope), { workspace, identity, events } = before;
  if (!await verifyOwnedHistory(before) || !workspace.closed || events.some(e => !e.synced) || before.history.some(h => !h.synced)) throw Error('CHECKPOINT_NOT_READY');
  if (workspace.checkpointDraft) return workspace.checkpointDraft;
  const checkpoint = makeCheckpoint(workspace, events), eventId = crypto.randomUUID();
  const record = await signHistoryEvent(identity, identity.privateKey, workspace.historySequence + 1, workspace.historyDigest, 'CHECKPOINT', { eventId, checkpoint }, workspace.allocationRevision);
  const draft = { checkpoint, eventId, sequence: record.body.sequence, digest: record.digest };
  return new Promise((resolve, reject) => { const tx = db.transaction(['ownedWorkspaces', 'ownedHistory'], 'readwrite'), ws = tx.objectStore('ownedWorkspaces'), hs = tx.objectStore('ownedHistory');
    ws.get(workspace.ownershipKey).onsuccess = e => { const current = e.target.result; if (!current || current.revision !== workspace.revision || current.historyDigest !== workspace.historyDigest || current.checkpointDraft) { tx.abort(); return; } hs.add({ eventId, ownershipKey: workspace.ownershipKey, record, synced: false }); ws.put({ ...current, historySequence: record.body.sequence, historyDigest: record.digest, checkpointDraft: draft }); };
    tx.oncomplete = () => resolve(draft); tx.onabort = () => reject(tx.error || Error('CONCURRENT_CHECKPOINT_RETRY')); tx.onerror = () => reject(tx.error);
  });
}
export async function acknowledgeOwnedCheckpoint(db, scope, draft) {
  const key = ownershipKey(scope); return new Promise((resolve, reject) => { const tx = db.transaction('ownedWorkspaces', 'readwrite'), ws = tx.objectStore('ownedWorkspaces'); ws.get(key).onsuccess = e => { const current = e.target.result; if (!current || current.checkpointDraft?.eventId !== draft.eventId || current.revision !== draft.checkpoint.revision) { tx.abort(); return; } ws.put({ ...current, checkpointDraft: null, checkpointPending: false, lastSync: new Date().toISOString() }); }; tx.oncomplete = resolve; tx.onabort = () => reject(tx.error || Error('CHECKPOINT_ACKNOWLEDGEMENT_FAILED')); tx.onerror = () => reject(tx.error); });
}
export { ownedAccounting };
