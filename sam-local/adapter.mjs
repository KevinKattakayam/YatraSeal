// LOCAL SAM SYNTHETIC FIXTURE. No AWS SDK clients, cloud credentials or user state.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { createApplication } from '../application.js';
import { LocalRepository } from '../local-repository.js';
import { adaptLambda } from '../lambda.js';

export async function handler(event = {}) {
  if (event.scenario !== 'ordinary-conflict') throw Error('UNSUPPORTED_SYNTHETIC_SCENARIO');
  const originalConnect = Socket.prototype.connect;
  Socket.prototype.connect = function () { throw Error('LOCAL_FIXTURE_NETWORK_DISABLED'); };
  try {
  let networkBlocked = false;
  try { new Socket().connect({ host: '127.0.0.1', port: 9 }); } catch (e) { networkBlocked = e.message === 'LOCAL_FIXTURE_NETWORK_DISABLED'; }
  if (!networkBlocked) throw Error('LOCAL_FIXTURE_NETWORK_GUARD_FAILED');
  const dir = await mkdtemp(join(tmpdir(), 'yatraseal-sam-local-'));
  try {
    const repository = new LocalRepository(join(dir, 'fixture.json'));
    const { privateKey } = generateKeyPairSync('ed25519');
    const operator = 'synthetic-local-operator-token-only';
    const gate = 'synthetic-local-gate-token-only';
    const app = createApplication({ repository, privateKey, mode: 'local', auth: { operator, gate } });
    const call = async (path, body, tokenName, token) => {
      const response = await adaptLambda({ rawPath: path, requestContext: { http: { method: 'POST' } }, headers: { [tokenName]: token }, body: JSON.stringify(body) }, {}, app, null);
      if (response.statusCode !== 200) throw Error(`APPLICATION_HTTP_${response.statusCode}`);
      return JSON.parse(response.body);
    };
    const envelope = await call('/api/issue', { allowedGates: ['A', 'B'] }, 'x-demo-operator-token', operator);
    const make = gateId => ({ eventId: randomUUID(), departureId: envelope.payload.departureId, allocationVersion: envelope.payload.allocationVersion, gateId, kind: 'VERIFIED', passId: envelope.payload.passId, occurredAt: new Date().toISOString(), envelope });
    const a = make('A'), b = make('B');
    const first = await call('/api/sync', { events: [a] }, 'x-demo-gate-token', gate);
    const second = await call('/api/sync', { events: [b] }, 'x-demo-gate-token', gate);
    const retry = await call('/api/sync', { events: [a] }, 'x-demo-gate-token', gate);
    const state = await repository.read();
    return { fixture: 'LOCAL_SYNTHETIC', storage: 'LOCAL_JSON', first: first.results[0].status, second: second.results[0].status, retry: retry.results[0].retry === true, eventCount: Object.keys(state.events).length, claimCount: Object.keys(state.claims).length, conflictCount: Object.keys(state.conflicts).length, firstGate: Object.values(state.claims)[0]?.gateId, networkBlocked, awsCloud: false };
  } finally { await rm(dir, { recursive: true, force: true }); }
  } finally { Socket.prototype.connect = originalConnect; }
}
