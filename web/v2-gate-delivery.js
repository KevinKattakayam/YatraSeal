import { proveV2GateDelivery, retainV2GateContext } from './v2-gate-context.js';
import { canonical } from '../shared.js';

// The caller supplies its enrolled device and trusted issuer/store context.
export async function deliverV2GateContext({ handoffId, trust, privateKey, apiFetch, now }) {
  async function post(path, body) {
    const response = await apiFetch(path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.errorCode || `GATE_DELIVERY_HTTP_${response.status}`);
    return result;
  }
  const challenge = await post('/api/v2/gate-context/challenge', { deviceId: trust.device.deviceId, handoffId });
  if (challenge.storeId !== trust.storeId || challenge.deviceId !== trust.device.deviceId ||
      challenge.devicePublicKey !== trust.device.publicKey || challenge.gateId !== trust.device.gateId ||
      challenge.departureId !== trust.device.departureId || challenge.enrollmentEpoch !== trust.device.enrollmentRevision ||
      canonical(challenge.configurationIdentity) !== canonical(trust.device.configurationIdentity) ||
      challenge.handoffId !== handoffId || !Number.isSafeInteger(challenge.expiresAt) || (now ?? Date.now()) >= challenge.expiresAt) {
    throw Error('GATE_DELIVERY_CHALLENGE_SCOPE_MISMATCH');
  }
  const signature = await proveV2GateDelivery(challenge, privateKey);
  const packet = await post('/api/v2/gate-context/deliver', { challengeId: challenge.challengeId, signature });
  await retainV2GateContext(packet, trust, now ?? Date.now());
  return packet;
}
