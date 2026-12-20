import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { LocalRepository } from '../local-repository.js';
import { AwsRepository } from '../aws-repository.js';
import { CONFIG } from '../config.js';

const original = [{ passengerId:'PAX-SYN-1', envelope:{ payload:{ departureId:'DEMO-WINTER-001', passId:'YS-SYN-0001', allowedGates:['A','B'] } } }];
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'ys-case-revision-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const path = join(dir,'repo.json');
  return { path, first:new LocalRepository(path), second:new LocalRepository(path) };
}

test('separate LocalRepository instances serialize writes and invalidate the prior case', async t => {
  const { first, second, path } = await fixture(t);
  const before = await first.getRecoveryCaseSnapshot({ entitlements:original });
  assert.equal(before.status,'INCOMPLETE');
  assert.deepEqual(before.pending.map(x=>x.reason),['AUTHORIZED_SCOPE_UNACCOUNTED','AUTHORIZED_SCOPE_UNACCOUNTED']);
  const scopes = ['A','B'].map(gateId => ({ gateId, departureId:'DEMO-WINTER-001', deviceId:randomUUID() }));
  await Promise.all([first.createDeviceChallenge(scopes[0]),second.createDeviceChallenge(scopes[1])]);
  const after = await second.getRecoveryCaseSnapshot({ entitlements:original });
  assert.equal(after.revision.sequence,2);
  const stale = await first.validateRecoveryCaseSnapshot(before);
  assert.equal(stale.status,'STALE');
  assert.deepEqual(stale.changedSources,['challenges']);
  assert.equal((await first.read()).caseRevision.digest,after.revision.digest);
  assert.equal(JSON.parse(await readFile(path,'utf8')).caseRevision.sequence,2);
  assert.equal(Object.isFrozen(after),true);
  assert.equal(Object.isFrozen(after.sourceRevisions),true);
  assert.equal(Object.isFrozen(original[0].envelope.payload.allowedGates),false);
});

test('accepted sync changes revision, exact retry does not, and missing offline evidence remains uncertain', async t => {
  const { first, second } = await fixture(t);
  const before = await first.getRecoveryCaseSnapshot({ entitlements:original });
  const event = { eventId:randomUUID(), passId:'YS-SYN-0001', departureId:'DEMO-WINTER-001', gateId:'A', kind:'MANUAL', occurredAt:new Date().toISOString() };
  const firstResult = await first.applyBatch([event]);
  assert.equal(firstResult.results[0].status,'SYNCED_OK');
  const committed = await second.getRecoveryCaseSnapshot({ entitlements:original });
  assert.equal(committed.revision.sequence,1);
  assert.equal((await second.validateRecoveryCaseSnapshot(before)).status,'STALE');
  const retry = await second.applyBatch([event]);
  assert.equal(retry.results[0].retry,true);
  const afterRetry = await first.getRecoveryCaseSnapshot({ entitlements:original });
  assert.deepEqual(afterRetry.revision,committed.revision);
  assert.equal(afterRetry.status,'INCOMPLETE');
  assert.equal((await first.validateRecoveryCaseSnapshot(afterRetry)).status,'INCOMPLETE');
});

test('snapshot from another process boundary and corrupted revision fail closed', async t => {
  const { first } = await fixture(t);
  const snapshot = await first.getRecoveryCaseSnapshot({ entitlements:original });
  assert.equal((await first.validateRecoveryCaseSnapshot({ ...snapshot, processBoundary:'another-process' })).status,'UNSUPPORTED');
  assert.equal((await first.validateRecoveryCaseSnapshot({ ...snapshot, revision:{...snapshot.revision,sequence:99} })).status,'UNSUPPORTED');
  const changedConfig = structuredClone(CONFIG);
  changedConfig.departures[0].capacity += 1;
  assert.equal((await new LocalRepository(first.path,changedConfig).validateRecoveryCaseSnapshot(snapshot)).reasonCode,'DEPARTURE_CONFIGURATION_CHANGED');
  await first.mutate(state => { state.events['synthetic-corruption']={ event:{ departureId:'DEMO-WINTER-001' } }; });
  assert.equal((await first.validateRecoveryCaseSnapshot(snapshot)).status,'STALE');
});

test('postcommit lost acknowledgement leaves the durable revision and exact retry stable', async t => {
  const { first, path } = await fixture(t);
  const before = await first.getRecoveryCaseSnapshot({ entitlements:original });
  let lost = true;
  const writer = new LocalRepository(path, undefined, { persistState: async state => {
    const temp = `${path}.injected`;
    await writeFile(temp,JSON.stringify(state)); await rename(temp,path);
    if (lost) { lost = false; throw Error('INJECTED_LOST_ACKNOWLEDGEMENT'); }
  } });
  const scope = { deviceId:randomUUID(),gateId:'A',departureId:'DEMO-WINTER-001' };
  await assert.rejects(() => writer.createDeviceChallenge(scope),/INJECTED_LOST_ACKNOWLEDGEMENT/);
  const committed = await first.getRecoveryCaseSnapshot({ entitlements:original });
  assert.equal(committed.revision.sequence,1);
  assert.equal((await first.validateRecoveryCaseSnapshot(before)).status,'STALE');
  const challenges = Object.values((await first.read()).challenges);
  assert.equal(challenges.length,1);
  assert.equal(challenges[0].deviceId,scope.deviceId);
});

test('every case-affecting source bucket is covered by the repository-wide revision mechanism', async t => {
  const { first } = await fixture(t);
  const keys = ['events','claims','conflicts','checkpoints','integrityAlerts','transfers','devices','challenges','signedRecords','recoveryCases','replacementGrants','passengerRecoveryAuthorizations','passengerRecoveryOperations','recoveryPasses','recoveryPassOperations','recoveryPassBindings','recoveryHandoffs','recoveryHandoffOperations','recoveryHandoffBindings','recoveryAdmissions'];
  for (const key of keys) {
    const before = await first.getRecoveryCaseSnapshot({ entitlements:original });
    // Synthetic mutation tests the common serialized persistence boundary, not
    // the business validity of each individual production writer.
    await first.mutate(state => { state[key][`synthetic-${key}`] = { scope:'REVISION_TEST' }; });
    const result = await first.validateRecoveryCaseSnapshot(before);
    assert.equal(result.status,'STALE',key);
    assert.deepEqual(result.changedSources,[key],key);
  }
});

test('AWS case snapshot capability is explicitly unsupported without accessing AWS', async () => {
  const repo = new AwsRepository({},'events','claims');
  assert.equal((await repo.getRecoveryCaseSnapshot()).status,'UNSUPPORTED');
  assert.equal((await repo.validateRecoveryCaseSnapshot({})).status,'UNSUPPORTED');
});
