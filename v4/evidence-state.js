import { createHash } from 'node:crypto';
import { canonical } from '../shared.js';
import { CONFIG, departure, validateConfig } from '../config.js';
import { capacityUncertainty } from '../recovery.js';
import { recoveryPoolAvailability } from '../recovery-pool.js';
import { resolveEntitlement } from '../entitlement-resolution.js';
import { verifyRecoveryPass } from '../recovery-pass.js';
import { verifyRecoveryHandoffGrant } from '../recovery-handoff.js';
import { LocalRepository } from '../local-repository.js';

const BRAND = Symbol('v4.emca.normalized');
const categories = new Set([
  'GATE_FREE', 'TRANSFER_ESCROW', 'CENTRAL_FREE', 'CENTRAL_RECOVERY_FREE',
  'RECOVERY_COMMITTED', 'RECOVERY_HANDOFF', 'REPLACEMENT_RESERVED',
  'CONSUMED', 'OTHER_OWNED'
]);
const statuses = new Set(['VERIFIED', 'MISSING', 'UNVERIFIED', 'STALE', 'CONTRADICTORY', 'UNSUPPORTED']);
const safeInt = Number.isSafeInteger;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const trustedKeyFor = (keyring, keyId) => keyring instanceof Map ? keyring.get(keyId) : keyring?.[keyId] ?? keyring;

function cloneEvidenceValue(value, depth = 0, seen = new WeakSet(), budget = { nodes: 0 }) {
  if (++budget.nodes > 4096) fail('EVIDENCE_VALUE_SIZE_LIMIT');
  if (depth > 12) fail('EVIDENCE_NESTING_LIMIT');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') { if (value.length > 4096) fail('EVIDENCE_STRING_LIMIT'); return value; }
  if (typeof value === 'number') { if (!safeInt(value)) fail('EVIDENCE_NUMBER_INVALID'); return value; }
  if (!value || typeof value !== 'object' || seen.has(value)) fail('EVIDENCE_VALUE_INVALID');
  seen.add(value);
  let copy;
  if (Array.isArray(value)) { if (value.length > 256) fail('EVIDENCE_VALUE_SIZE_LIMIT'); copy = value.map(item => cloneEvidenceValue(item, depth + 1, seen, budget)); }
  else {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) fail('EVIDENCE_VALUE_INVALID');
    const entries = Object.entries(value);
    if (entries.length > 256) fail('EVIDENCE_VALUE_SIZE_LIMIT');
    copy = Object.fromEntries(entries.map(([key, item]) => [key, cloneEvidenceValue(item, depth + 1, seen, budget)]));
  }
  seen.delete(value);
  return deepFreeze(copy);
}
function deepFreeze(value) { if (value && typeof value === 'object') { for (const child of Object.values(value)) deepFreeze(child); Object.freeze(value); } return value; }

function validateSpec(input, authority) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('EVIDENCE_MODEL_MALFORMED');
  if (!/^DEMO-[A-Z0-9-]+$/.test(input.departureId || '') || !safeInt(input.totalCapacity) || input.totalCapacity < 0) fail('CAPACITY_INPUT_INVALID');
  if (typeof input.operationalStateId !== 'string' || !input.operationalStateId || input.operationalStateId.length > 128) fail('OPERATIONAL_STATE_ID_INVALID');
  if (typeof input.operationalRevision !== 'string' || !input.operationalRevision || input.operationalRevision.length > 128) fail('OPERATIONAL_REVISION_INVALID');
  if (input.evidenceRevision != null && (typeof input.evidenceRevision !== 'string' || !input.evidenceRevision || input.evidenceRevision.length > 128)) fail('EVIDENCE_REVISION_INVALID');
  if (!Array.isArray(input.variables) || input.variables.length < 1 || input.variables.length > 64) fail('VARIABLE_COUNT_INVALID');
  const seen = new Set();
  const variables = input.variables.map(v => {
    if (!v || typeof v !== 'object' || !/^[A-Z][A-Z0-9_:-]{0,95}$/.test(v.id || '') || seen.has(v.id)) fail('VARIABLE_ID_INVALID');
    seen.add(v.id);
    if (!categories.has(v.category) || !safeInt(v.min) || !safeInt(v.max) || v.min < 0 || v.max < v.min || v.max > input.totalCapacity) fail('VARIABLE_BOUNDS_INVALID');
    if (v.physicalAdmission !== undefined && typeof v.physicalAdmission !== 'boolean') fail('VARIABLE_ADMISSION_FLAG_INVALID');
    if ((v.category === 'CONSUMED') !== (v.physicalAdmission === true)) fail('CONSUMPTION_CATEGORY_MISMATCH');
    if (v.scope !== undefined && (typeof v.scope !== 'string' || v.scope.length > 128)) fail('VARIABLE_SCOPE_INVALID');
    return Object.freeze({ id: v.id, min: v.min, max: v.max, category: v.category, scope: v.scope ?? null, physicalAdmission: v.physicalAdmission === true, centralSpendable: v.category === 'CENTRAL_FREE' || v.category === 'CENTRAL_RECOVERY_FREE' });
  });
  variables.sort((a,b) => a.id.localeCompare(b.id));
  if (!Array.isArray(input.equations) || input.equations.length < 1 || input.equations.length > 128) fail('EQUATION_COUNT_INVALID');
  const equations = input.equations.map(eq => {
    if (!eq || typeof eq.id !== 'string' || !eq.id || eq.id.length > 128 || !safeInt(eq.rhs) || !eq.terms || typeof eq.terms !== 'object' || Array.isArray(eq.terms)) fail('EQUATION_INVALID');
    const terms = Object.entries(eq.terms).sort(([a],[b]) => a.localeCompare(b));
    if (!terms.length || terms.some(([id, coefficient]) => !seen.has(id) || !safeInt(coefficient) || coefficient === 0)) fail('EQUATION_TERM_INVALID');
    if (Object.values(eq.terms).some(coefficient => Math.abs(coefficient) > Math.max(1, input.totalCapacity))) fail('EQUATION_COEFFICIENT_LIMIT');
    const arithmeticBound = terms.reduce((n, [id, coefficient]) => n + Math.abs(coefficient) * variables.find(v => v.id === id).max, 0);
    if (!safeInt(arithmeticBound)) fail('EQUATION_ARITHMETIC_OVERFLOW');
    return Object.freeze({ id: eq.id, rhs: eq.rhs, terms: Object.freeze(Object.fromEntries(terms)) });
  });
  if (new Set(equations.map(eq => eq.id)).size !== equations.length) fail('EQUATION_ID_DUPLICATE');
  equations.sort((a,b) => a.id.localeCompare(b.id));
  if (!equations.some(eq => eq.id === 'OWNERSHIP_PARTITION' && eq.rhs === input.totalCapacity && Object.values(eq.terms).every(c => c === 1) && Object.keys(eq.terms).length === variables.length)) fail('OWNERSHIP_PARTITION_REQUIRED');
  const facts = input.facts ?? [];
  if (!Array.isArray(facts) || facts.length > 256) fail('EVIDENCE_FACTS_INVALID');
  const factIds = new Set(), factKeys = new Set(), detailBudget = { nodes: 0 };
  const normalizedFacts = facts.map(f => {
    if (!f || typeof f.id !== 'string' || !f.id || f.id.length > 128 || factIds.has(f.id) || !statuses.has(f.status) || typeof f.type !== 'string' || !f.type || f.type.length > 96) fail('EVIDENCE_FACT_INVALID');
    factIds.add(f.id);
    if (authority !== 'SYNTHETIC_TEST_ONLY' && f.status === 'VERIFIED' && f.validatedBy !== 'V3_TRUSTED_VALIDATOR') fail('UNTRUSTED_VERIFICATION_ASSERTION');
    if (f.details?.replayed === true && f.status === 'VERIFIED') fail('EVIDENCE_REPLAY_REJECTED');
    for (const field of ['sourceRef','revision','scope','validatedBy']) if (f[field] != null && (typeof f[field] !== 'string' || f[field].length > 256)) fail('EVIDENCE_REFERENCE_INVALID');
    if (f.sourceRef) {
      const key = `${f.sourceRef}\u0000${f.type}\u0000${f.scope ?? ''}\u0000${f.revision ?? ''}`;
      if (factKeys.has(key)) fail('DUPLICATE_EVIDENCE_REFERENCE');
      factKeys.add(key);
    }
    return Object.freeze({ id: f.id, type: f.type, status: f.status, sourceRef: f.sourceRef ?? null, revision: f.revision ?? null, scope: f.scope ?? null, details: f.details == null ? null : cloneEvidenceValue(f.details, 0, new WeakSet(), detailBudget), validatedBy: f.validatedBy ?? null });
  });
  normalizedFacts.sort((a,b) => a.id.localeCompare(b.id));
  const assumptions = input.assumptions ?? [];
  if (!Array.isArray(assumptions) || assumptions.length > 64 || assumptions.some(x => typeof x !== 'string' || x.length > 512)) fail('ASSUMPTIONS_INVALID');
  const model = {
    schemaVersion: 1, authority, departureId: input.departureId, totalCapacity: input.totalCapacity,
    operationalStateId: input.operationalStateId, operationalRevision: input.operationalRevision,
    evidenceRevision: input.evidenceRevision ?? null, variables: Object.freeze(variables), equations: Object.freeze(equations),
    facts: Object.freeze(normalizedFacts), assumptions: Object.freeze([...assumptions]),
    evidenceDigest: digest({ authority, departureId: input.departureId, totalCapacity: input.totalCapacity, operationalStateId: input.operationalStateId, operationalRevision: input.operationalRevision, evidenceRevision: input.evidenceRevision ?? null, variables, equations, facts: normalizedFacts, assumptions })
  };
  if (Buffer.byteLength(canonical(model)) > 1_048_576) fail('EVIDENCE_PAYLOAD_LIMIT');
  Object.defineProperty(model, BRAND, { value: true });
  return Object.freeze(model);
}

export function createSyntheticEvidenceModel(spec) {
  if (spec?.sourceCapability !== 'SYNTHETIC_TEST_ONLY' || spec?.authoritative === true) fail('SYNTHETIC_SOURCE_REQUIRED');
  return validateSpec(spec, 'SYNTHETIC_TEST_ONLY');
}

// Production entitlement decisions are accepted only through V3's existing
// cryptographic/evidence evaluator. The returned V4 fact binds its result and
// references but does not duplicate or replace that validation protocol.
export function evaluateV3EntitlementEvidence({ envelope, issuerPublicKey, state, config = CONFIG, now = Date.now(), maxCheckpointAgeMs = 86400000 }) {
  const decision = resolveEntitlement(envelope, issuerPublicKey, state, { config, now, maxCheckpointAgeMs });
  const eligible = decision.status === 'PROVABLY_INACTIVE';
  return Object.freeze({ id: `entitlement:${envelope?.payload?.passId ?? 'unknown'}`, type: 'ORIGINAL_ENTITLEMENT_INACTIVE', status: eligible ? 'VERIFIED' : 'UNVERIFIED', sourceRef: envelope?.payload?.passId ?? null, revision: null, scope: envelope?.payload?.passId ?? null, details: Object.freeze({ decision: decision.status, reasonCodes: Object.freeze([...decision.reasonCodes]), evidenceReferences: Object.freeze([...decision.evidenceReferences]) }), validatedBy: eligible ? 'V3_TRUSTED_VALIDATOR' : null });
}

export function isNormalizedEvidenceModel(value) { return !!value?.[BRAND]; }
export function assertNormalizedEvidenceModel(value) { if (!isNormalizedEvidenceModel(value)) fail('NORMALIZED_EVIDENCE_MODEL_REQUIRED'); return value; }

// Read-only V3 capacity adapter. It consumes a repository snapshot and reuses
// V3's own capacity/recovery projections. It never mutates the supplied state.
// This adapter is deliberately limited to capacity provenance: it does not
// turn arbitrary state flags into cryptographically verified evidence facts.
function adaptV3CapacityState({ state, config = CONFIG, departureId = 'DEMO-RECOVERY-001', operationalStateId, operationalRevision }) {
  validateConfig(config);
  if (!state || typeof state !== 'object' || Array.isArray(state)) fail('V3_SNAPSHOT_INVALID');
  const d = departure(config, departureId); if (!d) fail('UNKNOWN_DEPARTURE');
  const bounds = capacityUncertainty({ config, departureId, events: Object.values(state.events ?? {}).map(x => x.event), transfers: Object.values(state.transfers ?? {}), checkpoints: Object.values(state.checkpoints ?? {}), devices: Object.values(state.devices ?? {}), recoveryCases: Object.values(state.recoveryCases ?? {}), replacementGrants: Object.values(state.replacementGrants ?? {}) });
  const pool = recoveryPoolAvailability(state, config, departureId);
  const variables = [];
  const equations = [];
  const addFixed = (id, amount, category, scope = null, physicalAdmission = false) => variables.push({ id, min: amount, max: amount, category, scope, physicalAdmission });
  const addRange = (id, min, max, category, scope = null, physicalAdmission = false) => variables.push({ id, min, max, category, scope, physicalAdmission });
  const partition = {};
  const partitionTerm = (id, coefficient = 1) => { partition[id] = coefficient; };
  let confirmedAdmissions = 0;
  for (const gate of bounds.gates) {
    if (![gate.assigned, gate.confirmedPhysical, gate.maximumPhysical].every(safeInt) || gate.assigned < 0 || gate.confirmedPhysical < 0 || gate.confirmedPhysical > gate.maximumPhysical || gate.maximumPhysical > gate.assigned) fail('V3_GATE_ACCOUNTING_INCONSISTENT');
    const g = gate.gateId.replace(/[^A-Z0-9_-]/g, '_');
    const confirmedId = `GATE_${g}_CONSUMED_CONFIRMED`;
    const possibleId = `GATE_${g}_CONSUMED_POSSIBLE`;
    const freeId = `GATE_${g}_FREE`;
    const possible = gate.maximumPhysical - gate.confirmedPhysical;
    addFixed(confirmedId, gate.confirmedPhysical, 'CONSUMED', gate.gateId, true);
    addRange(possibleId, 0, possible, 'CONSUMED', gate.gateId, true);
    addRange(freeId, 0, possible, 'GATE_FREE', gate.gateId, false);
    partitionTerm(confirmedId); partitionTerm(possibleId); partitionTerm(freeId);
    equations.push({ id: `GATE_${g}_CAPACITY`, terms: { [confirmedId]: 1, [possibleId]: 1, [freeId]: 1 }, rhs: gate.assigned });
    confirmedAdmissions += gate.confirmedPhysical;
  }
  // Replacement capacity has a separate ownership identity. Incomplete or
  // unsupported grant status makes the adapter fail closed rather than free it.
  for (const grant of Object.values(state.replacementGrants ?? {}).filter(x => x.payload?.departureId === departureId)) {
    const p = grant.payload, id = `REPLACEMENT_${String(p.ownershipId ?? p.grantId ?? '').replace(/[^A-Z0-9_-]/gi, '_')}`;
    if (!safeInt(p.amount) || p.amount < 0) fail('V3_REPLACEMENT_ACCOUNTING_INCONSISTENT');
    if (grant.status === 'COMMITTED_UNACTIVATED') { addFixed(`${id}_RESERVED`, p.amount, 'REPLACEMENT_RESERVED', p.ownershipId); partitionTerm(`${id}_RESERVED`); }
    else if (grant.status === 'ACTIVATION_CONFIRMED') {
      const r = bounds.replacements.find(x => x.ownershipId === p.ownershipId);
      if (!r || r.confirmedPhysical > r.assigned || r.uncertain > r.assigned - r.confirmedPhysical) fail('V3_REPLACEMENT_SCOPE_INCONSISTENT');
      const consumed = `REPLACEMENT_${id}_CONSUMED`, possible = `REPLACEMENT_${id}_POSSIBLE`, free = `REPLACEMENT_${id}_FREE`;
      addFixed(consumed, r.confirmedPhysical, 'CONSUMED', p.ownershipId, true);
      addRange(possible, 0, r.uncertain, 'CONSUMED', p.ownershipId, true);
      addRange(free, 0, r.assigned - r.confirmedPhysical, 'GATE_FREE', p.ownershipId);
      partitionTerm(consumed); partitionTerm(possible); partitionTerm(free);
      equations.push({ id: `REPLACEMENT_${id}_CAPACITY`, terms: { [consumed]: 1, [possible]: 1, [free]: 1 }, rhs: r.assigned });
      confirmedAdmissions += r.confirmedPhysical;
    } else fail('V3_REPLACEMENT_STATUS_UNSUPPORTED');
  }
  // Transfer escrow is counted once. V3's capacity projection reports the
  // committed, not yet activated amount; destination grants are not free.
  const transferRows = Object.values(state.transfers ?? {}).filter(t => t.departureId === departureId && t.state === 'GRANT_COMMITTED');
  for (const t of transferRows) {
    if (!safeInt(t.amount) || t.amount < 0) fail('V3_TRANSFER_ACCOUNTING_INCONSISTENT');
    const id = `TRANSFER_${String(t.transferId).replace(/[^A-Z0-9_-]/gi, '_')}`;
    addFixed(id, t.amount, 'TRANSFER_ESCROW', t.transferId); partitionTerm(id);
  }
  const committedByAuthorization = new Map();
  const scopedAuthorizations = Object.values(state.passengerRecoveryAuthorizations ?? {}).filter(a => a.recoveryDepartureId === departureId);
  if (scopedAuthorizations.some(a => a.status !== 'AUTHORIZED_CAPACITY_COMMITTED')) fail('V3_RECOVERY_AUTHORIZATION_STATUS_UNSUPPORTED');
  for (const auth of scopedAuthorizations) {
    if (!Array.isArray(auth.passengers) || !safeInt(auth.capacity?.seats) || auth.capacity.seats !== auth.passengers.length) fail('V3_RECOVERY_LEDGER_INCONSISTENT');
    for (const person of auth.passengers) {
      if (committedByAuthorization.has(person.passId)) fail('V3_RECOVERY_ENTITLEMENT_DUPLICATE');
      committedByAuthorization.set(person.passId, { auth, person });
    }
  }
  const recoveryTypes = { committed: [], handoff: [], consumed: [], possibleConsumed: [] };
  const facts = [], seenAdmissions = new Set();
  const seenHandoffs = new Set(); let recoveryCommitmentCount = 0;
  for (const [passId, { auth, person }] of committedByAuthorization) {
    const binding = state.recoveryHandoffBindings?.[passId], handoff = binding && state.recoveryHandoffs?.[binding.handoffId];
    if (binding && (!handoff || binding.authorizationId !== auth.authorizationId || binding.recoveryPassId !== handoff.recoveryPassId || binding.ownershipId !== handoff.ownershipId)) fail('V3_RECOVERY_HANDOFF_BINDING_INCONSISTENT');
    if (handoff && (handoff.authorizationId !== auth.authorizationId || handoff.originalPassId !== passId || handoff.passengerId !== person.passengerId || handoff.capacityCommitmentId !== `CAPACITYCOMMIT#${auth.authorizationId}` || !state.recoveryPasses?.[handoff.recoveryPassId])) fail('V3_RECOVERY_HANDOFF_RECORD_INCONSISTENT');
    if (handoff) seenHandoffs.add(handoff.handoffId);
    const admitted = Object.values(state.recoveryAdmissions ?? {}).find(row => row.recoveryPassId === (handoff?.recoveryPassId ?? binding?.recoveryPassId));
    if (admitted && (admitted.status !== 'CENTRALLY_RECONCILED' || handoff?.status !== 'RECONCILED')) fail('V3_RECOVERY_ADMISSION_LIFECYCLE_INCONSISTENT');
    if (admitted && (admitted.authorizationId !== auth.authorizationId || admitted.passengerId !== person.passengerId || admitted.departureId !== departureId)) fail('V3_RECOVERY_ADMISSION_BINDING_INCONSISTENT');
    if (admitted) seenAdmissions.add(admitted.eventId);
    const id = `RECOVERY_${String(passId).replace(/[^A-Z0-9_-]/gi, '_')}`;
    recoveryCommitmentCount++;
    if (admitted?.status === 'CENTRALLY_RECONCILED' && handoff?.status === 'RECONCILED') { addFixed(`${id}_CONSUMED`, 1, 'CONSUMED', person.passengerId, true); partitionTerm(`${id}_CONSUMED`); recoveryTypes.consumed.push(`${id}_CONSUMED`); confirmedAdmissions++; }
    else if (handoff && ['HANDOFF_COMMITTED', 'GATE_ACTIVATED'].includes(handoff.status)) {
      // Central state cannot prove whether an offline destination device has
      // already consumed its activated right. Model the mutually exclusive
      // possibilities without counting a second seat.
      const possible = `${id}_POSSIBLE_CONSUMED`, unconsumed = `${id}_HANDOFF`;
      addRange(possible, 0, 1, 'CONSUMED', person.passengerId, true);
      addRange(unconsumed, 0, 1, 'RECOVERY_HANDOFF', handoff.ownershipId);
      equations.push({ id: `${id}_RIGHT_STATE`, terms: { [possible]: 1, [unconsumed]: 1 }, rhs: 1 });
      partitionTerm(possible); partitionTerm(unconsumed); recoveryTypes.possibleConsumed.push(possible); recoveryTypes.handoff.push(unconsumed);
    }
    else if (!handoff) { addFixed(`${id}_COMMITTED`, 1, 'RECOVERY_COMMITTED', auth.authorizationId); partitionTerm(`${id}_COMMITTED`); recoveryTypes.committed.push(`${id}_COMMITTED`); }
    else fail('V3_RECOVERY_LIFECYCLE_INCONSISTENT');
  }
  if (Object.values(state.recoveryAdmissions ?? {}).some(row => row.departureId === departureId && !seenAdmissions.has(row.eventId))) fail('V3_ORPHAN_RECOVERY_ADMISSION');
  if (Object.values(state.recoveryHandoffs ?? {}).some(h => h.grant?.payload?.recoveryDepartureId === departureId && !seenHandoffs.has(h.handoffId))) fail('V3_ORPHAN_RECOVERY_HANDOFF');
  for (const handoff of Object.values(state.recoveryHandoffs ?? {}).filter(h => h.grant?.payload?.recoveryDepartureId === departureId)) facts.push({ id: `v3-handoff:${handoff.handoffId}`, type: 'RECOVERY_HANDOFF_CRYPTOGRAPHIC_VALIDATION', status: 'UNSUPPORTED', sourceRef: handoff.handoffId, scope: handoff.ownershipId, details: { reason: 'No trusted issuer key was supplied to this read-only prototype adapter.' } });
  const recoveryPoolId = 'CENTRAL_RECOVERY_FREE';
  if (!pool.conserved || !safeInt(pool.available) || !safeInt(pool.committed) || pool.available < 0 || pool.committed < 0 || pool.available + pool.committed !== pool.capacity) fail('V3_RECOVERY_POOL_INCONSISTENT');
  addFixed(recoveryPoolId, pool.available, 'CENTRAL_RECOVERY_FREE', departureId); partitionTerm(recoveryPoolId);
  const committedRows = [...recoveryTypes.committed, ...recoveryTypes.handoff, ...recoveryTypes.consumed, ...recoveryTypes.possibleConsumed];
  if (recoveryCommitmentCount !== pool.committed) fail('V3_RECOVERY_COMMITMENT_PROJECTION_MISMATCH');
  const general = d.capacity - d.gates.reduce((n, g) => n + g.allocation, 0) - (d.recoveryPool ?? 0) - (bounds.inTransfer ?? 0) - Object.values(state.replacementGrants ?? {}).filter(g => g.payload?.departureId === departureId && g.status === 'COMMITTED_UNACTIVATED').reduce((n, g) => n + g.payload.amount, 0) - bounds.replacements.reduce((n, r) => n + r.assigned, 0);
  if (!safeInt(general) || general < 0) fail('V3_GENERAL_CAPACITY_INCONSISTENT');
  addFixed('CENTRAL_GENERAL_FREE', general, 'CENTRAL_FREE', departureId); partitionTerm('CENTRAL_GENERAL_FREE');
  const unallocatedReplacement = Object.values(state.replacementGrants ?? {}).filter(g => g.payload?.departureId === departureId && g.status === 'COMMITTED_UNACTIVATED').reduce((n, g) => n + g.payload.amount, 0);
  if (unallocatedReplacement) { /* already included by grant-specific RESERVED variables */ }
  // Gate allocations plus recovery, transfer and reserve categories must form
  // one departure partition; no uncertainty count is added as an owner.
  const partitionRhs = variables.reduce((n, v) => n + v.min, 0);
  if (partitionRhs > d.capacity) fail('V3_OWNERSHIP_OVERALLOCATED');
  const flexibleGateTotal = variables.filter(v => v.category === 'GATE_FREE' || v.physicalAdmission && v.min !== v.max).reduce((n, v) => n + v.max - v.min, 0);
  // Each gate/replacement capacity equation fixes its exact assigned total.
  // With transfer escrow and reserve records, the configured departure total
  // is the global partition target.
  const globalTerms = { ...partition };
  equations.unshift({ id: 'OWNERSHIP_PARTITION', terms: globalTerms, rhs: d.capacity });
  facts.push(
    { id: `v3-pool:${departureId}`, type: 'RECOVERY_POOL_PROJECTION', status: pool.eligible ? 'VERIFIED' : 'UNSUPPORTED', sourceRef: 'recoveryPoolAvailability', revision: null, scope: departureId, details: { capacity: pool.capacity, available: pool.available, committed: pool.committed, conserved: pool.conserved }, validatedBy: 'V3_TRUSTED_VALIDATOR' },
    { id: `v3-uncertainty:${departureId}`, type: 'ADMISSION_BOUND_PROJECTION', status: bounds.conserved ? 'VERIFIED' : 'CONTRADICTORY', sourceRef: 'capacityUncertainty', revision: null, scope: departureId, details: { confirmed: bounds.confirmedPhysical, uncertain: bounds.uncertain, conserved: bounds.conserved }, validatedBy: 'V3_TRUSTED_VALIDATOR' }
  );
  const model = validateSpec({ departureId, totalCapacity: d.capacity, operationalStateId: operationalStateId ?? `${departureId}:v3-snapshot`, operationalRevision: operationalRevision ?? digest({ departureId, config: d, pool, bounds }), evidenceRevision: digest({ pool, bounds }), variables, equations, facts, assumptions: ['V3 repository snapshot treated as a read-only local synthetic prototype snapshot; no independent process snapshot isolation is implied.', 'V3 capacityUncertainty is reused for conservative gate admission ranges.', 'Closed unused gate capacity remains gate-owned absent explicit supported surrender.'] }, 'V3_VALIDATED_READ_ONLY');
  const deviceScopes = Object.values(state.devices ?? {}).filter(device => device.departureId === departureId).map(device => Object.freeze({ gateId: device.gateId, deviceId: device.deviceId, epoch: device.enrollmentRevision, ownershipId: device.ownershipId ?? null, status: device.status, closed: Object.values(state.signedRecords ?? {}).some(row => row.record?.body?.deviceId === device.deviceId && row.record.body.type === 'GATE_CLOSURE' && row.record.body.payload?.closed === true) }));
  return Object.freeze({ model, v3: Object.freeze({ departureId, totalCapacity: d.capacity, pool: Object.freeze(pool), bounds: Object.freeze(bounds), confirmedAdmissions, ownershipConserved: true, deviceScopes: Object.freeze(deviceScopes), source: 'LocalRepository read-only snapshot' }) });
}

// Only an actual local repository instance can cross this read boundary. The
// raw state object is not accepted from callers and is never returned.
export async function adaptV3LocalRepository({ repository, departureId = 'DEMO-RECOVERY-001', operationalStateId, operationalRevision, entitlements = [], trustedIssuerKeys = null, trustedHandoffKeys = null, now = Date.now() }) {
  if (!(repository instanceof LocalRepository)) fail('V3_LOCAL_REPOSITORY_REQUIRED');
  if (!Array.isArray(entitlements) || entitlements.length > 20 || !safeInt(now) || now < 0) fail('V3_EVIDENCE_INPUT_INVALID');
  const task = repository.queue.tail.then(async () => {
    const state = await repository.read();
    const base = adaptV3CapacityState({ state, config: repository.capacityConfig, departureId, operationalStateId, operationalRevision });
    const facts = base.model.facts.map(f => ({ ...f, details: f.details && typeof f.details === 'object' ? { ...f.details } : f.details }));
    const seenPassengers = new Set(), seenPasses = new Set();
    for (const item of entitlements) {
      const passengerId = item?.passengerId, envelope = item?.envelope, passId = envelope?.payload?.passId;
      if (typeof passengerId !== 'string' || !/^PAX-[A-Z0-9][A-Z0-9_-]{0,59}$/.test(passengerId) || typeof passId !== 'string' || seenPassengers.has(passengerId) || seenPasses.has(passId)) fail('V3_ENTITLEMENT_BINDING_INVALID');
      seenPassengers.add(passengerId); seenPasses.add(passId);
      let decision = { status: 'UNVERIFIABLE', reasonCodes: ['TRUSTED_ISSUER_KEY_UNAVAILABLE'], evidenceReferences: [] };
      const issuerKey = trustedKeyFor(trustedIssuerKeys, envelope?.payload?.keyId);
      if (issuerKey) decision = resolveEntitlement(envelope, issuerKey, state, { config: repository.capacityConfig, now });
      if (envelope?.payload?.recoveryPassengerId !== passengerId) decision = { status: 'UNVERIFIABLE', reasonCodes: ['SIGNED_PASSENGER_BINDING_MISMATCH'], evidenceReferences: [], scopeResults: [] };
      const relevant = {
        departureId: envelope?.payload?.departureId ?? null,
        passId,
        events: Object.values(state.events ?? {}).filter(x => x.event?.departureId === envelope?.payload?.departureId),
        claims: Object.entries(state.claims ?? {}).filter(([key]) => key.startsWith(`${envelope?.payload?.departureId}#${passId}`)),
        devices: Object.values(state.devices ?? {}).filter(x => x.departureId === envelope?.payload?.departureId),
        signedRecords: Object.values(state.signedRecords ?? {}).filter(x => x.record?.body?.departureId === envelope?.payload?.departureId),
        checkpoints: Object.entries(state.checkpoints ?? {}).filter(([key]) => key.startsWith(`${envelope?.payload?.departureId}#`)),
        integrityAlerts: Object.values(state.integrityAlerts ?? {}).filter(x => x.departureId === envelope?.payload?.departureId)
      };
      facts.push({ id: `v3-entitlement:${passId}`, type: 'ORIGINAL_ENTITLEMENT_INACTIVE', status: decision.status === 'PROVABLY_INACTIVE' ? 'VERIFIED' : decision.status === 'CONSUMED' ? 'CONTRADICTORY' : 'UNVERIFIED', sourceRef: passId, revision: digest(relevant), scope: passengerId, details: { decision: decision.status, reasonCodes: decision.reasonCodes, evidenceReferences: decision.evidenceReferences, originalDepartureId: envelope?.payload?.departureId ?? null, scopeResults: decision.scopeResults ?? [] }, validatedBy: decision.status === 'PROVABLY_INACTIVE' ? 'V3_TRUSTED_VALIDATOR' : null });
    }
    const handoffFacts = facts.filter(f => f.type === 'RECOVERY_HANDOFF_CRYPTOGRAPHIC_VALIDATION');
    for (const fact of handoffFacts) {
      const handoff = state.recoveryHandoffs?.[fact.sourceRef], grant = handoff?.grant, p = grant?.payload;
      const auth = p && state.passengerRecoveryAuthorizations?.[p.authorizationId];
      const person = auth?.passengers?.find(x => x.passId === p?.originalPassId);
      const passRecord = p && state.recoveryPasses?.[p.recoveryPassId];
      const validGrant = trustedHandoffKeys && verifyRecoveryHandoffGrant(grant, trustedHandoffKeys).authentic;
      const passIssuer = trustedKeyFor(trustedIssuerKeys, passRecord?.payload?.issuerKeyId) ?? trustedKeyFor(trustedHandoffKeys, passRecord?.payload?.issuerKeyId);
      const validPass = passIssuer && passRecord && verifyRecoveryPass({ payload: passRecord.payload, signature: passRecord.signature }, { [passRecord.payload.issuerKeyId]: passIssuer }, now).authentic;
      const deviceHistory = Object.values(state.signedRecords ?? {}).filter(row => row.record?.body?.deviceId === p?.deviceId);
      const activation = handoff?.activationEventId && deviceHistory.find(row => row.record.body.eventId === handoff.activationEventId && row.record.body.type === 'RECOVERY_ACTIVATION' && row.result?.status === 'SYNCED_OK');
      const admission = handoff?.admissionEventId && deviceHistory.find(row => row.record.body.eventId === handoff.admissionEventId && row.record.body.type === 'RECOVERY_VERIFIED' && ['SYNCED_OK','DUPLICATE_AFTER_SYNC'].includes(row.result?.status));
      const activationPayload = activation?.record?.body?.payload, admissionPayload = admission?.record?.body?.payload;
      const device = state.devices?.[p?.deviceId];
      const binding = state.recoveryHandoffBindings?.[p?.originalPassId];
      const activationBound = activation && activationPayload?.handoffId === p.handoffId && activationPayload?.authorizationId === p.authorizationId && activationPayload?.recoveryPassId === p.recoveryPassId && activationPayload?.ownershipId === p.ownershipId && activationPayload?.capacityCommitmentId === p.capacityCommitmentId && activationPayload?.enrollmentRevision === p.enrollmentEpoch;
      const admissionBound = admission && admissionPayload?.handoffId === p.handoffId && admissionPayload?.authorizationId === p.authorizationId && admissionPayload?.recoveryPassId === p.recoveryPassId && admissionPayload?.ownershipId === p.ownershipId && admissionPayload?.capacityCommitmentId === p.capacityCommitmentId && admissionPayload?.enrollmentRevision === p.enrollmentEpoch;
      const lifecycleValid = handoff?.status === 'HANDOFF_COMMITTED' || handoff?.status === 'GATE_ACTIVATED' && activationBound || handoff?.status === 'RECONCILED' && activationBound && admissionBound;
      const bound = validGrant && validPass && handoff.handoffId === p.handoffId && handoff.authorizationId === p.authorizationId && handoff.passengerId === p.passengerId && handoff.recoveryPassId === p.recoveryPassId && handoff.originalPassId === p.originalPassId && handoff.capacityCommitmentId === p.capacityCommitmentId && handoff.deviceId === p.deviceId && handoff.enrollmentEpoch === p.enrollmentEpoch && handoff.ownershipId === p.ownershipId && handoff.gateId === p.gateId && lifecycleValid && binding?.handoffId === handoff.handoffId && binding?.authorizationId === p.authorizationId && binding?.recoveryPassId === p.recoveryPassId && binding?.ownershipId === p.ownershipId && auth?.status === 'AUTHORIZED_CAPACITY_COMMITTED' && auth.passStatus === 'ISSUED' && person?.passengerId === p.passengerId && person?.originalDepartureId === p.originalDepartureId && auth.recoveryDepartureId === p.recoveryDepartureId && p.capacityCommitmentId === `CAPACITYCOMMIT#${auth.authorizationId}` && passRecord?.payload?.authorizationId === p.authorizationId && passRecord?.payload?.passengerId === p.passengerId && passRecord?.payload?.originalPassId === p.originalPassId && passRecord?.payload?.recoveryDepartureId === p.recoveryDepartureId && device?.deviceId === p.deviceId && device.gateId === p.gateId && device.departureId === p.recoveryDepartureId && device.enrollmentRevision === p.enrollmentEpoch;
      fact.status = bound ? 'VERIFIED' : (trustedHandoffKeys ? 'CONTRADICTORY' : 'UNSUPPORTED');
      fact.validatedBy = bound ? 'V3_TRUSTED_VALIDATOR' : null;
      fact.details = { reason: bound ? null : trustedHandoffKeys ? 'HANDOFF_OR_PASS_BINDING_INVALID' : 'TRUSTED_HANDOFF_KEY_UNAVAILABLE', lifecycle: handoff?.status ?? null };
    }
    const snapshotDigest = digest(state);
    const model = validateSpec({ departureId: base.model.departureId, totalCapacity: base.model.totalCapacity, operationalStateId: base.model.operationalStateId, operationalRevision: operationalRevision ?? snapshotDigest, evidenceRevision: digest({ state: snapshotDigest, base: base.model.evidenceDigest, now }), variables: base.model.variables, equations: base.model.equations, facts, assumptions: [...base.model.assumptions, 'Capacity and entitlement evidence were composed from one queue-serialized LocalRepository snapshot; this does not provide cross-process isolation.'] }, 'V3_VALIDATED_READ_ONLY');
    const keyIds = keyring => keyring instanceof Map ? [...keyring.keys()] : keyring && typeof keyring === 'object' && keyring.type !== 'public' ? Object.keys(keyring) : [];
    const entitlementBindings = entitlements.map(item => ({ passengerId: item.passengerId, passId: item.envelope?.payload?.passId ?? null, alreadyAuthorized: Object.values(state.passengerRecoveryAuthorizations ?? {}).some(auth => auth.passengers?.some(person => person.passId === item.envelope?.payload?.passId)) }));
    return Object.freeze({ ...base, model, snapshot: Object.freeze({ repositoryDigest: snapshotDigest, evaluatedAt: now, entitlementBindings: Object.freeze(entitlementBindings.map(Object.freeze)), trustKeyIds: Object.freeze([...new Set([...keyIds(trustedIssuerKeys), ...keyIds(trustedHandoffKeys)])].sort()) }) });
  });
  repository.queue.tail = task.then(() => undefined, () => undefined);
  return task;
}

export const evidenceStatus = Object.freeze({ VERIFIED: 'VERIFIED', MISSING: 'MISSING', UNVERIFIED: 'UNVERIFIED', STALE: 'STALE', CONTRADICTORY: 'CONTRADICTORY', UNSUPPORTED: 'UNSUPPORTED' });
export const evidenceModelDigest = value => digest(value);
