// 每次作答重建独立虚构库，A 用冻结源码，B 仅移除搜索的主题排序信号。
const {build}=require('esbuild');
const assert=require('node:assert/strict');
const {readFileSync,mkdirSync}=require('node:fs');
const {resolve,join}=require('node:path');
const {design,hash}=require('./design.cjs');
const {WORK,OLD}=process.env;
const folder=join(WORK,'followup');
mkdirSync(folder,{recursive:true});
const api={};
async function compile(){
for(const kind of ['A','B','D']){
 const src=kind==='A'?OLD:process.cwd();
 const outfile=join(folder,kind+'.cjs'),resolveDir=resolve(src,'src/orchestration/memoryV2');
 const code=['tests/fixtures','tests/s5Fix2Harness','tests/s5Fix3CoreHelpers','backgroundContract','toolContract','budget'].map(k=>"export * from './"+k+"';").join('\n');
 await build({stdin:{contents:code,resolveDir},platform:'node',format:'cjs',bundle:true,outfile,define:{__SCRIBE_BUILD_ID__:'"isolated"'},external:['obsidian','electron'],loader:{'.png':'dataurl'},
  plugins:kind!=='B'?[]:[{name:'no-directory',setup(b){b.onLoad({filter:/memoryV2\/searchOps\.ts$/},({path})=>{
   const contents=readFileSync(path,'utf8'),source='const hints=topicSignals(info.db,records,queryText,root?String(root.id):undefined);';
   assert.ok(contents.includes(source));return {contents:contents.replace(source,'const hints=new Map<string,number>();'),loader:'ts'};
  });}}]});
 api[kind]=require(outfile);
}
}
const recipient={providerId:'local-wiki',model:design.model,baseUrl:design.host+'/v1',protocol:'openai-completions',fingerprint:'local-wiki'};
async function prepare(q,arm,uid,run){
 const start=performance.now(),a=api[arm]??api.D,cleanup=[],t={after:f=>cleanup.push(f)};
 const vault=await a.tempVault(t), raw=a.conversationStore(vault),ctx=a.ownerContext({workspace:{mode:'vault',path:vault}});
 const packets=[],links=[],builds=[];
 const title=q.project,peer=q.family?'移交备查':'复核信息', key='notes/'+q.id+'.md';
 let now=Date.UTC(2026,5,10);
 const docText=q.facts[0];
 const opts={authorization:()=>({originalTextAuthorized:true}),conversations:raw,authorizeSource:()=>({allowed:true}),now:()=>now,documentChat:()=>recipient,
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

  const data=await view(),taskId='job-'+uid,conversationId='c',targetVersion='v1',instruction=q.question;
  const reader={...ctx,taskId,conversationId,recipient,targetVersion,entry:'agent'};
  const grant=await service.captureGrant(ctx,{entry:'agent',recipient,originalTextAuthorized:true,request:{conversationId,instruction,refs:[]},workspace:ctx.workspace,capturedBy:'submit',taskId,targetVersion});
  const quick=arm==='B'?null:await service.quickPrepare(reader,{instruction,grant,queryAvailable:true,readAvailable:true});
  const opening=quick?a.residentPayload(quick.residentCards):'';
  const directory=[],pages={};
  for(const p of data.topics){
   if(!opening.includes(p.id))continue;
   directory.push({id:p.id,title:p.title});
   pages[p.id]={links:p.links.map(l=>({id:l.id,incoming:l.incoming,kind:l.kind})),claims:p.page?.summary??[],strategy:p.written};
   links.push(...pages[p.id].links);
  }
  const search=async input=>{
   const mark=performance.now(),tool='SearchMemory';
   const result=await service.search(reader,input,{grant,instruction,resultBudgetTokens:1600});
   const token=service.allocateReceiptToken(tool),callId='call-'+token;
   const saved=await service.issueSearchReceipt(reader,token,result,{mode:input.mode,callId,excerptRef:input.ref},{grant,instruction});
   const projected=await service.projectToolReceipt(reader,{token,callId,tool,saved,grant,instruction});
   const ms=performance.now()-mark;
   assert.ok(!projected.content.includes('越界值'));
   return {input,result:JSON.parse(projected.content),stale:projected.stale,ms};
  };
  assert.ok(!opening.includes('越界值'));
  return await run({id:q.id,arm,main,audit:audit.id,directory,opening,pages,builds,packets,links,ms:performance.now()-start},search,a);
 }finally{for(const fn of cleanup.reverse())await fn();}
}
module.exports={compile,prepare,folder};
if(require.main===module)(async()=>{
 await compile();
 for(const q of require('./design.cjs').pilot)for(const arm of ['A','B','D','C']){
  await prepare(q,arm,'trial',async(row,search)=>{
   console.log(q.id,arm,row.opening,row.directory);
   if(arm!=='C'){
    const first=await search({mode:'fast',query:q.question});
    console.log(first);
    for(const card of first.result.items.slice(0,2))console.log((await search({mode:'source',id:card.id,ref:card.refs[0]})).result.excerpt);
   }
   if(row.directory.length)console.log(await search({mode:'detail',id:row.directory[0].id}));
  });
 }
})();
