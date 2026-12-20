import http from 'node:http';
import { createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createApplication } from './application.js';
import { LocalRepository } from './local-repository.js';
import { SqliteLocalRepository } from './v5/sqlite-repository.js';
import { createAwsRepository } from './aws-repository.js';
import { createWorkflow } from './workflow.js';
import { runScenario } from './resilience/lab.js';
import { loadOrCreateLocalIssuerKey, validateIssuerKey } from './issuer-key.js';
import { createEvidenceSearchService } from './v4/evidence-search-service.js';
import { analyzeLocalJourney } from './v5/journey-snapshot.js';
import { planRecoveryOptions } from './v5/recovery-options.js';
import { createGateDeliveryApi } from './v5/gate-delivery-api.js';
import { createOnlineRecoveryApi, configuredOnlineRecoveryCapabilities } from './v5/online-api.js';
import { recoveryIssuerKeyIdFor } from './recovery-pass.js';

const mode = process.env.YATRASEAL_REPOSITORY || 'local';
if (!['local', 'sqlite', 'aws'].includes(mode)) throw Error('YATRASEAL_REPOSITORY must be local, sqlite or aws');
if (mode === 'sqlite' && !process.env.YATRASEAL_SQLITE_FILE) throw Error('YATRASEAL_SQLITE_FILE must name an explicitly initialized SQLite store');
if (mode === 'aws' && (!process.env.AWS_REGION || !process.env.YATRASEAL_EVENTS_TABLE || !process.env.YATRASEAL_CLAIMS_TABLE || !process.env.YATRASEAL_PRIVATE_KEY_FILE || !process.env.YATRASEAL_OPERATOR_TOKEN || !process.env.YATRASEAL_GATE_TOKEN)) throw Error('AWS-backed local server requires region, tables, issuer key file and operator/gate tokens');
if (mode !== 'aws' && process.env.YATRASEAL_OPERATOR_TOKEN && process.env.YATRASEAL_OPERATOR_TOKEN.length < 24) throw Error('Configured local operator token must contain at least 24 characters');
if (mode !== 'aws' && process.env.YATRASEAL_GATE_TOKEN && process.env.YATRASEAL_GATE_TOKEN.length < 24) throw Error('Configured local gate token must contain at least 24 characters');
const privateKey = mode === 'aws'
  ? validateIssuerKey(await readFile(process.env.YATRASEAL_PRIVATE_KEY_FILE))
  : await loadOrCreateLocalIssuerKey(process.env.YATRASEAL_PRIVATE_KEY_FILE || '.local/issuer-ed25519.pem');
if (mode === 'aws' && (process.env.YATRASEAL_OPERATOR_TOKEN.length < 24 || process.env.YATRASEAL_GATE_TOKEN.length < 24 || process.env.YATRASEAL_OPERATOR_TOKEN === process.env.YATRASEAL_GATE_TOKEN)) throw Error('Distinct operator and gate tokens of at least 24 characters required');
if (process.env.YATRASEAL_OPERATOR_TOKEN && process.env.YATRASEAL_GATE_TOKEN && process.env.YATRASEAL_OPERATOR_TOKEN === process.env.YATRASEAL_GATE_TOKEN) throw Error('Operator and gate tokens must be distinct');
const repository = mode === 'aws' ? await createAwsRepository(process.env.AWS_REGION, process.env.YATRASEAL_EVENTS_TABLE, process.env.YATRASEAL_CLAIMS_TABLE) : mode === 'sqlite' ? new SqliteLocalRepository(process.env.YATRASEAL_SQLITE_FILE) : new LocalRepository(process.env.YATRASEAL_SYNC_FILE || '.local/sync.json');
const workflow = mode === 'aws' && process.env.YATRASEAL_STATE_MACHINE_ARN ? await createWorkflow(repository, process.env.AWS_REGION, process.env.YATRASEAL_STATE_MACHINE_ARN) : null;
const app = createApplication({ repository, privateKey, mode:mode === 'sqlite' ? 'local' : mode, workflow, auth: { operator: process.env.YATRASEAL_OPERATOR_TOKEN, gate: process.env.YATRASEAL_GATE_TOKEN }, logger: value => console.log(JSON.stringify(value)) });
const gateDelivery = mode === 'sqlite' ? createGateDeliveryApi({repository, privateKey, issuerKeyId:recoveryIssuerKeyIdFor(privateKey), gateToken:process.env.YATRASEAL_GATE_TOKEN}) : null;
const onlineRecovery = mode === 'sqlite' ? createOnlineRecoveryApi({repository,privateKey,operatorToken:process.env.YATRASEAL_OPERATOR_TOKEN,gateToken:process.env.YATRASEAL_GATE_TOKEN}) : null;
const evidenceSearch = mode !== 'aws' ? createEvidenceSearchService({ repository, privateKey }) : null;
const files = { '/': ['web/index.html', 'text/html'], '/issuer': ['web/index.html', 'text/html'], '/passenger-recovery': ['web/passenger-recovery.html', 'text/html'], '/passenger-recovery-ui.js': ['web/passenger-recovery-ui.js', 'text/javascript'], '/passenger-recovery-ops.js': ['web/passenger-recovery-ops.js', 'text/javascript'], '/disruption-journey.js': ['web/disruption-journey.js', 'text/javascript'], '/recovery-control.js': ['web/recovery-control.js', 'text/javascript'], '/ui07.css': ['web/ui07.css', 'text/css'], '/passenger-recovery.js': ['passenger-recovery.js', 'text/javascript'], '/passenger-recovery/verify.js': ['passenger-recovery/verify.js', 'text/javascript'], '/passenger-recovery-results.json': ['evidence/passenger-recovery-results.json', 'application/json'], '/passenger-recovery-report.md': ['evidence/passenger-recovery-results.md', 'text/markdown'], '/dashboard': ['web/index.html', 'text/html'], '/gate/A': ['web/index.html', 'text/html'], '/gate/B': ['web/index.html', 'text/html'], '/recovery-original/A': ['web/index.html', 'text/html'], '/replacement/A': ['web/replacement.html', 'text/html'], '/replacement-ui.js': ['web/replacement-ui.js', 'text/javascript'], '/owned-store.js': ['web/owned-store.js', 'text/javascript'], '/ownership.js': ['ownership.js', 'text/javascript'], '/replacement-format.js': ['replacement-format.js', 'text/javascript'], '/lab': ['web/lab.html', 'text/html'], '/lab.js': ['web/lab.js', 'text/javascript'], '/planner': ['web/planner.html', 'text/html'], '/planner.js': ['web/planner.js', 'text/javascript'], '/optimization.js': ['optimization.js', 'text/javascript'], '/optimization-results.json': ['evidence/optimization-results.json', 'application/json'], '/optimization-report.md': ['evidence/optimization-results.md', 'text/markdown'], '/simulator': ['web/simulator.html', 'text/html'], '/simulator.js': ['web/simulator.js', 'text/javascript'], '/counterfactual/engine.js': ['counterfactual/engine.js', 'text/javascript'], '/counterfactual/experiment.js': ['counterfactual/experiment.js', 'text/javascript'], '/counterfactual/view.js': ['counterfactual/view.js', 'text/javascript'], '/counterfactual-results.json': ['evidence/counterfactual-results.json', 'application/json'], '/counterfactual-report.md': ['evidence/counterfactual-results.md', 'text/markdown'], '/transfer-ledger.js': ['transfer-ledger.js', 'text/javascript'], '/evidence': ['web/evidence.html', 'text/html'], '/evidence.js': ['web/evidence-page.js', 'text/javascript'], '/console-data.js': ['web/console-data.js', 'text/javascript'], '/capacity-transfer.js': ['capacity-transfer.js', 'text/javascript'], '/gate-identity.js': ['gate-identity.js', 'text/javascript'], '/recovery-protocol.js': ['web/recovery-protocol.js', 'text/javascript'], '/recovery.js': ['recovery.js', 'text/javascript'], '/shell.js': ['web/shell.js', 'text/javascript'], '/ui05.css': ['web/ui05.css', 'text/css'], '/ui05-planner.js': ['web/ui05-planner.js', 'text/javascript'], '/ui05-simulator.js': ['web/ui05-simulator.js', 'text/javascript'], '/ui04.css': ['web/ui04.css', 'text/css'], '/ui03.css': ['web/ui03.css', 'text/css'], '/ui02.css': ['web/ui02.css', 'text/css'], '/ui01r.css': ['web/ui01r.css', 'text/css'], '/winter-shuttle.svg': ['web/winter-shuttle.svg', 'image/svg+xml'], '/ui01.css': ['web/ui01.css', 'text/css'], '/journey.svg': ['web/journey.svg', 'image/svg+xml'], '/styles.css': ['web/styles.css', 'text/css'], '/brand.svg': ['web/brand.svg', 'image/svg+xml'], '/presentation.js': ['web/presentation.js', 'text/javascript'], '/benchmark-results.json': ['evidence/local-benchmark.json', 'application/json'], '/engineering-checks.json': ['evidence/engineering-checks.json', 'application/json'], '/browser-check.html': ['web/browser-check.html', 'text/html'], '/assurance-ui.js': ['web/assurance-ui.js', 'text/javascript'], '/dashboard-ui.js': ['web/dashboard-ui.js', 'text/javascript'], '/app.js': ['web/app.js', 'text/javascript'], '/backend.js': ['web/backend.js', 'text/javascript'], '/runtime-config.js': ['web/runtime-config.js', 'text/javascript'], '/workspace.js': ['web/workspace.js', 'text/javascript'], '/qr.js': ['web/qr.js', 'text/javascript'], '/vendor/qrcode.mjs': ['web/vendor/qrcode.mjs', 'text/javascript'], '/vendor/jsQR.js': ['web/vendor/jsQR.js', 'text/javascript'], '/sync-client.js': ['web/sync-client.js', 'text/javascript'], '/shared.js': ['shared.js', 'text/javascript'], '/config.js': ['config.js', 'text/javascript'], '/accounting.js': ['accounting.js', 'text/javascript'], '/assurance.js': ['assurance.js', 'text/javascript'], '/report-html.js': ['report-html.js', 'text/javascript'], '/sw.js': ['web/sw.js', 'text/javascript'] };
files['/v2-gate-context.js']=['web/v2-gate-context.js','text/javascript'];
files['/v2-gate-delivery.js']=['web/v2-gate-delivery.js','text/javascript'];
const send = (res, status, data, type = 'application/json') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(Buffer.isBuffer(data) ? data : type === 'application/json' ? JSON.stringify(data) : data); };
const port = Number(process.env.PORT || 3000);
http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && mode === 'sqlite' && /^\/recovery-online\/DEMO-[A-Z0-9-]+\/(A|B)$/.test(path)) return send(res, 200, await readFile(new URL('web/index.html', import.meta.url)), 'text/html');
    if (req.method === 'GET' && files[path]) { const [file, type] = files[path]; return send(res, 200, await readFile(new URL(file, import.meta.url)), type); }
    if (req.method === 'GET' && path === '/api/lab') { const params = new URL(req.url, 'http://localhost').searchParams; return send(res, 200, await runScenario(params.get('scenario'), 4171, { offlineA: params.get('offlineA') === 'true', offlineB: params.get('offlineB') === 'true' })); }
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 65536) return send(res, 413, { error: 'Request too large' }); }
    if (path === '/api/v5/config') {
      if (req.method !== 'GET') return send(res, 405, { errorCode:'METHOD_NOT_ALLOWED' });
      if (mode !== 'sqlite') return send(res, 501, { status:'UNSUPPORTED', reasonCode:'VERSIONED_CONFIGURATION_BACKEND_UNSUPPORTED' });
      const access=await app({method:'GET',path:'/api/operator/access',headers:req.headers});if(access.status!==200)return send(res,access.status,access.body);
      await repository.read();return send(res,200,{status:'CURRENT',consistency:repository.snapshotConsistency,configuration:repository.capacityConfig});
    }
    if (path === '/api/v5/journey' || path === '/api/v5/journey/validate' || path === '/api/v5/options') {
      if (req.method !== 'POST') return send(res, 405, { errorCode:'METHOD_NOT_ALLOWED' });
      if (mode === 'aws') return send(res, 501, { status:'UNSUPPORTED', reasonCode:'AWS_JOURNEY_SNAPSHOT_UNSUPPORTED' });
      const access = await app({ method:'GET', path:'/api/operator/access', headers:req.headers });
      if (access.status !== 200) return send(res, access.status, access.body);
      if (body.length > 32768) return send(res, 413, { status:'UNSUPPORTED', reasonCode:'JOURNEY_INPUT_TOO_LARGE' });
      let input; try { input=JSON.parse(body || '{}'); } catch { return send(res, 400, { status:'UNSUPPORTED', reasonCode:'JOURNEY_INPUT_MALFORMED' }); }
      const result = path.endsWith('/validate') ? await repository.validateRecoveryCaseSnapshot(input?.caseSnapshot)
        : path === '/api/v5/options' ? await planRecoveryOptions({ repository, scenario:input?.scenario, entitlements:input?.entitlements, acquisition:input?.acquisition, issuerPublicKey:createPublicKey(privateKey), evaluatedAt:Date.now(), maxCandidates:input?.maxCandidates, maxEvaluations:input?.maxEvaluations })
        : await analyzeLocalJourney({ repository, scenario:input?.scenario, entitlements:input?.entitlements, issuerPublicKey:createPublicKey(privateKey), evaluatedAt:Date.now() });
      return send(res, 200, result);
    }
    if (path === '/api/v4/evidence-search' || path === '/api/v4/evidence-search/verify' || path === '/api/v4/case-snapshot/validate') {
      if (req.method !== 'POST') return send(res, 405, { errorCode:'METHOD_NOT_ALLOWED' });
      if (mode === 'aws') return send(res, 501, { errorCode:'UNSUPPORTED_BACKEND_CAPABILITY' });
      const access = await app({ method:'GET', path:'/api/operator/access', headers:req.headers });
      if (access.status !== 200) return send(res, access.status, access.body);
      if (body.length > 32768) return send(res, 413, { errorCode:'EVIDENCE_SEARCH_INPUT_TOO_LARGE' });
      let input; try { input = JSON.parse(body || '{}'); } catch { return send(res, 400, { errorCode:'MALFORMED_EVIDENCE_SEARCH_INPUT' }); }
      const result = path.endsWith('/case-snapshot/validate') ? await evidenceSearch.validateSnapshot(input?.snapshot)
        : path.endsWith('/verify') ? await evidenceSearch.verify(input?.searchId) : await evidenceSearch.search(input);
      return send(res, 200, result);
    }
    if (mode === 'sqlite' && req.method === 'GET' && path === '/api/backend-config') {
      const response=await app({method:'GET',path,headers:req.headers});
      await repository.read();return send(res,response.status,{...response.body,mode:'sqlite',capabilities:{passengerRecoveryAuthorization:true,recoveryPassIssuance:true,recoveryCapacityHandoff:true,recoveryBoardingReconciliation:false,v5ReadOnlyJourney:true,onlineRecovery:!!onlineRecovery,onlineRecoveryDepartures:configuredOnlineRecoveryCapabilities(repository.capacityConfig)}});
    }
    if (mode === 'sqlite' && req.method === 'GET' && path === '/api/operator/access') {
      const response=await app({method:'GET',path,headers:req.headers});
      if(response.status!==200)return send(res,response.status,response.body);await repository.read();return send(res,200,{...response.body,mode:'sqlite',capabilities:{passengerRecoveryAuthorization:true,recoveryPassIssuance:true,recoveryCapacityHandoff:true,recoveryBoardingReconciliation:false,v5ReadOnlyJourney:true,onlineRecovery:!!onlineRecovery,onlineRecoveryDepartures:configuredOnlineRecoveryCapabilities(repository.capacityConfig)}});
    }
    if (gateDelivery && path.startsWith('/api/v2/gate-context/')) {
      const result=await gateDelivery({method:req.method,path,body,headers:req.headers});
      if(result)return send(res,result.status,result.body);
    }
    if (onlineRecovery && path.startsWith('/api/v3/online/')) {
      const result=await onlineRecovery({method:req.method,path,body,headers:req.headers});if(result)return send(res,result.status,result.body);
    }
    const operationLookup=/^\/api\/v2\/recovery\/operations\/(authorization|issuance|handoff)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(path);
    if(mode==='sqlite' && operationLookup && req.method==='GET'){
      const access=await app({method:'GET',path:'/api/operator/access',headers:req.headers});if(access.status!==200)return send(res,access.status,access.body);
      return send(res,200,await repository.getRecoveryOperation(operationLookup[1],operationLookup[2],req.headers['x-yatraseal-operation-proof']));
    }
    const result = await app({ method: req.method, path, body, headers: req.headers, requestId: req.headers['x-request-id'] });
    return send(res, result.status, result.body);
  } catch { return send(res, 500, { error: 'Server error' }); }
}).listen(port, '127.0.0.1', () => console.log(`YatraSeal prototype (${mode} backend) at http://localhost:${port}`));
