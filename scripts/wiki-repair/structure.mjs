// 逐次从同一版新建的独立空库副本出发。任何一次破坏都局限在新建临时目录。
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {realpathSync,mkdtempSync,copyFileSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const require=createRequire(import.meta.url);
const root=realpathSync(mkdtempSync(join(tmpdir(),'wiki-catalog-')));
const hash=x=>createHash('sha256').update(x).digest('hex');
const quote=x=>'"'+x.replaceAll('"','""')+'"';
try{
 const builds=[];
 assert.equal(process.argv.length,4);
 for(const base of [...process.argv.slice(2),process.cwd()]){
  const outfile=join(root,'version'+builds.length+'.cjs');
  await build({entryPoints:[resolve(base,'src/orchestration/memoryV2/db.ts')],outfile,platform:'node',bundle:true,external:['obsidian','electron']});
  builds.push(require(outfile));
 }
 const current=builds[2];
 for(const [i,old] of builds.entries()){
  const vaultRoot=mkdtempSync(join(root,'vault-')),opts={vaultRoot,ownerContext:'sample',deviceBinding:'test'};
  const seed=new old.MemoryV2Database(opts);
  const handle=await seed.writeDb(),v=old.databaseVersion(handle);
  assert.equal(v,i+7);
  const files={main:seed.path,resident:join(vaultRoot,'.scribe-ai/memory-v2/resident.sqlite')};
  const commands=[];
  for(const side of Object.keys(files)){
   const objects=handle.prepare("SELECT type,name FROM "+side+".sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type,name").all();
   for(const {type,name} of objects){
    if(type==='table')for(const {name:column} of handle.prepare('PRAGMA '+side+'.table_info('+quote(name)+')').all()){
     commands.push({side,type:'column',name:name+'.'+column,sql:'ALTER TABLE '+quote(name)+' RENAME COLUMN '+quote(column)+' TO "missing_column"'});
    }
    commands.push({side,type,name,sql:'DROP '+type.toUpperCase()+' '+quote(name)});
   }
   commands.push({side,type:'future',name:'version',sql:'PRAGMA user_version=104'});
  }
  seed.close();
  for(const file of Object.values(files))copyFileSync(file,file+'.bak');
  const restore=()=>{for(const file of Object.values(files))copyFileSync(file+'.bak',file);};
  async function blocked(){
   const after=new current.MemoryV2Database(opts);
   try{
    const status=await after.status();
    assert.equal(status.available,false);
    await assert.rejects(after.writeDb(true));
    return status.reason;
   }finally{after.close();}
  }
  for(const {side,type,name,sql} of commands){
   restore();
   const running=new current.MemoryV2Database(opts);
   assert.equal((await running.status()).available,true);
   const db=new DatabaseSync(files[side]);
   try{db.exec('PRAGMA foreign_keys=OFF');db.exec(sql);}
   catch(error){console.error({v,side,type,name,sql});throw error;}
   finally{db.close();}
   const before=hash(readFileSync(files[side]));
   assert.equal((await running.status()).available,false);
   await assert.rejects(running.writeDb(true));running.close();
   const reason=await blocked();
   assert.equal(before,hash(readFileSync(files[side])));
   console.log(JSON.stringify({v,side,type,name,reason,openBlocked:true,reopenBlocked:true,unchanged:true}));
  }
  const other=new old.MemoryV2Database({...opts,vaultRoot:mkdtempSync(join(root,'mix-'))});
  await other.writeDb();other.close();
  for(const side of Object.keys(files)){
   for(const type of ['mixed','missing','invalid-header']){
    restore();
    if(type==='missing')rmSync(files[side]);
    if(type==='mixed')copyFileSync(side==='main'?other.path:join(other.path,'..','resident.sqlite'),files[side]);
    if(type==='invalid-header')writeFileSync(files[side],'invalid');
    const reason=await blocked();
    console.log(JSON.stringify({v,side,type,reason,reopenBlocked:true}));
   }
  }
  restore();
  const fresh=new current.MemoryV2Database(opts);
  assert.equal((await fresh.status()).schemaVersion,v);
  await fresh.writeDb(true);assert.equal((await fresh.status()).schemaVersion,9);
  fresh.close();
  console.log(JSON.stringify({v,final:9,checked:commands.length+6}));
 }
} finally{rmSync(root,{recursive:true,force:true});}
