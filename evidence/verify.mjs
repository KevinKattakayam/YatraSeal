import { readFile } from 'node:fs/promises';
import { verifyEvidence } from '../evidence.js';
const [file, trustedDigest] = process.argv.slice(2);
if (!file || !trustedDigest) { console.error('Usage: npm run verify:evidence -- <bundle.json> <trusted-sha256>'); process.exitCode = 2; }
else {
  try { const bundle = JSON.parse(await readFile(file, 'utf8')); const valid = verifyEvidence(bundle, trustedDigest); console.log(valid ? 'PASS: canonical content matches trusted SHA-256 digest' : 'FAIL: evidence content or digest mismatch'); if (!valid) process.exitCode = 1; }
  catch (error) { console.error(`FAIL: ${error.message}`); process.exitCode = 1; }
}
