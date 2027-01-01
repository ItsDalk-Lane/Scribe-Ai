// node scripts/wiki-repair/migrate.mjs /path/to/s0 /path/to/r0
import { build } from 'esbuild';
import { mkdtempSync, rmSync, statfsSync, realpathSync, renameSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const root=realpathSync(mkdtempSync(join(tmpdir(),'wiki-test-')));
try {
 const builds=[];
 for(const prefix of [...process.argv.slice(2),process.cwd()]){
  const outfile=join(root,'version'+builds.length+'.cjs');
  await build({entryPoints:[resolve(prefix,'src/orchestration/memoryV2/db.ts')],platform:'node',bundle:true,outfile,external:['obsidian','electron']});
  builds.push(outfile);
 }
 const current=require(builds.at(-1));
 for(const file of builds.slice(0,-1)){
  const old=require(file);
  for(const point of ['before-commit','after-commit','clean','write-lock','missing-main','missing-resident']){
   const vaultRoot=mkdtempSync(join(root,'vault'));
   const opts={vaultRoot,ownerContext:'fixture',deviceBinding:'fiction'};
   const prior=new old.MemoryV2Database(opts), initial=await prior.writeDb();
   initial.exec("INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,at) VALUES('personal','personal','fiction',1)");
   const v=old.databaseVersion(initial);
   assert.ok([7,8].includes(v));
   const a=new current.MemoryV2Database(opts),b=new current.MemoryV2Database(opts);
   assert.equal((await a.status()).schemaVersion,v);
   await a.writeDb();
   assert.equal((await b.status()).schemaVersion,v);
   if(point.startsWith('missing-')){
    const path=point==='missing-main'?prior.path:join(vaultRoot,'.scribe-ai/memory-v2/resident.sqlite');
    let moved=false;
    const candidate=new current.MemoryV2Database({...opts,migrationFault:s=>{
     if(s==='after-commit'){renameSync(path,path+'.moved');moved=true;}
    }});
    try{
     await assert.rejects(candidate.writeDb(true));
     assert.ok(moved);assert.ok(!existsSync(path));
     await assert.rejects(candidate.writeDb(true));
    } finally{
     candidate.close();if(moved)renameSync(path+'.moved',path);
    }
    const retry=new current.MemoryV2Database(opts);
    assert.equal((await retry.status()).schemaVersion,9);retry.close();
   }else if(point==='write-lock'){
    initial.exec('BEGIN IMMEDIATE');
    try{
     const code="const {MemoryV2Database}=require("+JSON.stringify(builds.at(-1))+");new MemoryV2Database("+JSON.stringify(opts)+").writeDb(true).then(()=>process.exit(3)).catch(e=>{console.log(e.message);process.exit(72)})";
     const locked=spawnSync(process.execPath,['-e',code],{timeout:14000,encoding:'utf8'});
     assert.equal(locked.status,72,locked.stderr);assert.match(locked.stdout,/locked|占用|不可用|失败|锁/u);
     assert.equal(old.databaseVersion(initial),v);
    }finally{initial.exec('ROLLBACK');}
    await a.writeDb(true);
   }else if(point!=='clean'){
    const code="const {MemoryV2Database}=require("+JSON.stringify(builds.at(-1))+");new MemoryV2Database({..."+JSON.stringify(opts)+",migrationFault:s=>{if(s==="+JSON.stringify(point)+")process.exit(71)}}).writeDb(true)";
    const proc=spawnSync(process.execPath,['-e',code],{encoding:'utf8'});
    assert.equal(proc.status,71,proc.stderr);
   }else await a.writeDb(true);
   const after=(await b.status()).schemaVersion;
   assert.equal(after,point==='before-commit'?v:9);
   const migrated=await b.writeDb(true);
   assert.equal((await a.status()).schemaVersion,9);
   assert.equal(migrated.prepare('PRAGMA resident.user_version').get().user_version,9);
   assert.equal(migrated.prepare('SELECT count(*) n FROM maintenance_changes WHERE done=0').get().n,1);
   assert.throws(()=>old.inTransaction(initial,()=>initial.exec("DELETE FROM maintenance_changes")));
   const integrity=['main','resident'].map(name=>migrated.prepare('PRAGMA '+name+'.integrity_check').get().integrity_check);
   assert.deepEqual(integrity,['ok','ok']);
   console.log({v,point,after,final:9,oldWriterRejected:true,integrity});
   a.close();b.close();prior.close();
  }
 }
 if(process.env.WIKI_VOLUME){
  const dir=realpathSync(process.env.WIKI_VOLUME);
  const info=statfsSync(dir);
  assert.ok(dir.startsWith('/Volumes/WikiCheck-')&&info.blocks*info.bsize<=80*1024**2);
  const vaultRoot=mkdtempSync(join(dir,'fixture-'));
  const opts={vaultRoot,ownerContext:'fixture',deviceBinding:'fiction'};
  const old=require(builds[1]),prior=new old.MemoryV2Database(opts);
  await prior.writeDb();prior.close();
  const {openSync,writeSync,closeSync,unlinkSync}=await import('node:fs');
  const fill=join(vaultRoot,'filler');
  let full=false;
  const a=new current.MemoryV2Database({...opts,migrationFault:stage=>{
   if(stage!==(process.env.WIKI_FULL_AT??'space-checked'))return;
   const fd=openSync(fill,'wx');
   try{const block=Buffer.alloc(4096,7);for(let i=0;i<20000;i++)if(writeSync(fd,block)<4096)break;}
   catch(error){full=error.code==='ENOSPC';}finally{closeSync(fd);console.log('free blocks',statfsSync(dir).bavail);}
  }});
  await assert.rejects(a.writeDb(true));assert.ok(full);
  const b=new current.MemoryV2Database(opts);
  await assert.rejects(b.writeDb(true),/空间不足/);
  unlinkSync(fill);a.close();b.close();
  const c=new current.MemoryV2Database(opts);
  assert.equal((await c.status()).schemaVersion,8);
  await c.writeDb(true);assert.equal((await c.status()).schemaVersion,9);c.close();
  console.log({stage:process.env.WIKI_FULL_AT??'space-checked',full,spaceCheck:true,kept:8,recovered:9});
 }
} finally {rmSync(root,{recursive:true,force:true});}
