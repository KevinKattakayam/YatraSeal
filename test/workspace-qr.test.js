import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import qrGenerator from '../web/vendor/qrcode.mjs';
import { encodePass, decodePass, qrSvg } from '../web/qr.js';
import { workspaceKey, validateWorkspace, readiness, storedEventsUsable } from '../web/workspace.js';
import { DEPARTURE } from '../shared.js';

test('workspace identity and readiness do not create capacity from an ID', () => {
  const meta = { workspaceId: 'synthetic-workspace', gateId: 'A', departureId: DEPARTURE, allocationVersion: 1, assigned: 12 };
  assert.equal(workspaceKey('A'), `workspace:${DEPARTURE}:A:v1`);
  assert.equal(validateWorkspace(meta, 'A'), true);
  assert.equal(validateWorkspace(meta, 'B'), false);
  assert.equal(readiness(null, null, [], true, true, 'A'), 'INITIALIZATION REQUIRED');
  assert.equal(readiness(meta, null, [], true, true, 'A'), 'VERIFICATION KEY UNAVAILABLE');
  assert.equal(readiness(meta, { keyId: 'demo-1', spki: 'demo' }, [], true, true, 'A'), 'READY FOR OFFLINE BOARDING');
  assert.equal(readiness({ ...meta, assigned: 20 }, { keyId: 'demo-1', spki: 'demo' }, [], true, true, 'A'), 'ACCOUNTING INCONSISTENT');
  assert.equal(readiness(meta, { keyId: 'demo-1', spki: 'demo' }, [], false, true, 'A'), 'INITIALIZATION REQUIRED');
});
test('configured recovery workspaces use the selected departure allocation and isolated keys', () => {
  const config=JSON.parse(readFileSync(new URL('../config/v5d-two-recovery.json',import.meta.url),'utf8'));
  const meta={workspaceId:'configured-second',gateId:'A',departureId:'DEMO-RECOVERY-002',allocationVersion:1,assigned:10};
  assert.notEqual(workspaceKey('A','DEMO-RECOVERY-001',1),workspaceKey('A','DEMO-RECOVERY-002',1));
  assert.equal(validateWorkspace(meta,'A'),false);assert.equal(validateWorkspace(meta,'A',config),true);assert.equal(validateWorkspace({...meta,assigned:12},'A',config),false);assert.equal(validateWorkspace({...meta,departureId:'DEMO-MISSING'},'A',config),false);
  assert.equal(readiness(meta,{keyId:'demo-1',spki:'demo'},[],true,true,'A',null,[],config,true),'READY FOR ONLINE RECOVERY');
  const row={eventId:'fixture',departureId:'DEMO-RECOVERY-002',gateId:'A',kind:'MANUAL',passId:null};assert.equal(storedEventsUsable([row]),false);assert.equal(storedEventsUsable([row],config),true);
});
test('corrupt event kinds block the admission store check', () => {
  const event = { eventId: 'synthetic', departureId: DEPARTURE, gateId: 'A', kind: 'VERIFIED', passId: 'YS-SYNTHETIC' };
  assert.equal(storedEventsUsable([event]), true);
  assert.equal(storedEventsUsable([{ ...event, kind: 'UNKNOWN' }]), false);
  assert.equal(storedEventsUsable([{ ...event, gateId: null }]), false);
  assert.equal(storedEventsUsable([{ ...event, passId: null }]), false);
  assert.equal(storedEventsUsable([null]), false);
  const meta = { workspaceId: 'synthetic-workspace', gateId: 'A', departureId: DEPARTURE, allocationVersion: 1, assigned: 12 };
  assert.equal(readiness(meta, { keyId: 'demo-1', spki: 'demo' }, [{ ...event, gateId: null }], true, true, 'A'), 'ACCOUNTING INCONSISTENT');
});
test('signed envelope survives an actual QR encode/decode round trip', () => {
  const envelope = { payload: { version: 1, keyId: 'demo-1', passId: 'YS-QR-TEST', departureId: DEPARTURE, allowedGates: ['A', 'B'], allocationVersion: 1, expiresAt: 2000 }, signature: 'synthetic-signature' };
  const text = encodePass(envelope), qr = qrGenerator(0, 'L'); qr.addData(text); qr.make();
  assert.match(qrSvg(envelope), /<svg/);
  const scale = 8, margin = 4, size = (qr.getModuleCount() + margin * 2) * scale;
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { const dark = x >= margin * scale && y >= margin * scale && x < (margin + qr.getModuleCount()) * scale && y < (margin + qr.getModuleCount()) * scale && qr.isDark(Math.floor(y / scale) - margin, Math.floor(x / scale) - margin); const i = (y * size + x) * 4; pixels[i] = pixels[i + 1] = pixels[i + 2] = dark ? 0 : 255; pixels[i + 3] = 255; }
  const sandbox = { module: { exports: {} }, exports: {} }; vm.runInNewContext(readFileSync(new URL('../web/vendor/jsQR.js', import.meta.url), 'utf8'), sandbox);
  const decoded = sandbox.module.exports(pixels, size, size);
  assert.ok(decoded?.data);
  assert.deepEqual(decodePass(decoded.data), envelope);
});
