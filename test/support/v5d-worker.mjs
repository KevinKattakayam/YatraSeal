import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { SqliteLocalRepository } from '../../v5/sqlite-repository.js';
const [mode,path,payloadFile]=process.argv.slice(2),repo=new SqliteLocalRepository(path);
try{
  const payload=JSON.parse(await readFile(payloadFile,'utf8'));
  if(['authorize','authorize-online-staged','issue','handoff','config','online-admission'].includes(mode)){
    await writeFile(`${payloadFile}.ready`, 'READY');
    const deadline = Date.now() + 10000;
    while (true) {
      const start = await readFile(`${payloadFile}.start`, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (start === 'GO') break;
      if (start !== null) throw Error('START_BARRIER_INVALID');
      if (Date.now() >= deadline) throw Error('START_BARRIER_TIMEOUT');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    process.stdout.write('READY\n');
    const result=mode==='authorize-online-staged' ? await repo.authorizeOnlinePassengerRecovery(payload.input,payload.publicKey,payload.at,{allowConfiguredDeparture:true}) : mode==='authorize' ? await repo.authorizePassengerRecovery(payload.input,payload.publicKey,payload.at) : mode==='issue' ? await repo.issueRecoveryPasses(payload.input,payload.privateKey,payload.publicKey,payload.at) : mode==='handoff' ? await repo.commitRecoveryCapacityHandoff(payload.input,payload.privateKey,payload.publicKey,payload.at) : mode==='online-admission' ? await repo.commitOnlineRecoveryAdmission(payload.input,payload.privateKey,payload.publicKey,payload.at) : await repo.updateVersionedConfiguration(payload.config,payload.revision);
    process.stdout.write(JSON.stringify({result})+'\n');
  }else if(mode==='validate'){
    const result=await repo.validateRecoveryCaseSnapshot(payload.snapshot);
    process.stdout.write(JSON.stringify({result})+'\n');
  }else if(mode==='challenge'){
    const result=await repo.createDeviceChallenge({deviceId:randomUUID(),gateId:'B',departureId:'DEMO-WINTER-001'});
    process.stdout.write(JSON.stringify({result})+'\n');
  }else if(mode==='uncommitted-exit'){
    repo.db.exec('BEGIN IMMEDIATE');
    repo.db.prepare('UPDATE yatraseal_state SET state=? WHERE id=1').run(JSON.stringify({corrupt:true}));
    process.stdout.write('UNCOMMITTED\n');process.exit(7);
  }else throw Error('UNSUPPORTED_WORKER_MODE');
}finally{repo.close();}
