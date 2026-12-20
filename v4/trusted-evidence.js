import { createHash, createPublicKey } from 'node:crypto';
import { canonical } from '../shared.js';
import { adaptV3LocalRepository } from './evidence-state.js';
import { evidenceDigest } from './certificate-canonical.js';

const BRAND = Symbol('yatraseal.v4.trusted-evidence-snapshot');
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const publicKey = key => key?.type === 'public' ? key : createPublicKey(key);
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function keyDigest(keyring) {
  const rows = [];
  if (keyring instanceof Map) for (const [id, key] of keyring) rows.push([id, publicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')]);
  else if (keyring?.type === 'public') rows.push(['DIRECT', publicKey(keyring).export({ type: 'spki', format: 'der' }).toString('base64')]);
  else if (typeof keyring === 'string' || Buffer.isBuffer(keyring)) rows.push(['DIRECT', publicKey(keyring).export({ type: 'spki', format: 'der' }).toString('base64')]);
  else if (keyring && typeof keyring === 'object') for (const id of Object.keys(keyring).sort()) rows.push([id, publicKey(keyring[id]).export({ type: 'spki', format: 'der' }).toString('base64')]);
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  return hash(rows);
}

export async function composeTrustedV3Evidence({ repository, departureId = 'DEMO-RECOVERY-001', entitlements, trustedIssuerKeys, trustedHandoffKeys = null, evaluatedAt }) {
  if (!Array.isArray(entitlements) || !entitlements.length || !Number.isSafeInteger(evaluatedAt) || evaluatedAt < 0) fail('TRUSTED_EVIDENCE_INPUT_INVALID');
  if (!trustedIssuerKeys) fail('TRUST_ANCHOR_REQUIRED');
  const projection = await adaptV3LocalRepository({ repository, departureId, entitlements, trustedIssuerKeys, trustedHandoffKeys, now: evaluatedAt });
  const revisions = Object.freeze({
    repositorySnapshot: projection.snapshot.repositoryDigest,
    operational: projection.model.operationalRevision,
    evidence: projection.model.evidenceRevision,
    recoveryPool: hash(projection.v3.pool),
    ownership: hash({ variables: projection.model.variables, equations: projection.model.equations }),
    trustAnchors: hash({ issuer: keyDigest(trustedIssuerKeys), handoff: keyDigest(trustedHandoffKeys) })
  });
  const facts = projection.model.facts.map(f => ({ id: f.id, type: f.type, status: f.status, sourceRef: f.sourceRef, revision: f.revision, scope: f.scope, details: f.details }));
  const evidence = deepFreeze({ schema: 'YATRASEAL_V4_TRUSTED_EVIDENCE_SNAPSHOT', version: 1, departureId, evaluatedAt, revisions, capacityModelDigest: projection.model.evidenceDigest, facts, v3: { capacity: projection.v3.totalCapacity, recoveryPool: projection.v3.pool } });
  const context = {
    schema: 'YATRASEAL_V4_TRUSTED_EVIDENCE_CONTEXT', version: 1,
    provenance: 'LOCAL_REPOSITORY_QUEUE_SNAPSHOT', departureId, evaluatedAt,
    revisions, evidenceDigest: evidenceDigest(evidence),
    evidence, model: projection.model, v3: projection.v3,
    entitlements: Object.freeze(entitlements.map(x => {
      const binding = projection.snapshot.entitlementBindings.find(y => y.passengerId === x.passengerId);
      return Object.freeze({ passengerId: x.passengerId, passId: x.envelope?.payload?.passId ?? null, departureId: x.envelope?.payload?.departureId ?? null, alreadyAuthorized: binding?.alreadyAuthorized === true });
    }))
  };
  Object.defineProperty(context, BRAND, { value: true });
  return Object.freeze(context);
}

export function isTrustedEvidenceContext(value) { return !!value?.[BRAND]; }
export function assertTrustedEvidenceContext(value) { if (!isTrustedEvidenceContext(value)) fail('TRUSTED_EVIDENCE_CONTEXT_REQUIRED'); return value; }
export function trustedEvidenceContextDigest(context) { assertTrustedEvidenceContext(context); return context.evidenceDigest; }
