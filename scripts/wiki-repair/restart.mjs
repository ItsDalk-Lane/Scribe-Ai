// 真实独立进程模拟崩溃，全部数据为本脚本新建。控制点只作用于本进程。
import {build} from 'esbuild';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,realpathSync,rmSync,readFileSync,appendFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
const [,,mode,folder]=process.argv;
if(!mode){
 const parent=realpathSync(mkdtempSync(join(tmpdir(),'wiki-crash-')));
 try{
  const outfile=join(parent,'core.cjs');
  await build({stdin:{resolveDir:resolve('src/orchestration/memoryV2'),contents:"export * from './tests/fixtures';export * from './tests/s5Fix2Harness';export * from './tests/s5Fix3CoreHelpers';export * from './backgroundContract';"},outfile,platform:'node',format:'cjs',bundle:true,external:['obsidian','electron']});
  for(const key of ['claim','reserve','dispatch','second','receive','packet1','packet2','packet3','commit','missing','duplicate','reordered','draft','lost','progress','changed','cancel']){
   const root=realpathSync(mkdtempSync(join(parent,'vault-')));
   const run=action=>{
    const p=spawnSync(process.execPath,[fileURLToPath(import.meta.url),action,root],{timeout:60000,encoding:'utf8'});
    if(p.status!==(action==='resume'?0:71))throw Error(p.stderr||p.stdout||'unexpected exit '+p.status);
    if(p.stdout)console.log(p.stdout.trim());
   };
   run(key);run('resume');
  }
 }finally{rmSync(parent,{recursive:true,force:true});}
}else{
 const root=realpathSync(folder);
 assert.ok(/\/wiki-crash-[a-zA-Z0-9]+\/vault-[a-zA-Z0-9]+$/u.test(root));
 const api=createRequire(import.meta.url)(join(root,'..','core.cjs'));
 const track=join(root,'sends'),action=join(root,'test');
 if(mode!=='resume')appendFileSync(action,mode);
 const test=readFileSync(action,'utf8');
 const ctx=api.ownerContext({workspace:{mode:'vault',path:root}});
 const t={after(){}};
 let clock=Date.UTC(2026,5,10);
 const job="SELECT id,status,error,dispatch_outcome,progress_json FROM background_jobs WHERE kind='wiki' ORDER BY rowid LIMIT 1";
 const opts={now:()=>clock,background:{idleDelayMs:999999,resolveReceiver:()=>api.R,send:async req=>{
  await req.beforeSend?.(api.ADDRESS);
  if(mode==='reserve'&&req.system===api.WIKI_SYSTEM_PROMPT)process.exit(71);
  await req.onDispatch?.(api.ADDRESS,0);
  if(req.system!==api.WIKI_SYSTEM_PROMPT)return api.result(req);
  const {items}=api.payloadOf(req);
  appendFileSync(track,items.length+'\n');
  if(mode==='dispatch'||mode==='second'&&readFileSync(track,'utf8').trim().split('\n').length===2)process.exit(71);
  return api.json({summary:items.slice(0,1).map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps:[]});
 }}};
 const svc=api.makeService(t,root,opts);
 if(mode!=='resume'){
  await svc.updateLibrarySettings(ctx,{masterEnabled:true});
  for(let i=0;i<41;i++)await svc.createRecord(ctx,{scopeType:'workspace',topic:'巡检',subject:'巡检',summary:'巡检第 '+i+' 个站点。'});
  clock+=601000;
  const proto=DatabaseSync.prototype,exec=proto.exec;
  proto.exec=function(sql,...args){
   const value=exec.call(this,sql,...args);
   if(sql==='COMMIT'){
    let j;
    try{j=this.prepare(job).get();}catch{return value;}
    if(j?.status==='running'){
     const part=JSON.parse(j.progress_json||'{}').next;
     if(mode==='receive'&&j.dispatch_outcome==='received'||mode==='claim'&&!j.dispatch_outcome||mode==='commit'&&j.dispatch_outcome==='committed'||
      j.dispatch_outcome==='checkpoint'&&part===Number(mode.match(/^packet(\d)$/u)?.[1]??(mode==='reordered'?2:1))&&!['claim','commit','dispatch','receive','second','reserve'].includes(mode))process.exit(71);
    }
   }
   return value;
  };
  await svc.backgroundDrain();throw Error('crash not reached '+mode);
 }
 clock+=900000;
 const db=new DatabaseSync(svc.dbPath);
 const prior=db.prepare(job).get();
 if(test==='missing')db.exec('DELETE FROM wiki_attempt WHERE position=-1');
 if(test==='duplicate')db.exec('INSERT INTO wiki_attempt SELECT topic,job,packet+8,position,identity,outcome,reason FROM wiki_attempt WHERE position=-1');
 if(test==='reordered')db.exec('UPDATE wiki_attempt SET packet=packet+5 WHERE position=-1; UPDATE wiki_attempt SET packet=6-packet WHERE position=-1');
 if(test==='draft')db.exec("UPDATE derived_items SET content=json_set(content,'$.summary[0].text','未核实的虚构文本。') WHERE kind='wiki-build'");
 if(test==='progress')db.exec("UPDATE background_jobs SET progress_json='{' WHERE kind='wiki'");
 if(test==='lost')db.exec("UPDATE derived_items SET content=NULL WHERE kind='wiki-build'");
 if(test==='changed'){
  const first=db.prepare('SELECT id FROM records ORDER BY id LIMIT 1').get();
  await svc.correctRecord(ctx,{id:first.id,expectedVersion:1,summary:'巡检先核对许可。'});
 }
 if(test==='cancel')await svc.backgroundCancel(prior.id,ctx);
 await svc.backgroundRecover();
 await svc.backgroundDrain();
 const after=db.prepare(job).get();
 const result=await svc.libraryView(ctx),summary=result.topics[0]?.summary??[];
 const count=sql=>db.prepare('SELECT COUNT(*) n FROM '+sql).get().n;
 const sizes=existsSync(track)?readFileSync(track,'utf8').trim().split('\n').map(Number):[];
 const corrupted=summary.includes('未核实的虚构文本。');
 const row={test,prior:prior.dispatch_outcome,status:after.status,error:after.error,after:after.dispatch_outcome,sizes,claims:summary.length,corrupted,requests:count("background_requests WHERE job_id='"+prior.id+"'"),drafts:count("derived_items WHERE kind='wiki-build' AND content IS NOT NULL")};
 row.dispatched=db.prepare("SELECT outcome,dispatched FROM background_requests WHERE job_id=? ORDER BY rowid").all(prior.id);
 row.retry=false;
 const blocked=['dispatch','second','receive'].includes(test);
 if(blocked)row.retry=await svc.backgroundRetry(prior.id,ctx);
 console.log(JSON.stringify(row));
 assert.equal(row.drafts,0);
 assert.equal(row.corrupted,false);
 assert.equal(row.dispatched.filter(r=>r.dispatched).length,test==='changed'?1:sizes.length);
 assert.ok(!row.dispatched.some(r=>r.outcome==='reserved'));
 if(blocked){
  assert.equal(row.retry,false);assert.equal(row.error,'unknown-dispatch');
  assert.equal(row.claims,0);assert.equal(sizes.length,test==='second'?2:1);
 }else if(['missing','duplicate','reordered','draft','lost'].includes(test)){
  assert.equal(row.status,'failed');assert.equal(row.claims,0);
  assert.equal(sizes.length,test==='reordered'?2:1);
  assert.equal(row.error,['draft','lost'].includes(test)?'wiki-draft-invalid':'wiki-packet-missing');
  assert.equal(await svc.backgroundRetry(prior.id,ctx),true);
  await svc.backgroundDrain();
  assert.equal(db.prepare(job).get().status,'success');
  assert.ok(count("wiki_attempt WHERE job LIKE '%/attempt-0'")>0);
  assert.equal((await svc.libraryView(ctx)).topics[0].summary.length,3);
  console.log(JSON.stringify({test,manualRetry:'success',archived:true}));
 }else if(test==='changed'){
  assert.equal(row.status,'stale');assert.equal(row.claims,3);
  assert.deepEqual(sizes,[20,20,20,1]);
 }else if(test==='cancel'||test==='progress'){
  assert.equal(row.status,test==='cancel'?'cancelled':'stale');
  assert.equal(row.claims,0);assert.deepEqual(sizes,[20]);
 }else{
  assert.equal(row.status,'success');assert.deepEqual(sizes,[20,20,1]);
  assert.equal(row.claims,3);
  assert.ok(row.dispatched.every(r=>!r.dispatched||r.outcome==='committed'));
 }
 db.close();await svc.dispose();
}
