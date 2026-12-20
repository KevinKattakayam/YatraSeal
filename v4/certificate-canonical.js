import { createHash } from 'node:crypto';

export const CERTIFICATE_DOMAIN = 'YATRASEAL:V4:PCPR:CERTIFICATE:1\n';
export const EVIDENCE_DOMAIN = 'YATRASEAL:V4:PCPR:EVIDENCE:1\n';
export const CERTIFICATE_LIMITS = Object.freeze({ bytes: 65536, depth: 16, nodes: 12000, assignments: 20, groups: 20, groupMembers: 20, identifierLength: 128, obligationDepth: 8, constraints: 512 });

function validate(value, depth, budget) {
  if (++budget.nodes > CERTIFICATE_LIMITS.nodes) throw code('RESOURCE_LIMIT_EXCEEDED');
  if (depth > CERTIFICATE_LIMITS.depth) throw code('RESOURCE_LIMIT_EXCEEDED');
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') { if (value.length > 8192) throw code('CERTIFICATE_MALFORMED'); return; }
  if (typeof value === 'number') { if (!Number.isFinite(value) || !Number.isSafeInteger(value)) throw code('CERTIFICATE_MALFORMED'); return; }
  if (!value || typeof value !== 'object') throw code('CERTIFICATE_MALFORMED');
  if (Array.isArray(value)) { if (value.length > CERTIFICATE_LIMITS.nodes) throw code('RESOURCE_LIMIT_EXCEEDED'); for (const x of value) validate(x, depth + 1, budget); return; }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw code('CERTIFICATE_MALFORMED');
  for (const [key, child] of Object.entries(value)) {
    if (key.length > CERTIFICATE_LIMITS.identifierLength || child === undefined) throw code('CERTIFICATE_MALFORMED');
    validate(child, depth + 1, budget);
  }
}
const code = name => Object.assign(new Error(name), { code: name });

export function canonicalCertificateValue(value) {
  validate(value, 0, { nodes: 0 });
  return encode(value);
}
function encode(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${encode(value[k])}`).join(',')}}`;
}
export function certificateDigest(certificate) {
  const { certificateDigest: _ignored, ...body } = certificate;
  const preimage = CERTIFICATE_DOMAIN + canonicalCertificateValue(body);
  if (Buffer.byteLength(preimage) > CERTIFICATE_LIMITS.bytes) throw code('RESOURCE_LIMIT_EXCEEDED');
  return createHash('sha256').update(preimage, 'utf8').digest('hex');
}
export function evidenceDigest(evidence) {
  const preimage = EVIDENCE_DOMAIN + canonicalCertificateValue(evidence);
  if (Buffer.byteLength(preimage) > CERTIFICATE_LIMITS.bytes) throw code('RESOURCE_LIMIT_EXCEEDED');
  return createHash('sha256').update(preimage, 'utf8').digest('hex');
}
export function assertCertificateSize(value) {
  const encoded = canonicalCertificateValue(value);
  if (Buffer.byteLength(encoded, 'utf8') > CERTIFICATE_LIMITS.bytes) throw code('RESOURCE_LIMIT_EXCEEDED');
  return encoded;
}

// JSON.parse discards duplicate object keys. This bounded parser rejects them
// before a certificate object crosses the schema boundary.
export function parseCertificateJson(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > CERTIFICATE_LIMITS.bytes) throw code('RESOURCE_LIMIT_EXCEEDED');
  let i = 0, nodes = 0;
  const ws = () => { while (/\s/.test(text[i] ?? '')) i++; };
  const string = () => {
    const start = i++;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i++] === '"') return JSON.parse(text.slice(start, i));
    }
    throw code('CERTIFICATE_MALFORMED');
  };
  const value = depth => {
    if (++nodes > CERTIFICATE_LIMITS.nodes || depth > CERTIFICATE_LIMITS.depth) throw code('RESOURCE_LIMIT_EXCEEDED');
    ws(); const ch = text[i];
    if (ch === '"') return string();
    if (ch === '{') {
      i++; ws(); const out = Object.create(null), keys = new Set();
      if (text[i] === '}') { i++; return out; }
      while (true) {
        ws(); if (text[i] !== '"') throw code('CERTIFICATE_MALFORMED');
        const key = string(); if (keys.has(key)) throw code('DUPLICATE_CERTIFICATE_FIELD'); keys.add(key);
        ws(); if (text[i++] !== ':') throw code('CERTIFICATE_MALFORMED');
        out[key] = value(depth + 1); ws();
        if (text[i] === '}') { i++; return out; }
        if (text[i++] !== ',') throw code('CERTIFICATE_MALFORMED');
      }
    }
    if (ch === '[') {
      i++; ws(); const out = []; if (text[i] === ']') { i++; return out; }
      while (true) { out.push(value(depth + 1)); ws(); if (text[i] === ']') { i++; return out; } if (text[i++] !== ',') throw code('CERTIFICATE_MALFORMED'); }
    }
    const tail = text.slice(i), match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(tail);
    if (!match) throw code('CERTIFICATE_MALFORMED'); i += match[0].length;
    const parsed = JSON.parse(match[0]); if (typeof parsed === 'number' && !Number.isSafeInteger(parsed)) throw code('CERTIFICATE_MALFORMED'); return parsed;
  };
  const parsed = value(0); ws(); if (i !== text.length) throw code('CERTIFICATE_MALFORMED');
  return parsed;
}
