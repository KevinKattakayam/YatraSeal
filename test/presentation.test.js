import test from 'node:test';
import assert from 'node:assert/strict';
import { admissionFeedback } from '../web/presentation.js';
test('operator feedback distinguishes durable local admission, rejection and observation', () => {
  const accepted = admissionFeedback('ACCEPTED_OFFLINE', { passId: 'YS-DEMO-1', remaining: 11, pending: 1 });
  assert.equal(accepted.tone, 'success'); assert.match(accepted.text, /provisional/); assert.match(accepted.text, /11 seats remaining/);
  assert.match(admissionFeedback('DUPLICATE_LOCAL').explanation, /No additional seat/);
  assert.match(admissionFeedback('OBSERVATION_RECORDED').explanation, /No physical admission/);
  assert.match(admissionFeedback('GATE_CLOSED').explanation, /blocked/);
});
