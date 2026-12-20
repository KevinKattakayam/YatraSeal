import { copySqliteSnapshot, inspectSqliteRecovery, readIssuerPublicKey } from './sqlite-snapshot.js';
const args=process.argv.slice(2),value=key=>{const i=args.indexOf(key);return i<0?null:args[i+1];};
const mode=args[0],source=value('--source'),target=value('--target'),issuerPath=value('--issuer-public-key'),compare=value('--compare');
if(!['backup','restore','inspect'].includes(mode)||!source||(mode!=='inspect'&&!target)||(mode==='inspect'&&target)||(mode!=='inspect'&&compare))throw Error('Usage: node v5/sqlite-snapshot.mjs backup|restore --source SOURCE --target NEW_FILE [--issuer-public-key PUBLIC_PEM] | inspect --source SOURCE [--compare OTHER] [--issuer-public-key PUBLIC_PEM]');
const issuerPublicKey=issuerPath?await readIssuerPublicKey(issuerPath):undefined;
const result=mode==='inspect'?await inspectSqliteRecovery(source,{issuerPublicKey,compare}):await copySqliteSnapshot(source,target,{issuerPublicKey});
console.log(JSON.stringify({mode,...result},null,2));
if(result.status==='INVALID'||result.comparison?.status==='INVALID'||result.comparison?.status==='STORE_ID_MISMATCH')process.exitCode=1;
