import { createHash } from 'node:crypto';
import { canonical } from './shared.js';
import { recoveryPoolAvailability } from './recovery-pool.js';
import { RECOVERY_AUTH_DEPARTURE, authorizePassengerRecovery, evaluatePassengerRecoveryEligibility, recoveryAuthorizationDigest } from './passenger-recovery/authorization.js';

const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const withoutKey = row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'claimKey'));
const retryableDomain = new Set(['AUTHORITATIVE_STATE_UNAVAILABLE', 'AUTHORIZATION_STATE_INCONSISTENT', 'INVALID_AUTHORIZATION_TIME', 'IDEMPOTENCY_STORE_FULL']);

function mapAuthoritativeRows(repo, eventRows, claimRows) {
  const state = { events: {}, claims: {}, conflicts: {}, checkpoints: {}, integrityAlerts: {}, transfers: {}, devices: {}, signedRecords: {}, recoveryCases: {}, replacementGrants: {}, passengerRecoveryAuthorizations: {}, passengerRecoveryOperations: {}, entitlementBindings: {}, capacityCommitments: {} };
  for (const row of eventRows) {
    if (typeof row.eventId !== 'string' || !row.event || typeof row.result?.status !== 'string') throw Error('AUTHORITATIVE_EVENT_MALFORMED');
    state.events[row.eventId] = { event: row.event, result: row.result, reconciledAt: row.reconciledAt ?? null };
  }
  for (const row of claimRows) {
    const key = row?.claimKey;
    if (typeof key !== 'string') throw Error('AUTHORITATIVE_CLAIM_MALFORMED');
    if (key.startsWith('CHECKPOINT#')) {
      if (!row.checkpoint || typeof row.checkpoint.departureId !== 'string') throw Error('AUTHORITATIVE_CHECKPOINT_MALFORMED');
      state.checkpoints[key.slice(11)] = row.checkpoint;
    } else if (key.startsWith('ALERT#')) {
      if (typeof row.departureId !== 'string') throw Error('AUTHORITATIVE_ALERT_MALFORMED');
      state.integrityAlerts[key.slice(6)] = { departureId: row.departureId, gateId: row.gateId, reason: row.reason };
    } else if (key.startsWith('TRANSFER#')) state.transfers[key.slice(9)] = withoutKey(row);
    else if (key.startsWith('DEVICE#')) state.devices[key.slice(7)] = withoutKey(row);
    else if (key.startsWith('HISTORY#')) {
      if (!row.record?.body || typeof row.result?.status !== 'string') throw Error('AUTHORITATIVE_HISTORY_MALFORMED');
      state.signedRecords[key.slice(8)] = { record: row.record, result: row.result, acceptedAt: row.acceptedAt };
    } else if (key.startsWith('RECOVERY#')) state.recoveryCases[key.slice(9)] = withoutKey(row);
    else if (key.startsWith('REPLACEMENT#')) {
      if (!row.payload?.grantId) throw Error('AUTHORITATIVE_GRANT_MALFORMED');
      state.replacementGrants[row.payload.grantId] = withoutKey(row);
    } else if (key.startsWith('AUTHZ#')) {
      if (row.schemaVersion !== 1 || row.authorizationId !== key.slice(6) || !Array.isArray(row.passengers) || !Array.isArray(row.groups) || !row.capacity) throw Error('AUTHORITATIVE_AUTHORIZATION_MALFORMED');
      state.passengerRecoveryAuthorizations[key.slice(6)] = withoutKey(row);
    } else if (key.startsWith('RECOVERYOP#')) {
      if (!row.operationId || !/^[0-9a-f]{64}$/.test(row.requestDigest || '') || !row.result) throw Error('AUTHORITATIVE_OPERATION_MALFORMED');
      state.passengerRecoveryOperations[key.slice(11)] = withoutKey(row);
    } else if (key.startsWith('ENTITLEMENTAUTH#')) {
      if (!row.passId || !row.departureId || !row.authorizationId || !row.operationId) throw Error('AUTHORITATIVE_ENTITLEMENT_BINDING_MALFORMED');
      state.entitlementBindings[key.slice(16)] = withoutKey(row);
    } else if (key.startsWith('CAPACITYCOMMIT#')) {
      if (!row.authorizationId || !Number.isSafeInteger(row.seats) || row.seats < 1 || row.owner !== 'CENTRAL_RECOVERY' || row.status !== 'COMMITTED') throw Error('AUTHORITATIVE_CAPACITY_COMMITMENT_MALFORMED');
      state.capacityCommitments[key.slice(15)] = withoutKey(row);
    } else if (key.startsWith('CONFLICT#') || key.startsWith('GATEDEVICE#') || key.startsWith('CHALLENGE#') || key.startsWith('RECOVERYDEVICE#') || key.startsWith('REPLACEMENTDEVICE#') || key.startsWith('REPLACEMENTENROLLMENT#') || key.startsWith('REPLACEMENTPOOL#') || key.startsWith('EVIDENCE#') || key.startsWith('RECOVERYPOOL#')) {
      // Auxiliary records are validated by their purpose-specific reader/condition.
    } else if (/^[^#]+#[^#]+$/.test(key)) state.claims[key] = { gateId: row.gateId, eventId: row.eventId, occurredAt: row.occurredAt };
    else throw Error('AUTHORITATIVE_RECORD_TYPE_UNKNOWN');
  }
  for (const row of Object.values(state.passengerRecoveryAuthorizations)) {
    const commitment = state.capacityCommitments[row.authorizationId];
    if (!commitment || commitment.seats !== row.capacity?.seats || commitment.departureId !== row.recoveryDepartureId) throw Error('CAPACITY_COMMITMENT_MISMATCH');
    for (const person of row.passengers) {
      const binding = state.entitlementBindings[`${person.originalDepartureId}#${person.passId}`];
      if (!binding || binding.authorizationId !== row.authorizationId || binding.operationId !== row.operationId) throw Error('ENTITLEMENT_BINDING_MISMATCH');
    }
  }
  for (const binding of Object.values(state.entitlementBindings)) {
    const auth = state.passengerRecoveryAuthorizations[binding.authorizationId];
    if (!auth || auth.operationId !== binding.operationId || !auth.passengers.some(p => p.passId === binding.passId && p.originalDepartureId === binding.departureId)) throw Error('ORPHAN_ENTITLEMENT_BINDING');
  }
  for (const commitment of Object.values(state.capacityCommitments)) {
    const auth = state.passengerRecoveryAuthorizations[commitment.authorizationId];
    if (!auth || auth.capacity.seats !== commitment.seats) throw Error('ORPHAN_CAPACITY_COMMITMENT');
  }
  return state;
}

function poolMatchesRecord(repo, state, pool) {
  const accounting = recoveryPoolAvailability(state, repo.authorizationConfig, RECOVERY_AUTH_DEPARTURE);
  return accounting.conserved && accounting.eligible && accounting.capacity === pool.capacity && accounting.available === pool.available && accounting.committed === pool.committed;
}

// Run only after all writers capable of changing these evidence records use the
// fenced repository protocol. The caller must establish that deployment
// cutover separately; this function never contacts AWS by itself.
export async function initializeRecoveryAuthorizationReadiness(repo, migrationCutoverVerified = false) {
  if (migrationCutoverVerified !== true) return { ready: false, errorCode: 'FENCED_WRITER_CUTOVER_REQUIRED' };
  const departures = [...new Set([...repo.authorizationConfig.departures.map(d => d.id), RECOVERY_AUTH_DEPARTURE])];
  if (departures.length > 20) return { ready: false, errorCode: 'EVIDENCE_SCOPE_INVALID' };
  const before = new Map();
  for (const id of departures) {
    const row = (await repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: `EVIDENCE#${id}` }, ConsistentRead: true })).Item;
    if (row && (row.schemaVersion !== 1 || !Number.isSafeInteger(row.revision) || row.revision < 0 || typeof row.ready !== 'boolean')) return { ready: false, errorCode: 'EVIDENCE_FENCE_MALFORMED' };
    before.set(id, row ?? null);
  }
  const [events, claims] = await Promise.all([repo.scanAll(repo.eventsTable), repo.scanAll(repo.claimsTable)]);
  for (const id of departures) {
    const after = (await repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: `EVIDENCE#${id}` }, ConsistentRead: true })).Item;
    const prior = before.get(id);
    if (prior ? after?.revision !== prior.revision : !!after) return { ready: false, errorCode: 'EVIDENCE_SNAPSHOT_UNSTABLE' };
  }
  let state;
  try { state = mapAuthoritativeRows(repo, events, claims); }
  catch { return { ready: false, errorCode: 'AUTHORITATIVE_STATE_INCONSISTENT' }; }
  const accounting = recoveryPoolAvailability(state, repo.authorizationConfig, RECOVERY_AUTH_DEPARTURE);
  if (!accounting.eligible || !accounting.conserved) return { ready: false, errorCode: 'CAPACITY_OWNERSHIP_INCONSISTENT' };
  const existingPool = (await repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: `RECOVERYPOOL#${RECOVERY_AUTH_DEPARTURE}` }, ConsistentRead: true })).Item;
  if (existingPool) {
    const beforePool = { capacity: existingPool.capacity, available: existingPool.available, committed: existingPool.committed };
    if (existingPool.schemaVersion !== 1 || existingPool.status !== 'READY' || existingPool.owner !== 'CENTRAL_RECOVERY' || existingPool.departureId !== RECOVERY_AUTH_DEPARTURE || !Number.isSafeInteger(existingPool.revision) || existingPool.revision < 0 || !poolMatchesRecord(repo, state, existingPool) || beforePool.available + beforePool.committed !== beforePool.capacity) return { ready: false, errorCode: 'RECOVERY_POOL_MALFORMED' };
  } else if (accounting.committed !== 0 || Object.keys(state.passengerRecoveryAuthorizations).length || Object.keys(state.capacityCommitments).length) return { ready: false, errorCode: 'RECOVERY_POOL_MIGRATION_INCONSISTENT' };
  const actions = [];
  for (const id of departures) {
    const prior = before.get(id), key = { claimKey: `EVIDENCE#${id}` };
    if (prior?.ready === true) actions.push(repo.evidenceFenceCondition(id, prior.revision));
    else actions.push({ Update: { TableName: repo.claimsTable, Key: key, UpdateExpression: 'SET schemaVersion = if_not_exists(schemaVersion, :schema), ready = :true, #revision = if_not_exists(#revision, :zero)', ConditionExpression: prior ? 'schemaVersion = :schema AND #revision = :revision AND ready = :false' : 'attribute_not_exists(claimKey)', ExpressionAttributeNames: { '#revision': 'revision' }, ExpressionAttributeValues: { ':schema': 1, ...(prior ? { ':revision': prior.revision } : {}), ':zero': 0, ':true': true, ':false': false } } });
  }
  if (existingPool) actions.push({ ConditionCheck: { TableName: repo.claimsTable, Key: { claimKey: `RECOVERYPOOL#${RECOVERY_AUTH_DEPARTURE}` }, ConditionExpression: 'schemaVersion = :schema AND #status = :ready AND revision = :revision AND #available = :available AND #committed = :committed AND #capacity = :capacity', ExpressionAttributeNames: { '#status': 'status', '#available': 'available', '#committed': 'committed', '#capacity': 'capacity' }, ExpressionAttributeValues: { ':schema': 1, ':ready': 'READY', ':revision': existingPool.revision, ':available': existingPool.available, ':committed': existingPool.committed, ':capacity': existingPool.capacity } } });
  else actions.push({ Put: { TableName: repo.claimsTable, Item: { claimKey: `RECOVERYPOOL#${RECOVERY_AUTH_DEPARTURE}`, schemaVersion: 1, departureId: RECOVERY_AUTH_DEPARTURE, owner: 'CENTRAL_RECOVERY', capacity: accounting.capacity, available: accounting.capacity, committed: 0, revision: 0, status: 'READY' }, ConditionExpression: 'attribute_not_exists(claimKey)' } });
  try {
    repo.validateRecoveryTransaction(actions);
    await repo.db.transactWrite({ TransactItems: actions });
    return { ready: true, departures, pool: existingPool ? withoutKey(existingPool) : { departureId: RECOVERY_AUTH_DEPARTURE, owner: 'CENTRAL_RECOVERY', capacity: accounting.capacity, available: accounting.capacity, committed: 0, revision: 0, status: 'READY' } };
  } catch (error) {
    if (repo.isConditionalTransactionError(error)) return { ready: false, errorCode: 'READINESS_CONCURRENT_CHANGE' };
    throw error;
  }
}

export async function readRecoveryAuthorizationSnapshot(repo, entitlements) {
  const originalDepartures = [...new Set((entitlements || []).map(x => x?.envelope?.payload?.departureId).filter(x => typeof x === 'string'))];
  if (!originalDepartures.length || originalDepartures.length > 20) return { errorCode: 'EVIDENCE_SCOPE_INVALID' };
  const departureIds = [...new Set([...originalDepartures, RECOVERY_AUTH_DEPARTURE])];
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = new Map();
    for (const departureId of departureIds) {
      const fence = (await repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: `EVIDENCE#${departureId}` }, ConsistentRead: true })).Item;
      if (fence?.schemaVersion !== 1 || fence.ready !== true || !Number.isSafeInteger(fence.revision) || fence.revision < 0) return { errorCode: 'EVIDENCE_FENCE_NOT_READY' };
      before.set(departureId, fence.revision);
    }
    const readiness = await repo.recoveryReadiness();
    if (!readiness.ready) return { errorCode: 'RECOVERY_AUTHORIZATION_NOT_READY', reasonCodes: readiness.reasonCodes };
    const [events, claims] = await Promise.all([repo.scanAll(repo.eventsTable), repo.scanAll(repo.claimsTable)]);
    let stable = true;
    for (const departureId of departureIds) {
      const fence = (await repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: `EVIDENCE#${departureId}` }, ConsistentRead: true })).Item;
      if (fence?.schemaVersion !== 1 || fence.ready !== true || fence.revision !== before.get(departureId)) stable = false;
    }
    if (!stable) continue;
    let state;
    try { state = mapAuthoritativeRows(repo, events, claims); }
    catch { return { errorCode: 'AUTHORITATIVE_STATE_INCONSISTENT' }; }
    if (!poolMatchesRecord(repo, state, readiness.pool)) return { errorCode: 'CAPACITY_OWNERSHIP_INCONSISTENT' };
    return { state, fences: before, pool: readiness.pool, originalDepartures };
  }
  return { errorCode: 'EVIDENCE_SNAPSHOT_UNSTABLE' };
}

export const evidenceRevision = (fences, envelope) => {
  const departureId = envelope?.payload?.departureId, passId = envelope?.payload?.passId, revision = fences.get(departureId);
  if (!Number.isSafeInteger(revision)) throw Error('EVIDENCE_FENCE_NOT_READY');
  return digest({ departureId, passId, revision });
};

export const capacityRevision = pool => digest({ departureId: pool.departureId, capacity: pool.capacity, available: pool.available, committed: pool.committed, revision: pool.revision, status: pool.status });

export async function evaluateRecoveryEligibility(repo, input, issuerPublicKey, now) {
  const snapshot = await readRecoveryAuthorizationSnapshot(repo, input?.entitlements);
  if (snapshot.errorCode) return { accepted: false, errorCode: snapshot.errorCode, reasonCodes: snapshot.reasonCodes || [] };
  return evaluatePassengerRecoveryEligibility(snapshot.state, input, issuerPublicKey, {
    config: repo.authorizationConfig, now,
    evidenceRevisionFor: (_state, envelope) => evidenceRevision(snapshot.fences, envelope),
    capacityRevisionFor: () => capacityRevision(snapshot.pool)
  });
}

function persistableDomainRejection(result) { return !result.accepted && !retryableDomain.has(result.errorCode) && result.errorCode !== 'OPERATION_ID_CONFLICT'; }

export async function getRecoveryAuthorization(repo, authorizationId) {
  if (typeof authorizationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(authorizationId)) return null;
  const row = (await repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: `AUTHZ#${authorizationId}` }, ConsistentRead: true })).Item;
  if (!row) return null;
  if (row.schemaVersion !== 1 || row.authorizationId !== authorizationId || typeof row.operationId !== 'string' || !Array.isArray(row.passengers) || !row.capacity || !Array.isArray(row.groups)) return { accepted: false, errorCode: 'AUTHORIZATION_STATE_INCONSISTENT' };
  const authorization = Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'claimKey' && key !== 'schemaVersion'));
  const op = (await repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: `RECOVERYOP#${authorization.operationId}` }, ConsistentRead: true })).Item;
  const [commit, ...bindings] = await Promise.all([
    repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: `CAPACITYCOMMIT#${authorizationId}` }, ConsistentRead: true }),
    ...authorization.passengers.map(person => repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: `ENTITLEMENTAUTH#${person.originalDepartureId}#${person.passId}` }, ConsistentRead: true }))
  ]);
  if (!op || op.authorizationId !== authorizationId || op.requestDigest !== authorization.requestDigest || canonical(op.result) !== canonical({ accepted: true, ...authorization }) || commit.Item?.authorizationId !== authorizationId || commit.Item?.departureId !== authorization.recoveryDepartureId || commit.Item?.seats !== authorization.capacity?.seats || commit.Item?.status !== 'COMMITTED' || bindings.some((x, index) => x.Item?.authorizationId !== authorizationId || x.Item?.operationId !== authorization.operationId || x.Item?.passId !== authorization.passengers[index].passId || x.Item?.departureId !== authorization.passengers[index].originalDepartureId)) return { accepted: false, errorCode: 'AUTHORIZATION_STATE_INCONSISTENT' };
  return { accepted: true, ...authorization };
}

export function buildAuthorizationTransaction(repo, input, committed, snapshot, requestDigest) {
  const row = snapshot.state.passengerRecoveryAuthorizations[committed.authorizationId];
  if (!row || row.passengers.length !== row.capacity.seats) throw Error('AUTHORIZATION_STATE_INCONSISTENT');
  // Original signed envelopes are revalidation material for local pass issuance;
  // they are not part of the public authorization record or AWS receipt.
  const persistedRow = structuredClone(row);
  for (const person of persistedRow.passengers) delete person.originalEnvelope;
  const actions = [...[...snapshot.fences].map(([id, revision]) => repo.evidenceFenceCondition(id, revision))];
  actions.push({ Update: { TableName: repo.claimsTable, Key: { claimKey: `RECOVERYPOOL#${RECOVERY_AUTH_DEPARTURE}` }, UpdateExpression: 'SET #available = #available - :seats, #committed = #committed + :seats, revision = revision + :one', ConditionExpression: 'schemaVersion = :schema AND #status = :ready AND revision = :revision AND #available >= :seats AND #committed = :committed AND #capacity = :capacity', ExpressionAttributeNames: { '#status': 'status', '#available': 'available', '#committed': 'committed', '#capacity': 'capacity' }, ExpressionAttributeValues: { ':schema': 1, ':ready': 'READY', ':revision': snapshot.pool.revision, ':seats': row.capacity.seats, ':committed': snapshot.pool.committed, ':capacity': snapshot.pool.capacity, ':one': 1 } } });
  actions.push({ Put: { TableName: repo.claimsTable, Item: { claimKey: `AUTHZ#${row.authorizationId}`, ...persistedRow }, ConditionExpression: 'attribute_not_exists(claimKey)' } });
  for (const person of row.passengers) actions.push({ Put: { TableName: repo.claimsTable, Item: { claimKey: `ENTITLEMENTAUTH#${person.originalDepartureId}#${person.passId}`, departureId: person.originalDepartureId, passId: person.passId, authorizationId: row.authorizationId, operationId: row.operationId }, ConditionExpression: 'attribute_not_exists(claimKey)' } });
  actions.push({ Put: { TableName: repo.claimsTable, Item: { claimKey: `CAPACITYCOMMIT#${row.authorizationId}`, authorizationId: row.authorizationId, departureId: RECOVERY_AUTH_DEPARTURE, owner: 'CENTRAL_RECOVERY', seats: row.capacity.seats, poolRevision: snapshot.pool.revision + 1, status: 'COMMITTED' }, ConditionExpression: 'attribute_not_exists(claimKey)' } });
  actions.push({ Put: { TableName: repo.claimsTable, Item: { claimKey: `RECOVERYOP#${input.operationId}`, operationId: input.operationId, requestDigest, authorizationId: row.authorizationId, result: committed }, ConditionExpression: 'attribute_not_exists(claimKey)' } });
  return actions;
}

export function buildRejectionTransaction(repo, input, requestDigest, result, snapshot) {
  if (!persistableDomainRejection(result)) return null;
  const actions = [...[...snapshot.fences].map(([id, revision]) => repo.evidenceFenceCondition(id, revision))];
  actions.push({ ConditionCheck: { TableName: repo.claimsTable, Key: { claimKey: `RECOVERYPOOL#${RECOVERY_AUTH_DEPARTURE}` }, ConditionExpression: 'schemaVersion = :schema AND #status = :ready AND revision = :revision AND #available = :available AND #committed = :committed', ExpressionAttributeNames: { '#status': 'status', '#available': 'available', '#committed': 'committed' }, ExpressionAttributeValues: { ':schema': 1, ':ready': 'READY', ':revision': snapshot.pool.revision, ':available': snapshot.pool.available, ':committed': snapshot.pool.committed } } });
  actions.push({ Put: { TableName: repo.claimsTable, Item: { claimKey: `RECOVERYOP#${input.operationId}`, operationId: input.operationId, requestDigest, authorizationId: null, result }, ConditionExpression: 'attribute_not_exists(claimKey)' } });
  return actions;
}

export async function authorizeRecovery(repo, input, issuerPublicKey, at) {
  let requestDigest;
  try { requestDigest = recoveryAuthorizationDigest(input); } catch { return { accepted: false, errorCode: 'MALFORMED_RECOVERY_AUTHORIZATION' }; }
  if (typeof input?.operationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.operationId)) return { accepted: false, errorCode: 'MALFORMED_RECOVERY_AUTHORIZATION' };
  const operationKey = `RECOVERYOP#${input.operationId}`;
  const readOperation = async () => (await repo.db.get({ TableName: repo.claimsTable, Key: { claimKey: operationKey }, ConsistentRead: true })).Item;
  const responseFor = row => row.requestDigest === requestDigest ? { ...row.result, retry: true } : { accepted: false, errorCode: 'OPERATION_ID_CONFLICT' };
  const prior = await readOperation();
  if (prior) {
    if (prior.operationId !== input.operationId || !/^[0-9a-f]{64}$/.test(prior.requestDigest || '') || typeof prior.result?.accepted !== 'boolean' || prior.result.accepted && (!prior.authorizationId || prior.result.authorizationId !== prior.authorizationId) || !prior.result.accepted && (prior.authorizationId !== null || typeof prior.result.errorCode !== 'string')) return { accepted: false, errorCode: 'AUTHORIZATION_STATE_INCONSISTENT' };
    if (prior.requestDigest !== requestDigest) return { accepted: false, errorCode: 'OPERATION_ID_CONFLICT' };
    if (prior.result.accepted) { const status = await getRecoveryAuthorization(repo, prior.authorizationId); if (!status?.accepted) return status ?? { accepted: false, errorCode: 'AUTHORIZATION_STATE_INCONSISTENT' }; }
    return responseFor(prior);
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const snapshot = await readRecoveryAuthorizationSnapshot(repo, input?.entitlements);
    if (snapshot.errorCode) return { accepted: false, errorCode: snapshot.errorCode, reasonCodes: snapshot.reasonCodes || [] };
    const result = authorizePassengerRecovery(snapshot.state, input, issuerPublicKey, {
      config: repo.authorizationConfig, now: Date.parse(at), at,
      evidenceRevisionFor: (_state, envelope) => evidenceRevision(snapshot.fences, envelope),
      capacityRevisionFor: () => capacityRevision(snapshot.pool)
    });
    const actions = result.accepted ? buildAuthorizationTransaction(repo, input, result, snapshot, requestDigest) : buildRejectionTransaction(repo, input, requestDigest, result, snapshot);
    if (!actions) return result;
    try {
      try { repo.validateRecoveryTransaction(actions); }
      catch (error) {
        if (error.code === 'RECOVERY_TRANSACTION_TOO_LARGE' || error.code === 'RECOVERY_TRANSACTION_ITEM_TOO_LARGE') return { accepted: false, errorCode: 'RECOVERY_TRANSACTION_TOO_LARGE', operationId: input.operationId };
        return { accepted: false, errorCode: error.code || 'INVALID_TRANSACTION_ACTION' };
      }
      await repo.db.transactWrite({ TransactItems: actions });
      return result;
    } catch (error) {
      const stored = await readOperation();
      if (stored) return responseFor(stored);
      if (repo.isAmbiguousTransactionError(error)) return { accepted: false, errorCode: 'AUTHORIZATION_OUTCOME_UNKNOWN', operationId: input.operationId };
      if (repo.isTransientTransactionError(error)) continue;
      if (repo.isConditionalTransactionError(error)) continue;
      throw error;
    }
  }
  return { accepted: false, errorCode: 'RECOVERY_TRANSACTION_RETRY_EXHAUSTED', operationId: input.operationId };
}
