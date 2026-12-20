// Session presentation only. Operational records remain in the V3 repository.
const validCount = n => Number.isSafeInteger(n) && n >= 0;
const unique = xs => [...new Set(xs)];
export const evidenceSnapshotBinding=snapshot=>snapshot?.revision?.digest&&snapshot?.configDigest?JSON.stringify([snapshot.consistency,snapshot.processBoundary,snapshot.repositoryId,snapshot.departureId,snapshot.recoveryDepartureId,snapshot.revision.sequence,snapshot.revision.digest,snapshot.configDigest]):null;

// Conditional evidence options are meaningful only for their exact declared
// inputs and a validated repository snapshot. INCOMPLETE may still show a
// conditional request; it must never be presented as a verified outcome.
export function evidenceRecommendationState({hasSearch, declarationsMatch, snapshotStatus, snapshotMatches=true}={}) {
  if (!hasSearch) return 'NONE';
  if (!declarationsMatch) return 'STALE_DECLARATIONS';
  return snapshotMatches && ['CURRENT','INCOMPLETE'].includes(snapshotStatus) ? 'CONDITIONAL' : 'STALE_OR_UNKNOWN';
}

export function projectRecoveryCase({ groupId, groupPolicy, assistance = [], departureAt = null, deadline = null, entitlements = [], eligibility = null, eligibilityCurrent = false, evidenceComplete = true, recoveryDepartureId = 'DEMO-RECOVERY-001', operationalTarget = recoveryDepartureId === 'DEMO-RECOVERY-001', capacity = null, search = null, verification = null, verificationCurrent = false, authorization = null, issued = null, handoff = null, handoffCheckedAt = null, assurance = null, assuranceCheckedAt = null, observations = [] } = {}) {
  const members = Array.isArray(entitlements) ? entitlements.filter(x => typeof x?.passengerId === 'string' && x.envelope?.payload).map(x => x.passengerId) : [];
  const originalIds = unique((Array.isArray(entitlements) ? entitlements : []).map(x => x?.envelope?.payload?.departureId).filter(Boolean));
  const originalDepartureId = originalIds.length === 1 && members.length === entitlements.length ? originalIds[0] : null;
  const eligibilityRows = eligibilityCurrent && eligibility?.accepted === true && eligibility.entitlements?.length === members.length ? eligibility.entitlements : [];
  const statuses = eligibilityRows.map(x => x.status);
  const consumed = statuses.includes('CONSUMED') || verificationCurrent && verification?.reasonCode === 'ORIGINAL_ENTITLEMENT_CONSUMED';
  const verified = verificationCurrent && verification?.status === 'VERIFIED';
  const allInactive = statuses.length === members.length && statuses.length > 0 && statuses.every(x => x === 'PROVABLY_INACTIVE');
  const pool = capacity?.departureId === recoveryDepartureId && capacity.conserved === true && validCount(capacity.capacity) && validCount(capacity.available) && validCount(capacity.committed) && capacity.available + capacity.committed === capacity.capacity ? {
    total: capacity.capacity, available: capacity.available, committed: capacity.committed,
    uncertainOriginal: 'UNKNOWN_AND_EXCLUDED', eligible: capacity.eligible === true
  } : null;
  let queue = 'EVIDENCE_REQUIRED', reason = 'Original signed entitlement and accepted final gate evidence are required.';
  if (consumed) { queue = 'CONSUMED_OR_BLOCKED'; reason = 'A matching original admission is recorded; this recovery proposal is deferred.'; }
  else if (handoff?.status === 'RECONCILED' && assurance?.recovery?.pendingEvidence === 0) { queue = 'CENTRALLY_RECONCILED'; reason = 'Signed recovery evidence has been centrally reconciled.'; }
  else if (handoff?.members?.some(x => x.admissionEventId) || assurance?.recovery?.pendingEvidence > 0) { queue = 'RECONCILIATION_REQUIRED'; reason = 'Admission evidence is pending central reconciliation.'; }
  else if (assurance?.passengers?.length === members.length && members.length > 0 && new Set(assurance.passengers.map(x=>x.passengerId)).size === members.length && assurance.passengers.every(x => members.includes(x.passengerId) && x.status === 'ADMITTED_ONLINE') && assurance.unresolvedOfflineEvidence === false) { queue = 'CENTRALLY_RECONCILED'; reason = 'The server recorded an online admission for each case member; the server clock is assumed.'; }
  else if (authorization?.accepted === true) { queue = 'HANDOFF_OR_GATE_ACTION_PENDING'; reason = !issued?.passes?.length ? 'Commit is durable; signed pass issuance is next.' : !handoff ? 'Signed pass issued; device-specific handoff is next.' : assurance?.passengers?.some(x => x.status === 'ONLINE_ONLY_AWAITING_ADMISSION') ? 'An online-only right awaits a server admission decision; offline boarding is unavailable.' : 'Handoff exists; check the actual grant and gate status before a further action.'; }
  else if (verified && !operationalTarget) { queue = 'ADVISORY_ONLY'; reason = 'This recovery departure is advisory-only under current server capabilities.'; }
  else if (allInactive && evidenceComplete && operationalTarget && pool?.eligible && pool.available >= members.length) { queue = 'ELIGIBLE_FOR_AUTHORIZATION_CHECK'; reason = 'Original entitlement and confirmed pool checks passed; declared group and assistance constraints still require plan and transaction-time checks.'; }
  else if (verified) { queue = 'ELIGIBLE_FOR_AUTHORIZATION_CHECK'; reason = 'Independent advisory recheck passed; repeat authoritative eligibility before any commitment.'; }
  else if (search?.status === 'COMPLETE' && !verification) { queue = 'READY_FOR_INDEPENDENT_VERIFICATION'; reason = 'A conditional bundle exists; recheck only after actual signed evidence arrives.'; }
  else if (search?.reasonCode) reason = `Evidence search deferred: ${search.reasonCode}.`;
  const timeline = [];
  for (const item of search?.extraction?.obligations ?? []) timeline.push({ kind:'CONDITIONAL_OBLIGATION', label:`Gate ${item.gateId}: ${item.requiredFacts?.join(', ') ?? 'final signed evidence required'}`, revision:item.sourceRevision ?? null, deviceId:item.deviceId ?? null, keyId:item.keyId ?? null, epoch:item.epoch ?? null, source:'V4 bounded search; declared cost and delay' });
  if (verificationCurrent && verification) timeline.push({ kind:'INDEPENDENT_RECHECK', label:`${verification.status}: ${verification.reasonCode ?? 'constraints checked'}`, revision:verification.certificateDigest ?? null, source:'V3 accepted evidence and independent M2 verifier' });
  for (const row of eligibilityRows) {
    timeline.push({ kind:'ACCEPTED_REPOSITORY_EVALUATION', label:`${row.passengerId}: ${row.status}${row.reasonCodes?.length ? ` · ${row.reasonCodes.join(', ')}` : ''}`, revision:row.evidenceRevision ?? null, references:row.evidenceReferences ?? [], source:'V3 entitlement resolver; centrally accepted evidence' });
    for(const scope of row.scopeResults ?? row.decision?.scopeResults ?? [])for(const device of scope.devices ?? [])timeline.push({kind:'ACCEPTED_GATE_SCOPE',label:`Gate ${scope.gateId}: ${scope.status}; device ${device.deviceStatus ?? 'UNKNOWN'}; checkpoint ${device.checkpoint?.status ?? 'UNKNOWN'}${device.checkpoint?.at ? ` at ${device.checkpoint.at}` : ''}; ${scope.reasonCodes?.join(', ') || 'no additional reason codes'}`,deviceId:device.deviceId,epoch:device.epoch,revision:scope.sourceRevision,source:'V3 central resolver; offline changes may be unseen'});
  }
  if (authorization?.accepted === true) timeline.push({ kind:'CAPACITY_COMMITMENT', label:`${authorization.status}; ${authorization.capacity?.seats ?? 'unknown'} seat(s)`, revision:authorization.commitRevision ?? null, source:'V3 transactional authorization', at:authorization.committedAt ?? null });
  if (issued?.passes?.length) timeline.push({ kind:'SIGNED_PASS_ISSUANCE', label:`${issued.passes.length} signed pass(es); no boarding implied`, source:'V3 durable issuance' });
  if (handoff) for (const row of handoff.members ?? []) timeline.push({ kind:'DEVICE_HANDOFF', label:`${row.passengerId}: ${row.status}`, deviceId:row.deviceId ?? null, epoch:row.enrollmentEpoch ?? null, source:'V3 central handoff status at last check',at:handoffCheckedAt });
  if (assurance?.recovery) timeline.push({ kind:'CENTRAL_ASSURANCE', label:`${assurance.recovery.centrallyReconciledAdmissions} central recovery admission(s); ${assurance.recovery.pendingEvidence} pending`, source:'V3 departure assurance at last check',at:assuranceCheckedAt });
  if (Array.isArray(assurance?.passengers)) {
    for (const row of assurance.passengers) timeline.push({kind:'CENTRAL_RECOVERY_ASSURANCE',label:`${row.passengerId}: ${row.status}; ${row.localAdmission}; time ${row.timeTrust}`,source:'SQLite committed recovery assurance at last check; unsynchronized offline events remain unknown',at:assuranceCheckedAt});
    if (assurance.unresolvedOfflineEvidence) timeline.push({kind:'UNKNOWN_OFFLINE',label:'A handed-off offline right may have unseen use; do not release or reissue it.',source:'SQLite central recovery assurance'});
  }
  for (const row of observations) timeline.push({ kind:row.kind, label:row.label, source:row.source, at:row.at ?? null });
  return { caseId:groupId || null, scope:'SESSION_PRESENTATION', groupPolicy, declaredAssistance:[...assistance], declaredDepartureAt:departureAt, declaredDeadline:deadline, members, originalDepartureId, recoveryDepartureId, pool, queue, reason, decision:consumed?'CONSUMED':verified?'VERIFIED_ADVISORY':'DEFERRED', timeline };
}

export function sortRecoveryQueue(rows, order = 'DEADLINE') {
  if (!['DEADLINE','ASSISTANCE'].includes(order)) throw Error('UNSUPPORTED_QUEUE_SORT');
  return [...rows].sort((a,b) => {
    const first = order === 'DEADLINE' ? (Number.isSafeInteger(a.declaredDeadline) ? a.declaredDeadline : Infinity) - (Number.isSafeInteger(b.declaredDeadline) ? b.declaredDeadline : Infinity) : b.declaredAssistance.length - a.declaredAssistance.length;
    return first || String(a.caseId).localeCompare(String(b.caseId));
  });
}
