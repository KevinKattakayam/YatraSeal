// Read-only presentation projection. Its input is supplied by the existing UI-07
// API responses; signed passenger envelopes are never treated as verified here.
const count = value => Number.isSafeInteger(value) && value >= 0;
const distinct = rows => [...new Set(rows)];

export function projectDisruptionJourney({ departures, entitlements = [], eligibility = null, eligibilityCurrent = false, capacitySnapshot = null, search = null, verification = null, verificationCurrent = false, authorization = null, issued = null } = {}) {
  const signedInput = Array.isArray(entitlements) ? entitlements.filter(row => row && typeof row.passengerId === 'string' && row.envelope?.payload) : [];
  const originalIds = distinct(signedInput.map(row => row.envelope.payload.departureId).filter(Boolean));
  const originalDepartureId = originalIds.length === 1 && signedInput.length === entitlements.length ? originalIds[0] : null;
  const configured = departures?.departures ?? [];
  const originalConfig = configured.find(row => row.id === originalDepartureId);
  const recoveryConfig = configured.find(row => row.id === 'DEMO-RECOVERY-001');
  const statuses = eligibilityCurrent && eligibility?.accepted === true && eligibility.entitlements?.length === signedInput.length
    ? eligibility.entitlements.map(row => row.status) : [];
  const verified = verificationCurrent && verification?.status === 'VERIFIED';
  const consumedByRecheck = verificationCurrent && verification?.reasonCode === 'ORIGINAL_ENTITLEMENT_CONSUMED';
  const originalStatus = statuses.includes('CONSUMED') || consumedByRecheck ? 'CONSUMED'
    : statuses.length && statuses.every(row => row === 'PROVABLY_INACTIVE') ? 'PROVABLY_INACTIVE'
      : verified ? 'PROVABLY_INACTIVE' : statuses.length ? 'DEFERRED' : 'UNKNOWN';
  const pool = capacitySnapshot ?? (eligibilityCurrent ? eligibility?.capacity : null);
  const configuredGateAllocation = recoveryConfig?.gates?.reduce((sum, gate) => sum + gate.allocation, 0);
  const capacityValid = recoveryConfig && pool?.departureId === recoveryConfig.id && pool.conserved === true
    && count(recoveryConfig.capacity) && count(pool.capacity) && count(pool.available) && count(pool.committed)
    && pool.available + pool.committed === pool.capacity
    && count(configuredGateAllocation) && configuredGateAllocation === pool.ownership?.gates
    && pool.ownership.gates + pool.capacity <= recoveryConfig.capacity;
  const capacity = capacityValid ? {
    total: recoveryConfig.capacity, ordinaryGateAllocation: pool.ownership.gates,
    recoveryPool: pool.capacity, committed: pool.committed, available: pool.available,
    eligible: pool.eligible === true
  } : null;
  const consumed = originalStatus === 'CONSUMED';
  const outcome = consumed ? 'CONSUMED' : verified ? 'VERIFIED_ADVISORY' : 'DEFERRED';
  return {
    originalDepartureId, originalConfigured: !!originalConfig,
    recoveryDepartureId: recoveryConfig?.id ?? null,
    passengerIds: signedInput.map(row => row.passengerId),
    originalStatus, capacity, outcome,
    gateObligations: Array.isArray(search?.extraction?.obligations) ? search.extraction.obligations.map(row => row.gateId) : [],
    authorizationStatus: authorization?.status ?? null,
    issuedPassCount: Array.isArray(issued?.passes) ? issued.passes.length : null
  };
}
