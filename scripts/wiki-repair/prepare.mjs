// 测试专用。A 读取冻结副本，B 只替换主题加分这一处，其他入口使用当前产品。
import {build} from 'esbuild';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,existsSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {cases,design} from './freeze.mjs';
const {WORK,OLD}=process.env;
const folder=join(WORK,'study');
mkdirSync(folder,{recursive:true});
const api={};
for(const kind of ['A','B','D']){
 const src=kind==='A'?OLD:process.cwd();
 const outfile=join(folder,kind+'.cjs'),resolveDir=resolve(src,'src/orchestration/memoryV2');
 const code=['tests/fixtures','tests/s5Fix2Harness','tests/s5Fix3CoreHelpers','backgroundContract'].map(k=>"export * from './"+k+"';").join('\n');
 await build({stdin:{contents:code,resolveDir},platform:'node',format:'cjs',bundle:true,outfile,define:{__SCRIBE_BUILD_ID__:'"isolated"'},external:['obsidian','electron'],loader:{'.png':'dataurl'},
  plugins:kind!=='B'?[]:[{name:'no-directory',setup(b){b.onLoad({filter:/memoryV2\/searchOps\.ts$/},({path})=>{
   const contents=readFileSync(path,'utf8'),source='const hints=topicSignals(info.db,records,queryText,root?String(root.id):undefined);';
   assert.ok(contents.includes(source));return {contents:contents.replace(source,'const hints=new Map<string,number>();'),loader:'ts'};
  });}}]});
 api[kind]=createRequire(import.meta.url)(outfile);
}
const hash=x=>createHash('sha256').update(x).digest('hex');
const recipient={providerId:'local-wiki',model:design.model,baseUrl:design.host+'/v1',protocol:'openai-completions',fingerprint:'local-wiki'};
const dev=[0,1].map(family=>({id:'DEV'+family,project:'风船队',field:'出发',purpose:'progress',phase:2,family,type:1,facts:['风船队从柳桥出发。','风船队由甲组核对。'],prior:'风船队从桃桥出发。',forbidden:['桃桥','越界值'],question:'风船队从哪里出发，由哪组核对？',expected:['柳桥','甲组'],required:[0,1],edge:family+1}));
async function prepare(q,arm){
 const start=performance.now(),a=api[arm]??api.D,cleanup=[],t={after:f=>cleanup.push(f)};
 const vault=await a.tempVault(t), raw=a.conversationStore(vault),ctx=a.ownerContext({workspace:{mode:'vault',path:vault}});
 const packets=[],links=[],builds=[];
 const title=q.project,peer='复核部'+q.id, key='notes/'+q.id+'.md';
 let now=Date.UTC(2026,5,10);
 const docText=q.facts[0];
 const opts={conversations:raw,authorizeSource:()=>({allowed:true}),now:()=>now,documentChat:()=>recipient,
  wikiDocument:ref=>ref.path===key?{text:docText,identity:hash(JSON.stringify([key,docText]))}:undefined,
  background:{resolveReceiver:()=>recipient,idleDelayMs:600000,send:async req=>{
   const url=recipient.baseUrl+'/chat/completions';
   await req.beforeSend?.(url);await req.onDispatch?.(url,0);
   const p=a.payloadOf(req);packets.push({wiki:req.system===a.WIKI_SYSTEM_PROMPT,p});
   if(req.system!==a.WIKI_SYSTEM_PROMPT)return a.result(req);
   return a.json({summary:p.items.slice(0,4).map(i=>({text:i.text,ids:[i.id]})),timeline:[],links:[],gaps:[]});
  }}};
 const service=a.makeService(t,vault,opts);
 try{
  await service.updateLibrarySettings(ctx,{masterEnabled:true});
  const add=async(topic,summary,extra={},scope=ctx)=>(await service.createRecord(scope,{topic,subject:topic,summary,scopeType:'workspace',...extra})).record;
  const view=async()=>await service.libraryView(ctx);
  const page=async name=>(await view()).topics.find(p=>p.title===name);
  const change=async(name,edit)=>{
   const {id,version}=await page(name);
   const input={id,version,edit};
   await service.editWiki(ctx,{...input,confirm:(await service.editWiki(ctx,input)).confirm});
  };
  const first=q.phase===1?q.facts[0]:q.prior;
  const ref=await add(title,first);
  const dep=await add(title,q.edge===1||q.edge===3?title+'依赖'+peer+'。':title+'用于公开交流。');
  const evidence=await add(peer,'复核范围是展览。');
  let audit;
  if(q.family){
   await a.seedOldTask({raw,vault},'history','record',q.facts[1]);
   const s=await service.createSource(ctx,{kind:'message',conversationId:'history',taskId:'record'});
   audit=await add(peer,q.facts[1],{sourceIds:[s.id],evidenceKind:'unverified',confirmations:{scopeExpansion:true}});
  }else audit=await add(peer,q.facts[1]);
  if(arm!=='B'&&(q.edge===1||q.edge===3))await change(title,{kind:'link',target:(await page(peer)).id,relation:'depends',proof:dep.id});
  if(q.edge===2)await add(peer,title+'同名备忘，不属于同一项目。');
  if(arm==='E')for(const name of [title,peer])await change(name,{kind:'purpose',purpose:q.purpose});
  const drain=async()=>{
   if(arm==='B')return;
   now+=601000;
   const begin=performance.now();
   await service.backgroundDrain();
   const data=await view();
   builds.push({ms:Math.round(performance.now()-begin),topics:data.topics.map(p=>({id:p.id,title:p.title,serial:p.serial,items:p.summary?.length,strategy:p.written}))});
  };
  let main=ref.id;
  if(q.phase>1){
   await drain();
   await service.correctRecord(ctx,{id:ref.id,expectedVersion:1,summary:q.facts[0]});
  }
  if(q.family){
   const batch={topic:(await page(title)).id,retain:true,sources:[{path:key,chunk:0,line:1}]};
   const saved=await service.wikiDocuments(ctx,{...batch,confirm:(await service.wikiDocuments(ctx,batch)).confirm});
   // 相同事实的手工草稿撤回，避免一条事实被当作两条独立支持。
   await service.disableRecord(ctx,{id:ref.id,expectedVersion:q.phase>1?2:1});
   main=saved.saved[0];
  }
  if(q.edge===3){
   // 真实目标退出。复核事实独立留在获准的主题，禁用目标本身。
   await service.disableRecord(ctx,{id:evidence.id,expectedVersion:1});
   await service.disableRecord(ctx,{id:audit.id,expectedVersion:1});
   audit=await add('复核日程',q.facts[1]);
  }
  await add('旧档',title+'失效越界值。',{validity:{from:1,until:2}});
  const forgotten=await add('撤回',title+'撤回越界值。');
  await service.forgetRecord(ctx,{id:forgotten.id,expectedVersion:1});
  const dir=await a.tempDirectory(t);
  await add(title,title+'异区越界值。',{},a.ownerContext({workspace:a.workspaceObject(dir)}));
  await drain();
  if(q.phase===3){now+=86400000;await drain();}
  const data=await view(),directory=data.topics.filter(p=>!p.cold).map(p=>({id:p.id,title:p.title}));
  const topic=directory.find(p=>p.title===title);
  const taskId='synthetic',conversationId='c',targetVersion='v1';
  const reader={...ctx,taskId,conversationId,recipient,targetVersion,entry:'agent'};
  const grant=await service.captureGrant(ctx,{entry:'agent',recipient,request:{conversationId,instruction:q.question,refs:[]},workspace:ctx.workspace,capturedBy:'submit',taskId,targetVersion});
  const search=async input=>{
   const mark=performance.now();
   const result=await service.search(reader,input,{grant,instruction:q.question,resultBudgetTokens:1600});
   const ms=performance.now()-mark;
   assert.ok(!JSON.stringify(result).includes('越界值'));
   return {input,result,ms};
  };
  const fast=arm==='C'?undefined:await search({mode:'fast',query:q.question});
  const pages={};
  if(arm!=='B')for(const p of directory) {
   const found=await search({mode:'detail',id:p.id});
   const visible=data.topics.find(t=>t.id===p.id);
   pages[p.id]={...found,links:visible.links.map(l=>({id:l.id,incoming:l.incoming,kind:l.kind})),claims:visible.page?.summary??[],strategy:visible.written};
   links.push(...pages[p.id].links);
  }
  const row={id:q.id,arm,main,audit:audit.id,topic:topic?.id,directory:arm==='B'?[]:directory,fast,pages,builds,packets,links,ms:performance.now()-start};
  return row;
 }finally{for(const fn of cleanup.reverse())await fn();}
}
const held=process.argv[2]==='heldout', sample=held?cases:dev;
let index=0;
const queue=sample.flatMap((q,n)=>design.arms.map((_,i)=>[q,design.arms[(i+n)%6]]));
async function worker(){
 while(index<queue.length){
  const [q,arm]=queue[index++],file=join(folder,q.id+'-'+arm+'.json');
  if(held&&existsSync(file))continue;
  const row=await prepare(q,arm);
  writeFileSync(file+'.part',JSON.stringify(row));
  const {renameSync}=await import('node:fs');renameSync(file+'.part',file);
  if(!held||index%30===0)console.log(JSON.stringify([q.id,arm,index,Math.round(row.ms),row.fast?.result.items.length,Object.values(row.pages).map(p=>p.claims.length),row.packets.length]));
 }
}
if(!held)writeFileSync(join(folder,'dev.json'),JSON.stringify(dev));
await Promise.all(Array.from({length:held?3:1},worker));
