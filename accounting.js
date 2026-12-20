import { CONFIG, departure } from './config.js';
export const PHYSICAL_KINDS = Object.freeze(['VERIFIED', 'MANUAL']);
export function gateAccounting(events, gateId, config = CONFIG, departureId = 'DEMO-WINTER-001', assignedOverride = null) {
  const d = departure(config, departureId), gate = d?.gates.find(g => g.id === gateId);
  if (!gate) throw Error('Unknown gate');
  const rows = events.filter(e => e.departureId === departureId && e.gateId === gateId);
  const verified = rows.filter(e => e.kind === 'VERIFIED').length;
  const manual = rows.filter(e => e.kind === 'MANUAL').length;
  const observations = rows.filter(e => e.kind === 'OBSERVATION').length;
  const physical = verified + manual;
  const assigned = assignedOverride ?? gate.allocation;
  if (!Number.isSafeInteger(assigned) || assigned < 0) throw Error('Invalid effective allocation');
  return { gateId, assigned, allocationVersion: d.allocationVersion, physical, verified, manual, observations, pending: rows.filter(e => !e.synced).length, remaining: Math.max(0, assigned - physical) };
}
export function admissionDecision(events, candidate, config = CONFIG, assignedOverride = null) {
  const count = gateAccounting(events, candidate.gateId, config, candidate.departureId, assignedOverride);
  if (candidate.kind === 'VERIFIED' && events.some(e => e.departureId === candidate.departureId && e.gateId === candidate.gateId && e.kind === 'VERIFIED' && e.passId === candidate.passId)) return 'Already accepted at this gate';
  if (PHYSICAL_KINDS.includes(candidate.kind) && count.remaining === 0) return 'Allocation full';
  return null;
}
export function departureAccounting(localEvents, central, config = CONFIG, departureId = 'DEMO-WINTER-001') {
  const d = departure(config, departureId);
  const gates = d.gates.map(g => gateAccounting(localEvents, g.id, config, departureId));
  return { departureId, capacity: d.capacity, allocated: gates.reduce((n, g) => n + g.assigned, 0), localPhysical: gates.reduce((n, g) => n + g.physical, 0), localVerified: gates.reduce((n, g) => n + g.verified, 0), localManual: gates.reduce((n, g) => n + g.manual, 0), observations: gates.reduce((n, g) => n + g.observations, 0), pending: gates.reduce((n, g) => n + g.pending, 0), centralPhysical: central?.physical ?? null, centralUniqueVerified: central?.uniqueVerified ?? null, centralManual: central?.manual ?? null, conflicts: central?.conflicts ?? null, gates };
}
