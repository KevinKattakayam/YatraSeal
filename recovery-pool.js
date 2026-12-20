import { CONFIG, departure } from './config.js';
import { unallocatedBalance } from './replacement.js';
import { capacityUncertainty } from './recovery.js';

// Read-only view of capacity explicitly held centrally since configuration.
export function recoveryPoolAvailability(state, config = CONFIG, departureId = 'DEMO-RECOVERY-001') {
  const d = departure(config, departureId);
  if (!d) throw Error('UNKNOWN_DEPARTURE');
  const grants = Object.values(state?.replacementGrants || {});
  const bounds = capacityUncertainty({ config, departureId, events: Object.values(state?.events || {}).map(r => r.event), transfers: Object.values(state?.transfers || {}), checkpoints: Object.values(state?.checkpoints || {}), devices: Object.values(state?.devices || {}), recoveryCases: Object.values(state?.recoveryCases || {}), replacementGrants: grants });
  const reserve = unallocatedBalance(config, departureId, grants);
  const pool = d.recoveryPool || 0;
  const departureEligible = d.eligible !== false && !['CANCELLED', 'DISRUPTED', 'INELIGIBLE'].includes(d.status);
  const reservations = Object.values(state?.passengerRecoveryAuthorizations || {}).filter(a => a.recoveryDepartureId === departureId && a.status === 'AUTHORIZED_CAPACITY_COMMITTED').reduce((n, a) => n + a.capacity?.seats, 0);
  const ownershipConserved = Number.isSafeInteger(reservations) && reservations >= 0 && reservations <= pool;
  const integrityClear = !Object.values(state?.integrityAlerts || {}).some(a => a.departureId === departureId);
  const eligible = pool > 0 && departureEligible && ownershipConserved && integrityClear && bounds.conserved && reserve.conserved && reserve.available >= 0;
  const available = eligible ? pool - reservations : 0;
  const reasonCodes = eligible ? [] : [!pool ? 'NO_ISOLATED_RECOVERY_POOL' : !departureEligible ? 'RECOVERY_DEPARTURE_INELIGIBLE' : !integrityClear ? 'UNRESOLVED_CAPACITY_EVIDENCE' : !ownershipConserved || !reserve.conserved || reserve.available < 0 ? 'OWNERSHIP_INCONSISTENT' : 'UNRESOLVED_CAPACITY_EVIDENCE'];
  return { departureId, purpose: 'CENTRAL_RECOVERY', capacity: pool, available, committed: eligible ? reservations : 0, eligible, reasonCodes, ownership: { gates: d.gates.reduce((n,g)=>n+g.allocation,0), recovery: pool, committedRecovery: eligible ? reservations : 0, replacement: reserve.reserved, generalUnallocated: reserve.available, inTransfer: bounds.inTransfer }, conserved: bounds.conserved && reserve.conserved && ownershipConserved };
}
