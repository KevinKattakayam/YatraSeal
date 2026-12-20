import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function loadOrCreateLocalIssuerKey(path) {
  if (typeof path !== 'string' || !path) throw Error('ISSUER_KEY_PATH_REQUIRED');
  try { return validateIssuerKey(await readFile(path)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  try { await writeFile(path, pem, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return validateIssuerKey(await readFile(path));
}

export function validateIssuerKey(key) {
  const privateKey = Buffer.isBuffer(key) || typeof key === 'string' ? createPrivateKey(key) : key;
  if (privateKey?.asymmetricKeyType !== 'ed25519' || privateKey.type !== 'private') throw Error('Ed25519 issuer private key required');
  return privateKey;
}
