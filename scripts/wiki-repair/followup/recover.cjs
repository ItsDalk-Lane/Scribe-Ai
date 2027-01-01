// 四类操作的真实进程退出。只使用本脚本生成的全新临时库，子进程不接收任意库路径。
const {build}=require('esbuild');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {DatabaseSync}=require('node:sqlite');
const {spawnSync}=require('node:child_process');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const [,,role,root,kind,step]=process.argv;
const metered=process.env.SCRIBE_WIKI_METER==='1';
// 仅在隔离测试中将同一批虚构内容实际送入获准的本机模型，单独计量。生成正文仍以确定性回复注入故障。
const model='scribe-wiki-eval',vector='scribe-wiki-embed',baseUrl='http://127.0.0.1:1234/v1';
async function measure(stage,body){
 const file=join(root,'..','meter');
 assert.ok(stage==='index'?body.model===vector:body.model===model);
 const wire=JSON.stringify(body);
 assert.ok(Buffer.byteLength(wire)<16000&&!/\/Users\/|\/private\/var\/|\/var\/folders\//u.test(wire));
 const used=fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n'):[];
 if(used.length>=64||used.includes('failure'))throw Error('meter cap');
 fs.appendFileSync(file,'start\n');
 const start=Date.now();
 try{
  const r=await fetch(baseUrl+(stage==='index'?'/embeddings':'/chat/completions'),{method:'POST',body:wire,headers:{'Content-Type':'application/json'},redirect:'error',signal:AbortSignal.timeout(90000)});
  assert.equal(r.status,200);
  const data=await r.json();
  assert.equal(data.model,body.model);
  assert.ok(data.usage);
  const measured={model:body.model,ms:Date.now()-start,usage:data.usage,stop:data.choices?.[0]?.finish_reason};
  console.error(JSON.stringify({kind,step,role,stage,bytes:Buffer.byteLength(wire),...measured}));
  return {measured,embeddings:data.data};
 }catch(e){fs.appendFileSync(file,'failure\n');throw e;}
}
const dir=fs.realpathSync(tmpdir());
const names=['extract','review','supplement','index'];
const steps=['claim','reserved','dispatch','received','checkpoint','commit','timeout','cancel','contest'];
const cache=()=>join(root,'sends');
const read=()=>fs.existsSync(cache())?fs.readFileSync(cache(),'utf8').trim().split('\n').map(s=>JSON.parse(s)):[];
function child(role,root,kind,step,code){
 const out=spawnSync(process.execPath,[__filename,role,root,kind,step],{encoding:'utf8',timeout:metered?300000:25000});
 if(out.stdout)process.stdout.write(out.stdout);
 if(metered&&out.stderr)process.stderr.write(out.stderr);
 if(out.status!==code)throw Error([role,kind,step,out.status,out.stderr.slice(0,1400)].join(' '));
}
async function run(){
 if(!role){
  const folder=fs.mkdtempSync(join(dir,'scribe-w25-'));
  try{
   await build({stdin:{resolveDir:resolve('src/orchestration/memoryV2'),contents:['tests/fixtures','tests/s5Fix2Harness','tests/s5Fix3CoreHelpers','backgroundContract','quickVectors'].map(m=>"export * from './"+m+"';").join('\n')},
    outfile:join(folder,'api.cjs'),bundle:true,platform:'node',external:['obsidian','electron']});
   for(const k of names)for(const s of steps){
    if(process.env.ONLY&&!new RegExp(process.env.ONLY,'u').test(k+'/'+s))continue;
    if(k==='index'&&['reserved','received','timeout'].includes(s)||k==='extract'&&s==='commit')continue;
    const vault=fs.mkdtempSync(join(folder,'lab-'));
    try{child('start',vault,k,s,71);child('restart',vault,k,s,0);}
    catch(e){console.error(String(e));process.exitCode=1;}
   }
  }finally{fs.rmSync(folder,{recursive:true,force:true});}
  return;
 }
 assert.ok(root.startsWith(dir+'/')&&/^scribe-w25-\w+\/lab-\w+$/u.test(root.slice(dir.length+1))&&fs.realpathSync(root)===root);
 assert.ok(names.includes(kind)&&steps.includes(step)&&['start','restart','other'].includes(role));
 const a=require(join(root,'..','api.cjs'));
 const ctx=a.ownerContext({workspace:{mode:'vault',path:root}});
 const receiver=metered?{model,baseUrl,protocol:'openai-completions',providerId:'local-wiki',fingerprint:'local-wiki'}:a.R;
 const address=metered?baseUrl+'/chat/completions':a.ADDRESS;
 const record=(stage,bytes,usage)=>fs.appendFileSync(cache(),JSON.stringify({role,stage,bytes,usage})+'\n');
 const kindOfJob=kind==='supplement'||kind==='review'?'wiki':kind;
 const job="SELECT id,status,error,dispatch_outcome,progress_json,result_json FROM background_jobs WHERE kind='"+kindOfJob+"' ORDER BY rowid DESC LIMIT 1";
 const stage1=kind==='supplement'?2:0;
 let armed=false,jobId,clock=Date.UTC(2026,5,13);
 const current=()=>armed&&role==='start';
 function crash(){process.exit(71);}
 async function stop(stage){
  if(!current()||stage!==kind)return;
  if(step==='dispatch')crash();
  if(step==='timeout')throw new Error('Timeout waiting for result');
  if(step==='cancel')assert.ok(await svc.backgroundCancel(jobId,ctx));
  if(step==='contest'){
   const prior=read();
   child('other',root,kind,step,0);
   assert.deepEqual(read(),prior);
  }
 }
 const sender=async req=>{
  await req.beforeSend(address);await req.onTransmission(address);
  const p=a.payloadOf(req);
  const stage=req.system===a.EXTRACT_SYSTEM_PROMPT?'extract':p.verify?'review':
   req.system===a.WIKI_SYSTEM_PROMPT&&p.items.length===3?'supplement':req.system===a.WIKI_SYSTEM_PROMPT?'write':'dream';
  if(current()&&step==='reserved'&&stage===kind)crash();
  const body={model,temperature:0,reasoning_effort:'none',stream:false,max_tokens:1024,messages:[{role:'system',content:req.system},...req.messages]};
  const bytes=Buffer.byteLength(JSON.stringify(metered?body:{system:req.system,messages:req.messages}));
  await req.authorizeWire(address,bytes);
  await req.onDispatch(address,0);
  const response=metered?await measure(stage,body):undefined;
  record(stage,bytes,response?.measured);
  await stop(stage);
  if(req.system!==a.WIKI_SYSTEM_PROMPT)return a.result(req);
  if(stage==='review')return a.json({verdict:'supported',evidence:p.verify.ids.map((id,part)=>({id,part,offset:0,when:'',role:part?'exception':'statement',text:p.items.find(i=>i.id===id).text}))});
  const summary=kind==='review'?[{text:'对外版先列风险，内部版不适用这项要求。',ids:['对外版先列风险。','内部版没有此规则。'].map(text=>p.items.find(i=>i.text===text).id)}]:
   p.items.map(i=>({text:i.text,ids:[i.id]}));
  return a.json({summary,timeline:[],links:[],gaps:kind==='supplement'?['日期是否已经确认？']:[]});
 };
 const embedder=metered?a.fictionalEmbedder(vector,512):a.fictionalEmbedder();
 const embed=embedder.embed.bind(embedder);
 embedder.embed=async(texts,query,signal)=>{
  const out=metered?await measure('index',{model:vector,input:texts}):undefined;
  record('index',Buffer.byteLength(JSON.stringify(texts)),out?.measured);
  await stop('index');
  if(out){assert.equal(out.embeddings.length,texts.length);return out.embeddings.map(r=>{assert.equal(r.embedding.length,512);return Float32Array.from(r.embedding);});}
  return embed(texts,query,signal);
 };
 const store=a.conversationStore(root);
 const svc=a.makeService({after(){}},root,{now:()=>clock,conversations:store,authorizeSource:()=>({allowed:true}),
  quick:kind==='index'?{embedder}:undefined,background:{idleDelayMs:999999,resolveReceiver:()=>receiver,send:sender}});
 const add=(summary,topic='周报')=>svc.createRecord(ctx,{summary,topic,subject:topic,scopeType:'workspace'});
 const cycle=async()=>{clock+=601000;await svc.backgroundDrain();};
 const state=()=>{const db=new DatabaseSync(svc.dbPath,{readOnly:true});try{return db.prepare(job).get();}finally{db.close();}};
 if(role==='start'){
  await svc.updateLibrarySettings(ctx,{masterEnabled:true});
  if(kind==='extract'){
   await a.seedConversation(root,{id:'conversation',taskId:'original',instruction:a.BELIEF.quote});
   const {token}=await svc.previewHistoryExtraction(ctx,{conversationIds:['conversation'],recipient:receiver});
   const grant=await svc.authorizeHistoryExtraction(ctx,{token,confirm:true,recipient:receiver});
   assert.equal(await svc.backgroundEnqueueHistory(ctx,grant),1);
  }else if(kind==='supplement'){
   await add('周报使用中文。');await add('周报发送给团队。');await cycle();
   await add('周报日期定在周五。','交付日历');await cycle();
   assert.equal(read().length,2);
  }else if(kind==='review'){
   await add('对外版先列风险。');await add('内部版没有此规则。');
  }else{
   await add('周报检查编号。');
   await svc.backgroundRebuildIndex(ctx);
  }
  const proto=DatabaseSync.prototype,exec=proto.exec;
  const vectorFile=a.memoryV2VectorCachePath(root);
  const rename=fs.renameSync;
  fs.renameSync=function(from,to){
   const result=rename(from,to);
   if(current()&&kind==='index'&&step==='checkpoint'&&to===vectorFile)crash();
   return result;
  };
  proto.exec=function(sql,...args){
   const value=exec.call(this,sql,...args);
   if(sql!=='COMMIT'||!current())return value;
   let row;
   try{row=this.prepare(job).get();}catch{return value;}
   if(!row)return value;
   jobId=row.id;
   if(row.status==='running'){
    const outcome=row.dispatch_outcome;
    if(!outcome&&step==='claim')crash();
    if(outcome==='received'&&step==='received'&&read().at(-1)?.stage===kind)crash();
    if(outcome==='checkpoint'&&step==='checkpoint'&&read().at(-1)?.stage===kind)crash();
    if(outcome==='committed'&&step==='commit')crash();
   }
   if(row.status==='success'&&step==='commit'&&kind==='index')crash();
   return value;
  };
  armed=true;
  await cycle();
  if(['cancel','contest','timeout'].includes(step))crash();
  throw Error('not reached '+JSON.stringify({kind,step,row:state(),sends:read()}));
 }
 clock+=14*601000;
 if(role==='other'){
  const before=read();
  const seat=state();
  assert.equal(seat.status,'running');
  await svc.backgroundRecover();await svc.backgroundDrain();
  assert.deepEqual(read(),before);assert.equal(state().status,'running');
  await svc.dispose();return;
 }
 const prior=state();
 await svc.backgroundRecover();await svc.backgroundDrain();
 const db=new DatabaseSync(svc.dbPath,{readOnly:true});
 const currentJob=()=>db.prepare("SELECT status,error,dispatch_outcome,result_json FROM background_jobs WHERE id=?").get(prior.id);
 const after=currentJob();
 const entries=db.prepare("SELECT stage,dispatched,outcome FROM background_requests WHERE job_id=? ORDER BY rowid").all(prior.id);
 const retry=['dispatch','received','timeout'].includes(step)&&kind!=='index'?await svc.backgroundRetry(prior.id,ctx):false;
 const before=read().slice(stage1);
 const pages=(await svc.libraryView(ctx)).topics;
 const page=pages.find(v=>v.title==='周报');
 const recordCount=(await svc.listRecords(ctx)).length;
 const remaining=db.prepare("SELECT count(*) n FROM derived_items WHERE kind='wiki-build' AND content IS NOT NULL").get().n;
 const vectors=a.memoryV2VectorCachePath(root);
 const size=fs.existsSync(vectors)?JSON.parse(fs.readFileSync(vectors,'utf8')).rows.length:0;
 const proofs=db.prepare("SELECT COUNT(*) n FROM wiki_proofs WHERE method='review'").get().n;
 const row={kind,step,before:prior.dispatch_outcome,after,retry,entries,attempts:before,recordCount,remaining,size,proofs,gaps:page?.gaps,claims:page?.summary.length};
 if(metered)row.measuredAll=read();
 console.log(JSON.stringify(row));
 assert.equal(remaining,0);
 if(kind!=='index'){
  const tags={review:'wiki-review',supplement:'wiki-supplement',write:'wiki',extract:'extract'};
  assert.deepEqual(entries.filter(e=>e.dispatched).map(e=>e.stage),before.map(e=>tags[e.stage]));
  if(step==='timeout')assert.equal(after.error,'unknown-dispatch');
 }else{
  const local=JSON.parse(after.result_json);
  assert.equal(local.localRuns,before.length);assert.equal(local.localInputs,before.length);
 }
 assert.ok(entries.every(e=>e.outcome!=='reserved'));
 assert.equal(retry,false);
 if(['dispatch','received','timeout'].includes(step)&&kind!=='index'){
  assert.equal(after.dispatch_outcome,'unknown');assert.equal(after.status,'failed');
  assert.equal(before.filter(b=>b.stage===kind).length,1);
 }else if(step==='cancel'){
  assert.equal(after.status,'cancelled');
 }else{
  assert.equal(after.status,'success');
  if(kind==='extract')assert.equal(recordCount,1);
  if(kind==='review'){assert.equal(proofs,2);assert.equal(page.summary.length,1);assert.equal(before.filter(b=>b.stage==='write').length,1);}
  if(kind==='supplement'){assert.equal(page.gaps.length,0);assert.equal(page.members.length,3);}
  if(kind==='index')assert.equal(size,1);
  assert.equal(before.filter(b=>b.stage===kind).length,kind==='index'&&step==='dispatch'?2:1);
 }
 db.close();await svc.dispose();
}
run().catch(e=>{console.error(e);process.exitCode=1;});
