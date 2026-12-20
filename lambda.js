import { createPrivateKey } from 'node:crypto';
import { createApplication } from './application.js';
import { createAwsRepository } from './aws-repository.js';
import { createWorkflow } from './workflow.js';

let app, workflow;
export function validateIssuerSecret(data) {
  if (!data || typeof data.privateKeyPem !== 'string' || typeof data.operatorToken !== 'string' || typeof data.gateToken !== 'string' || data.operatorToken.length < 24 || data.gateToken.length < 24 || data.operatorToken === data.gateToken) throw Error('Issuer secret incomplete');
  const key = createPrivateKey(data.privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Ed25519 issuer key required');
  return key;
}
async function initialize() {
  if (app) return;
  const { AWS_REGION: region, YATRASEAL_EVENTS_TABLE: events, YATRASEAL_CLAIMS_TABLE: claims, YATRASEAL_SECRET_ARN: secretArn, YATRASEAL_STATE_MACHINE_ARN: machine } = process.env;
  if (!region || !events || !claims || !secretArn || !machine) throw Error('AWS configuration incomplete');
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const secret = await new SecretsManagerClient({ region }).send(new GetSecretValueCommand({ SecretId: secretArn }));
  const data = JSON.parse(secret.SecretString || '{}');
  const privateKey = validateIssuerSecret(data);
  const repository = await createAwsRepository(region, events, claims);
  workflow = await createWorkflow(repository, region, machine);
  app = createApplication({ repository, privateKey, mode: 'aws', workflow, auth: { operator: data.operatorToken, gate: data.gateToken }, recoveryAuthorizationEnabled: process.env.YATRASEAL_RECOVERY_AUTHORIZATION_ENABLED === 'true', logger: value => console.log(JSON.stringify(value)) });
}
export async function adaptLambda(event, context, application, conflictWorkflow, allowedOrigins = '') {
  const requestId = context?.awsRequestId || event.requestContext?.requestId || 'unknown';
  try {
    if (event.action === 'validate' || event.action === 'wait' || event.action === 'audit') return conflictWorkflow.task(event.action, event.conflictId, event.taskToken);
    if (event.action === 'recover') return conflictWorkflow.recover(10);
    const origin = event.headers?.origin || event.headers?.Origin;
    const allow = allowedOrigins.split(',').map(x => x.trim()).filter(Boolean);
    const cors = origin && allow.includes(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-headers': 'content-type,x-demo-operator-token,x-demo-gate-token', 'access-control-allow-methods': 'GET,POST,OPTIONS' } : {};
    if (event.requestContext?.http?.method === 'OPTIONS') return { statusCode: Object.keys(cors).length ? 204 : 403, headers: cors, body: '' };
    const body = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || '';
    if (body.length > 65536) return { statusCode: 413, headers: cors, body: JSON.stringify({ error: 'Request too large' }) };
    const result = await application({ method: event.requestContext?.http?.method || event.httpMethod, path: event.rawPath || event.path, body, headers: Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v])), requestId });
    return { statusCode: result.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors }, body: JSON.stringify(result.body) };
  } catch { console.error(JSON.stringify({ kind: 'lambda_failure', requestId })); return { statusCode: 503, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'Backend unavailable' }) }; }
}
export async function handler(event, context = {}) {
  try { await initialize(); return adaptLambda(event, context, app, workflow, process.env.YATRASEAL_ALLOWED_ORIGINS || ''); }
  catch { console.error(JSON.stringify({ kind: 'lambda_initialization_failure', requestId: context.awsRequestId || 'unknown' })); return { statusCode: 503, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'Backend unavailable' }) }; }
}
