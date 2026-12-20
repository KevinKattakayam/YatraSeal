const base = (window.YATRASEAL_API_BASE || '').replace(/\/$/, '');
const aws = window.YATRASEAL_BACKEND_MODE === 'aws';
let operatorToken = null, gateToken = null;
const operatorPath = path => path === '/api/operator/access' || path === '/api/issue' || path.startsWith('/api/devices') || path.startsWith('/api/recovery-cases') || path.startsWith('/api/replacement/') || path.startsWith('/api/conflicts') || path === '/api/workflows/recover' || path.startsWith('/api/assurance') || path === '/api/v2/recovery/assurance' || path.startsWith('/api/evidence') || path.startsWith('/api/v4/evidence-search') || path === '/api/v4/case-snapshot/validate' || path.startsWith('/api/v5/journey') || path === '/api/v5/options' || path === '/api/v5/config' || path.startsWith('/api/transfers') || path.startsWith('/api/passenger-recovery/') && !path.startsWith('/api/passenger-recovery/handoffs/device/') && path !== '/api/passenger-recovery/passes/verify';
const gatePath = path => path === '/api/sync' || path === '/api/sync/signed' || path === '/api/checkpoint' || path.startsWith('/api/gate-transfers/') || path.startsWith('/api/passenger-recovery/handoffs/device/') || path.startsWith('/api/v2/gate-context/');
export function setOperatorCredential(value) { if (typeof value !== 'string' || value.length < 24) throw Error('Operator credential must contain at least 24 characters'); operatorToken = value; }
export function clearOperatorCredential() { operatorToken = null; }
export function operatorCredentialActive() { return typeof operatorToken === 'string'; }
export function clearGateCredential() { gateToken = null; }
export async function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (operatorPath(path) || path.startsWith('/api/v2/recovery/operations/') || ['/api/v3/online/authorizations','/api/v3/online/handoffs'].includes(path)) { if (!headers['x-demo-operator-token']) operatorToken ||= prompt('Enter operator access credential (kept in memory for this page only)'); if (!headers['x-demo-operator-token'] && !operatorToken) throw Error('Operator credential required'); if (!headers['x-demo-operator-token']) headers['x-demo-operator-token'] = operatorToken; }
  if (gatePath(path) || ['/api/v3/online/challenge','/api/v3/online/admissions','/api/v3/online/gate-scope'].includes(path)) { gateToken ||= prompt('Enter gate access credential (kept in memory for this page only)'); if (!headers['x-demo-gate-token'] && !gateToken) throw Error('Gate credential required'); if (!headers['x-demo-gate-token']) headers['x-demo-gate-token'] = gateToken; }
  return fetch(`${base}${path}`, { ...options, headers });
}
export async function backendStatus() {
  if (!navigator.onLine) return 'OFFLINE';
  try { const r = await apiFetch('/api/health'); if (!r.ok) return 'SYNC FAILED'; const x = await r.json(); return aws && x.mode === 'aws' && x.repository === 'REACHABLE' ? 'AWS BACKEND REACHABLE' : x.mode === 'local' ? 'LOCAL BACKEND' : 'SYNC FAILED'; }
  catch { return aws ? 'AWS BACKEND CONFIGURED — UNREACHABLE' : 'LOCAL BACKEND UNREACHABLE'; }
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', () => { clearOperatorCredential(); clearGateCredential(); });
