import { createPublicKey, randomUUID } from 'node:crypto';
import { composeTrustedV3Evidence } from './trusted-evidence.js';
import { extractEvidenceObligations, searchEvidenceBundles, verifyAfterEvidence } from './evidence-search.js';
import { CONFIG } from '../config.js';
import { canonical } from '../shared.js';
import { configuredOnlineRecoveryCapabilities } from '../v5/online-support.js';

// Ephemeral local read-only session. Loss or eviction defers verification; it
// never authorizes a passenger or changes repository ownership.
export function createEvidenceSearchService({ repository, privateKey, now = Date.now, maxSessions = 64 }) {
  const sessions = new Map(), issuer = createPublicKey(privateKey).export({ type:'spki', format:'pem' });
  const compose = (entitlements, departureId, evaluatedAt) => composeTrustedV3Evidence({ repository, departureId, entitlements, trustedIssuerKeys:new Map([['demo-1',issuer]]), evaluatedAt });
  const snapshotFor = (entitlements,original,recovery) => repository.getRecoveryCaseSnapshot({ departureId:original, recoveryDepartureId:recovery, entitlements });
  return Object.freeze({
    async search(input) {
      if (!Array.isArray(input?.entitlements) || input.entitlements.length < 1 || input.entitlements.length > 20 || !input?.candidate || !input?.assumptions || !Number.isSafeInteger(input.assumptions.deadlineAt)) return { status:'UNSUPPORTED', reasonCode:'SEARCH_INPUT_INVALID' };
      const originals=[...new Set(input.entitlements.map(x=>x?.envelope?.payload?.departureId))],original=input.originalDepartureId??originals[0],recovery=input.recoveryDepartureId??input.candidate.departureId;
      if(originals.length!==1||originals[0]!==original||original!=='DEMO-WINTER-001'||!recovery||recovery===original||input.candidate.departureId!==recovery||!Array.isArray(input.candidate.assignments)||input.candidate.assignments.some(x=>x.recoveryDepartureId!==recovery))return {status:'UNSUPPORTED',reasonCode:'DEPARTURE_SCOPE_UNSUPPORTED_OR_MISMATCHED'};
      const snapshot = await snapshotFor(input.entitlements,original,recovery);
      if (!['CURRENT','INCOMPLETE'].includes(snapshot.status)) return { status:'UNSUPPORTED', reasonCode:snapshot.reasonCode ?? 'CASE_SNAPSHOT_UNAVAILABLE', snapshot };
      const configured=repository.capacityConfig?.departures?.filter(d=>d.id===recovery)??[],originalsConfigured=repository.capacityConfig?.departures?.filter(d=>d.id===original)??[],fixedOriginal=CONFIG.departures.find(d=>d.id===original);
      if(configured.length!==1||!Number.isSafeInteger(configured[0].recoveryPool)||configured[0].recoveryPool<1)return {status:'UNSUPPORTED',reasonCode:'RECOVERY_DEPARTURE_UNSUPPORTED',snapshot};
      if(originalsConfigured.length!==1||!fixedOriginal||originalsConfigured[0].capacity!==fixedOriginal.capacity||originalsConfigured[0].allocationVersion!==fixedOriginal.allocationVersion||canonical(originalsConfigured[0].gates)!==canonical(fixedOriginal.gates)||canonical(originalsConfigured[0].gateGroups)!==canonical(fixedOriginal.gateGroups))return {status:'UNSUPPORTED',reasonCode:'ORIGINAL_DEPARTURE_RULES_UNSUPPORTED',snapshot};
      const evaluatedAt = now(), context = await compose(input.entitlements,recovery,evaluatedAt);
      const fence = await repository.validateRecoveryCaseSnapshot(snapshot);
      if (!['CURRENT','INCOMPLETE'].includes(fence.status)) return { status:'DEFERRED', reasonCode:fence.reasonCode ?? 'CASE_SNAPSHOT_STALE', snapshot:fence };
      const gateCost = input.assumptions.gates;
      if (!gateCost || typeof gateCost !== 'object') return { status:'UNSUPPORTED', reasonCode:'COST_ASSUMPTIONS_MISSING' };
      const items = [];
      for (const fact of context.evidence.facts.filter(f=>f.type==='ORIGINAL_ENTITLEMENT_INACTIVE')) for (const scope of fact.details?.scopeResults ?? []) for (const device of scope.devices ?? []) {
        const scopeId=`${scope.departureId}/${scope.gateId}/${device.deviceId}/${device.keyId}/${device.epoch}`;
        if (!items.some(x=>x.scopeId===scopeId)) items.push({scopeId,cost:gateCost[scope.gateId]?.cost,delayMs:gateCost[scope.gateId]?.delayMs});
      }
      const extraction=extractEvidenceObligations({ trustedEvidence:context, candidate:input.candidate, assumptions:{ deadlineAt:input.assumptions.deadlineAt,items } });
      const search=searchEvidenceBundles({ extraction, maxBundleSize:input.maxBundleSize, maxEvaluations:input.maxEvaluations });
      if (extraction.status !== 'COMPLETE' || search.status !== 'COMPLETE') return { status:search.status, reasonCode:search.reasonCode, extraction, search, verification:'DEFERRED', snapshot };
      const searchId=randomUUID();
      if (sessions.size >= maxSessions) sessions.delete(sessions.keys().next().value);
      sessions.set(searchId,{ extraction, candidate:structuredClone(input.candidate), entitlements:structuredClone(input.entitlements),original,recovery,configDigest:snapshot.configDigest });
      return { status:'COMPLETE', searchId, extraction, search, recoveryCapacity:context.v3.pool, scope:{originalDepartureId:original,recoveryDepartureId:recovery,commitmentSupported:repository.capacityConfig?.schema==='YATRASEAL_V5_DURABLE_DEPARTURES'?configuredOnlineRecoveryCapabilities(repository.capacityConfig).includes(recovery):recovery==='DEMO-RECOVERY-001'}, verification:'DEFERRED', snapshot };
    },
    async verify(searchId) {
      const session=sessions.get(searchId);
      if (!session) return { status:'DEFERRED', reasonCode:'LOCAL_SEARCH_SESSION_UNAVAILABLE' };
      const snapshot = await snapshotFor(session.entitlements,session.original,session.recovery);
      if (!['CURRENT','INCOMPLETE'].includes(snapshot.status)) return { status:'DEFERRED', reasonCode:snapshot.reasonCode ?? 'CASE_SNAPSHOT_UNAVAILABLE', snapshot };
      if (!session.configDigest || snapshot.configDigest !== session.configDigest) return { status:'DEFERRED', reasonCode:'DEPARTURE_CONFIGURATION_CHANGED_RECOMPUTE', snapshot };
      const evaluatedAt=now(), context=await compose(session.entitlements,session.recovery,evaluatedAt);
      const fence = await repository.validateRecoveryCaseSnapshot(snapshot);
      if (!['CURRENT','INCOMPLETE'].includes(fence.status)) return { status:'DEFERRED', reasonCode:fence.reasonCode ?? 'CASE_SNAPSHOT_STALE', snapshot:fence };
      const result = verifyAfterEvidence({ extraction:session.extraction, candidate:session.candidate, currentTrustedEvidence:context, evaluatedAt });
      return result.status === 'VERIFIED' && fence.status !== 'CURRENT'
        ? { status:'DEFERRED', reasonCode:'PENDING_OFFLINE_EVIDENCE_POSSIBLE', snapshot }
        : { ...result, snapshot };
    },
    async validateSnapshot(snapshot) {
      return repository.validateRecoveryCaseSnapshot(snapshot);
    }
  });
}
