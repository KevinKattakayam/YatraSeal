import { canonical } from '../shared.js';

export const GATE_CONTEXT_DOMAIN = 'YATRASEAL:V2_GATE_CONTEXT:V1';
const passFields = ['authorizationId', 'authorizationCommitRevision', 'capacityCommitmentId',
  'recoveryPassId', 'originalPassId', 'originalDepartureId', 'passengerId',
  'recoveryDepartureId', 'configurationIdentity'];
export const gateBinding = (binding, type) => type === 'pass'
  ? Object.fromEntries(passFields.map(field => [field, binding[field]]))
  : binding;
const encode = text => new TextEncoder().encode(text);
const decode = base64 => Uint8Array.from(atob(base64), c => c.charCodeAt(0));
const equal = (a,b) => canonical(a) === canonical(b);

export async function proveV2GateDelivery(challenge, privateKey) {
  const message = `YATRASEAL:V2_GATE_DELIVERY:V1\n${canonical(challenge)}`;
  const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, encode(message)));
  return btoa(String.fromCharCode(...signature));
}

// Trust comes from the provisioned issuer key, store ID and locally enrolled
// device. The scanned envelopes supply none of these expectations.
export async function verifyV2GateContext(bundle, trust, now = Date.now()) {
  try {
    const {context, pass, grant} = bundle;
    const {payload} = context;
    const {binding, historicalConfiguration: config} = payload;
    const device = trust.device;
    const key = await crypto.subtle.importKey('spki', decode(trust.spki), 'Ed25519', false, ['verify']);
    const verify = (envelope, domain) => envelope.payload.issuerKeyId === trust.issuerKeyId &&
      crypto.subtle.verify('Ed25519', key, decode(envelope.signature), encode(`${domain}\n${canonical(envelope.payload)}`));
    if (payload.version !== 1 || !trust.storeId || payload.storeId !== trust.storeId ||
        !Number.isSafeInteger(now) || !Number.isSafeInteger(payload.issuedAt) ||
        !Number.isSafeInteger(payload.expiresAt) || now < payload.issuedAt || now >= payload.expiresAt ||
        payload.expiresAt - payload.issuedAt > 300_000 ||
        !await verify(context, GATE_CONTEXT_DOMAIN)) return false;
    if (device.status !== 'ACTIVE' || device.deviceId !== binding.deviceId ||
        device.publicKey !== binding.devicePublicKey || device.enrollmentRevision !== binding.enrollmentEpoch ||
        device.gateId !== binding.gateId || device.departureId !== binding.recoveryDepartureId ||
        !equal(device.configurationIdentity, binding.configurationIdentity)) return false;

    const identity = binding.configurationIdentity;
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encode(canonical(config)))),
      byte => byte.toString(16).padStart(2, '0')).join('');
    if (identity.departureId !== binding.recoveryDepartureId || identity.revision !== config.revision ||
        identity.configurationVersion !== config.version || identity.digest !== digest ||
        !config.departures.find(d => d.id === identity.departureId)?.gates.some(g => g.id === binding.gateId)) return false;

    for (const [type, envelope, domain] of [
      ['pass', pass, 'YATRASEAL:PASSENGER-RECOVERY:V2'],
      ['grant', grant, 'YATRASEAL:RECOVERY_BOARDING_HANDOFF:V2'],
    ]) {
      if (envelope.payload.version !== 2 || envelope.payload.domain !== domain ||
          !Object.entries(gateBinding(binding, type)).every(([field, value]) => equal(value, envelope.payload[field])) ||
          !await verify(envelope, domain)) return false;
    }
    return Number.isSafeInteger(pass.payload.notBefore) && Number.isSafeInteger(pass.payload.expiresAt) &&
      now >= pass.payload.notBefore && now < pass.payload.expiresAt;
  } catch {
    return false;
  }
}

// Keep this store separate from the V1 boarding database. A retained packet
// is input to verification, and its presence never activates a right.
const openContextStore = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('yatraseal-v2-gate-context', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('contexts');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  request.onblocked = () => reject(Error('V2_GATE_CONTEXT_STORAGE_BLOCKED'));
});

async function contextTransaction(mode, action) {
  const db = await openContextStore();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('contexts', mode);
      const request = action(transaction.objectStore('contexts'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? Error('V2_GATE_CONTEXT_STORAGE_ABORTED'));
    });
  } finally {
    db.close();
  }
}

const contextKey = (trust, handoffId) => [trust.storeId, trust.device.deviceId,
  trust.device.enrollmentRevision, handoffId];

export async function retainV2GateContext(bundle, trust, now = Date.now()) {
  const packet = structuredClone(bundle);
  if (!await verifyV2GateContext(packet, trust, now)) throw Error('V2_GATE_CONTEXT_INVALID');
  await contextTransaction('readwrite', store =>
    store.put(packet, contextKey(trust, packet.context.payload.binding.handoffId)));
}

export async function loadV2GateContext(handoffId, trust, now = Date.now()) {
  const packet = await contextTransaction('readonly', store => store.get(contextKey(trust, handoffId)));
  if (packet?.context?.payload?.binding?.handoffId !== handoffId ||
      !await verifyV2GateContext(packet, trust, now)) return null;
  return packet;
}
