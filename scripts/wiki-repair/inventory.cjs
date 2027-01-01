// 在项目根目录运行 node scripts/wiki-repair/inventory.cjs "$WORK/s0" "$OLD"。
// 用旧入口生成业务记录。只在隔离副本用 SQL 注入中断点、旧草稿和旧回执。
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {build}=require('node:module').createRequire(path.resolve('package.json'))('esbuild');
const assert=require('node:assert/strict');
const hash=value=>require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
// 在另一个旧库留下悬空主归属。验证修复和用户主动共享不会复制独立证据或重复增温。
async function orphan(old,current,t) {
 const v=old.MEMORY_V2_SCHEMA_VERSION,root=await old.tempVault(t);
 const ctx=old.ownerContext({workspace:{mode:'vault',path:root}});
 const svc=old.makeService(t,root);
 await svc.updateLibrarySettings(ctx,{masterEnabled:true});
 const add=async name=>(await svc.createRecord(ctx,{topic:name,subject:name,scopeType:'workspace',summary:name+'核对日期。'})).record;
 const first=await add('登船');
 await add('南站');await add('北站');
 const id=(await svc.libraryView(ctx)).topics.find(p=>p.title==='登船').id;
 await svc.dispose();
 const db=new (require('node:sqlite').DatabaseSync)(svc.dbPath);
 try {
  db.prepare("UPDATE topics SET merged_into='Tffffffffffffffff' WHERE id=?").run(id);
  const app=current.makeService(t,root);
  await app.updateLibrarySettings(ctx,{masterEnabled:true});
  const active=()=>db.prepare('SELECT t.id FROM members m JOIN topics t ON m.topic_id=t.id AND t.merged_into IS NULL WHERE record_id=?').all(first.id);
  assert.equal(active().length,0);
  await app.backgroundDrain();
  assert.equal(active().length,1);
  const fresh=active()[0].id;
  const page=async title=>(await app.libraryView(ctx)).topics.find(p=>p.title===title);
  assert.equal((await page('登船')).id,fresh);
  const stamp=()=>db.prepare('SELECT max(seq) n FROM maintenance_changes').get().n;
  const stable=stamp();
  await app.backgroundDrain();await app.backgroundDrain();
  assert.equal(stamp(),stable);
  assert.equal(active()[0].id,fresh);
  const heat=db.prepare('SELECT * FROM topic_usage ORDER BY topic_id,task_id');
  db.prepare("INSERT INTO topic_usage VALUES(?,'one',?)").run(fresh,Date.now());
  const original=heat.all();
  const peers=await Promise.all(['南站','北站'].map(page));
  const share=async(kind,target)=>{
   const input={id:fresh,version:(await page('登船')).version,edit:{kind,target,record:first.id}};
   const {confirm}=await app.editWiki(ctx,input);
   await app.editWiki(ctx,{...input,confirm});
  };
  for(const peer of peers)await share('share',peer.id);
  await assert.rejects(share('share',peers[0].id));
  const check=async (n,version)=>{
   const cards=(await app.libraryView(ctx)).topics.flatMap(p=>p.members.filter(m=>m.id===first.id));
   assert.equal(cards.length,n);
   assert.ok(cards.every(m=>m.version===version&&m.independentSourceCount===1));
   assert.equal(db.prepare('SELECT count(*) n FROM wiki_refs WHERE record=? AND version=?').get(first.id,version).n,n-1);
   assert.equal(active().length,1);
   assert.deepEqual(heat.all(),original);
   assert.equal(db.prepare('SELECT count(*) n FROM record_sources WHERE record_id=? AND version=?').get(first.id,version).n,1);
  };
  await check(3,1);
  await app.correctRecord(ctx,{id:first.id,expectedVersion:1,summary:'登船改为核对钟点。'});
  await check(3,2);
  await share('unshare',peers[0].id);await check(2,2);
  await share('share',peers[0].id);await check(3,2);
  await app.backgroundDrain();await app.backgroundDrain();await check(3,2);
  await app.dispose();
  const reopened=current.makeService(t,root);
  assert.equal((await reopened.libraryView(ctx)).topics.flatMap(p=>p.members.filter(m=>m.id===first.id)).length,3);
  assert.deepEqual(heat.all(),original);
  await reopened.dispose();
  console.log(JSON.stringify({origin:v,orphan:[0,1,1],membership:[3,3,2,3,3],primary:1,support:1,heat:1,repeatRejected:true}));
 }finally{db.close();}
}

async function audit(){
 const cleanup=[],t={after:f=>cleanup.push(f)};
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'scribe-upgrade-inventory-'));
 try {
  const sources=process.argv.slice(2);
  assert.equal(sources.length,2);
  const apis=[];
  for(const source of [...sources,process.cwd()]){
   const outfile=path.join(dir,'api-'+apis.length+'.cjs');
   await build({stdin:{contents:"export * from './tests/fixtures';export * from './db';",resolveDir:path.resolve(source,'src/orchestration/memoryV2')},platform:'node',bundle:true,format:'cjs',outfile,external:['obsidian','electron'],define:{__SCRIBE_BUILD_ID__:'"isolated"'},loader:{'.png':'dataurl'}});
   apis.push(require(outfile));
  }
  const current=apis.pop();
  for(const old of apis){
   await orphan(old,current,t);
   const vaultRoot=await old.tempVault(t);
   const opts={vaultRoot,ownerContext:old.TEST_OWNER,deviceBinding:old.TEST_DEVICE};
   const original=old.makeService(t,vaultRoot),ctx=old.ownerContext({workspace:{mode:'vault',path:vaultRoot}});
   const v=old.MEMORY_V2_SCHEMA_VERSION;
   assert.ok([7,8].includes(v));
   await original.updateLibrarySettings(ctx,{masterEnabled:true});
   const add=async(topic,summary)=>(await original.createRecord(ctx,{topic,subject:topic,scopeType:'workspace',summary})).record;
   const entry=await add('邮轮','核对登船日期。');
   await add('航运','安排接驳。');
   const retired=await add('旧货','旧货按件核对。');
   await original.forgetRecord(ctx,{id:retired.id,expectedVersion:1});
   const erase=await add('票据','临时票据为三联。');
   await original.purgeRecord(ctx,{id:erase.id,token:(await original.preparePurge(ctx,erase.id)).token});
   await original.changeRule(ctx,{text:'核对行程时先写日期。',rank:1});
   if(v===8){
    const topics=(await original.libraryView(ctx)).topics;
    const page=topics.find(p=>p.title==='邮轮'),target=topics.find(p=>p.title==='航运').id;
    const input={id:page.id,version:page.version,edit:{kind:'share',target,record:entry.id}};
    await original.editWiki(ctx,{...input,confirm:(await original.editWiki(ctx,input)).confirm});
   }
   await original.updateLibrarySettings(ctx,{masterEnabled:false});
   await original.dispose();
   const view=current.makeService(t,vaultRoot);
   await view.libraryView(ctx);
   await view.updateLibrarySettings(ctx,{historyEnabled:false});
   assert.equal((await view.status()).schemaVersion,v);
   await view.dispose();
   const prior=new old.MemoryV2Database(opts),db=await prior.writeDb();
   const library=db.prepare('SELECT library_id FROM records LIMIT 1').get().library_id;
   const insert=db.prepare("INSERT INTO background_jobs(id,kind,actor,library_id,status,dedupe_key,payload_json,created_at,updated_at,dispatched,progress_json) VALUES(?,?,'owner',?,'running',?,'{}',1,1,?,'{\"cursor\":1}')");
   insert.run('unknown','wiki',library,'unknown',1);
   insert.run('not-sent','wiki',library,'not-sent',0);
   insert.run('independent','extract',library,'independent',0);
   db.prepare("INSERT INTO grants(id,owner_context,library_id,conversation_id,entry,target_version,source_versions_json,purposes_json,captured_by,captured_at,revoked_at) VALUES('blocked',?,?,'fiction','agent','1','{}','{}','submit',1,2)").run(old.TEST_OWNER,library);
   db.exec("INSERT INTO task_views VALUES('old','[]',1,1); INSERT INTO read_pages VALUES('old','task',1,'[]',0,1,'old'); UPDATE topics SET body='错误的旧概要',states='[]';");
   db.exec("INSERT INTO derived_items VALUES('old','wiki-build','personal','personal','valid','旧草稿',NULL,NULL,1)");
   if(v===8) {
    db.prepare('INSERT INTO wiki_documents VALUES(?,?,?,?,?,?)').run(entry.id,'fiction','sample.md','before','1','expired');
    db.exec("INSERT INTO wiki_labels(topic,pinned) SELECT id,1 FROM topics WHERE title='航运'");
   }
   const tables=['sources','source_blocks','forgotten_fingerprints','purge_tombstones','records','record_versions','record_sources','grants','members','resident.rules','resident.rule_history','settings','maintenance_changes','topic_usage','pins','scope_bindings','workspaces'];
   if(v===8)tables.push('wiki_refs','wiki_labels','wiki_documents');
   function snap(d){
    const rows={};
    for(const name of tables)rows[name]=d.prepare('SELECT * FROM '+name+' ORDER BY rowid').all();
    rows.identity=['main','resident'].map(n=>d.prepare("SELECT * FROM "+n+".meta WHERE key IN ('library_id','device_binding','pair_id','owner_context') ORDER BY key").all());
    rows.topics=d.prepare('SELECT id,title,object_key,scope_type,scope_key,aliases,cold,merged_into FROM topics ORDER BY id').all();
    rows.other=d.prepare("SELECT * FROM background_jobs WHERE id='independent'").all();
    return rows;
   }
   const before=snap(db);
   assert.ok(before.records.some(r=>r.manual_locked===1)&&before['resident.rules'].some(r=>r.locked===1));
   assert.ok(before.purge_tombstones.length&&before.grants.length&&before.forgotten_fingerprints.length);
   if(v===8)assert.equal(before.wiki_refs.length,1);
   const start=db.prepare('SELECT id,version FROM topics ORDER BY id').all();
   prior.close();
   const stages=[];
   for(let i=0;i<2;i++){
    const next=new current.MemoryV2Database(opts);
    assert.equal((await next.status()).schemaVersion,i===0?v:9);
    const d=await next.writeDb(true),after=snap(d);
    for(const k in before)assert.equal(hash(after[k]),hash(before[k]),k);
    assert.deepEqual(d.prepare('SELECT id,version-1 AS version FROM topics WHERE body IS NULL AND states IS NULL ORDER BY id').all(),start);
    for(const name of ['task_views','read_pages','wiki_revision'])assert.equal(d.prepare('SELECT count(*) n FROM '+name).get().n,0);
    assert.equal(d.prepare("SELECT content FROM derived_items WHERE id='old'").get().content,null);
    assert.equal(d.prepare("SELECT count(*) n FROM wiki_sources WHERE state='legacy'").get().n,Number(v===8));
    const tasks=d.prepare("SELECT id,status,error,dispatched,progress_json FROM background_jobs WHERE id IN ('not-sent','unknown') ORDER BY id").all().map(Object.values);
    assert.deepEqual(tasks,[['not-sent','stale','obsolete-progress',0,null],['unknown','failed','dispatch-unknown',1,null]]);
    stages.push({version:current.databaseVersion(d),tasks,rowsDigest:hash(after)});
    next.close();
   }
   console.log(JSON.stringify({from:v,afterDisabledSettings:v,fields:Object.fromEntries(Object.entries(before).map(([k,v])=>[k,v.length])),rowsDigest:hash(before),stages}));
  }
 }finally{for(const fn of cleanup.reverse())await fn();fs.rmSync(dir,{recursive:true,force:true});}
}
audit().catch(e=>{console.error(e);process.exitCode=1;});
