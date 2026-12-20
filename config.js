export function validateConfig(config) {
  if (!config || !Array.isArray(config.departures) || !config.departures.length) throw Error('At least one departure is required');
  const departures = new Set();
  for (const d of config.departures) {
    if (!/^DEMO-[A-Z0-9-]+$/.test(d.id) || departures.has(d.id) || !Number.isSafeInteger(d.capacity) || d.capacity < 0 || !Number.isSafeInteger(d.allocationVersion) || d.allocationVersion < 1 || !Array.isArray(d.gates) || !d.gates.length) throw Error('Invalid departure configuration');
    departures.add(d.id);
    const gates = new Set(); let allocated = 0;
    for (const g of d.gates) {
      if (!/^[A-Z][A-Z0-9-]*$/.test(g.id) || gates.has(g.id) || !Number.isSafeInteger(g.allocation) || g.allocation < 0) throw Error('Invalid gate allocation');
      gates.add(g.id); allocated += g.allocation;
    }
    if (allocated > d.capacity || (d.recoveryPool !== undefined && (!Number.isSafeInteger(d.recoveryPool) || d.recoveryPool < 0 || allocated + d.recoveryPool > d.capacity))) throw Error('Allocations exceed departure capacity');
    if (!d.gateGroups || Object.values(d.gateGroups).some(group => !Array.isArray(group) || !group.length || group.some(id => !gates.has(id)))) throw Error('Invalid gate group');
  }
  return config;
}
export const CONFIG = validateConfig({ departures: [
  { id: 'DEMO-WINTER-001', capacity: 20, allocationVersion: 1, gates: [{ id: 'A', allocation: 12 }, { id: 'B', allocation: 8 }], gateGroups: { A: ['A'], B: ['B'], BOTH: ['A', 'B'] } },
  { id: 'DEMO-RECOVERY-001', capacity: 20, allocationVersion: 1, gates: [{ id: 'A', allocation: 10 }, { id: 'B', allocation: 7 }], gateGroups: { A: ['A'], B: ['B'], BOTH: ['A', 'B'] } }
] });
export const departure = (config = CONFIG, id = 'DEMO-WINTER-001') => config.departures.find(d => d.id === id);

// Isolated synthetic configuration for read-only recovery ownership evaluation.
export const RECOVERY_DEMO_CONFIG = validateConfig({ departures: [{ id: 'DEMO-RECOVERY-001', capacity: 20, allocationVersion: 1, gates: [{ id: 'A', allocation: 10 }, { id: 'B', allocation: 7 }], recoveryPool: 3, gateGroups: { A: ['A'], B: ['B'], BOTH: ['A', 'B'] } }] });
export const RECOVERY_AUTHORIZATION_CONFIG = validateConfig({ departures: [...CONFIG.departures.filter(d => d.id !== 'DEMO-RECOVERY-001'), ...RECOVERY_DEMO_CONFIG.departures] });
