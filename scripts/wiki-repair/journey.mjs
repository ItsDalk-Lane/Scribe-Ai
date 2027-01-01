// 同一虚构库跨轮演练。不对已有笔记库或真实模型执行。快照只写入指定实验目录的新子目录。
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdtempSync,realpathSync,copyFileSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
const study=realpathSync(mkdtempSync(join(process.env.WORK,'journey-'))),outfile=join(study,'core.cjs');
const source=['tests/fixtures','tests/s5Fix2Harness','tests/s5Fix3CoreHelpers','backgroundContract','toolReceipts'].map(f=>"export * from './"+f+"';").join('\n');
await build({stdin:{resolveDir:resolve('src/orchestration/memoryV2'),contents:source},outfile,platform:'node',bundle:true,external:['obsidian','electron']});
const api=createRequire(import.meta.url)(outfile);
const closing=[],t={after:f=>closing.push(f)};
const vault=await api.tempVault(t),raw=api.conversationStore(vault);
const workspace={mode:'vault',path:vault},ctx=api.ownerContext({workspace});
const start=Date.UTC(2026,5,10),calls=[],day=86400000;
let now=start,phase='bad',paused=false,recipient=api.R;
const weekly='客户周报先列风险，再列进展。',wrong='客户周报先列进展，再列风险。',corrected='客户周报一律先列进展。';
const internal='内部周报先列进展。',delay='交付计划已延期。',answer='交付计划延期原因为桥面封闭。',question='原因是否已经确认？';
const empty={summary:[],timeline:[],links:[],gaps:[]};
const script=async r=>{
 await r.beforeSend(api.ADDRESS);await r.onDispatch(api.ADDRESS,0);
 const packet=api.payloadOf(r);
 assert.ok(!JSON.stringify(packet).includes('无权项目'));
 if(r.system!==api.WIKI_SYSTEM_PROMPT){
  if(r.system===api.EXTRACT_SYSTEM_PROMPT)calls.push({phase,history:true,eligible:JSON.stringify(packet).includes('原因待核对')});
  return api.result(r,'add');
 }
 const {topic,items,purpose}=packet;
 calls.push({phase,topic,items:items.length,purpose});
 if(phase==='blank')return api.json(empty);
 if(phase==='bad'&&topic==='周报')return api.json({...empty,summary:[{text:wrong,ids:[items.find(c=>c.text===weekly).id]}]});
 if(phase==='late'&&topic==='周报'){
  phase='corrected';
  await peer.correctRecord(ctx,{id:report.id,expectedVersion:1,summary:corrected});
 }
 const relevant=items.filter(c=>!c.text.includes('复核步骤')).slice(0,4);
 return api.json({...empty,summary:relevant.map(c=>({text:c.text,ids:[c.id]})),
  gaps:topic==='交付计划'?[question,'供应商违约导致延期，赔偿金额待查']:[]});
};
const opts={now:()=>now,conversations:raw,authorizeSource:ref=>({allowed:ref.taskId!=='excluded'}),documentChat:()=>api.CHAT,
 wikiDocument:s=>paused?undefined:{identity:createHash('sha256').update('file-'+s.line).digest('hex'),text:s.line===1?answer:'项目说明仅供本批核对。'},
 background:{resolveReceiver:()=>recipient,send:script,idleDelayMs:999999}};
let svc=api.makeService(t,vault,opts),peer,report;
const view=async (title,service=svc)=>(await service.libraryView(ctx)).topics.find(x=>x.title===title);
const add=async(topic,summary)=>(await svc.createRecord(ctx,{scopeType:'workspace',topic,subject:topic,summary})).record;
const edit=async(name,edit)=>{
 const {id,version}=await view(name);
 const p={id,version,edit};
 return svc.editWiki(ctx,{...p,confirm:(await svc.editWiki(ctx,p)).confirm});
};
const drain=async(ms=600000)=>{now+=ms;await svc.backgroundDrain();};
const note=(step,obj)=>console.log(JSON.stringify({step,elapsed:now-start,requests:calls.length,...obj}));
const sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
function snapshot(step){
 const result=[];
 for(const name of ['archive','resident']){
  const file=join(svc.dbPath,'..',name+'.sqlite'),dest=join(study,step+'-'+name+'.sqlite');
  copyFileSync(file,dest);
  const db=new DatabaseSync(dest,{readOnly:true});
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  result.push({name,sha256:sha(dest),seq:db.prepare("SELECT value FROM meta WHERE key='published'").get().value});
  db.close();
 }
 assert.equal(result[0].seq,result[1].seq);
 return result;
}
async function reader(taskId,service=svc){
 const instruction='查询周报和交付计划',conversationId='journey',targetVersion='active';
 const actor={...ctx,entry:'agent',recipient:api.CHAT,taskId,conversationId,targetVersion};
 const grant=await service.captureGrant(ctx,{entry:'agent',recipient:api.CHAT,workspace,taskId,targetVersion,capturedBy:'submit',request:{conversationId,instruction,refs:[]}});
 return async(id,limit)=>{
  const res=await service.search(actor,{mode:'detail',id,limit},{grant,instruction});
  assert.equal(res.status,'ok');
  const tool='SearchMemory',token=service.allocateReceiptToken(tool),callId='call-'+token;
  const saved=await service.issueSearchReceipt(actor,token,res,{mode:'detail',callId},{grant,instruction});
  const project=(runtime=service)=>runtime.projectToolReceipt(actor,{token,callId,tool,saved,grant,instruction});
  const delivery=await project();
  if(delivery.stale)console.error(JSON.stringify({valid:api.isSavedMemoryV2Receipt(saved),res,saved}).slice(-1800));
  assert.equal(delivery.stale,false);
  return {saved,res,project,delivery,actor,grant,next:res.detail.match(/W_[a-f0-9]{24}/u)?.[0]};
 };
}
try{
 await svc.updateLibrarySettings(ctx,{masterEnabled:true});
 peer=api.makeService(t,vault,opts);
 report=await add('周报',weekly);await add('周报',internal);
 const fact=await add('交付计划',delay);
 await drain();
 assert.equal((await view('周报')).summary.length,0);
 const read=await reader('report');
 const id=(await view('周报')).id;
 const rejected=await read(id);
 assert.ok(!rejected.delivery.content.includes(wrong));
 phase='positive';await add('周报','周报使用中文。');await drain();
 const original=await read(id);assert.ok(original.delivery.content.includes(weekly)&&original.delivery.content.includes(internal));
 assert.ok(!(await view('周报')).summary.includes(wrong));
 note(1,{rejected:true,verified:(await view('周报')).summary.length,receipt:true});
 phase='blank';await drain(7*day);
 assert.equal((await view('周报')).page,null);assert.ok((await original.project()).stale);
 const count=calls.length;await drain();assert.equal(calls.length,count);
 assert.equal((await read(id)).res.items.length,3);
 note(2,{stale:true,remaining:3,repeated:0});
 phase='open';
 await add('风险','风险说明只供核对。');
 const risk=(await view('风险')).id;
 const project=(await view('交付计划')).id;
 await edit('交付计划',{kind:'share',target:risk,record:fact.id});
 await edit('周报',{kind:'link',target:risk,relation:'related'});
 await add('交付计划','交付计划原因待核对。');await drain();
 const a=await read(id),b=await read(risk),c=await read(project);
 assert.ok(a.delivery.content.includes(risk)&&b.delivery.content.includes(project));
 assert.ok(c.res.gaps.includes(question));
 assert.equal(new Set([...b.res.items,...c.res.items].filter(r=>r.text===delay).map(r=>r.id)).size,1);
 assert.ok(!c.delivery.content.includes('供应商'));
 note(3,{paths:2,independent:1,waiting:c.res.gaps,snapshot:snapshot(3)});
 await api.seedOldTask({vault,raw},'archive','selected','以后周报原因待核对。');
 await api.seedOldTask({vault,raw},'archive','excluded','无权项目禁止混入。');
 const page=await view('交付计划');
 const history=await svc.previewHistoryExtraction(ctx,{conversationIds:['archive'],taskIds:['selected'],recipient:api.R,wiki:{topic:project,version:page.version,question}});
 assert.deepEqual(history.available.map(t=>t.taskId),['selected']);
 const permission=await svc.authorizeHistoryExtraction(ctx,{token:history.token,confirm:true,recipient:api.R});
 await svc.backgroundEnqueueHistory(ctx,permission);await drain();
 assert.ok(calls.some(c=>c.history&&c.eligible));
 const batch={topic:project,sources:[{path:'brief.md',line:1,chunk:0}],retain:true};
 const compare=await svc.wikiDocuments(ctx,{...batch,retain:false,compare:true,sources:[...batch.sources,{...batch.sources[0],line:2}]});
 assert.equal(compare.saved.length,0);
 await svc.dispose();svc=api.makeService(t,vault,opts);
 const current=await view('交付计划');
 assert.ok(current.gaps.includes(question)&&!JSON.stringify(current).includes('桥面封闭'));
 assert.ok(current.history.some(h=>h.batch===permission.id));
 note(4,{history:current.history.map(h=>h.status),transientOnly:true,restarted:true});
 phase='solution';
 const approve=async()=>svc.wikiDocuments(ctx,{...batch,confirm:(await svc.wikiDocuments(ctx,batch)).confirm});
 const saved=(await approve()).saved;
 await edit('交付计划',{kind:'purpose',purpose:'progress'});
 await svc.backgroundEnqueueConsolidation(ctx,{scopeType:'workspace',topic:'交付计划',topicId:project});await drain();
 const after=await view('交付计划');
 assert.equal(after.written,'progress');assert.ok(!after.gaps.includes(question));
 const second=await reader('navigation');
 assert.ok((await second(project)).delivery.content.includes('桥面封闭'));
 note(5,{written:after.written,claims:after.summary.length,remaining:after.gaps.length,documents:after.documents.length});
 for(let i=1;i<=21;i++)await add('周报','复核步骤 '+i+'。');
 const before=await second(id,2);assert.ok(before.next);
 phase='late';await drain();
 assert.equal(phase,'corrected');
 assert.ok((await before.project()).stale);
 await drain();
 const reviewed=await view('周报',peer);
 assert.ok(reviewed.members.some(r=>r.summary===corrected)&&reviewed.members.some(r=>r.summary===internal));
 assert.ok(!JSON.stringify(reviewed).includes(weekly));
 assert.equal((await view('交付计划')).serial,after.serial);
 const next=await reader('after');
 const revised=await next(id);
 assert.ok(revised.delivery.content.includes(corrected)&&!revised.delivery.content.includes(weekly));
 note(6,{members:reviewed.members.length,independentRevision:after.serial,oldStale:true,snapshot:snapshot(6)});
 paused=true;await svc.recheckDocuments();assert.equal((await view('交付计划')).documents.length,0);
 paused=false;await svc.recheckDocuments();assert.deepEqual((await approve()).saved,saved);
 await drain();
 const fromPeer=await (await reader('read-on-other',peer))(project,1);assert.ok(fromPeer.next);
 recipient=api.R2;await svc.recheckDocuments();
 assert.ok((await fromPeer.project()).stale);
 const left=await view('交付计划',peer);
 assert.ok(left.gaps.includes(question)&&left.members.some(r=>r.id===fact.id));
 assert.ok(!JSON.stringify(left).includes('桥面封闭'));
 note(7,{remaining:left.members.length,waiting:left.gaps,oldStale:true});
 await svc.dispose();await peer.dispose();svc=api.makeService(t,vault,opts);
 await svc.backgroundRecover();await drain();
 assert.ok((await fromPeer.project(svc)).stale);
 const check=await (await reader('reopened'))(project);
 assert.ok(!check.delivery.content.includes('桥面封闭')&&check.delivery.content.includes(delay));
 note(8,{replayBlocked:true,manualRetained:true,attempts:calls});
}finally{for(const fn of closing.reverse())await fn();}
