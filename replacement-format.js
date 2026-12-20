import { canonical } from './shared.js';
export const REPLACEMENT_DOMAIN = 'YATRASEAL:REPLACEMENT_ALLOCATION:2\n';
export async function verifyReplacementGrant(grant, publicKey) {
  if (grant?.payload?.schemaVersion !== 2 || grant.payload.issuerKeyId !== 'demo-1' || !['COMMITTED_UNACTIVATED', 'ACTIVATION_CONFIRMED'].includes(grant.status) || typeof grant.signature !== 'string') return false;
  try { return await globalThis.crypto.subtle.verify('Ed25519', publicKey, Uint8Array.from(atob(grant.signature), c => c.charCodeAt(0)), new TextEncoder().encode(REPLACEMENT_DOMAIN + canonical(grant.payload))); } catch { return false; }
}
