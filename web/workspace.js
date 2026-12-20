import { departure } from '../config.js';
import { gateAccounting } from '../accounting.js';
import { effectiveCapacity } from '../capacity-transfer.js';
import { localAdmissionHistoryConsistent } from '../gate-identity.js';
import { canonical } from '../shared.js';
export const workspaceKey = (gateId, departureId = departure().id, version = departure().allocationVersion) => `workspace:${departureId}:${gateId}:v${version}`;
export const keyCacheKey = (gateId, departureId = departure().id, version = departure().allocationVersion) => `publicKey:${departureId}:${gateId}:v${version}`;
export const storedEventsUsable = (rows,config) => Array.isArray(rows) && rows.every(e => e && typeof e.eventId === 'string' && departure(config, e.departureId)?.gates.some(g => g.id === e.gateId) && ['VERIFIED', 'MANUAL', 'OBSERVATION'].includes(e.kind) && (e.kind === 'VERIFIED' ? typeof e.passId === 'string' : e.passId == null));
export function validateWorkspace(meta, gateId, config) {
  const d = departure(config, meta?.departureId), g = d?.gates.find(g => g.id === gateId);
  if (!g || !meta || !meta.workspaceId || meta.gateId !== gateId || meta.departureId !== d.id || meta.allocationVersion !== d.allocationVersion || meta.assigned !== g.allocation) return false;
  return true;
}
// The caller must obtain scope from the authenticated central service. This
// binds it to a local workspace; it is not a signature or an admission right.
export function bindOnlineScopeToWorkspace(meta, device, scope, expectedWorkspaceId) {
  const identity=scope?.configurationIdentity,current=scope?.currentConfigurationIdentity;
  const validIdentity=x=>x?.schema==='YATRASEAL_RECOVERY_CONFIGURATION_IDENTITY'&&x.schemaVersion===1&&Number.isSafeInteger(x.revision)&&Number.isSafeInteger(x.configurationVersion)&&/^[0-9a-f]{64}$/.test(x.digest||'')&&x.departureId===scope.departureId;
  if(!meta||!device||!scope||!expectedWorkspaceId||meta.workspaceId!==expectedWorkspaceId||meta.closed||device.status!=='ACTIVE'||meta.deviceId!==device.deviceId||scope.deviceId!==device.deviceId||scope.devicePublicKey!==device.publicKey||scope.storeId!==device.storeId||!scope.storeId||scope.gateId!==meta.gateId||scope.gateId!==device.gateId||scope.departureId!==meta.departureId||scope.departureId!==device.departureId||scope.enrollmentEpoch!==meta.enrollmentRevision||scope.enrollmentEpoch!==device.enrollmentRevision||!Number.isSafeInteger(scope.enrollmentEpoch)||scope.enrollmentEpoch<1||!validIdentity(identity)||!validIdentity(current)||canonical(identity)!==canonical(device.configurationIdentity)||scope.allocationVersion!==meta.allocationVersion||scope.gateAllocation!==meta.assigned||!Number.isSafeInteger(scope.departureCapacity)||scope.departureCapacity<0||!Number.isSafeInteger(scope.recoveryPool)||scope.recoveryPool<1||scope.recoveryPool>scope.departureCapacity||scope.gateAllocation>scope.departureCapacity)throw Error('ONLINE_GATE_SCOPE_MISMATCH');
  return {...meta,onlineScope:scope};
}
export function readiness(meta, key, rows, assetsReady, writable, gateId, deviceIdentity = null, history = [], config, onlineOnly = false) {
  if (!meta) return 'INITIALIZATION REQUIRED';
  if (!validateWorkspace(meta, gateId, config)) return 'ACCOUNTING INCONSISTENT';
  if (meta.deviceId && (deviceIdentity?.deviceId !== meta.deviceId || deviceIdentity.status !== 'ACTIVE' || !deviceIdentity.privateKey)) return 'DEVICE KEY UNAVAILABLE';
  if (meta.deviceId && !localAdmissionHistoryConsistent(meta, history, rows)) return 'HISTORY INCONSISTENT';
  if (deviceIdentity?.status === 'PENDING') return 'DEVICE ENROLLMENT PENDING';
  if (meta.closed) return 'GATE CLOSED — ADMISSIONS BLOCKED';
  if (!writable || !Array.isArray(rows)) return 'STORAGE UNAVAILABLE';
  if (!storedEventsUsable(rows,config)) return 'ACCOUNTING INCONSISTENT';
  if (rows.some(e => e.departureId === meta.departureId && e.gateId === gateId && (e.allocationVersion ?? 1) !== meta.allocationVersion)) return 'ACCOUNTING INCONSISTENT';
  try { if (gateAccounting(rows, gateId, config, meta.departureId).physical > effectiveCapacity(meta)) return 'ACCOUNTING INCONSISTENT'; } catch { return 'ACCOUNTING INCONSISTENT'; }
  if (!key?.spki || key.keyId !== 'demo-1') return 'VERIFICATION KEY UNAVAILABLE';
  if (!assetsReady) return 'INITIALIZATION REQUIRED';
  return onlineOnly ? 'READY FOR ONLINE RECOVERY' : 'READY FOR OFFLINE BOARDING';
}
export function decisionCode(message, online) {
  return ({ 'Invalid signature': 'INVALID_SIGNATURE', 'Expired pass': 'EXPIRED_PASS', 'Wrong gate': 'WRONG_GATE', 'Wrong departure': 'WRONG_DEPARTURE', 'Malformed pass': 'MALFORMED_PASS', 'Already accepted at this gate': 'DUPLICATE_LOCAL', 'Allocation full': 'ALLOCATION_EXHAUSTED', 'Wrong allocation version': 'ALLOCATION_VERSION_MISMATCH', 'VERIFICATION KEY UNAVAILABLE': 'VERIFICATION_KEY_UNAVAILABLE', 'INITIALIZATION REQUIRED': 'INITIALIZATION_REQUIRED', 'ACCOUNTING INCONSISTENT': 'ACCOUNTING_INCONSISTENT', 'GATE CLOSED — ADMISSIONS BLOCKED': 'GATE_CLOSED', GATE_CLOSED: 'GATE_CLOSED' })[message] || (message === 'recorded' ? online ? 'ACCEPTED_ONLINE' : 'ACCEPTED_OFFLINE' : 'STORAGE_UNAVAILABLE');
}
