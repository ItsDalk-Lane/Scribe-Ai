// 先运行 prepare.mjs 生成测试用 B、D 服务包。无网络。各图 100 条基础记录。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {statSync} from 'node:fs';
const require=createRequire(import.meta.url),dir=join(process.env.WORK,'study');
const base=require(dir+'/B.cjs'),current=require(dir+'/D.cjs');
let seed=721135,dbReads=0,dbRows=0;
const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
const proto=DatabaseSync.prototype,prepare=proto.prepare;
// 统计实际返回本地调用方的 SQLite 行数，不假定等于查询计划扫描过的行数。
proto.prepare=function(...args){
 const s=prepare.apply(this,args);
 for(const name of ['get','all']){
  const fn=s[name].bind(s);
  s[name]=(...values)=>{const row=fn(...values);dbReads++;dbRows+=name==='all'?row.length:Number(!!row);return row;};
 }
 return s;
};
function dist(xs){
 xs=xs.slice().sort((a,b)=>a-b);
 return {n:xs.length,p50:+xs[Math.ceil(xs.length/2)-1].toFixed(3),p95:+xs[Math.ceil(.95*xs.length)-1].toFixed(3)};
}
async function graph(n,style){
 let clock=Date.UTC(2026,5,10),sends=0;
 const close=[],t={after:f=>close.push(f)},data=[];
 const vault=await current.tempVault(t),ctx=current.ownerContext({workspace:{mode:'vault',path:vault}});
 const options={now:()=>clock,background:{resolveReceiver:()=>current.R,idleDelayMs:600000,send:async req=>{
  await req.beforeSend?.(current.ADDRESS);await req.onDispatch?.(current.ADDRESS,0);
  sends++;
  if(req.system!==current.WIKI_SYSTEM_PROMPT)return current.result(req);
  const {items}=current.payloadOf(req);
  return current.json({summary:items.slice(0,4).map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps:[]});
 }}};
 try{
  const svc=current.makeService(t,vault,options);
  await svc.updateLibrarySettings(ctx,{masterEnabled:true});
  const start=performance.now(),title=i=>'站点'+String(i).padStart(2,'0');
  let firstReady=0,latest=0;
  for(let i=0;i<100;i++){
   const name=title(i%n);
   const r=await svc.createRecord(ctx,{scopeType:'workspace',subject:name,topic:name,summary:name+'按条款 '+i+' 核对行程。'});
   data.push(r.record);
   if(!i){assert.ok((await svc.libraryView(ctx)).topics.length);firstReady=performance.now()-start;}
  }
  const writes=performance.now()-start;
  const db=new DatabaseSync(svc.dbPath,{readOnly:true});
  const topics=db.prepare('SELECT id FROM topics ORDER BY title').all().map(r=>r.id);
  const info=id=>db.prepare('SELECT id,version FROM topics WHERE id=?').get(id);
  const edit=async(i,edit)=>{
   const input={...info(topics[i]),edit};
   const preview=await svc.editWiki(ctx,input);
   return svc.editWiki(ctx,{...input,confirm:preview.confirm});
  };
  const targets=new Set();
  async function link(i,j,kind='related'){
   const key=[i,j].sort().join(',');
   if(targets.has(key)||i===j)return;
   targets.add(key);
   await edit(i,{kind:'link',target:topics[j],relation:kind});
  }
  if(style!=='sparse'){
   for(let i=1;i<n;i++)await link(i-1,i);
   if(style==='hub'||style==='dense')for(let i=2;i<n;i++)await link(0,i);
   if(style==='dense')for(let i=0;i<n;i++)for(const j of [2,3,4])await link(i,(i+j)%n);
   if(style==='shared')for(let i=2;i<n;i++)await edit(0,{kind:'share',record:data[0].id,target:topics[i]});
   if(style==='cold')for(let i=1;i<n-1;i++)await svc.archiveTopic(ctx,topics[i],info(topics[i]).version,true);
   if(style==='index'){
    for(let i=0;i<6;i+=2)topics.push((await edit(i,{kind:'index',target:topics[i+1],title:'目录'+i})).created);
    topics.push((await edit(n,{kind:'index',target:topics[n+1],title:'汇总'})).created);
    await edit(8,{kind:'rename',title:title(9)});
   }
  }
  const drain=async()=>{clock+=601000;const begin=performance.now(),old=sends;await svc.backgroundDrain();return {ms:Math.round(performance.now()-begin),calls:sends-old};};
  const maintenance=await drain();
  const count=sql=>db.prepare(sql).get().n;
  const stats=()=>({entries:count('SELECT count(*) n FROM wiki_members'),active:count('SELECT count(*) n FROM wiki_revision'),
   edges:count('SELECT count(*) n FROM wiki_links'),broken:count('SELECT count(*) n FROM wiki_links WHERE NOT EXISTS(SELECT 1 FROM topics WHERE id=src) OR NOT EXISTS(SELECT 1 FROM topics WHERE id=dst)'),
   isolated:count('SELECT count(*) n FROM topics WHERE NOT EXISTS(SELECT 1 FROM wiki_links WHERE src=id OR dst=id)')});
  const before=stats(),records=new Set(),view=await svc.libraryView(ctx);
  for(const p of view.topics)for(const m of p.members)records.add(m.id);
  assert.equal(records.size,100);assert.equal(before.broken,0);
  const bytes=data.reduce((k,r)=>k+Buffer.byteLength(r.summary),0);
  const body=view.topics.reduce((k,t)=>k+Buffer.byteLength(t.summary.join('')),0);
  const archiveBytes=statSync(svc.dbPath).size,residentBytes=statSync(join(vault,'.scribe-ai/memory-v2/resident.sqlite')).size;
  const actor={...ctx,entry:'agent',taskId:'performance',conversationId:'example',targetVersion:'v1',recipient:current.CHAT};
  const grant=await svc.captureGrant(ctx,{entry:'agent',recipient:current.CHAT,workspace:ctx.workspace,taskId:actor.taskId,capturedBy:'submit',targetVersion:'v1',request:{conversationId:actor.conversationId,instruction:'核对行程',refs:[]}});
  const rows=[];
  const services={};
  async function one(arm,index,cold){
   const api=arm==='B'?base:current;
   const id=topics[index],query=title(index)+'核对行程';
   const mark=performance.now();dbReads=0;dbRows=0;
   const service=cold?api.makeService(t,vault,options):services[arm]??=api.makeService(t,vault,options);
   const read=input=>service.search(actor,input,{grant,instruction:query, resultBudgetTokens:2000});
   const quick=await read({mode:'fast',query});
   assert.equal(quick.status,'ok');
   const fast=performance.now()-mark,fastCalls=dbReads,fastRows=dbRows;
   let detail,peer,extra=0,noise=0;
   const material=new Set(quick.items.map(m=>m.id));
   if(arm!=='B'){
    detail=await read({mode:'detail',id});
    assert.equal(detail.status,'ok');
    const dest=detail.detail?.match(/(?:相关主题|下级主题|依赖)\n[^\n]* (T[a-f0-9]{16})/u)?.[1];
    if(arm==='D'&&dest){
     peer=await read({mode:'detail',id:dest});
     assert.equal(peer.status,'ok');
     for(const x of peer.items)if(!material.has(x.id)){extra++;if(!x.text.includes(title(index)))noise++;}
    }
   }
   const start=performance.now();
   const size=Buffer.byteLength(JSON.stringify([quick,detail,peer]));
   rows.push({arm,cold,fast,all:performance.now()-mark,pack:performance.now()-start,fastCalls,fastRows,reads:dbReads,rows:dbRows,extra,noise,size});
   if(cold)await service.dispose();
  }
  for(let i=0;i<66;i++){
   const index=i%4===0?0:Math.floor(random()*n);
   const order=['B','D0','D'].map(a=>[random(),a]).sort(([a],[b])=>a-b);
   for(const [,arm] of order)await one(arm,index,i<6);
  }
  const summary={};
  for(const cold of [false,true])for(const arm of ['B','D0','D']){
   const sample=rows.filter(r=>r.arm===arm&&r.cold===cold);
   summary[arm+(cold?'_open':'')]=Object.fromEntries(['fast','all','pack','fastCalls','fastRows','reads','rows','size','extra','noise'].map(f=>[f,dist(sample.map(r=>r[f]))]));
  }
  const delta=(a,b,field)=>100*(summary[a][field].p95/summary[b][field].p95-1);
  const editStart=performance.now();
  await svc.correctRecord(ctx,{id:data[0].id,expectedVersion:1,summary:'站点00按新的时刻表核对行程。'});
  const correction={ms:performance.now()-editStart,after:stats(),refresh:await drain()};
  latest=performance.now();
  for(const r of data.slice(-5))await svc.forgetRecord(ctx,{id:r.id,expectedVersion:1});
  const withdrawal={ms:performance.now()-latest,after:stats(),refresh:await drain(),end:stats()};
  assert.equal(withdrawal.end.broken,0);
  console.log(JSON.stringify({n,style,writes,firstReady,maintenance,before,visible:records.size,bytes,body,ratio:body/bytes,archiveBytes,residentBytes,summary,
   fastDB:delta('D','B','fast'),fastDD0:delta('D','D0','fast'),allDB:delta('D','B','all'),allDD0:delta('D','D0','all'),correction,withdrawal}));
  db.close();
 }finally{for(const fn of close.reverse())await fn();}
}
for(const [n,style] of [[5,'sparse'],[20,'chain'],[20,'dense'],[20,'hub'],[20,'shared'],[20,'index'],[50,'cold']]){
 if(!process.argv[2]||process.argv[2]===style)await graph(n,style);
}
