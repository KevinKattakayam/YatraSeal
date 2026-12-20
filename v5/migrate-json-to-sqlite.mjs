import { readFile, copyFile, link, rm, chmod } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { RECOVERY_AUTHORIZATION_CONFIG } from '../config.js';
import { canonical } from '../shared.js';
import { caseDigest } from '../local-repository.js';
import { createSqliteLocalStore, SqliteLocalRepository, emptyLocalState } from './sqlite-repository.js';
import { validateVersionedDepartureConfig, versionedConfigDigest } from './versioned-config.js';

const args=process.argv.slice(2),arg=key=>{const n=args.indexOf(key);return n<0?null:args[n+1];};
const apply=args.includes('--apply'),source=arg('--source-json'),target=arg('--target-db'),configFile=arg('--config'),backup=arg('--backup-json');
if(!source||!target||!configFile||(apply&&!backup))throw Error('Usage: node v5/migrate-json-to-sqlite.mjs --source-json FILE --target-db FILE --config FILE [--apply --backup-json FILE]');
if([source,target,backup].filter(Boolean).map(x=>resolve(x)).some((x,i,a)=>a.indexOf(x)!==i))throw Error('SOURCE_TARGET_BACKUP_MUST_DIFFER');
if(existsSync(target))throw Error('SQLITE_TARGET_EXISTS');
const raw=await readFile(source),state=JSON.parse(raw.toString('utf8')),config=validateVersionedDepartureConfig(JSON.parse(await readFile(configFile,'utf8')));
for(const [key,value] of Object.entries(emptyLocalState()))state[key]??=value;
if(state.caseRevision&&state.caseRevision.digest!==caseDigest(state))throw Error('CASE_REVISION_DIGEST_MISMATCH');
const ownership=d=>({id:d.id,capacity:d.capacity,allocationVersion:d.allocationVersion,gates:d.gates,gateGroups:d.gateGroups,recoveryPool:d.recoveryPool??0});
for(const old of RECOVERY_AUTHORIZATION_CONFIG.departures){const next=config.departures.find(x=>x.id===old.id);if(!next||canonical(ownership(next))!==canonical(ownership(old)))throw Error(`EXISTING_DEPARTURE_REINTERPRETED:${old.id}`);}
const digest=x=>createHash('sha256').update(x).digest('hex'),report={mode:apply?'APPLY':'DRY_RUN',source:resolve(source),target:resolve(target),sourceSha256:digest(raw),configurationRevision:config.revision,configurationDigest:versionedConfigDigest(config),caseRevision:state.caseRevision?.sequence??0,sourceCounts:Object.fromEntries(Object.keys(emptyLocalState()).map(key=>[key,Object.keys(state[key]).length])),sourcePreserved:true};
if(apply){
  await copyFile(source,backup,constants.COPYFILE_EXCL);await chmod(backup,0o600);
  if(digest(await readFile(backup))!==report.sourceSha256)throw Error('SOURCE_BACKUP_MISMATCH');
  const temp=`${target}.migration-${randomUUID()}`;
  try{createSqliteLocalStore(temp,{versionedConfig:config,initialState:state});
    const check=new SqliteLocalRepository(temp);const loaded=await check.read();check.close();
    if(canonical(loaded)!==canonical(state))throw Error('MIGRATED_STATE_MISMATCH');
    if(digest(await readFile(source))!==report.sourceSha256)throw Error('SOURCE_CHANGED_DURING_MIGRATION');
    await link(temp,target);await rm(temp);report.backup=resolve(backup);report.targetCreated=true;
  }catch(error){await rm(temp,{force:true});throw error;}
}
console.log(JSON.stringify(report,null,2));
