import { randomUUID } from 'node:crypto';
import { DEPARTURE } from '../shared.js';
const required = ['YATRASEAL_LIVE_API_BASE', 'YATRASEAL_LIVE_OPERATOR_TOKEN', 'YATRASEAL_LIVE_GATE_TOKEN', 'YATRASEAL_EVENTS_TABLE', 'YATRASEAL_CLAIMS_TABLE', 'AWS_REGION'];
if (required.some(k => !process.env[k])) throw Error(`Live AWS test is opt-in; set ${required.join(', ')}`);
const [{ DynamoDBClient }, { DynamoDBDocumentClient, GetCommand, DeleteCommand }, { SFNClient, DescribeExecutionCommand }] = await Promise.all([import('@aws-sdk/client-dynamodb'), import('@aws-sdk/lib-dynamodb'), import('@aws-sdk/client-sfn')]);
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION }));
const sfn = new SFNClient({ region: process.env.AWS_REGION });
const base = process.env.YATRASEAL_LIVE_API_BASE.replace(/\/$/, '');
const request = async (path, method = 'GET', body, role) => { const headers = { 'content-type': 'application/json' }; if (role === 'operator') headers['x-demo-operator-token'] = process.env.YATRASEAL_LIVE_OPERATOR_TOKEN; if (role === 'gate') headers['x-demo-gate-token'] = process.env.YATRASEAL_LIVE_GATE_TOKEN; const r = await fetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) }); const x = await r.json(); if (!r.ok) throw Error(`${path}: HTTP ${r.status} ${x.error || ''}`); return x; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const eventIds = [], claimKeys = []; let canCleanup = false;
try {
  const health = await request('/api/health'); if (health.mode !== 'aws' || health.repository !== 'REACHABLE') throw Error('AWS backend health failed');
  const pass = await request('/api/issue', 'POST', { allowedGates: ['A', 'B'] }, 'operator');
  const make = gateId => ({ eventId: randomUUID(), departureId: DEPARTURE, allocationVersion: 1, gateId, kind: 'VERIFIED', passId: pass.payload.passId, occurredAt: new Date().toISOString(), envelope: pass });
  const a = make('A'), b = make('B'); eventIds.push(a.eventId, b.eventId); claimKeys.push(`${DEPARTURE}#${a.passId}`);
  const [first, second] = await Promise.all([request('/api/sync', 'POST', { events: [a] }, 'gate'), request('/api/sync', 'POST', { events: [b] }, 'gate')]);
  const outcomes = [first.results[0].status, second.results[0].status].sort(); if (outcomes.join(',') !== 'DUPLICATE_AFTER_SYNC,SYNCED_OK') throw Error('Concurrent first-claim result mismatch');
  const retry = await request('/api/sync', 'POST', { events: [a] }, 'gate'); if (!retry.results[0].retry) throw Error('Exact retry not recognized');
  const [recordA, recordB] = await Promise.all(eventIds.map(eventId => db.send(new GetCommand({ TableName: process.env.YATRASEAL_EVENTS_TABLE, Key: { eventId }, ConsistentRead: true }))));
  if (!recordA.Item || !recordB.Item) throw Error('DynamoDB event records missing');
  const conflictId = first.results[0].status === 'DUPLICATE_AFTER_SYNC' ? a.eventId : b.eventId;
  claimKeys.push(`CONFLICT#${conflictId}`);
  const [claim, conflictRecord] = await Promise.all(claimKeys.map(claimKey => db.send(new GetCommand({ TableName: process.env.YATRASEAL_CLAIMS_TABLE, Key: { claimKey }, ConsistentRead: true }))));
  if (!claim.Item || !conflictRecord.Item || conflictRecord.Item.conflictId !== conflictId) throw Error('DynamoDB first claim or conflict missing');
  for (let i = 0; i < 10; i++) { const list = await request('/api/conflicts', 'GET', null, 'operator'); const row = list.conflicts.find(c => c.conflictId === conflictId); if (row?.workflowStatus === 'REVIEW_REQUIRED') break; if (i === 9) throw Error('Step Functions callback not ready'); await sleep(1000); }
  await request(`/api/conflicts/${conflictId}/review`, 'POST', { action: 'ACKNOWLEDGED', reason: 'DEMO_EXCEPTION' }, 'operator');
  const reviewed = (await request('/api/conflicts', 'GET', null, 'operator')).conflicts.find(c => c.conflictId === conflictId);
  if (reviewed.reviewStatus !== 'ACKNOWLEDGED') throw Error('Review not durable');
  for (let i = 0; i < 10; i++) { const list = await request('/api/conflicts', 'GET', null, 'operator'); const row = list.conflicts.find(c => c.conflictId === conflictId); if (row?.workflowStatus === 'AUDIT_RECORDED') { if (!row.executionArn) throw Error('Workflow execution ARN missing'); const execution = await sfn.send(new DescribeExecutionCommand({ executionArn: row.executionArn })); if (execution.status === 'SUCCEEDED') { canCleanup = true; break; } } if (i === 9) throw Error('Workflow audit/execution did not complete; test records retained'); await sleep(1000); }
  console.log(JSON.stringify({ status: 'PASS', kind: 'live AWS', eventIds, conflictId, outcome: outcomes }));
} finally {
  if (!canCleanup) { console.error('Test records retained because workflow completion was not confirmed'); process.exitCode = 1; }
  // Only the synthetic event IDs created by this run are eligible for deletion.
  if (canCleanup) {
  for (const eventId of eventIds) try { await db.send(new DeleteCommand({ TableName: process.env.YATRASEAL_EVENTS_TABLE, Key: { eventId } })); } catch { console.error(`Cleanup failed for event ${eventId}`); process.exitCode = 1; }
  for (const claimKey of claimKeys) try { await db.send(new DeleteCommand({ TableName: process.env.YATRASEAL_CLAIMS_TABLE, Key: { claimKey } })); } catch { console.error(`Cleanup failed for claim ${claimKey}`); process.exitCode = 1; }
  }
}
