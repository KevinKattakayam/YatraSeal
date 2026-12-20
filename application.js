import { createPublicKey, sign, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonical, DEPARTURE } from './shared.js';
import { CONFIG, departure } from './config.js';
import { validateEvent } from './sync-core.js';
import { departureAssurance, validateCheckpoint } from './assurance.js';
import { createEvidence } from './evidence.js';
import { validateTransfer, grantPayload } from './capacity-transfer.js';
import { capacityUncertainty, continuityPlan } from './recovery.js';
import { verifyRecoveryPass, recoveryIssuerKeyIdFor } from './recovery-pass.js';

const same = (a, b) => { if (!a || !b) return false; const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const response = (status, body) => ({ status, body });
const reasons = new Set(['DUPLICATE_PRESENTATION', 'GATE_PROCESS_REVIEW', 'DEMO_EXCEPTION']);
export function createApplication({ repository, privateKey, mode = 'local', auth = {}, workflow = null, logger = () => {}, now = () => new Date().toISOString(), recoveryAuthorizationEnabled = false }) {
  if (!privateKey) throw Error('Issuer private key required');
  const issuerPublicKey = createPublicKey(privateKey);
  const publicKey = issuerPublicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const entitlementPublicKey = issuerPublicKey.export({ type: 'spki', format: 'pem' }).toString();
  const recoveryIssuerKeyId = recoveryIssuerKeyIdFor(privateKey);
  const protectedAction = (headers, role) => role === 'operator'
    ? typeof auth.operator === 'string' && auth.operator.length >= 24 && same(headers['x-demo-operator-token'], auth.operator)
    : typeof auth.gate === 'string' && auth.gate.length >= 24 && same(headers['x-demo-gate-token'], auth.gate);
  return async function handle({ method, path, body = '', headers = {}, requestId = randomUUID() }) {
    const log = (kind, details = {}) => logger({ kind, requestId, ...details });
    try {
      if (method === 'GET' && path === '/api/public-key') return response(200, { keyId: 'demo-1', spki: publicKey, recoveryKeyId: recoveryIssuerKeyId });
      if (method === 'GET' && path === '/api/config') return response(200, CONFIG);
      if (method === 'GET' && path === '/api/backend-config') return response(200, { mode, configured: true, operatorConfigured: typeof auth.operator === 'string' && auth.operator.length >= 24, gateConfigured: typeof auth.gate === 'string' && auth.gate.length >= 24, capabilities: { passengerRecoveryAuthorization: mode === 'local', recoveryPassIssuance: mode === 'local', recoveryCapacityHandoff: mode === 'local', recoveryBoardingReconciliation: mode === 'local' } });
      if (path === '/api/operator/access' && method === 'GET') {
        if (typeof auth.operator !== 'string' || auth.operator.length < 24) return response(503, { errorCode: 'OPERATOR_ACCESS_NOT_CONFIGURED' });
        if (!protectedAction(headers, 'operator')) return response(403, { errorCode: 'OPERATOR_AUTHORIZATION_REQUIRED' });
        return response(200, { authenticated: true, role: 'OPERATOR', mode, capabilities: { passengerRecoveryAuthorization: mode === 'local', recoveryPassIssuance: mode === 'local', recoveryCapacityHandoff: mode === 'local', recoveryBoardingReconciliation: mode === 'local' } });
      }
      const recoveryOperator = headers => protectedAction(headers, 'operator');
      if (path === '/api/v2/recovery/assurance' && method === 'POST') {
        if (!recoveryOperator(headers)) return response(403, { errorCode:'OPERATOR_AUTHORIZATION_REQUIRED' });
        if (typeof repository.getV2RecoveryAssurance !== 'function') return response(501, { errorCode:'UNSUPPORTED_BACKEND_CAPABILITY' });
        if (body.length > 1024) return response(413, { errorCode:'ASSURANCE_REQUEST_TOO_LARGE' });
        let input;
        try { input=JSON.parse(body); } catch { return response(400, { errorCode:'MALFORMED_ASSURANCE_REQUEST' }); }
        if (!input || Object.keys(input).join(',')!=='authorizationId' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.authorizationId||'')) return response(400, { errorCode:'MALFORMED_ASSURANCE_REQUEST' });
        const result=await repository.getV2RecoveryAssurance(input.authorizationId);
        return result ? response(200,result) : response(404,{errorCode:'AUTHORIZATION_NOT_FOUND'});
      }
      if (path === '/api/passenger-recovery/eligibility' && method === 'POST') {
        if (!recoveryOperator(headers)) return response(403, { errorCode: 'OPERATOR_AUTHORIZATION_REQUIRED' });
        if (mode === 'aws' && !recoveryAuthorizationEnabled) return response(501, { errorCode: 'UNSUPPORTED_BACKEND_CAPABILITY', capability: 'PASSENGER_RECOVERY_AUTHORIZATION' });
        if (body.length > 8192) return response(413, { errorCode: 'ELIGIBILITY_REQUEST_TOO_LARGE' });
        let input; try { input = JSON.parse(body || '{}'); } catch { return response(400, { errorCode: 'MALFORMED_ELIGIBILITY_REQUEST' }); }
        if (!input || typeof input !== 'object' || Array.isArray(input)) return response(400, { errorCode: 'MALFORMED_ELIGIBILITY_REQUEST' });
        const selectedRecovery = input.recoveryDepartureId ?? 'DEMO-RECOVERY-001';
        const caseSnapshot = mode === 'local' ? await repository.getRecoveryCaseSnapshot({ departureId:'DEMO-WINTER-001', recoveryDepartureId:selectedRecovery, entitlements:input.entitlements }) : null;
        if (mode === 'local' && !['CURRENT','INCOMPLETE'].includes(caseSnapshot?.status)) return response(503, { errorCode:caseSnapshot?.reasonCode ?? 'CASE_SNAPSHOT_UNAVAILABLE' });
        const result = await repository.evaluatePassengerRecoveryEligibility(input, entitlementPublicKey, Date.parse(now()));
        if (mode === 'local') {
          const fence = await repository.validateRecoveryCaseSnapshot(caseSnapshot);
          if (!['CURRENT','INCOMPLETE'].includes(fence.status)) return response(409, { errorCode:fence.reasonCode ?? 'CASE_SNAPSHOT_STALE', caseSnapshotStatus:fence.status });
        }
        return response(result.accepted ? 200 : 400, mode === 'local' ? { ...result, caseSnapshot } : result);
      }
      if (path === '/api/passenger-recovery/authorizations' && method === 'POST') {
        if (!recoveryOperator(headers)) return response(403, { errorCode: 'OPERATOR_AUTHORIZATION_REQUIRED' });
        if (mode === 'aws' && !recoveryAuthorizationEnabled) return response(501, { errorCode: 'UNSUPPORTED_BACKEND_CAPABILITY', capability: 'PASSENGER_RECOVERY_AUTHORIZATION' });
        if (body.length > 32768) return response(413, { errorCode: 'AUTHORIZATION_REQUEST_TOO_LARGE' });
        let input; try { input = JSON.parse(body || '{}'); } catch { return response(400, { errorCode: 'MALFORMED_RECOVERY_AUTHORIZATION' }); }
        if (!input || typeof input !== 'object' || Array.isArray(input)) return response(400, { errorCode: 'MALFORMED_RECOVERY_AUTHORIZATION' });
        const result = await repository.authorizePassengerRecovery(input, entitlementPublicKey, now());
        if (result.accepted) { log('passenger_recovery_authorized', { authorizationId: result.authorizationId, operationId: result.operationId, passengers: result.passengers.length }); return response(200, result); }
        const status = ['AUTHORIZATION_STATE_INCONSISTENT', 'AUTHORITATIVE_STATE_UNAVAILABLE', 'EVIDENCE_FENCE_NOT_READY', 'RECOVERY_AUTHORIZATION_NOT_READY', 'CAPACITY_OWNERSHIP_INCONSISTENT', 'EVIDENCE_SNAPSHOT_UNSTABLE', 'AUTHORIZATION_OUTCOME_UNKNOWN', 'RECOVERY_TRANSACTION_RETRY_EXHAUSTED'].includes(result.errorCode) ? 503 : result.errorCode === 'RECOVERY_TRANSACTION_TOO_LARGE' || result.errorCode === 'RECOVERY_TRANSACTION_ITEM_TOO_LARGE' ? 413 : ['OPERATION_ID_CONFLICT', 'STALE_CAPACITY_REVISION', 'STALE_ENTITLEMENT_EVIDENCE', 'ENTITLEMENT_ALREADY_AUTHORIZED', 'ORIGINAL_ENTITLEMENT_CONSUMED', 'ORIGINAL_ENTITLEMENT_ACTIVE', 'ORIGINAL_ENTITLEMENT_UNCERTAIN', 'ORIGINAL_ENTITLEMENT_UNVERIFIABLE', 'INSUFFICIENT_CONFIRMED_CAPACITY'].includes(result.errorCode) ? 409 : 400;
        return response(status, result);
      }
      const recoveryAuthorization = /^\/api\/passenger-recovery\/authorizations\/([0-9a-f-]{36})$/.exec(path);
      if (recoveryAuthorization && method === 'GET') {
        if (!recoveryOperator(headers)) return response(403, { errorCode: 'OPERATOR_AUTHORIZATION_REQUIRED' });
        if (mode === 'aws' && !recoveryAuthorizationEnabled) return response(501, { errorCode: 'UNSUPPORTED_BACKEND_CAPABILITY', capability: 'PASSENGER_RECOVERY_AUTHORIZATION' });
        const result = await repository.getPassengerRecoveryAuthorization(recoveryAuthorization[1]);
        return result ? response(result.accepted ? 200 : 503, result) : response(404, { errorCode: 'AUTHORIZATION_NOT_FOUND' });
      }
      if (path === '/api/passenger-recovery/passes' && method === 'POST') {
        if (!recoveryOperator(headers)) return response(403, { errorCode: 'OPERATOR_AUTHORIZATION_REQUIRED' });
        if (mode === 'aws') return response(501, { errorCode: 'UNSUPPORTED_BACKEND_CAPABILITY', capability: 'PASSENGER_RECOVERY_PASS_ISSUANCE' });
        if (body.length > 1024) return response(413, { errorCode: 'RECOVERY_PASS_ISSUANCE_REQUEST_TOO_LARGE' });
        let input; try { input = JSON.parse(body || '{}'); } catch { return response(400, { errorCode: 'MALFORMED_RECOVERY_PASS_ISSUANCE' }); }
        if (!input || typeof input !== 'object' || Array.isArray(input)) return response(400, { errorCode: 'MALFORMED_RECOVERY_PASS_ISSUANCE' });
        const result = await repository.issuePassengerRecoveryPasses(input, privateKey, recoveryIssuerKeyId, entitlementPublicKey, Date.parse(now()));
        return response(result.accepted ? 200 : ['AUTHORIZATION_NOT_FOUND', 'RECOVERY_PASSES_ALREADY_ISSUED', 'RECOVERY_PASS_ALREADY_BOUND', 'RECOVERY_PASS_OPERATION_ID_CONFLICT'].includes(result.errorCode) ? 409 : 400, result);
      }
      const recoveryPasses = /^\/api\/passenger-recovery\/passes\/([0-9a-f-]{36})$/.exec(path);
      if (recoveryPasses && method === 'GET') {
        if (!recoveryOperator(headers)) return response(403, { errorCode: 'OPERATOR_AUTHORIZATION_REQUIRED' });
        if (mode === 'aws') return response(501, { errorCode: 'UNSUPPORTED_BACKEND_CAPABILITY', capability: 'PASSENGER_RECOVERY_PASS_ISSUANCE' });
        const result = await repository.getRecoveryPassIssuance(recoveryPasses[1], entitlementPublicKey);
        return result ? response(result.errorCode ? 503 : 200, result) : response(404, { errorCode: 'AUTHORIZATION_NOT_FOUND' });
      }
      if (path === '/api/passenger-recovery/handoffs' && method === 'POST') {
        if (!recoveryOperator(headers)) return response(403, { errorCode: 'OPERATOR_AUTHORIZATION_REQUIRED' });
        if (mode === 'aws') return response(501, { errorCode: 'UNSUPPORTED_BACKEND_CAPABILITY', capability: 'PASSENGER_RECOVERY_CAPACITY_HANDOFF' });
        if (body.length > 1024) return response(413, { errorCode: 'RECOVERY_HANDOFF_REQUEST_TOO_LARGE' });
        let input; try { input = JSON.parse(body || '{}'); } catch { return response(400, { errorCode: 'MALFORMED_RECOVERY_HANDOFF' }); }
        if (!input || typeof input !== 'object' || Array.isArray(input)) return response(400, { errorCode: 'MALFORMED_RECOVERY_HANDOFF' });
        const result = await repository.commitRecoveryCapacityHandoff(input, privateKey, entitlementPublicKey, Date.parse(now()));
        return response(result.accepted ? 200 : ['AUTHORIZATION_NOT_FOUND', 'RECOVERY_RIGHT_ALREADY_HANDED_OFF', 'RECOVERY_HANDOFF_OPERATION_ID_CONFLICT', 'RECOVERY_DESTINATION_NOT_ELIGIBLE', 'RECOVERY_AUTHORIZATION_NOT_HANDOFF_READY'].includes(result.errorCode) ? 409 : result.errorCode?.includes('INCONSISTENT') ? 503 : 400, result);
      }
      const recoveryHandoffDevice = /^\/api\/passenger-recovery\/handoffs\/device\/([0-9a-f-]{36})$/.exec(path);
      if (recoveryHandoffDevice && method === 'GET') {
        if (!protectedAction(headers, 'gate')) return response(403, { errorCode: 'GATE_AUTHORIZATION_REQUIRED' });
        if (mode === 'aws') return response(501, { errorCode: 'UNSUPPORTED_BACKEND_CAPABILITY', capability: 'PASSENGER_RECOVERY_CAPACITY_HANDOFF' });
        const result = await repository.getRecoveryHandoffsForDevice(recoveryHandoffDevice[1]);
        return response(result.accepted ? 200 : result.errorCode === 'UNKNOWN_RECOVERY_DESTINATION_DEVICE' ? 404 : 400, result);
      }
      const recoveryHandoffStatus = /^\/api\/passenger-recovery\/handoffs\/([0-9a-f-]{36})$/.exec(path);
      if (recoveryHandoffStatus && method === 'GET') {
        if (!recoveryOperator(headers)) return response(403, { errorCode: 'OPERATOR_AUTHORIZATION_REQUIRED' });
        if (mode === 'aws') return response(501, { errorCode: 'UNSUPPORTED_BACKEND_CAPABILITY', capability: 'PASSENGER_RECOVERY_CAPACITY_HANDOFF' });
        const result = await repository.getRecoveryHandoffStatus(recoveryHandoffStatus[1]);
        return result ? response(200, result) : response(404, { errorCode: 'RECOVERY_HANDOFF_NOT_FOUND' });
      }
      if (path === '/api/passenger-recovery/passes/verify' && method === 'POST') {
        if (body.length > 12288) return response(413, { errorCode: 'RECOVERY_PASS_TOO_LARGE' });
        let input; try { input = JSON.parse(body || '{}'); } catch { return response(400, { errorCode: 'MALFORMED_RECOVERY_PASS' }); }
        if (!input || typeof input !== 'object' || Array.isArray(input) || !input.envelope) return response(400, { errorCode: 'MALFORMED_RECOVERY_PASS' });
        return response(200, verifyRecoveryPass(input.envelope, { [recoveryIssuerKeyId]: entitlementPublicKey }, Date.parse(now())));
      }
      if (method === 'GET' && path === '/api/health') { try { await repository.getSummary(); return response(200, { mode, configValid: true, repository: 'REACHABLE', workflow: workflow ? 'CONFIGURED' : 'UNAVAILABLE' }); } catch { log('repository_failure'); return response(503, { mode, configValid: true, repository: 'UNAVAILABLE', workflow: workflow ? 'CONFIGURED' : 'UNAVAILABLE' }); } }
      if (method === 'GET' && path === '/api/summary') return response(200, await repository.getSummary());
      if (path === '/api/devices' && method === 'GET') { if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' }); return response(200, { devices: await repository.listDevices() }); }
      if (['/api/recovery-cases', '/api/recovery-cases/recovery'].includes(path) && method === 'GET') { if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' }); const data = await repository.getAssuranceData(), departureId = path.endsWith('/recovery') ? 'DEMO-RECOVERY-001' : DEPARTURE; const capacity = capacityUncertainty({ ...data, departureId }); const cases = (data.recoveryCases || []).filter(c => c.departureId === departureId); return response(200, { cases, capacity, recommendations: continuityPlan(capacity, cases, (data.devices || []).filter(d => d.departureId === departureId)) }); }
      if (path === '/api/recovery-cases' && method === 'POST') {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        if (body.length > 1024) return response(413, { error: 'Recovery request too large' });
        const input = JSON.parse(body); const row = await repository.openRecovery({ recoveryId: input?.recoveryId, deviceId: input?.deviceId, gateId: input?.gateId, departureId: input?.departureId, failureClass: input?.failureClass, source: 'OPERATOR_REPORTED' }, now());
        log('recovery_case_opened', { recoveryId: row.recoveryId, gateId: row.gateId }); return response(200, row);
      }
      const recoveryEvidence = /^\/api\/recovery-cases\/([0-9a-f-]{36})\/evidence$/.exec(path);
      if (recoveryEvidence && method === 'POST') { if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' }); if (body.length > 1024) return response(413, { error: 'Recovery evidence too large' }); const input = JSON.parse(body); const row = await repository.recordRecoveryEvidence(recoveryEvidence[1], input, now()); log('recovery_evidence', { recoveryId: row.recoveryId, status: row.status }); return response(200, row); }
      const recoveryAuthorize = /^\/api\/recovery-cases\/([0-9a-f-]{36})\/authorize$/.exec(path);
      if (recoveryAuthorize && method === 'POST') { if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' }); if (body.length > 512) return response(413, { error: 'Recovery action too large' }); const input = JSON.parse(body); const row = await repository.authorizeRecovery(recoveryAuthorize[1], input, now()); log('recovery_review_authorized', { recoveryId: row.recoveryId }); return response(200, row); }
      const recoveryComplete = /^\/api\/recovery-cases\/([0-9a-f-]{36})\/complete$/.exec(path);
      if (recoveryComplete && method === 'POST') { if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' }); if (body.length > 512) return response(413, { error: 'Recovery action too large' }); const input = JSON.parse(body); const row = await repository.completeRecovery(recoveryComplete[1], input, now()); log('original_device_reconciled', { recoveryId: row.recoveryId }); return response(200, row); }
      if (path === '/api/devices/challenge' && method === 'POST') {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        if (body.length > 512) return response(413, { error: 'Enrollment request too large' });
        const input = JSON.parse(body); if (!input || typeof input !== 'object') return response(400, { error: 'INVALID_ENROLLMENT_SCOPE' });
        const c = await repository.createDeviceChallenge({ deviceId: input.deviceId, gateId: input.gateId, departureId: input.departureId }, Date.parse(now()));
        log('device_challenge', { deviceId: c.deviceId, gateId: c.gateId }); return response(200, c);
      }
      if (path === '/api/devices/enroll' && method === 'POST') {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        if (body.length > 2048) return response(413, { error: 'Enrollment proof too large' });
        const input = JSON.parse(body); if (!input || typeof input !== 'object') return response(400, { error: 'ENROLLMENT_PROOF_INVALID' });
        const row = await repository.enrollDevice(input.challengeId, input.publicKey, input.proof, Date.parse(now()));
        log('device_enrolled', { deviceId: row.deviceId, gateId: row.gateId }); return response(200, row);
      }
      if (path === '/api/replacement/challenge' && method === 'POST') {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        if (body.length > 1024) return response(413, { error: 'Replacement enrollment request too large' });
        const input = JSON.parse(body); const row = await repository.createReplacementChallenge({ deviceId: input?.deviceId, gateId: input?.gateId, departureId: input?.departureId, recoveryId: input?.recoveryId, ownershipId: input?.ownershipId }, Date.parse(now()));
        log('replacement_challenge', { recoveryId: row.recoveryId, deviceId: row.deviceId }); return response(200, row);
      }
      if (path === '/api/replacement/grants' && method === 'GET') { if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' }); return response(200, { grants: await repository.listReplacementGrants() }); }
      if (path === '/api/replacement/grants' && method === 'POST') {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        if (body.length > 1024) return response(413, { error: 'Replacement request too large' });
        const input = JSON.parse(body), request = { grantId: input?.grantId, ownershipId: input?.ownershipId, deviceId: input?.deviceId, recoveryId: input?.recoveryId, departureId: input?.departureId, gateId: input?.gateId, source: input?.source, amount: input?.amount, allocationRevision: input?.allocationRevision };
        const grant = await repository.commitReplacement(request, privateKey, now()); log('replacement_capacity_reserved', { grantId: grant.payload.grantId, amount: grant.payload.amount, retry: !!grant.retry }); return response(200, grant);
      }
      const deviceStatus = /^\/api\/devices\/([0-9a-f-]{36})\/status$/.exec(path);
      if (deviceStatus && method === 'POST') {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        if (body.length > 256) return response(413, { error: 'Device action too large' });
        const input = JSON.parse(body); if (!input || typeof input.status !== 'string') return response(400, { error: 'INVALID_DEVICE_STATUS' }); const row = await repository.changeDeviceStatus(deviceStatus[1], input.status);
        log('device_status', { deviceId: row.deviceId, status: row.status }); return response(200, row);
      }
      if (path === '/api/transfers' && method === 'GET') { if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' }); return response(200, { transfers: await repository.listTransfers() }); }
      if (path === '/api/transfers' && method === 'POST') {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        if (body.length > 1024) return response(413, { error: 'Transfer request too large' });
        const input = JSON.parse(body); if (!input || typeof input !== 'object' || Array.isArray(input)) return response(400, { error: 'MALFORMED_TRANSFER' });
        const request = { transferId: input.transferId, departureId: input.departureId, sourceGateId: input.sourceGateId, targetGateId: input.targetGateId, amount: input.amount, allocationVersion: input.allocationVersion };
        const error = validateTransfer(request); if (error) return response(400, { error });
        const row = await repository.requestTransfer(request, now()); log('transfer_requested', { transferId: row.transferId, amount: row.amount }); return response(200, row);
      }
      const gateTransfers = /^\/api\/gate-transfers\/(A|B)$/.exec(path);
      if (gateTransfers && method === 'GET') { if (!protectedAction(headers, 'gate')) return response(403, { error: 'Gate authorization required' }); return response(200, { transfers: (await repository.listTransfers()).filter(row => row.sourceGateId === gateTransfers[1] || row.targetGateId === gateTransfers[1]) }); }
      const surrender = /^\/api\/gate-transfers\/([0-9a-f-]+)\/surrender$/.exec(path);
      if (surrender && method === 'POST') {
        if (!protectedAction(headers, 'gate')) return response(403, { error: 'Gate authorization required' });
        if (body.length > 2048) return response(413, { error: 'Surrender too large' });
        const input = JSON.parse(body), row = await repository.getTransfer(surrender[1]); if (!row) return response(404, { error: 'Transfer not found' });
        if (!input || typeof input !== 'object') return response(400, { error: 'INVALID_SURRENDER' });
        const device = await repository.getDeviceForGate(row.departureId, row.sourceGateId), receipt = device ? input.receipt : input;
        if (device) { const signed = await repository.getSignedHistory(input.historyEventId); if (device.status !== 'ACTIVE' || !signed || signed.record.body.deviceId !== device.deviceId || signed.record.body.type !== 'CAPACITY_SURRENDER' || canonical(signed.record.body.payload.receipt) !== canonical(receipt)) return response(409, { error: 'SIGNED_SURRENDER_REQUIRED' }); }
        const payload = grantPayload(row, receipt), grant = { payload, signature: sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64') };
        const committed = await repository.commitSurrender(row.transferId, receipt, grant, now()); log('transfer_grant_committed', { transferId: row.transferId, retry: !!committed.retry }); return response(200, committed);
      }
      const activation = /^\/api\/gate-transfers\/([0-9a-f-]+)\/activate$/.exec(path);
      if (activation && method === 'POST') {
        if (!protectedAction(headers, 'gate')) return response(403, { error: 'Gate authorization required' });
        if (body.length > 1024) return response(413, { error: 'Activation too large' });
        const input = JSON.parse(body), row = await repository.getTransfer(activation[1]); if (!row) return response(404, { error: 'Transfer not found' });
        if (!input || typeof input !== 'object') return response(400, { error: 'INVALID_ACTIVATION' });
        const device = await repository.getDeviceForGate(row.departureId, row.targetGateId), acknowledgement = device ? input.acknowledgement : input;
        if (device) { const signed = await repository.getSignedHistory(input.historyEventId); if (device.status !== 'ACTIVE' || !signed || signed.record.body.deviceId !== device.deviceId || signed.record.body.type !== 'GRANT_ACTIVATION' || canonical(signed.record.body.payload.acknowledgement) !== canonical(acknowledgement)) return response(409, { error: 'SIGNED_ACTIVATION_REQUIRED' }); }
        const completed = await repository.completeTransfer(activation[1], acknowledgement, now()); log('transfer_completed', { transferId: activation[1], retry: !!completed.retry }); return response(200, completed);
      }
      if (method === 'GET' && ['/api/assurance', '/api/evidence', '/api/assurance/recovery', '/api/evidence/recovery'].includes(path)) {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        const data = await repository.getAssuranceData();
        const report = departureAssurance({ departureId: path.endsWith('/recovery') ? 'DEMO-RECOVERY-001' : DEPARTURE, events: data.events, claims: data.claims, conflicts: data.conflicts, checkpoints: data.checkpoints, integrityAlerts: data.integrityAlerts, transfers: data.transfers || [], devices: data.devices || [], signedHistory: data.signedHistory || [], recoveryCases: data.recoveryCases || [], replacementGrants: data.replacementGrants || [], recoveryAuthorizations: data.recoveryAuthorizations || [], recoveryHandoffs: data.recoveryHandoffs || [], recoveryAdmissions: data.recoveryAdmissions || [], now: now() });
        return response(200, path.startsWith('/api/evidence') ? createEvidence({ config: CONFIG, data, report, mode, generatedAt: now() }) : { report, mode });
      }
      if (method === 'POST' && path === '/api/checkpoint') {
        if (!protectedAction(headers, 'gate')) return response(403, { error: 'Gate authorization required' });
        if (body.length > 65536) return response(413, { error: 'Checkpoint too large' });
        const input = JSON.parse(body);
        if (validateCheckpoint(input)) return response(400, { error: 'Malformed checkpoint' });
        const fields = ['gateId', 'departureId', 'allocationVersion', 'allocationRevision', 'assigned', 'revision', 'closed', 'physical', 'verified', 'manual', 'observations', 'pending', 'pendingEventIds', 'eventIds', 'at', 'ownershipId', 'grantId', 'deviceId', 'enrollmentRevision', 'historyEventId', 'historySequence', 'historyDigest'];
        const checkpoint = Object.fromEntries(fields.filter(k => input[k] !== undefined).map(k => [k, input[k]]));
        const result = await repository.putCheckpoint(checkpoint);
        log('checkpoint', { gateId: checkpoint.gateId, status: result.status });
        return response(result.status === 'CHECKPOINT_STORED' ? 200 : 409, result);
      }
      if (method === 'POST' && path === '/api/issue') {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        if (body.length > 4096) return response(413, { error: 'Request too large' });
        const input = JSON.parse(body || '{}'), d = departure(CONFIG, input.departureId ?? DEPARTURE);
        if (!d) return response(400, { error: 'Unknown synthetic departure' });
        const gates = input.allowedGates ?? d.gateGroups.BOTH;
        if (!Array.isArray(gates) || !Object.values(d.gateGroups).some(group => group.length === gates.length && group.every(g => gates.includes(g)))) return response(400, { error: 'Invalid gate group' });
        const validityMinutes = input.validityMinutes ?? 60;
        if (!Number.isSafeInteger(validityMinutes) || validityMinutes < 5 || validityMinutes > 120) return response(400, { error: 'Validity must be 5 to 120 minutes' });
        const recoveryPassengerId = input.recoveryPassengerId;
        if (recoveryPassengerId !== undefined && (typeof recoveryPassengerId !== 'string' || !/^PAX-[A-Z0-9][A-Z0-9_-]{0,59}$/.test(recoveryPassengerId))) return response(400, { error: 'INVALID_SYNTHETIC_PASSENGER_ID' });
        const payload = { version: 1, keyId: 'demo-1', passId: `YS-${randomUUID().toUpperCase()}`, departureId: d.id, allocationVersion: d.allocationVersion, allowedGates: [...gates].sort(), expiresAt: Date.now() + validityMinutes * 60000, ...(recoveryPassengerId ? { recoveryPassengerId } : {}) };
        log('pass_issued'); return response(200, { payload, signature: sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64') });
      }
      if (method === 'POST' && path === '/api/sync') {
        if (!protectedAction(headers, 'gate')) return response(403, { error: 'Gate authorization required' });
        if (body.length > 65536) return response(413, { error: 'Batch too large' });
        const input = JSON.parse(body);
        if (!Array.isArray(input.events) || input.events.length < 1 || input.events.length > 20) return response(400, { error: 'Expected 1 to 20 events' });
        const errors = input.events.map(e => validateEvent(e, privateKey));
        if (errors.some(Boolean)) { log('rejected_batch', { count: input.events.length }); return response(400, { results: input.events.map((e, i) => ({ eventId: e?.eventId ?? null, status: errors[i] ? 'PERMANENT_ERROR' : 'RETRYABLE_ERROR', error: errors[i] || 'Batch rejected' })) }); }
        const output = await repository.applyBatch(input.events);
        const conflicts = output.results.filter(r => r.status === 'DUPLICATE_AFTER_SYNC' && !r.retry);
        for (const conflict of conflicts) if (workflow) try { await workflow.start(conflict.eventId); } catch { log('workflow_start_failed', { conflictId: conflict.eventId }); }
        log('sync', { submitted: input.events.length, accepted: output.results.filter(r => r.status === 'SYNCED_OK' && !r.retry).length, retries: output.results.filter(r => r.retry).length, conflicts: conflicts.length });
        return response(200, output);
      }
      if (method === 'POST' && path === '/api/sync/signed') {
        if (!protectedAction(headers, 'gate')) return response(403, { error: 'Gate authorization required' });
        if (body.length > 65536) return response(413, { error: 'Batch too large' });
        const input = JSON.parse(body);
        if (!Array.isArray(input?.records) || input.records.length < 1 || input.records.length > 20 || input.records.some(r => !r || typeof r !== 'object' || !r.body || typeof r.body !== 'object')) return response(400, { error: 'Expected 1 to 20 signed records' });
        if (mode === 'aws' && input.records.some(r => ['RECOVERY_ACTIVATION', 'RECOVERY_VERIFIED'].includes(r.body.type) || r.body.domain === 'YATRASEAL:V2_RECOVERY_HISTORY:V1')) return response(501, { errorCode: 'UNSUPPORTED_BACKEND_CAPABILITY', capability: 'RECOVERY_BOARDING_RECONCILIATION' });
        const output = await repository.applySignedBatch(input.records, privateKey);
        for (const conflict of output.results.filter(r => r.status === 'DUPLICATE_AFTER_SYNC' && !r.retry)) if (workflow) try { await workflow.start(conflict.eventId); } catch { log('workflow_start_failed', { conflictId: conflict.eventId }); }
        log('signed_sync', { submitted: input.records.length, accepted: output.results.filter(r => r.verification === 'VALID_EVENT').length, retries: output.results.filter(r => r.retry).length, rejected: output.results.filter(r => !['SYNCED_OK', 'DUPLICATE_AFTER_SYNC'].includes(r.status)).length });
        return response(200, output);
      }
      if (path === '/api/conflicts' && method === 'GET') { if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' }); return response(200, { conflicts: (await repository.listConflicts()).map(({ taskToken, ...c }) => c) }); }
      const review = /^\/api\/conflicts\/([0-9a-f-]+)\/review$/.exec(path);
      if (review && method === 'POST') {
        if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' });
        if (body.length > 1024) return response(413, { error: 'Request too large' });
        const input = JSON.parse(body), action = input.action;
        if (!['ACKNOWLEDGED', 'REVIEWED'].includes(action) || !reasons.has(input.reason)) return response(400, { error: 'Invalid review action or reason' });
        const row = await repository.reviewConflict(review[1], action, input.reason, now());
        if (row === false) return response(409, { error: 'Review transition requires UNREVIEWED → ACKNOWLEDGED → REVIEWED' });
        if (!row) return response(404, { error: 'Conflict not found' });
        if (workflow && row.taskToken) try { await workflow.complete(row); } catch { log('workflow_completion_failed', { conflictId: row.conflictId }); }
        log('conflict_review', { conflictId: row.conflictId, action });
        const { taskToken, ...safe } = row; return response(200, safe);
      }
      if (path === '/api/workflows/recover' && method === 'POST') { if (!protectedAction(headers, 'operator')) return response(403, { error: 'Operator authorization required' }); if (!workflow) return response(409, { error: 'Workflow unavailable' }); return response(200, await workflow.recover(10)); }
      return response(404, { error: 'Not found' });
    } catch (error) { if (error instanceof SyntaxError) return response(400, { error: 'Invalid JSON' }); if (['MALFORMED_TRANSFER', 'TRANSFER_CONFIG_MISMATCH', 'INVALID_SURRENDER', 'INVALID_ACTIVATION', 'INVALID_ENROLLMENT_SCOPE', 'ENROLLMENT_PROOF_INVALID', 'INVALID_DEVICE_STATUS', 'INVALID_RECOVERY_REQUEST', 'INVALID_RECOVERY_EVIDENCE', 'INVALID_RECOVERY_ACTION', 'INVALID_REPLACEMENT_REQUEST'].includes(error.message)) return response(400, { error: error.message }); if (['TRANSFER_ID_MISMATCH', 'GRANT_NOT_COMMITTED', 'TRANSFER_CONTENTION', 'SOURCE_NOT_READY', 'TARGET_NOT_READY', 'INSUFFICIENT_UNUSED_CAPACITY', 'ENROLLMENT_CHALLENGE_UNAVAILABLE', 'GATE_DEVICE_ALREADY_ENROLLED', 'ENROLLMENT_CONFLICT', 'INVALID_DEVICE_TRANSITION', 'DEVICE_HISTORY_CONTENTION', 'DEVICE_SCOPE_MISMATCH', 'RECOVERY_ID_CONFLICT', 'RECOVERY_ALREADY_OPEN', 'RECOVERY_OPERATION_CONFLICT', 'RECOVERY_FINAL', 'RECOVERY_NOT_AUTHORIZED', 'SIGNED_FINAL_CHECKPOINT_REQUIRED', 'SIGNED_HISTORY_REFERENCE_REQUIRED', 'RECOVERY_EVIDENCE_INCOMPLETE', 'RECOVERY_CONTENTION', 'REPLACEMENT_ENROLLMENT_BLOCKED', 'REPLACEMENT_GRANT_ID_CONFLICT', 'REPLACEMENT_DEVICE_ALREADY_FUNDED', 'INDEPENDENT_CAPACITY_UNAVAILABLE'].includes(error.message)) return response(409, { error: error.message }); if (error.message === 'RECOVERY_NOT_FOUND') return response(404, { error: error.message }); log('repository_failure'); if (path.startsWith('/api/passenger-recovery/passes')) return response(503, { errorCode: 'RECOVERY_PASS_ISSUANCE_UNAVAILABLE' }); if (path.startsWith('/api/passenger-recovery/eligibility') || path.startsWith('/api/passenger-recovery/authorizations')) return response(503, { errorCode: 'AUTHORIZATION_BACKEND_UNAVAILABLE' }); return response(500, { error: 'Server error' }); }
  };
}
