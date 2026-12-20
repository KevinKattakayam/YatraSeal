import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createSqliteLocalStore } from '../v5/sqlite-repository.js';

const dir=await mkdtemp(join(tmpdir(),'yatraseal-rc-startup-'));
let child;
try {
  const db=join(dir,'synthetic.db');createSqliteLocalStore(db,{versionedConfig:JSON.parse(await readFile('config/v5d-two-recovery.json','utf8'))});
  const port=await new Promise((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const port=server.address().port;server.close(()=>resolve(port));});});
  child=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:String(port),YATRASEAL_REPOSITORY:'sqlite',YATRASEAL_SQLITE_FILE:db,YATRASEAL_PRIVATE_KEY_FILE:join(dir,'issuer.pem'),YATRASEAL_OPERATOR_TOKEN:randomBytes(32).toString('hex'),YATRASEAL_GATE_TOKEN:randomBytes(32).toString('hex')},stdio:'ignore'});
  let status,exited=false;child.once('exit',()=>{exited=true;});
  for(let i=0;i<100&&!exited;i++){try{const r=await fetch(`http://127.0.0.1:${port}/api/health`);if(r.ok){status=await r.json();break;}}catch{}await new Promise(resolve=>setTimeout(resolve,50));}
  if(!status||status.mode!=='local'||status.repository!=='REACHABLE'||status.configValid!==true)throw Error('SYNTHETIC_SQLITE_STARTUP_FAILED');
  console.log(JSON.stringify({result:'PASS',mode:status.mode,repository:status.repository,synthetic:true}));
} finally {if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>child.once('close',resolve));}await rm(dir,{recursive:true,force:true});}
