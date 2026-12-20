import { canonical } from './shared.js';
import { createHash } from 'node:crypto';
import { transferFields, validateTransfer, validateSurrender, validateActivation, grantPayload } from './capacity-transfer.js';
import { newChallenge, newReplacementChallenge, deviceKeyId, publicDevice } from './device-registry.js';
import { commitReplacement, replacementPayload, unallocatedBalance } from './replacement.js';
import { CONFIG, RECOVERY_AUTHORIZATION_CONFIG, validateConfig } from './config.js';
import { verifyEnrollment, verifyHistoryEvent, historyDecision } from './gate-identity.js';
import { validateEvent } from './sync-core.js';
import { validateCheckpoint, checkpointContent } from './assurance.js';
import { openRecovery, recordRecoveryEvidence, authorizeRecovery, completeRecovery } from './recovery.js';
import { RECOVERY_AUTH_DEPARTURE } from './passenger-recovery/authorization.js';
import { evaluateRecoveryEligibility, authorizeRecovery as authorizeRecoveryTransaction, getRecoveryAuthorization, initializeRecoveryAuthorizationReadiness } from './aws-recovery-authorization.js';

const fingerprint = event => canonical({ eventId: event.eventId, passId: event.passId, departureId: event.departureId, allocationVersion: event.allocationVersion ?? 1, gateId: event.gateId, kind: event.kind, occurredAt: event.occurredAt, envelope: event.envelope ?? null, reason: event.reason ?? null, ...(event.ownershipId ? { ownershipId: event.ownershipId, deviceId: event.deviceId } : {}) });
const claimKey = event => `${event.departureId}#${event.passId}`;
const conditional = error => error?.name === 'ConditionalCheckFailedException' || error?.name === 'TransactionCanceledException';
const isClaim = row => !['CONFLICT#', 'CHECKPOINT#', 'ALERT#', 'TRANSFER#', 'DEVICE#', 'CHALLENGE#', 'GATEDEVICE#', 'HISTORY#', 'RECOVERY#', 'RECOVERYDEVICE#', 'REPLACEMENT#', 'REPLACEMENTDEVICE#', 'REPLACEMENTENROLLMENT#', 'REPLACEMENTPOOL#', 'EVIDENCE#', 'RECOVERYPOOL#', 'AUTHZ#', 'ENTITLEMENTAUTH#', 'CAPACITYCOMMIT#', 'RECOVERYOP#'].some(prefix => row.claimKey.startsWith(prefix));

// db implements get, put, transactWrite, and scan with DynamoDB DocumentClient parameters.
export class AwsRepository {
  constructor(db, eventsTable, claimsTable, config = CONFIG) { this.db = db; this.eventsTable = eventsTable; this.claimsTable = claimsTable; this.config = config; this.authorizationConfig = config === CONFIG ? RECOVERY_AUTHORIZATION_CONFIG : validateConfig({ departures: [...config.departures.filter(d => d.id !== RECOVERY_AUTH_DEPARTURE), ...RECOVERY_AUTHORIZATION_CONFIG.departures.filter(d => d.id === RECOVERY_AUTH_DEPARTURE)] }); }
  async getRecoveryCaseSnapshot() { return { status:'UNSUPPORTED', reasonCode:'AWS_CASE_SNAPSHOT_TRANSACTION_NOT_ESTABLISHED' }; }
  async validateRecoveryCaseSnapshot() { return { status:'UNSUPPORTED', reasonCode:'AWS_CASE_SNAPSHOT_TRANSACTION_NOT_ESTABLISHED' }; }
  evidenceFenceAction(departureId) { return { Update: { TableName: this.claimsTable, Key: { claimKey: `EVIDENCE#${departureId}` }, UpdateExpression: 'SET #revision = if_not_exists(#revision, :zero) + :one, schemaVersion = if_not_exists(schemaVersion, :schema), ready = if_not_exists(ready, :false)', ConditionExpression: 'attribute_not_exists(schemaVersion) OR schemaVersion = :schema', ExpressionAttributeNames: { '#revision': 'revision' }, ExpressionAttributeValues: { ':zero': 0, ':one': 1, ':schema': 1, ':false': false } } }; }
  evidenceFenceCondition(departureId, revision) { return { ConditionCheck: { TableName: this.claimsTable, Key: { claimKey: `EVIDENCE#${departureId}` }, ConditionExpression: 'attribute_exists(claimKey) AND schemaVersion = :schema AND ready = :ready AND #revision = :revision', ExpressionAttributeNames: { '#revision': 'revision' }, ExpressionAttributeValues: { ':schema': 1, ':ready': true, ':revision': revision } } }; }
  async recoveryReadiness() {
    const [fence, pool] = await Promise.all([
      this.db.get({ TableName: this.claimsTable, Key: { claimKey: `EVIDENCE#${RECOVERY_AUTH_DEPARTURE}` }, ConsistentRead: true }),
      this.db.get({ TableName: this.claimsTable, Key: { claimKey: `RECOVERYPOOL#${RECOVERY_AUTH_DEPARTURE}` }, ConsistentRead: true })
    ]);
    const f = fence.Item, p = pool.Item, departure = this.authorizationConfig.departures.find(d => d.id === RECOVERY_AUTH_DEPARTURE);
    const fenceReady = f?.schemaVersion === 1 && f.ready === true && Number.isSafeInteger(f.revision) && f.revision >= 0;
    const poolReady = p?.schemaVersion === 1 && p.status === 'READY' && p.owner === 'CENTRAL_RECOVERY' && p.departureId === RECOVERY_AUTH_DEPARTURE && p.capacity === departure?.recoveryPool && Number.isSafeInteger(p.available) && Number.isSafeInteger(p.committed) && Number.isSafeInteger(p.revision) && p.revision >= 0 && p.available >= 0 && p.committed >= 0 && p.available + p.committed === p.capacity;
    return { ready: fenceReady && poolReady, fence: f ?? null, pool: p ?? null, reasonCodes: [...(!fenceReady ? ['EVIDENCE_FENCE_NOT_READY'] : []), ...(!poolReady ? ['RECOVERY_POOL_NOT_READY'] : [])] };
  }
  validateRecoveryTransaction(actions) {
    if (!Array.isArray(actions) || actions.length < 1 || actions.length > 100) throw Object.assign(Error('RECOVERY_TRANSACTION_TOO_LARGE'), { code: 'RECOVERY_TRANSACTION_TOO_LARGE' });
    const items = new Set(); let bytes = 0;
    for (const action of actions) {
      const op = action?.Put || action?.Update || action?.Delete || action?.ConditionCheck;
      if (!op || Object.keys(action).length !== 1) throw Object.assign(Error('INVALID_TRANSACTION_ACTION'), { code: 'INVALID_TRANSACTION_ACTION' });
      const keyObject = op.Item ? (op.TableName === this.eventsTable ? { eventId: op.Item.eventId } : { claimKey: op.Item.claimKey }) : op.Key;
      const key = `${op.TableName}#${canonical(keyObject)}`;
      if (items.has(key)) throw Object.assign(Error('DUPLICATE_TRANSACTION_ITEM'), { code: 'DUPLICATE_TRANSACTION_ITEM' });
      items.add(key);
      const encoded = Buffer.byteLength(JSON.stringify(op)); bytes += encoded;
      if (op.Item && encoded > 400 * 1024) throw Object.assign(Error('RECOVERY_TRANSACTION_ITEM_TOO_LARGE'), { code: 'RECOVERY_TRANSACTION_ITEM_TOO_LARGE' });
    }
    if (bytes > 4 * 1024 * 1024) throw Object.assign(Error('RECOVERY_TRANSACTION_TOO_LARGE'), { code: 'RECOVERY_TRANSACTION_TOO_LARGE' });
    return { actionCount: actions.length, encodedBytes: bytes };
  }
  isConditionalTransactionError(error) { return error?.name === 'ConditionalCheckFailedException' || error?.name === 'TransactionCanceledException'; }
  isAmbiguousTransactionError(error) { return ['TimeoutError', 'NetworkingError', 'RequestTimeout', 'ECONNRESET', 'ETIMEDOUT'].includes(error?.name) || ['ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(error?.code); }
  isTransientTransactionError(error) { return ['TransactionConflictException', 'ProvisionedThroughputExceededException', 'ThrottlingException', 'RequestLimitExceeded', 'InternalServerError', 'ServiceUnavailable'].includes(error?.name) || error?.$retryable?.throttling === true; }
  async evaluatePassengerRecoveryEligibility(input, issuerPublicKey, now = Date.now()) { return evaluateRecoveryEligibility(this, input, issuerPublicKey, now); }
  async authorizePassengerRecovery(input, issuerPublicKey, at = new Date().toISOString()) { return authorizeRecoveryTransaction(this, input, issuerPublicKey, at); }
  async getPassengerRecoveryAuthorization(id) { return getRecoveryAuthorization(this, id); }
  async initializePassengerRecoveryAuthorizationReadiness(cutoverVerified = false) { return initializeRecoveryAuthorizationReadiness(this, cutoverVerified); }
  async existing(event, fp) {
    const row = (await this.db.get({ TableName: this.eventsTable, Key: { eventId: event.eventId }, ConsistentRead: true })).Item;
    if (!row) return null;
    const legacy = canonical({ eventId: event.eventId, passId: event.passId, departureId: event.departureId, gateId: event.gateId, kind: event.kind, occurredAt: event.occurredAt, envelope: event.envelope ?? null });
    const previous = canonical({ eventId: event.eventId, passId: event.passId, departureId: event.departureId, allocationVersion: event.allocationVersion ?? 1, gateId: event.gateId, kind: event.kind, occurredAt: event.occurredAt, envelope: event.envelope ?? null });
    if (row.fingerprint === fp || (!event.ownershipId && row.fingerprint === previous) || (!event.ownershipId && event.allocationVersion == null && row.fingerprint === legacy)) return { ...row.result, retry: true };
    const hash = value => createHash('sha256').update(value).digest('hex');
    const attemptedDigest = hash(fp), alertId = `${event.eventId}#${attemptedDigest}`;
    try { await this.db.transactWrite({ TransactItems: [
      { Put: { TableName: this.claimsTable, Item: { claimKey: `ALERT#${alertId}`, alertId, departureId: event.departureId, gateId: event.gateId, eventId: event.eventId, reason: 'EVENT_ID_CONTENT_MISMATCH', originalDigest: hash(row.fingerprint), attemptedDigest, at: new Date().toISOString() }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
      this.evidenceFenceAction(event.departureId)
    ] }); }
    catch (error) { if (!conditional(error)) throw error; }
    return { eventId: event.eventId, status: 'PERMANENT_ERROR', error: 'Event ID reused with different data' };
  }
  async applyOne(event) {
    const fp = fingerprint(event);
    for (let attempt = 0; attempt < 5; attempt++) {
      const gateBinding = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `GATEDEVICE#${event.departureId}#${event.gateId}` }, ConsistentRead: true })).Item;
      if (gateBinding) return { eventId: event.eventId, status: 'PERMANENT_ERROR', error: 'ENROLLED_DEVICE_REQUIRES_SIGNED_HISTORY' };
      const prior = await this.existing(event, fp);
      if (prior) return prior;
      const core = { eventId: event.eventId, passId: event.passId, departureId: event.departureId, allocationVersion: event.allocationVersion ?? 1, gateId: event.gateId, kind: event.kind, occurredAt: event.occurredAt, reason: event.reason ?? null };
      const ok = { eventId: event.eventId, status: 'SYNCED_OK' };
      const base = { eventId: event.eventId, fingerprint: fp, event: core, reconciledAt: new Date().toISOString() };
      if (event.kind === 'MANUAL' || event.kind === 'OBSERVATION') {
        try { await this.db.transactWrite({ TransactItems: [
          { ConditionCheck: { TableName: this.claimsTable, Key: { claimKey: `GATEDEVICE#${event.departureId}#${event.gateId}` }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
          { Put: { TableName: this.eventsTable, Item: { ...base, result: ok }, ConditionExpression: 'attribute_not_exists(eventId)' } },
          this.evidenceFenceAction(event.departureId)
        ] }); return ok; }
        catch (error) { if (conditional(error)) continue; throw error; }
      }
      const key = claimKey(event);
      const claim = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: key }, ConsistentRead: true })).Item;
      if (claim) {
        const result = claim.gateId === event.gateId ? ok : { eventId: event.eventId, status: 'DUPLICATE_AFTER_SYNC', firstGateId: claim.gateId, firstEventId: claim.eventId };
        try {
          if (result.status === 'DUPLICATE_AFTER_SYNC') await this.db.transactWrite({ TransactItems: [
            { ConditionCheck: { TableName: this.claimsTable, Key: { claimKey: `GATEDEVICE#${event.departureId}#${event.gateId}` }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
            { Put: { TableName: this.eventsTable, Item: { ...base, result }, ConditionExpression: 'attribute_not_exists(eventId)' } },
            { Put: { TableName: this.claimsTable, Item: { claimKey: `CONFLICT#${event.eventId}`, conflictId: event.eventId, departureId: event.departureId, passId: event.passId, firstEventId: claim.eventId, secondEventId: event.eventId, firstGateId: claim.gateId, secondGateId: event.gateId, ...(event.ownershipId || claim.ownershipId ? { firstOwnershipId: claim.ownershipId ?? null, secondOwnershipId: event.ownershipId ?? null } : {}), firstOccurredAt: claim.occurredAt ?? null, secondOccurredAt: event.occurredAt, recordedAt: new Date().toISOString(), reason: 'DUPLICATE_AFTER_SYNC', reviewStatus: 'UNREVIEWED', workflowStatus: 'PENDING_START', workflowAttempts: 0, history: [] }, ConditionExpression: 'attribute_not_exists(claimKey)' } }
            ,this.evidenceFenceAction(event.departureId)
          ] });
          else await this.db.transactWrite({ TransactItems: [
            { ConditionCheck: { TableName: this.claimsTable, Key: { claimKey: `GATEDEVICE#${event.departureId}#${event.gateId}` }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
            { Put: { TableName: this.eventsTable, Item: { ...base, result }, ConditionExpression: 'attribute_not_exists(eventId)' } }, this.evidenceFenceAction(event.departureId)
          ] });
          return result;
        }
        catch (error) { if (conditional(error)) continue; throw error; }
      }
      try {
        await this.db.transactWrite({ TransactItems: [
          { ConditionCheck: { TableName: this.claimsTable, Key: { claimKey: `GATEDEVICE#${event.departureId}#${event.gateId}` }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
          { Put: { TableName: this.eventsTable, Item: { ...base, result: ok }, ConditionExpression: 'attribute_not_exists(eventId)' } },
          { Put: { TableName: this.claimsTable, Item: { claimKey: key, gateId: event.gateId, eventId: event.eventId, occurredAt: event.occurredAt }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
          this.evidenceFenceAction(event.departureId)
        ] });
        return ok;
      } catch (error) { if (conditional(error)) continue; throw error; }
    }
    throw Error('Concurrent claim contention; retry upload');
  }
  async applySignedOne(record, issuerPublicKey) {
    const body = record?.body, id = body?.eventId;
    if (!id || typeof id !== 'string') return { eventId: null, status: 'PERMANENT_ERROR', verification: 'MALFORMED_SIGNED_EVENT' };
    const alert = async reason => { const alertId = `HISTORY#${id}#${createHash('sha256').update(String(canonical(record))).digest('hex')}`; try { await this.db.transactWrite({ TransactItems: [ { Put: { TableName: this.claimsTable, Item: { claimKey: `ALERT#${alertId}`, alertId, departureId: body.departureId, gateId: body.gateId, deviceId: body.deviceId, eventId: id, reason, attemptedDigest: record?.digest ?? null, at: new Date().toISOString() }, ConditionExpression: 'attribute_not_exists(claimKey)' } }, this.evidenceFenceAction(body.departureId) ] }); } catch (error) { if (!conditional(error)) throw error; } };
    for (let attempt = 0; attempt < 5; attempt++) {
      const prior = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `HISTORY#${id}` }, ConsistentRead: true })).Item;
      if (prior) { if (canonical(prior.record) === canonical(record)) return { ...prior.result, verification: 'EXACT_RETRY', retry: true }; await alert('IMMUTABLE_EVENT_CONFLICT'); return { eventId: id, status: 'PERMANENT_ERROR', verification: 'IMMUTABLE_EVENT_CONFLICT' }; }
      const device = await this.getDevice(body.deviceId);
      const recoveryBinding = device?.status !== 'ACTIVE' ? (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `RECOVERYDEVICE#${body.deviceId}` }, ConsistentRead: true })).Item : null;
      const recovery = recoveryBinding ? (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `RECOVERY#${recoveryBinding.recoveryId}` }, ConsistentRead: true })).Item : null;
      const historical = !!(recovery?.replacement?.deviceId && recovery.deviceId === body.deviceId);
      const replacementActivation = device?.status === 'PENDING_REPLACEMENT' && body.type === 'REPLACEMENT_ACTIVATION';
      const failure = await verifyHistoryEvent(record, device, { allowInactive: historical || replacementActivation });
      if (failure) return { eventId: id, status: 'PERMANENT_ERROR', verification: failure };
      if (historical) { await alert('HISTORICAL_EVIDENCE_REVIEW_REQUIRED'); return { eventId: id, status: 'PERMANENT_ERROR', verification: 'HISTORICAL_EVIDENCE_REVIEW_REQUIRED' }; }
      const decision = historyDecision(device, record);
      if (decision !== 'VALID_EVENT') { const committed = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `HISTORY#${id}` }, ConsistentRead: true })).Item; if (committed && canonical(committed.record) === canonical(record)) return { ...committed.result, verification: 'EXACT_RETRY', retry: true }; if (decision === 'HISTORY_DIVERGENCE') await alert(decision); return { eventId: id, status: decision === 'SEQUENCE_GAP' ? 'RETRYABLE_ERROR' : 'PERMANENT_ERROR', verification: decision, expectedSequence: device.sequence + 1 }; }
      if (replacementActivation) {
        const event = body.payload;
        const grant = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `REPLACEMENT#${event.grantId}` }, ConsistentRead: true })).Item;
        const p = grant?.payload;
        if (!p || grant.status !== 'COMMITTED_UNACTIVATED' || p.deviceId !== device.deviceId || p.enrollmentEpoch !== device.enrollmentRevision || p.ownershipId !== device.ownershipId || p.departureId !== body.departureId || p.gateId !== body.gateId || event.ownershipId !== p.ownershipId || event.grantId !== p.grantId || event.amount !== p.amount || event.allocationRevision !== p.allocationRevision || body.allocationRevision !== p.allocationRevision || body.sequence !== 1 || body.previousDigest !== null) {
          const committed = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `HISTORY#${id}` }, ConsistentRead: true })).Item;
          if (committed && canonical(committed.record) === canonical(record)) return { ...committed.result, verification: 'EXACT_RETRY', retry: true };
          return { eventId: id, status: 'PERMANENT_ERROR', verification: 'REPLACEMENT_ACTIVATION_INVALID' };
        }
        const at = new Date().toISOString(), result = { eventId: id, status: 'SYNCED_OK' };
        try { await this.db.transactWrite({ TransactItems: [
          { Update: { TableName: this.claimsTable, Key: { claimKey: `DEVICE#${device.deviceId}` }, UpdateExpression: 'SET #status = :active, #sequence = :one, #digest = :digest, allocationRevision = :revision, baseAllocation = :amount, lastSync = :at', ConditionExpression: '#status = :pending AND #sequence = :zero AND #digest = :genesis AND allocationRevision = :zero', ExpressionAttributeNames: { '#status': 'status', '#sequence': 'sequence', '#digest': 'digest' }, ExpressionAttributeValues: { ':active': 'ACTIVE', ':pending': 'PENDING_REPLACEMENT', ':one': 1, ':zero': 0, ':genesis': 'GENESIS', ':digest': record.digest, ':revision': p.allocationRevision, ':amount': p.amount, ':at': at } } },
          { Update: { TableName: this.claimsTable, Key: { claimKey: `REPLACEMENT#${p.grantId}` }, UpdateExpression: 'SET #status = :confirmed, activation = :activation', ConditionExpression: '#status = :committed AND payload.deviceId = :device AND payload.ownershipId = :ownership', ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':confirmed': 'ACTIVATION_CONFIRMED', ':committed': 'COMMITTED_UNACTIVATED', ':device': p.deviceId, ':ownership': p.ownershipId, ':activation': { eventId: id, deviceId: device.deviceId, at } } } },
          { Put: { TableName: this.claimsTable, Item: { claimKey: `HISTORY#${id}`, deviceId: device.deviceId, gateId: body.gateId, departureId: body.departureId, sequence: 1, digest: record.digest, type: body.type, record, result, acceptedAt: at }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
          { Update: { TableName: this.claimsTable, Key: { claimKey: `RECOVERY#${p.recoveryId}` }, UpdateExpression: 'SET replacement.#status = :continuity', ConditionExpression: 'replacement.deviceId = :device AND replacement.grantId = :grant', ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':continuity': 'OPERATIONAL_CONTINUITY_RESTORED', ':device': p.deviceId, ':grant': p.grantId } } },
          this.evidenceFenceAction(body.departureId)
        ] }); return { ...result, verification: 'VALID_EVENT' }; }
        catch (error) { if (conditional(error)) continue; throw error; }
      }
      const isBoarding = ['VERIFIED', 'MANUAL', 'OBSERVATION'].includes(body.type), event = body.payload;
      if (isBoarding && device.closed === true) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'GATE_CLOSED' };
      if (isBoarding && (body.type !== event.kind || event.eventId !== id || event.gateId !== body.gateId || event.departureId !== body.departureId || validateEvent(event, issuerPublicKey))) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'EVENT_PAYLOAD_INVALID' };
      if (device.enrollmentRevision > 1 && isBoarding) {
        if (event.ownershipId !== device.ownershipId || event.deviceId !== device.deviceId) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'OWNERSHIP_SCOPE_MISMATCH' };
        if (['VERIFIED', 'MANUAL'].includes(body.type)) {
          const binding = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `REPLACEMENTDEVICE#${device.deviceId}` }, ConsistentRead: true })).Item;
          const grant = binding && (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `REPLACEMENT#${binding.grantId}` }, ConsistentRead: true })).Item;
          if (grant?.status !== 'ACTIVATION_CONFIRMED') return { eventId: id, status: 'PERMANENT_ERROR', verification: 'REPLACEMENT_ALLOCATION_EXHAUSTED' };
          const existing = (await this.scanAll(this.eventsTable)).filter(r => r.event?.ownershipId === device.ownershipId && ['VERIFIED', 'MANUAL'].includes(r.event.kind)).length;
          if (existing >= grant.payload.amount) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'REPLACEMENT_ALLOCATION_EXHAUSTED' };
        }
      }
      if (body.type === 'CHECKPOINT' && (validateCheckpoint(event.checkpoint) || event.checkpoint.gateId !== body.gateId || event.checkpoint.departureId !== body.departureId || device.enrollmentRevision > 1 && event.checkpoint.ownershipId !== device.ownershipId)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'CHECKPOINT_INVALID' };
      if (body.type === 'GATE_CLOSURE' && event.closed !== true) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'EVENT_PAYLOAD_INVALID' };
      if (body.type === 'CAPACITY_SURRENDER' && (!/^[0-9a-f-]{36}$/.test(event.transferId || '') || event.receipt?.transferId !== event.transferId || event.receipt?.sourceGateId !== body.gateId || event.receipt?.departureId !== body.departureId)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'EVENT_PAYLOAD_INVALID' };
      if (body.type === 'GRANT_ACTIVATION' && (!/^[0-9a-f-]{36}$/.test(event.transferId || '') || event.acknowledgement?.transferId !== event.transferId || event.acknowledgement?.targetGateId !== body.gateId || event.acknowledgement?.departureId !== body.departureId)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'EVENT_PAYLOAD_INVALID' };
      const changesAllocation = ['CAPACITY_SURRENDER', 'GRANT_ACTIVATION'].includes(body.type);
      if (body.allocationRevision !== (device.allocationRevision ?? 0) + (changesAllocation ? 1 : 0)) return { eventId: id, status: 'PERMANENT_ERROR', verification: 'ALLOCATION_REVISION_MISMATCH' };
      if (isBoarding && (await this.db.get({ TableName: this.eventsTable, Key: { eventId: id }, ConsistentRead: true })).Item) {
        const committed = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `HISTORY#${id}` }, ConsistentRead: true })).Item;
        return committed && canonical(committed.record) === canonical(record) ? { ...committed.result, verification: 'EXACT_RETRY', retry: true } : { eventId: id, status: 'PERMANENT_ERROR', verification: 'IMMUTABLE_EVENT_CONFLICT' };
      }
      const claim = isBoarding && event.kind === 'VERIFIED' ? (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: claimKey(event) }, ConsistentRead: true })).Item : null;
      const result = claim && (claim.gateId !== event.gateId || !!event.ownershipId && claim.ownershipId !== event.ownershipId) ? { eventId: id, status: 'DUPLICATE_AFTER_SYNC', firstGateId: claim.gateId, firstEventId: claim.eventId, ...(event.ownershipId || claim.ownershipId ? { firstOwnershipId: claim.ownershipId ?? null } : {}) } : { eventId: id, status: 'SYNCED_OK' };
      const at = new Date().toISOString(), previousDigest = device.digest ?? 'GENESIS';
      const values = { ':oldSequence': device.sequence, ':oldDigest': previousDigest, ':active': 'ACTIVE', ':sequence': body.sequence, ':digest': record.digest, ':at': at, ':allocationRevision': body.allocationRevision };
      let update = 'SET #sequence = :sequence, #digest = :digest, lastSync = :at, allocationRevision = :allocationRevision';
      if (body.type === 'CHECKPOINT') { update += ', lastCheckpoint = :checkpoint'; values[':checkpoint'] = { eventId: id, sequence: body.sequence, digest: record.digest, at }; }
      if (body.type === 'GATE_CLOSURE') { update += ', closed = :closed'; values[':closed'] = true; }
      const actions = [
        { Update: { TableName: this.claimsTable, Key: { claimKey: `DEVICE#${device.deviceId}` }, UpdateExpression: update, ConditionExpression: '#sequence = :oldSequence AND #digest = :oldDigest AND #status = :active', ExpressionAttributeNames: { '#sequence': 'sequence', '#digest': 'digest', '#status': 'status' }, ExpressionAttributeValues: values } },
        { Put: { TableName: this.claimsTable, Item: { claimKey: `HISTORY#${id}`, deviceId: device.deviceId, gateId: body.gateId, departureId: body.departureId, sequence: body.sequence, digest: record.digest, type: body.type, record, result, acceptedAt: at }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
        this.evidenceFenceAction(body.departureId)
      ];
      if (isBoarding) {
        const core = { eventId: id, passId: event.passId, departureId: event.departureId, allocationVersion: event.allocationVersion ?? 1, gateId: event.gateId, kind: event.kind, occurredAt: event.occurredAt, reason: event.reason ?? null, ...(event.ownershipId ? { ownershipId: event.ownershipId, deviceId: event.deviceId } : {}) };
        actions.push({ Put: { TableName: this.eventsTable, Item: { eventId: id, fingerprint: fingerprint(event), event: core, reconciledAt: at, result, deviceId: device.deviceId, historyDigest: record.digest }, ConditionExpression: 'attribute_not_exists(eventId)' } });
        if (event.kind === 'VERIFIED' && !claim) actions.push({ Put: { TableName: this.claimsTable, Item: { claimKey: claimKey(event), gateId: event.gateId, eventId: id, occurredAt: event.occurredAt, ...(event.ownershipId ? { ownershipId: event.ownershipId } : {}) }, ConditionExpression: 'attribute_not_exists(claimKey)' } });
        if (result.status === 'DUPLICATE_AFTER_SYNC') actions.push({ Put: { TableName: this.claimsTable, Item: { claimKey: `CONFLICT#${id}`, conflictId: id, departureId: event.departureId, passId: event.passId, firstEventId: claim.eventId, secondEventId: id, firstGateId: claim.gateId, secondGateId: event.gateId, ...(event.ownershipId || claim.ownershipId ? { firstOwnershipId: claim.ownershipId ?? null, secondOwnershipId: event.ownershipId ?? null } : {}), firstOccurredAt: claim.occurredAt ?? null, secondOccurredAt: event.occurredAt, recordedAt: at, reason: 'DUPLICATE_AFTER_SYNC', reviewStatus: 'UNREVIEWED', workflowStatus: 'PENDING_START', workflowAttempts: 0, history: [] }, ConditionExpression: 'attribute_not_exists(claimKey)' } });
      }
      try { await this.db.transactWrite({ TransactItems: actions }); return { ...result, verification: 'VALID_EVENT' }; }
      catch (error) { if (!conditional(error)) throw error; }
    }
    throw Error('DEVICE_HISTORY_CONTENTION');
  }
  async applySignedBatch(records, issuerPublicKey) { const results = []; for (const record of records) results.push(await this.applySignedOne(record, issuerPublicKey)); return { results, summary: await this.getSummary() }; }
  async applyBatch(events) { const results = []; for (const event of events) results.push(await this.applyOne(event)); return { results, summary: await this.getSummary() }; }
  async scanAll(table) { const rows = []; let key; do { const page = await this.db.scan({ TableName: table, ConsistentRead: true, ...(key ? { ExclusiveStartKey: key } : {}) }); rows.push(...(page.Items || [])); key = page.LastEvaluatedKey; } while (key); return rows; }
  async getSummary() { const [events, claims] = await Promise.all([this.scanAll(this.eventsTable), this.scanAll(this.claimsTable)]); return { uniqueVerified: claims.filter(isClaim).length, conflicts: events.filter(e => e.result.status === 'DUPLICATE_AFTER_SYNC').length, manual: events.filter(e => e.event.kind === 'MANUAL').length, observations: events.filter(e => e.event.kind === 'OBSERVATION').length, physical: events.filter(e => e.event.kind === 'VERIFIED' || e.event.kind === 'MANUAL').length }; }
  async putCheckpoint(checkpoint) {
    const key = `CHECKPOINT#${checkpoint.departureId}#${checkpoint.gateId}${checkpoint.ownershipId ? `#${checkpoint.ownershipId}` : ''}`;
    let device;
    if (checkpoint.ownershipId) {
      device = await this.getDevice(checkpoint.deviceId);
      const grant = checkpoint.grantId && (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `REPLACEMENT#${checkpoint.grantId}` }, ConsistentRead: true })).Item;
      if (device?.ownershipId !== checkpoint.ownershipId || device.enrollmentRevision !== checkpoint.enrollmentRevision || grant?.status !== 'ACTIVATION_CONFIRMED' || grant.payload.ownershipId !== checkpoint.ownershipId) return { status: 'CHECKPOINT_MISMATCH' };
    } else { const binding = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `GATEDEVICE#${checkpoint.departureId}#${checkpoint.gateId}` }, ConsistentRead: true })).Item; device = binding && await this.getDevice(binding.deviceId); }
    if (device) { const signed = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `HISTORY#${checkpoint.historyEventId}` }, ConsistentRead: true })).Item; if (checkpoint.deviceId !== device.deviceId || checkpoint.enrollmentRevision !== device.enrollmentRevision || device.lastCheckpoint?.eventId !== checkpoint.historyEventId || device.lastCheckpoint?.digest !== checkpoint.historyDigest || device.lastCheckpoint?.sequence !== checkpoint.historySequence || canonical(signed?.record?.body?.payload?.checkpoint) !== canonical(checkpointContent(checkpoint))) return { status: 'CHECKPOINT_MISMATCH' }; }
    for (let i = 0; i < 5; i++) { const prior = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: key }, ConsistentRead: true })).Item; if (prior?.revision > checkpoint.revision) return { status: 'STALE_CHECKPOINT' }; if (prior?.revision === checkpoint.revision) return canonical(prior.checkpoint) === canonical(checkpoint) ? { status: 'CHECKPOINT_STORED', retry: true } : { status: 'CHECKPOINT_MISMATCH' }; try { await this.db.transactWrite({ TransactItems: [ { Put: { TableName: this.claimsTable, Item: { claimKey: key, revision: checkpoint.revision, checkpoint }, ConditionExpression: 'attribute_not_exists(claimKey) OR revision < :revision', ExpressionAttributeValues: { ':revision': checkpoint.revision } } }, this.evidenceFenceAction(checkpoint.departureId) ] }); return { status: 'CHECKPOINT_STORED' }; } catch (error) { if (conditional(error)) continue; throw error; } } throw Error('Checkpoint contention');
  }
  async getAssuranceData() { const [events, rows] = await Promise.all([this.scanAll(this.eventsTable), this.scanAll(this.claimsTable)]); return { events: events.map(r => ({ ...r.event, syncResult: r.result?.status ?? null, reconciledAt: r.reconciledAt ?? null })), claims: rows.filter(isClaim).map(r => ({ departureId: r.claimKey.split('#')[0], passId: r.claimKey.split('#')[1], gateId: r.gateId, eventId: r.eventId })), conflicts: rows.filter(r => r.claimKey.startsWith('CONFLICT#')).map(({ taskToken, ...r }) => r), checkpoints: rows.filter(r => r.claimKey.startsWith('CHECKPOINT#')).map(r => r.checkpoint), integrityAlerts: rows.filter(r => r.claimKey.startsWith('ALERT#')).map(r => ({ alertId: r.alertId, departureId: r.departureId, gateId: r.gateId, deviceId: r.deviceId, eventId: r.eventId, reason: r.reason, originalDigest: r.originalDigest ?? null, attemptedDigest: r.attemptedDigest ?? null, at: r.at })), transfers: rows.filter(r => r.claimKey.startsWith('TRANSFER#')).map(({ claimKey, ...r }) => r), devices: rows.filter(r => r.claimKey.startsWith('DEVICE#')).map(r => publicDevice({ ...r, digest: r.digest === 'GENESIS' ? null : r.digest })), signedHistory: rows.filter(r => r.claimKey.startsWith('HISTORY#')).map(r => ({ deviceId: r.deviceId, gateId: r.gateId, departureId: r.departureId, eventId: r.record?.body?.eventId, sequence: r.sequence, digest: r.digest, previousDigest: r.record?.body?.previousDigest, type: r.type, acceptedAt: r.acceptedAt })), recoveryCases: rows.filter(r => r.claimKey.startsWith('RECOVERY#')).map(({ claimKey, revision, ...r }) => r), replacementGrants: rows.filter(r => r.claimKey.startsWith('REPLACEMENT#')).map(({ claimKey, ...r }) => r) }; }
  async listRecoveryCases() { return (await this.scanAll(this.claimsTable)).filter(r => r.claimKey.startsWith('RECOVERY#')).map(({ claimKey, revision, ...r }) => r); }
  async recoveryMutation(id, change) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const key = `RECOVERY#${id}`, prior = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: key }, ConsistentRead: true })).Item;
      const data = await this.getAssuranceData(), state = { recoveryCases: Object.fromEntries(data.recoveryCases.map(r => [r.recoveryId, structuredClone(r)])) };
      if (prior) { const { claimKey, revision, ...authoritative } = prior; state.recoveryCases[id] = structuredClone(authoritative); }
      const result = change(state, data), revision = (prior?.revision ?? 0) + 1;
      if (result.retry) return result;
      const next = { claimKey: key, revision, ...state.recoveryCases[id] };
      try {
        if (!prior) await this.db.transactWrite({ TransactItems: [
          { Put: { TableName: this.claimsTable, Item: next, ConditionExpression: 'attribute_not_exists(claimKey)' } },
          { Put: { TableName: this.claimsTable, Item: { claimKey: `RECOVERYDEVICE#${result.deviceId}`, recoveryId: id }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
          this.evidenceFenceAction(next.departureId)
        ] });
        else await this.db.transactWrite({ TransactItems: [ { Put: { TableName: this.claimsTable, Item: next, ConditionExpression: 'revision = :prior', ExpressionAttributeValues: { ':prior': prior.revision } } }, this.evidenceFenceAction(next.departureId) ] });
        return result;
      }
      catch (error) { if (!conditional(error)) throw error; }
    }
    throw Error('RECOVERY_CONTENTION');
  }
  async openRecovery(input, at) { return this.recoveryMutation(input.recoveryId, (state, data) => openRecovery(state, input, data, at)); }
  async recordRecoveryEvidence(id, input, at) { return this.recoveryMutation(id, (state, data) => recordRecoveryEvidence(state, id, input, data, at)); }
  async authorizeRecovery(id, input, at) { return this.recoveryMutation(id, (state, data) => authorizeRecovery(state, id, input, data, at)); }
  async completeRecovery(id, input, at) { return this.recoveryMutation(id, (state, data) => completeRecovery(state, id, input, data, at)); }
  async listConflicts() { return (await this.scanAll(this.claimsTable)).filter(c => c.claimKey.startsWith('CONFLICT#')); }
  async getConflict(id) { return (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `CONFLICT#${id}` }, ConsistentRead: true })).Item ?? null; }
  async updateConflict(id, patch) { const row = await this.getConflict(id); if (!row) return null; const names = Object.keys(patch); const updated = await this.db.update({ TableName: this.claimsTable, Key: { claimKey: `CONFLICT#${id}` }, UpdateExpression: `SET ${names.map((k, i) => `#k${i} = :v${i}`).join(', ')}`, ConditionExpression: 'attribute_exists(claimKey)', ExpressionAttributeNames: Object.fromEntries(names.map((k, i) => [`#k${i}`, k])), ExpressionAttributeValues: Object.fromEntries(names.map((k, i) => [`:v${i}`, patch[k]])), ReturnValues: 'ALL_NEW' }); return updated.Attributes; }
  async markWorkflowStarted(id, executionArn, at) {
    try { const updated = await this.db.update({ TableName: this.claimsTable, Key: { claimKey: `CONFLICT#${id}` }, UpdateExpression: 'SET executionArn = :arn, workflowUpdatedAt = :at, #status = :started', ConditionExpression: '#status IN (:pending, :failed)', ExpressionAttributeNames: { '#status': 'workflowStatus' }, ExpressionAttributeValues: { ':arn': executionArn, ':at': at, ':started': 'STARTED', ':pending': 'PENDING_START', ':failed': 'START_FAILED' }, ReturnValues: 'ALL_NEW' }); return updated.Attributes; }
    catch (error) { if (error.name !== 'ConditionalCheckFailedException') throw error; return this.updateConflict(id, { executionArn, workflowUpdatedAt: at }); }
  }
  async markWorkflowStartFailed(id, at) {
    try { const updated = await this.db.update({ TableName: this.claimsTable, Key: { claimKey: `CONFLICT#${id}` }, UpdateExpression: 'SET #status = :failed, workflowAttempts = if_not_exists(workflowAttempts, :zero) + :one, workflowUpdatedAt = :at', ConditionExpression: '#status IN (:pending, :failed)', ExpressionAttributeNames: { '#status': 'workflowStatus' }, ExpressionAttributeValues: { ':pending': 'PENDING_START', ':failed': 'START_FAILED', ':zero': 0, ':one': 1, ':at': at }, ReturnValues: 'ALL_NEW' }); return updated.Attributes; }
    catch (error) { if (error.name !== 'ConditionalCheckFailedException') throw error; return this.getConflict(id); }
  }
  async reviewConflict(id, action, reason, at) { try { const updated = await this.db.update({ TableName: this.claimsTable, Key: { claimKey: `CONFLICT#${id}` }, UpdateExpression: 'SET #review = :action, #history = list_append(if_not_exists(#history, :empty), :entry)', ConditionExpression: '#review = :expected', ExpressionAttributeNames: { '#review': 'reviewStatus', '#history': 'history' }, ExpressionAttributeValues: { ':action': action, ':expected': action === 'ACKNOWLEDGED' ? 'UNREVIEWED' : 'ACKNOWLEDGED', ':empty': [], ':entry': [{ action, reason, at }] }, ReturnValues: 'ALL_NEW' }); return updated.Attributes; } catch (error) { if (error.name === 'ConditionalCheckFailedException') return await this.getConflict(id) ? false : null; throw error; } }
  async getTransfer(id) { const row = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `TRANSFER#${id}` }, ConsistentRead: true })).Item; if (!row) return null; const { claimKey, ...transfer } = row; return transfer; }
  async listTransfers() { return (await this.scanAll(this.claimsTable)).filter(r => r.claimKey.startsWith('TRANSFER#')).map(({ claimKey, ...r }) => r); }
  async createDeviceChallenge(scope, now = Date.now()) {
    const c = newChallenge(scope, now);
    await this.db.put({ TableName: this.claimsTable, Item: { claimKey: `CHALLENGE#${c.challengeId}`, ...c, expiresEpoch: Math.floor(Date.parse(c.expiresAt) / 1000) }, ConditionExpression: 'attribute_not_exists(claimKey)' });
    return c;
  }
  async createReplacementChallenge(scope, now = Date.now()) {
    const data = await this.getAssuranceData();
    const state = { devices: Object.fromEntries(data.devices.map(d => [d.deviceId, d])), recoveryCases: Object.fromEntries(data.recoveryCases.map(c => [c.recoveryId, c])) };
    const c = newReplacementChallenge(state, scope, now);
    await this.db.put({ TableName: this.claimsTable, Item: { claimKey: `CHALLENGE#${c.challengeId}`, ...c, expiresEpoch: Math.floor(Date.parse(c.expiresAt) / 1000) }, ConditionExpression: 'attribute_not_exists(claimKey)' });
    return c;
  }
  async enrollDevice(id, publicKey, proof, now = Date.now()) {
    const c = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `CHALLENGE#${id}` }, ConsistentRead: true })).Item;
    if (!c || c.status !== 'ISSUED' || Date.parse(c.expiresAt) <= now) throw Error('ENROLLMENT_CHALLENGE_UNAVAILABLE');
    if (typeof publicKey !== 'string' || publicKey.length > 256 || !await verifyEnrollment(c, proof, publicKey)) throw Error('ENROLLMENT_PROOF_INVALID');
    const replacement = c.enrollmentRevision > 1;
    if (replacement) { const recovery = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `RECOVERY#${c.recoveryId}` }, ConsistentRead: true })).Item, original = recovery && await this.getDevice(recovery.deviceId); if (!recovery || ['RECOVERED', 'CLOSED'].includes(recovery.status) || !original || original.status === 'ACTIVE' || recovery.gateId !== c.gateId || recovery.departureId !== c.departureId || c.enrollmentRevision !== original.enrollmentRevision + 1) throw Error('REPLACEMENT_ENROLLMENT_BLOCKED'); }
    const row = { deviceId: c.deviceId, gateId: c.gateId, departureId: c.departureId, enrollmentRevision: c.enrollmentRevision, ...(replacement ? { ownershipId: c.ownershipId, recoveryId: c.recoveryId, baseAllocation: 0 } : {}), keyId: deviceKeyId(publicKey), publicKey, status: replacement ? 'PENDING_REPLACEMENT' : 'ACTIVE', closed: false, sequence: 0, digest: 'GENESIS', allocationRevision: 0, lastCheckpoint: null, lastSync: null, enrolledAt: new Date(now).toISOString() };
    try { await this.db.transactWrite({ TransactItems: [
      { Update: { TableName: this.claimsTable, Key: { claimKey: `CHALLENGE#${id}` }, UpdateExpression: 'SET #status = :consumed', ConditionExpression: '#status = :issued AND expiresEpoch > :now', ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':issued': 'ISSUED', ':consumed': 'CONSUMED', ':now': Math.floor(now / 1000) } } },
      { Put: { TableName: this.claimsTable, Item: { claimKey: `DEVICE#${c.deviceId}`, ...row }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
      { Put: { TableName: this.claimsTable, Item: replacement ? { claimKey: `REPLACEMENTENROLLMENT#${c.recoveryId}`, deviceId: c.deviceId, ownershipId: c.ownershipId, enrollmentEpoch: c.enrollmentRevision } : { claimKey: `GATEDEVICE#${c.departureId}#${c.gateId}`, deviceId: c.deviceId }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
      ...(replacement ? [{ Update: { TableName: this.claimsTable, Key: { claimKey: `RECOVERY#${c.recoveryId}` }, UpdateExpression: 'SET replacement = :replacement', ConditionExpression: '#status <> :closed AND #status <> :recovered AND attribute_not_exists(replacement)', ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':closed': 'CLOSED', ':recovered': 'RECOVERED', ':replacement': { deviceId: c.deviceId, ownershipId: c.ownershipId, enrollmentEpoch: c.enrollmentRevision, status: 'ENROLLED_ZERO_ALLOCATION', grantId: null } } } }] : []),
      this.evidenceFenceAction(c.departureId)
    ] }); } catch (error) { if (conditional(error)) throw Error('ENROLLMENT_CONFLICT'); throw error; }
    return publicDevice({ ...row, digest: null });
  }
  async getDevice(id) { const row = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `DEVICE#${id}` }, ConsistentRead: true })).Item; return publicDevice(row && { ...row, digest: row.digest === 'GENESIS' ? null : row.digest }); }
  async getDeviceForGate(departureId, gateId) { const row = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `GATEDEVICE#${departureId}#${gateId}` }, ConsistentRead: true })).Item; return row ? this.getDevice(row.deviceId) : null; }
  async getSignedHistory(id) { const row = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `HISTORY#${id}` }, ConsistentRead: true })).Item; return row ? { record: row.record, result: row.result, acceptedAt: row.acceptedAt } : null; }
  async listDevices() { return (await this.scanAll(this.claimsTable)).filter(r => r.claimKey.startsWith('DEVICE#')).map(r => publicDevice({ ...r, digest: r.digest === 'GENESIS' ? null : r.digest })); }
  async listReplacementGrants() { return (await this.scanAll(this.claimsTable)).filter(r => r.claimKey.startsWith('REPLACEMENT#')).map(({ claimKey, ...r }) => r); }
  async commitReplacement(request, privateKey, at) {
    const device = await this.getDevice(request.deviceId), recovery = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `RECOVERY#${request.recoveryId}` }, ConsistentRead: true })).Item;
    const payload = replacementPayload(request, device, recovery, this.config);
    const existing = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `REPLACEMENT#${payload.grantId}` }, ConsistentRead: true })).Item;
    if (existing) { if (canonical(existing.payload) !== canonical(payload)) throw Error('REPLACEMENT_GRANT_ID_CONFLICT'); const { claimKey, ...prior } = existing; return { ...prior, retry: true }; }
    const grants = await this.listReplacementGrants(), ledger = { replacementGrants: Object.fromEntries(grants.map(g => [g.payload.grantId, g])) };
    const row = commitReplacement(ledger, request, device, recovery, privateKey, at, this.authorizationConfig);
    const initial = unallocatedBalance(this.authorizationConfig, payload.departureId, []).available;
    try { await this.db.transactWrite({ TransactItems: [
      { Update: { TableName: this.claimsTable, Key: { claimKey: `REPLACEMENTPOOL#${payload.departureId}` }, UpdateExpression: 'SET reserved = if_not_exists(reserved, :zero) + :amount', ConditionExpression: 'attribute_not_exists(claimKey) OR reserved <= :maxBefore', ExpressionAttributeValues: { ':zero': 0, ':amount': payload.amount, ':maxBefore': initial - payload.amount } } },
      { Put: { TableName: this.claimsTable, Item: { claimKey: `REPLACEMENT#${payload.grantId}`, ...row }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
      { Put: { TableName: this.claimsTable, Item: { claimKey: `REPLACEMENTDEVICE#${payload.deviceId}`, grantId: payload.grantId, ownershipId: payload.ownershipId }, ConditionExpression: 'attribute_not_exists(claimKey)' } },
      { Update: { TableName: this.claimsTable, Key: { claimKey: `RECOVERY#${payload.recoveryId}` }, UpdateExpression: 'SET replacement = :replacement', ConditionExpression: 'replacement.deviceId = :device AND replacement.#status = :pending', ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':device': payload.deviceId, ':pending': 'ENROLLED_ZERO_ALLOCATION', ':replacement': recovery.replacement } } },
      this.evidenceFenceAction(payload.departureId)
    ] }); return row; }
    catch (error) { if (!conditional(error)) throw error; const prior = (await this.db.get({ TableName: this.claimsTable, Key: { claimKey: `REPLACEMENT#${payload.grantId}` }, ConsistentRead: true })).Item; if (prior && canonical(prior.payload) === canonical(payload)) { const { claimKey, ...grant } = prior; return { ...grant, retry: true }; } throw Error('INDEPENDENT_CAPACITY_UNAVAILABLE'); }
  }
  async changeDeviceStatus(id, status) {
    if (!['REVIEW_REQUIRED', 'QUARANTINED', 'RETIRED'].includes(status)) throw Error('INVALID_DEVICE_STATUS');
    const row = await this.getDevice(id); if (!row) throw Error('UNKNOWN_DEVICE');
    if (row.status === 'RETIRED' || (row.status === 'QUARANTINED' && status === 'REVIEW_REQUIRED')) throw Error('INVALID_DEVICE_TRANSITION');
    try { await this.db.transactWrite({ TransactItems: [
      { Update: { TableName: this.claimsTable, Key: { claimKey: `DEVICE#${id}` }, UpdateExpression: 'SET #status = :next', ConditionExpression: '#status = :prior', ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':next': status, ':prior': row.status } } },
      this.evidenceFenceAction(row.departureId)
    ] }); } catch (error) { if (conditional(error)) throw Error('DEVICE_STATUS_CONTENTION'); throw error; }
    return this.getDevice(id);
  }
  async requestTransfer(request, at) {
    const error = validateTransfer(request); if (error) throw Error(error);
    const row = { ...transferFields(request), state: 'REQUESTED', requestedAt: at, history: [{ state: 'REQUESTED', at }] };
    try { await this.db.transactWrite({ TransactItems: [ { Put: { TableName: this.claimsTable, Item: { claimKey: `TRANSFER#${request.transferId}`, ...row }, ConditionExpression: 'attribute_not_exists(claimKey)' } }, this.evidenceFenceAction(request.departureId) ] }); return row; }
    catch (failure) { if (!conditional(failure)) throw failure; const prior = await this.getTransfer(request.transferId); if (!prior || canonical(transferFields(prior)) !== canonical(transferFields(request))) throw Error('TRANSFER_ID_MISMATCH'); return { ...prior, retry: true }; }
  }
  async commitSurrender(id, receipt, grant, at) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = await this.getTransfer(id); if (!row) throw Error('TRANSFER_NOT_FOUND');
      if (validateSurrender(receipt, row) || canonical(grant?.payload) !== canonical(grantPayload(row, receipt)) || typeof grant.signature !== 'string') throw Error('INVALID_SURRENDER');
      if (row.state !== 'REQUESTED') { if (canonical(row.receipt) !== canonical(receipt) || canonical(row.grant) !== canonical(grant)) throw Error('TRANSFER_ID_MISMATCH'); return { ...row, retry: true }; }
      const next = { ...row, receipt, grant, state: 'GRANT_COMMITTED', grantedAt: at, history: [...row.history, { state: 'GRANT_COMMITTED', at }] };
      try { await this.db.transactWrite({ TransactItems: [ { Update: { TableName: this.claimsTable, Key: { claimKey: `TRANSFER#${id}` }, UpdateExpression: 'SET #state = :state, receipt = :receipt, grant = :grant, grantedAt = :at, history = :history', ConditionExpression: '#state = :expected', ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ':state': next.state, ':receipt': receipt, ':grant': grant, ':at': at, ':history': next.history, ':expected': 'REQUESTED' } } }, this.evidenceFenceAction(row.departureId) ] }); return next; }
      catch (failure) { if (!conditional(failure)) throw failure; }
    }
    throw Error('TRANSFER_CONTENTION');
  }
  async completeTransfer(id, acknowledgement, at) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = await this.getTransfer(id); if (!row) throw Error('TRANSFER_NOT_FOUND');
      if (validateActivation(acknowledgement, row)) throw Error('INVALID_ACTIVATION');
      if (row.state === 'COMPLETED') { if (canonical(row.acknowledgement) !== canonical(acknowledgement)) throw Error('TRANSFER_ID_MISMATCH'); return { ...row, retry: true }; }
      if (row.state !== 'GRANT_COMMITTED') throw Error('GRANT_NOT_COMMITTED');
      const next = { ...row, acknowledgement, state: 'COMPLETED', completedAt: at, history: [...row.history, { state: 'COMPLETED', at }] };
      try { await this.db.transactWrite({ TransactItems: [ { Update: { TableName: this.claimsTable, Key: { claimKey: `TRANSFER#${id}` }, UpdateExpression: 'SET #state = :state, acknowledgement = :ack, completedAt = :at, history = :history', ConditionExpression: '#state = :expected', ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ':state': next.state, ':ack': acknowledgement, ':at': at, ':history': next.history, ':expected': 'GRANT_COMMITTED' } } }, this.evidenceFenceAction(row.departureId) ] }); return next; }
      catch (failure) { if (!conditional(failure)) throw failure; }
    }
    throw Error('TRANSFER_CONTENTION');
  }

}

export async function createAwsRepository(region, eventsTable, claimsTable) {
  const [{ DynamoDBClient }, { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, ScanCommand, UpdateCommand }] = await Promise.all([import('@aws-sdk/client-dynamodb'), import('@aws-sdk/lib-dynamodb')]);
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const db = {
    get: input => client.send(new GetCommand(input)), put: input => client.send(new PutCommand(input)),
    transactWrite: input => client.send(new TransactWriteCommand(input)), scan: input => client.send(new ScanCommand(input)), update: input => client.send(new UpdateCommand(input))
  };
  return new AwsRepository(db, eventsTable, claimsTable);
}
