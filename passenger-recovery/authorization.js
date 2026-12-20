import { createHash, randomUUID } from 'node:crypto';
import { CONFIG, RECOVERY_DEMO_CONFIG } from '../config.js';
import { canonical } from '../shared.js';
import { verifyRecoveryPlan } from './verify.js';
import { validateRecoveryNetwork } from '../passenger-recovery.js';
import { resolveEntitlement } from '../entitlement-resolution.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { configurationIdentity as recoveryConfigurationIdentity, historicalConfiguration } from '../v5/configuration-identity.js';

export const RECOVERY_AUTHORIZATION_STATUS = 'AUTHORIZED_CAPACITY_COMMITTED';
export const RECOVERY_PASS_STATUS = 'NOT_ISSUED';
export const RECOVERY_AUTH_DEPARTURE = 'DEMO-RECOVERY-001';
const MAX_OPERATION_RECEIPTS = 10000;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const syntheticId = value => typeof value === 'string' && /^PAX-[A-Z0-9][A-Z0-9_-]{0,59}$/.test(value);
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex');
export const recoveryAuthorizationDigest = input => hash(canonical(input));

function maps(state) {
  state.passengerRecoveryAuthorizations ||= {};
  state.passengerRecoveryOperations ||= {};
  return state;
}

function evidenceRevision(state, envelope) {
  const p = envelope?.payload, departureId = p?.departureId, passId = p?.passId;
  return hash({ departureId, passId,
    events: Object.values(state.events || {}).filter(x => x.event?.departureId === departureId),
    claims: Object.entries(state.claims || {}).filter(([key]) => key.startsWith(`${departureId}#${passId}`)),
    devices: Object.values(state.devices || {}).filter(x => x.departureId === departureId),
    signedRecords: Object.values(state.signedRecords || {}).filter(x => x.record?.body?.departureId === departureId),
    checkpoints: Object.entries(state.checkpoints || {}).filter(([key]) => key.startsWith(`${departureId}#`)),
    integrityAlerts: Object.values(state.integrityAlerts || {}).filter(x => x.departureId === departureId)
  });
}

export function recoveryCapacityRevision(state, config, departureId = RECOVERY_AUTH_DEPARTURE) {
  const pool = recoveryPoolAvailability(state, config, departureId);
  return hash({ pool: { departureId: pool.departureId, capacity: pool.capacity, available: pool.available, committed: pool.committed, eligible: pool.eligible, reasonCodes: pool.reasonCodes, conserved: pool.conserved },
    grants: Object.values(state.replacementGrants || {}).filter(x => x.payload?.departureId === departureId),
    authorizations: Object.values(state.passengerRecoveryAuthorizations || {}).filter(x => x.recoveryDepartureId === departureId)
  });
}

export function validateRecoveryAuthorizationLedger(state, config) {
  const records = state.passengerRecoveryAuthorizations ?? {}, operations = state.passengerRecoveryOperations ?? {};
  if (!records || Array.isArray(records) || typeof records !== 'object' || !operations || Array.isArray(operations) || typeof operations !== 'object') return false;
  const seenPasses = new Set(), seenPassengers = new Set();
  for (const [id, row] of Object.entries(records)) {
    if (id !== row?.authorizationId || !uuid(id) || row.status !== RECOVERY_AUTHORIZATION_STATUS || ![RECOVERY_PASS_STATUS, 'ISSUED'].includes(row.passStatus) || !Array.isArray(row.passengers) || !row.passengers.length || !Array.isArray(row.groups) || row.capacity?.owner !== 'CENTRAL_RECOVERY' || row.capacity.seats !== row.passengers.length || row.capacity.departureId !== row.recoveryDepartureId || typeof row.requestDigest !== 'string' || !row.commitRevision) return false;
    if (row.configurationIdentity) {
      let historical;
      try { historical = historicalConfiguration(state, row.configurationIdentity); } catch { return false; }
      if (row.configurationIdentity.departureId !== row.recoveryDepartureId || !historical.departures.some(d => d.id === row.recoveryDepartureId && Number.isSafeInteger(d.recoveryPool) && d.recoveryPool > 0)) return false;
      try { if (!recoveryPoolAvailability(state, historical, row.recoveryDepartureId).conserved) return false; } catch { return false; }
    } else if (row.recoveryDepartureId !== RECOVERY_AUTH_DEPARTURE) return false;
    const groupMembers = new Set(), authorizedMembers = new Set();
    for (const group of row.groups) {
      if (!group || !['KEEP_TOGETHER', 'SPLIT_ALLOWED'].includes(group.groupPolicy) || !Array.isArray(group.passengerIds) || !Array.isArray(group.authorizedPassengerIds) || !Array.isArray(group.unassignedPassengerIds) || new Set(group.passengerIds).size !== group.passengerIds.length || new Set(group.authorizedPassengerIds).size !== group.authorizedPassengerIds.length || new Set(group.unassignedPassengerIds).size !== group.unassignedPassengerIds.length) return false;
      if (group.passengerIds.some(p => groupMembers.has(p))) return false;
      group.passengerIds.forEach(p => groupMembers.add(p));
      if (group.authorizedPassengerIds.some(p => !group.passengerIds.includes(p) || group.unassignedPassengerIds.includes(p) || authorizedMembers.has(p)) || group.unassignedPassengerIds.some(p => !group.passengerIds.includes(p))) return false;
      if (group.authorizedPassengerIds.length + group.unassignedPassengerIds.length !== group.passengerIds.length) return false;
      if (group.groupPolicy === 'KEEP_TOGETHER' && group.authorizedPassengerIds.length && group.authorizedPassengerIds.length !== group.passengerIds.length) return false;
      group.authorizedPassengerIds.forEach(p => authorizedMembers.add(p));
    }
    if (authorizedMembers.size !== row.passengers.length || row.passengers.some(p => !authorizedMembers.has(p.passengerId) || !row.groups.some(g => g.requestId === p.groupId && g.groupPolicy === p.groupPolicy && g.authorizedPassengerIds.includes(p.passengerId)))) return false;
    for (const person of row.passengers) {
      if (!syntheticId(person.passengerId) || !person.passId || person.recoveryDepartureId !== row.recoveryDepartureId || seenPasses.has(person.passId) || seenPassengers.has(person.passengerId) || person.entitlementStatus !== 'PROVABLY_INACTIVE') return false;
      if (person.originalEnvelope !== undefined && (person.originalEnvelope?.payload?.passId !== person.passId || person.originalEnvelope?.payload?.departureId !== person.originalDepartureId || person.originalEnvelope?.payload?.recoveryPassengerId !== person.passengerId || typeof person.originalEnvelope.signature !== 'string')) return false;
      seenPasses.add(person.passId); seenPassengers.add(person.passengerId);
    }
    const operation = operations[row.operationId];
    if (!operation || operation.authorizationId !== id || operation.requestDigest !== row.requestDigest || canonical(operation.result) !== canonical({ accepted: true, ...publicAuthorization(row) })) return false;
    if (row.configurationIdentity && (canonical(row.capacity.configurationIdentity) !== canonical(row.configurationIdentity) || canonical(operation.configurationIdentity) !== canonical(row.configurationIdentity) || row.passengers.some(p => canonical(p.configurationIdentity) !== canonical(row.configurationIdentity)))) return false;
  }
  for (const [operationId, operation] of Object.entries(operations)) {
    if (!uuid(operationId) || operation.operationId !== operationId || !/^[0-9a-f]{64}$/.test(operation.requestDigest || '') || !operation.result || typeof operation.result.accepted !== 'boolean') return false;
    if (operation.authorizationId === null) { if (operation.result.accepted !== false || typeof operation.result.errorCode !== 'string') return false; }
    else if (records[operation.authorizationId]?.operationId !== operationId || operation.result.accepted !== true) return false;
  }
  try {
    const departures = new Set([RECOVERY_AUTH_DEPARTURE, ...Object.values(records).map(row => row.recoveryDepartureId)]);
    return [...departures].every(id => config.departures.some(d => d.id === id) && recoveryPoolAvailability(state, config, id).conserved);
  } catch { return false; }
}

function publicAuthorization(row) {
  return { authorizationId: row.authorizationId, operationId: row.operationId, requestDigest: row.requestDigest, status: row.status, passStatus: row.passStatus, recoveryDepartureId: row.recoveryDepartureId, passengers: row.passengers.map(p => ({ passengerId: p.passengerId, originalDepartureId: p.originalDepartureId, passId: p.passId, recoveryDepartureId: p.recoveryDepartureId, groupId: p.groupId, groupPolicy: p.groupPolicy, entitlementStatus: p.entitlementStatus, evidenceReferences: [...p.evidenceReferences], evidenceRevision: p.evidenceRevision, ...(p.configurationIdentity ? { configurationIdentity:p.configurationIdentity } : {}) })), groups: row.groups.map(g => ({ ...g, passengerIds: [...g.passengerIds], authorizedPassengerIds: [...g.authorizedPassengerIds], unassignedPassengerIds: [...g.unassignedPassengerIds] })), capacity: row.capacity, evidence: row.evidence, commitRevision: row.commitRevision, committedAt: row.committedAt, ...(row.configurationIdentity ? { configurationIdentity:row.configurationIdentity } : {}) };
}

function reject(errorCode, details = {}) { return { accepted: false, errorCode, ...details }; }

export function evaluatePassengerRecoveryEligibility(state, input, issuerPublicKey, { config = CONFIG, now = Date.now(), evidenceRevisionFor = null, capacityRevisionFor = null } = {}) {
  try {
    if (!Number.isFinite(now)) return reject('INVALID_EVALUATION_TIME');
    if (!validLedger(state, config)) return reject('AUTHORIZATION_STATE_INCONSISTENT');
    if (!input || !Array.isArray(input.entitlements) || input.entitlements.length > 20) return reject('MALFORMED_ELIGIBILITY_REQUEST');
    const recoveryDepartureId = input.recoveryDepartureId ?? RECOVERY_AUTH_DEPARTURE;
    if (recoveryDepartureId !== RECOVERY_AUTH_DEPARTURE && (config?.schema !== 'YATRASEAL_V5_DURABLE_DEPARTURES' || !config.departures?.some(d => d.id === recoveryDepartureId && Number.isSafeInteger(d.recoveryPool) && d.recoveryPool > 0))) return reject('UNSUPPORTED_RECOVERY_DESTINATION');
    const pool = recoveryPoolAvailability(state, config, recoveryDepartureId);
    const entitlements = input.entitlements.map(item => {
      if (!syntheticId(item?.passengerId)) return { passengerId: item?.passengerId ?? null, status: 'UNVERIFIABLE', reasonCodes: ['INVALID_SYNTHETIC_PASSENGER_ID'], evidenceRevision: null };
      const evidenceRev = evidenceRevisionFor ? evidenceRevisionFor(state, item.envelope) : evidenceRevision(state, item.envelope);
      const decision = resolveEntitlement(item.envelope, issuerPublicKey, state, { config, now });
      if (item.envelope?.payload?.recoveryPassengerId !== item.passengerId) return { passengerId: item.passengerId, status: 'UNVERIFIABLE', reasonCodes: ['SIGNED_PASSENGER_BINDING_MISMATCH'], evidenceRevision: evidenceRev, decision };
      return { passengerId: item.passengerId, status: decision.status, reasonCodes: decision.reasonCodes, evidenceReferences: decision.evidenceReferences, evidenceRevision: evidenceRev, scopeResults: decision.scopeResults ?? [] };
    });
    return { accepted: true, recoveryDepartureId, ...(config?.schema==='YATRASEAL_V5_DURABLE_DEPARTURES'?{configurationIdentity:recoveryConfigurationIdentity(config,recoveryDepartureId)}:{}), capacity: { ...pool, revision: capacityRevisionFor ? capacityRevisionFor(state, recoveryDepartureId) : recoveryCapacityRevision(state, config, recoveryDepartureId) }, entitlements };
  } catch {
    return reject('AUTHORITATIVE_STATE_UNAVAILABLE');
  }
}

function validateInputShape(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !uuid(input.operationId) || !/^[0-9a-f]{64}$/.test(input.expectedCapacityRevision || '') || !input.proposal || typeof input.proposal !== 'object' || !Array.isArray(input.entitlements) || input.entitlements.length > 20 || !input.proposal.evidenceRevisions || typeof input.proposal.evidenceRevisions !== 'object') return 'MALFORMED_RECOVERY_AUTHORIZATION';
  try { if (Buffer.byteLength(canonical(input)) > 32768) return 'AUTHORIZATION_REQUEST_TOO_LARGE'; } catch { return 'MALFORMED_RECOVERY_AUTHORIZATION'; }
  const { network, requests, plan } = input.proposal;
  if (!Array.isArray(requests) || !plan || typeof plan !== 'object' || !network || !Array.isArray(network.departures)) return 'MALFORMED_RECOVERY_PROPOSAL';
  const members = requests.flatMap(r => Array.isArray(r?.passengerIds) ? r.passengerIds : []);
  if (new Set(members).size !== members.length) return 'DUPLICATE_GROUP_MEMBER';
  try { validateRecoveryNetwork(network, requests); } catch { return 'INVALID_RECOVERY_PROPOSAL'; }
  if (Object.keys(plan.memberAssignments || {}).length !== members.length || members.some(id => !Object.hasOwn(plan.memberAssignments || {}, id))) return 'INVALID_ASSIGNMENT_SHAPE';
  if (Object.keys(plan.memberAssignments || {}).some(id => !members.includes(id))) return 'INVALID_ASSIGNMENT_SHAPE';
  if (new Set(input.entitlements.map(x => x?.passengerId)).size !== input.entitlements.length) return 'DUPLICATE_ENTITLEMENT_MEMBER';
  return null;
}

function validLedger(state, config) {
  return validateRecoveryAuthorizationLedger(state, config);
}

export function authorizePassengerRecovery(state, input, issuerPublicKey, { config = CONFIG, now = Date.now(), at = new Date(now).toISOString(), evidenceRevisionFor = null, capacityRevisionFor = null, configurationIdentity = null, supportedDeparture = RECOVERY_AUTH_DEPARTURE } = {}) {
  maps(state);
  if (!Number.isFinite(now) || !Number.isFinite(Date.parse(at))) return reject('INVALID_AUTHORIZATION_TIME');
  if (!validLedger(state, config)) return reject('AUTHORIZATION_STATE_INCONSISTENT');
  let requestDigest;
  try { const serialized = canonical(input); if (Buffer.byteLength(serialized) > 32768) return reject('AUTHORIZATION_REQUEST_TOO_LARGE'); requestDigest = hash(serialized); }
  catch { return reject('MALFORMED_RECOVERY_AUTHORIZATION'); }
  const operationId = input?.operationId;
  const prior = uuid(operationId) ? state.passengerRecoveryOperations[operationId] : null;
  if (prior) return prior.requestDigest === requestDigest ? { ...prior.result, retry: true } : reject('OPERATION_ID_CONFLICT');
  const rejectOperation = result => {
    if (!uuid(operationId)) return result;
    if (Object.keys(state.passengerRecoveryOperations).length >= MAX_OPERATION_RECEIPTS) return reject('IDEMPOTENCY_STORE_FULL');
    state.passengerRecoveryOperations[operationId] = { operationId, requestDigest, authorizationId: null, result };
    return result;
  };
  const malformed = validateInputShape(input);
  if (malformed) return rejectOperation(reject(malformed));
  if (Object.keys(state.passengerRecoveryOperations).length >= MAX_OPERATION_RECEIPTS) return reject('IDEMPOTENCY_STORE_FULL');
  if (supportedDeparture !== RECOVERY_AUTH_DEPARTURE && (!configurationIdentity || !input.expectedConfigurationIdentity || canonical(input.expectedConfigurationIdentity) !== canonical(configurationIdentity))) return rejectOperation(reject('STALE_CONFIGURATION_IDENTITY'));

  const pool = recoveryPoolAvailability(state, config, supportedDeparture);
  if (!pool.eligible || !pool.conserved) return rejectOperation(reject('RECOVERY_POOL_INELIGIBLE', { reasonCodes: pool.reasonCodes }));
  const actualCapacityRevision = capacityRevisionFor ? capacityRevisionFor(state, supportedDeparture) : recoveryCapacityRevision(state, config, supportedDeparture);
  if (input.expectedCapacityRevision !== actualCapacityRevision) return rejectOperation(reject('STALE_CAPACITY_REVISION', { currentCapacityRevision: actualCapacityRevision }));

  const assignment = input.proposal.plan.memberAssignments || {};
  const assigned = Object.entries(assignment).filter(([, departureId]) => departureId !== null && departureId !== undefined);
  if (!assigned.length) return rejectOperation(reject('NO_AUTHORIZABLE_ASSIGNMENTS'));
  if (assigned.some(([, departureId]) => departureId !== supportedDeparture)) return rejectOperation(reject('UNSUPPORTED_RECOVERY_DESTINATION'));
  if (assigned.length > pool.available) return rejectOperation(reject('INSUFFICIENT_CONFIRMED_CAPACITY', { available: pool.available, requested: assigned.length }));
  const networkDeparture = input.proposal.network.departures.find(d => d.id === supportedDeparture);
  if (!networkDeparture) return rejectOperation(reject('RECOVERY_DEPARTURE_MISSING'));
  const authoritativeNetwork = { ...input.proposal.network, departures: input.proposal.network.departures.map(d => d.id === supportedDeparture ? { ...d, status: 'CONFIRMED', capacity: pool.available, confirmed: pool.available, used: 0 } : d) };
  const verified = verifyRecoveryPlan(authoritativeNetwork, input.proposal.requests, input.proposal.plan, input.proposal.weights);
  if (!verified.valid) return rejectOperation(reject('PLAN_VERIFICATION_FAILED', { reasonCodes: verified.failures }));
  if (verified.used[supportedDeparture] !== assigned.length) return rejectOperation(reject('INVALID_ASSIGNMENT_SHAPE'));

  const assignedIds = new Set(assigned.map(([id]) => id));
  const groups = [];
  for (const request of input.proposal.requests) {
    const chosen = request.passengerIds.filter(id => assignedIds.has(id));
    const other = request.passengerIds.filter(id => assignment[id] && assignment[id] !== supportedDeparture);
    if (other.length) return rejectOperation(reject('UNSUPPORTED_RECOVERY_DESTINATION'));
    if ((request.groupPolicy ?? 'KEEP_TOGETHER') === 'KEEP_TOGETHER' && chosen.length && chosen.length !== request.passengerIds.length) return rejectOperation(reject('MANDATORY_GROUP_PARTIAL'));
    if (!chosen.length) continue;
    groups.push({ requestId: request.id, originalDepartureId: request.originalDepartureId, groupPolicy: request.groupPolicy ?? 'KEEP_TOGETHER', passengerIds: [...request.passengerIds], authorizedPassengerIds: chosen, unassignedPassengerIds: request.passengerIds.filter(id => !assignedIds.has(id)) });
  }
  if (groups.flatMap(g => g.authorizedPassengerIds).length !== assigned.length) return rejectOperation(reject('INVALID_ASSIGNMENT_SHAPE'));
  const supplied = new Map(input.entitlements.map(e => [e.passengerId, e]));
  if (supplied.size !== assigned.length || assigned.some(([id]) => !supplied.has(id))) return rejectOperation(reject('ENTITLEMENT_SET_MISMATCH'));
  const people = [];
  for (const group of groups) for (const passengerId of group.authorizedPassengerIds) {
    const item = supplied.get(passengerId), payload = item.envelope?.payload;
    if (!syntheticId(passengerId) || payload?.recoveryPassengerId !== passengerId || payload?.departureId !== group.originalDepartureId) return rejectOperation(reject('SIGNED_PASSENGER_BINDING_MISMATCH', { passengerId }));
    const currentRevision = evidenceRevisionFor ? evidenceRevisionFor(state, item.envelope) : evidenceRevision(state, item.envelope);
    if (input.proposal.evidenceRevisions[passengerId] !== currentRevision) return rejectOperation(reject('STALE_ENTITLEMENT_EVIDENCE', { passengerId, currentEvidenceRevision: currentRevision }));
    const decision = resolveEntitlement(item.envelope, issuerPublicKey, state, { config, now });
    if (decision.status !== 'PROVABLY_INACTIVE') return rejectOperation(reject(decision.status === 'CONSUMED' ? 'ORIGINAL_ENTITLEMENT_CONSUMED' : decision.status === 'ACTIVE' ? 'ORIGINAL_ENTITLEMENT_ACTIVE' : decision.status === 'UNVERIFIABLE' ? 'ORIGINAL_ENTITLEMENT_UNVERIFIABLE' : 'ORIGINAL_ENTITLEMENT_UNCERTAIN', { passengerId, reasonCodes: decision.reasonCodes, evidenceReferences: decision.evidenceReferences }));
    if (Object.values(state.passengerRecoveryAuthorizations).some(row => row.passengers.some(p => p.passId === payload.passId || p.passengerId === passengerId))) return rejectOperation(reject('ENTITLEMENT_ALREADY_AUTHORIZED', { passengerId }));
    people.push({ passengerId, originalDepartureId: group.originalDepartureId, passId: payload.passId, originalEnvelope: item.envelope, recoveryDepartureId: supportedDeparture, groupId: group.requestId, groupPolicy: group.groupPolicy, entitlementStatus: decision.status, evidenceReferences: decision.evidenceReferences, evidenceRevision: currentRevision, ...(configurationIdentity ? { configurationIdentity } : {}) });
  }
  if (people.length !== assigned.length || new Set(people.map(p => p.passId)).size !== people.length) return rejectOperation(reject('DUPLICATE_ORIGINAL_ENTITLEMENT'));
  if (!validLedger(state, config)) return reject('AUTHORIZATION_STATE_INCONSISTENT');

  const id = randomUUID(), commitRevision = hash({ previousRevision: recoveryCapacityRevision(state, config, supportedDeparture), operationId: input.operationId, requestDigest });
  const row = { schemaVersion: 1, authorizationId: id, operationId: input.operationId, requestDigest, status: RECOVERY_AUTHORIZATION_STATUS, passStatus: RECOVERY_PASS_STATUS, recoveryDepartureId: supportedDeparture, passengers: people, groups, capacity: { owner: 'CENTRAL_RECOVERY', departureId: supportedDeparture, seats: people.length, ...(configurationIdentity ? { configurationIdentity } : {}) }, evidence: { capacityRevision: actualCapacityRevision, entitlementRevisions: Object.fromEntries(people.map(p => [p.passengerId, p.evidenceRevision])) }, commitRevision, committedAt: at, ...(configurationIdentity ? { configurationIdentity } : {}) };
  const result = publicAuthorization(row);
  state.passengerRecoveryAuthorizations[id] = row;
  const committedResult = { accepted: true, ...result };
  state.passengerRecoveryOperations[input.operationId] = { operationId: input.operationId, requestDigest, authorizationId: id, result: committedResult, ...(configurationIdentity ? { configurationIdentity } : {}) };
  if (!validLedger(state, config)) { delete state.passengerRecoveryAuthorizations[id]; delete state.passengerRecoveryOperations[input.operationId]; return reject('AUTHORIZATION_STATE_INCONSISTENT'); }
  return committedResult;
}

export function getPassengerRecoveryAuthorization(state, id, config = RECOVERY_DEMO_CONFIG) {
  if (!validLedger(state, config)) return reject('AUTHORIZATION_STATE_INCONSISTENT');
  const row = state.passengerRecoveryAuthorizations?.[id];
  return row ? { accepted: true, ...publicAuthorization(row) } : null;
}
