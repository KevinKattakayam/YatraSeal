import { CONFIG, departure } from './config.js';
export const DEPARTURE = departure().id;
export const ALLOCATIONS = Object.freeze(Object.fromEntries(departure().gates.map(g => [g.id, g.allocation])));
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export function validPayload(p, gate, now = Date.now(), expectedDepartureId = DEPARTURE) {
  if (!p || p.version !== 1 || p.keyId !== 'demo-1' || typeof p.passId !== 'string' || !/^YS-[A-Z0-9-]{4,40}$/.test(p.passId)) return 'Malformed pass';
  if (p.departureId !== expectedDepartureId) return 'Wrong departure';
  const d = departure(CONFIG, p.departureId);
  if ((p.allocationVersion ?? 1) !== d.allocationVersion) return 'Wrong allocation version';
  if (!Array.isArray(p.allowedGates) || !p.allowedGates.length || !Object.values(d.gateGroups).some(group => group.length === p.allowedGates.length && group.every(g => p.allowedGates.includes(g))) || !p.allowedGates.includes(gate)) return 'Wrong gate';
  if (!Number.isSafeInteger(p.expiresAt) || p.expiresAt <= now) return 'Expired pass';
  return null;
}
