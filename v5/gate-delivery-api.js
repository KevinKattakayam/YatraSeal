import { timingSafeEqual } from 'node:crypto';

function tokenMatches(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string' || expected.length < 24) return false;
  const a = Buffer.from(supplied), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// This handler is staged for the SQLite server. The server must explicitly
// expose it only after gate workflow acceptance.
export function createGateDeliveryApi({ repository, privateKey, issuerKeyId, gateToken, now = Date.now }) {
  return async function gateDeliveryApi({ path, method, headers = {}, body = '' }) {
    if (method !== 'POST' || !['/api/v2/gate-context/challenge', '/api/v2/gate-context/deliver'].includes(path)) return null;
    if (!tokenMatches(headers['x-demo-gate-token'], gateToken)) return { status: 403, body: { errorCode: 'GATE_AUTHORIZATION_REQUIRED' } };
    if (typeof body !== 'string' || Buffer.byteLength(body) > 4096) return { status: 413, body: { errorCode: 'GATE_DELIVERY_REQUEST_TOO_LARGE' } };
    let input;
    try { input = JSON.parse(body); } catch { return { status: 400, body: { errorCode: 'MALFORMED_GATE_DELIVERY_REQUEST' } }; }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { status: 400, body: { errorCode: 'MALFORMED_GATE_DELIVERY_REQUEST' } };
    const keys = Object.keys(input).sort().join(',');
    const challenge = path.endsWith('/challenge');
    if (keys !== (challenge ? 'deviceId,handoffId' : 'challengeId,signature') ||
        Object.values(input).some(value => typeof value !== 'string' || value.length > 128)) {
      return { status: 400, body: { errorCode: 'MALFORMED_GATE_DELIVERY_REQUEST' } };
    }
    try {
      const result = challenge
        ? await repository.createRecoveryGateDeliveryChallenge(input.deviceId, input.handoffId, now())
        : await repository.deliverRecoveryGateContext(input.challengeId, input.signature, issuerKeyId, privateKey, now());
      return { status: 200, body: result };
    } catch (error) {
      if (['V2_GATE_DELIVERY_UNAVAILABLE', 'V2_GATE_DELIVERY_PROOF_INVALID', 'V2_GATE_CONTEXT_UNAVAILABLE', 'LEGACY_UNBOUND', 'HISTORICAL_CONFIGURATION_MISSING', 'HISTORICAL_CONFIGURATION_DIGEST_MISMATCH'].includes(error.code || error.message)) {
        return { status: 409, body: { errorCode: error.code || error.message } };
      }
      return { status: 503, body: { errorCode: 'GATE_DELIVERY_UNAVAILABLE' } };
    }
  };
}
