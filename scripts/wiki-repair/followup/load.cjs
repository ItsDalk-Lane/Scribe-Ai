// W31 只在自建隔离目录重复 100 条记录的实验。bench 不访问网络，qa 只使用指定本机测试模型。
const {join}=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {statSync,readFileSync}=require('node:fs');
const {spawnSync,fork}=require('node:child_process');
const {existsSync,appendFileSync,mkdirSync,writeFileSync}=require('node:fs');
const {createHash}=require('node:crypto');
const assert=require('node:assert/strict');
const [,,action,pattern]=process.argv;
assert.ok(['pilot','bench','qa'].includes(action));
const live=action==='qa';
const pilot=action==='pilot';
const lane=process.env.WIKI_LOAD_LANE;
const measured=action==='qa'&&!pattern;
const runs=join(process.env.WORK,'load-qa','traces');
if(live)mkdirSync(runs,{recursive:true});
const counts=join(runs,'requests.ndjson');
function permit(request) {
 const entries=existsSync(counts)?readFileSync(counts,'utf8').split('\n').filter(Boolean).map(JSON.parse):[];
 // 给另外三个进程正在抢占的位置留出额度。
 assert.ok(entries.length<1147&&entries.filter(e=>e.failed).length<6);
 appendFileSync(counts,JSON.stringify({request,lane,pattern})+'\n');
}
process.env.WORK=join(process.env.WORK,'load-'+action);
const {compile,folder}=require('./fixture.cjs');
const {design}=require('./design.cjs');
const shapes={sparse:5,chain:20,dense:20,hub:20,shared:20,index:20,cold:50,invalid:20};
const title=i=>'站点'+String(i).padStart(2,'0');
const batch=n=>String(n).padStart(2,'0');
let seed=915673,reads=0,rows=0,writes=0,changes=0,calls=0,failures=0;
const random=()=>(seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296;
const order=()=>['B','D0','D'].map(a=>[random(),a]).sort(([a],[b])=>a-b).map(([,a])=>a);
const digest=s=>createHash('sha256').update(s).digest('hex');
function stamp(){
 const child=spawnSync('python3',['-c',"import ctypes as c,os\ninfo=(c.c_uint64*20)()\nassert c.CDLL('/usr/lib/libproc.dylib').proc_pid_rusage(os.getppid(),2,c.byref(info))==0\nprint(*info[-2:])"],{encoding:'utf8'});
 const [diskRead,diskWritten]=child.status===0?child.stdout.trim().split(/\s+/u).map(Number):[null,null];
 return {diskRead,diskWritten,reads,rows,writes,changes};
}
const diff=(from,to)=>Object.fromEntries(Object.keys(from).map(k=>[k,to[k]===null||from[k]===null?null:to[k]-from[k]]));
const proto=DatabaseSync.prototype,prep=proto.prepare;
proto.prepare=function(...args){
 const stmt=prep.apply(this,args);
 for(const name of ['get','all','run']){
  const fn=stmt[name].bind(stmt);
  stmt[name]=(...params)=>{
   const result=fn(...params);
   if(name==='run'){writes++;changes+=Number(result.changes);}
   else{reads++;rows+=name==='get'?Number(!!result):result.length;}
   return result;
  };
 }
 return stmt;
};
const localId='scribe-wiki-eval',host='http://127.0.0.1:1234';
async function generate(messages,max_tokens,req){
 assert.ok(live&&calls<1150&&failures<6&&design.model===localId&&design.host===host);
 calls++;
 const data=JSON.stringify({model:localId,messages,temperature:0,reasoning_effort:'none',max_tokens,stream:false});
 assert.ok(!data.includes('/Users/')&&Buffer.byteLength(data)<15360);
 const bytes=Buffer.byteLength(data);
 if(req)await req.authorizeWire(host+'/v1/chat/completions',bytes);
 permit(digest(data));
 if(req)await req.onDispatch(host+'/v1/chat/completions',0);
 const start=performance.now();
 const response=await fetch(host+'/v1/chat/completions',{method:'POST',body:data,headers:{'Content-Type':'application/json'},signal:req?.signal?AbortSignal.any([req.signal,AbortSignal.timeout(90000)]):AbortSignal.timeout(90000),redirect:'error'});
 assert.ok(response.ok);
 const r=await response.json();
 assert.equal(r.model,localId);
 const {message,finish_reason}=r.choices[0];
 if(finish_reason!=='stop'){
  failures++;appendFileSync(counts,JSON.stringify({failed:true,lane})+'\n');
 }
 assert.ok(r.usage);
 return {ms:performance.now()-start,usage:r.usage,bytes:Buffer.byteLength(data),answer:message.content,finish_reason,request:digest(data)};
}
async function graph(api,style,n,round){
 seed=915673+round;
 let clock=Date.UTC(2026,5,13),rev='initial';
 const granted={providerId:'local-wiki',model:localId,protocol:'openai-completions',baseUrl:host+'/v1',fingerprint:'local-wiki'};
 const receiver=live?granted:api.D.CHAT;
 const cleanup=[],t={after:fn=>cleanup.push(fn)};
 const a=api.D;
 const vault=await a.tempVault(t),ctx=a.ownerContext({workspace:{mode:'vault',path:vault}});
 const background=[],phases={},samples=[],answers=[];
 const io0=stamp();
 let last=io0;
 async function phase(name,fn){
  const begin=performance.now(),at=background.length;
  await fn();
  const ms=performance.now()-begin;
  const after=stamp();
  phases[name]={ms,calls:background.length-at,...diff(last,after)};
  last=after;
 }
 const options={now:()=>clock,background:{resolveReceiver:()=>live?{...a.R,baseUrl:host+'/v1',model:localId,providerId:'local-wiki'}:a.R,idleDelayMs:3600000,send:async req=>{
  const dest=live?host+'/v1/chat/completions':a.ADDRESS;
  await req.beforeSend(dest);
  await req.onTransmission(dest);
  const messages=[{role:'system',content:req.system},{role:'user',content:req.messages[0].content}];
  const bytes=Buffer.byteLength(JSON.stringify(messages));
  const packet=a.payloadOf(req);
  const stage=req.system!==a.WIKI_SYSTEM_PROMPT?req.usageKind:packet.verify?'review':'wiki';
  if(live){
   const out=await generate(messages,Math.min(1100,req.maxTokens??1100),req);
   background.push({stage,rev,...out,messages});
   return a.response(out.answer,out.finish_reason==='stop'?'end':'limit');
  }
  await req.authorizeWire(dest,bytes);
  await req.onDispatch(dest,0);
  background.push({stage,rev,bytes});
  if(req.system!==a.WIKI_SYSTEM_PROMPT)return a.result(req);
  return a.json({summary:packet.items.slice(0,4).map(i=>({text:i.text,ids:[i.id]})),timeline:[],links:[],gaps:[]});
 }}};
 const active=a.makeService(t,vault,options);
 try{
  const data=[],code=i=>['松','柳','桐','梅','杉','槐','桂','柚'][(Object.keys(shapes).indexOf(style)+round)%8]+batch(i);
  const amount=i=>i<n?title(i)+'行程代号为'+code(i)+'。':
   i===n&&style!=='sparse'?title(0)+'依赖'+title(1)+'。':title(i%n)+'按条款 '+i+' 核对行程。';
  let firstReady=0;
  await phase('initialize',async()=>{
   const begin=performance.now();
   await active.updateLibrarySettings(ctx,{masterEnabled:true});
   for(let i=0;i<100;i++){
    const topic=title(i%n);
    data.push((await active.createRecord(ctx,{scopeType:'workspace',subject:topic,topic,summary:amount(i)})).record);
    if(!i){assert.equal((await active.libraryView(ctx)).topics.length,1);firstReady=performance.now()-begin;}
   }
  });
  const db=new DatabaseSync(active.dbPath,{readOnly:true});cleanup.push(()=>db.close());
  const topics=db.prepare('SELECT id FROM topics ORDER BY title').all().map(r=>r.id);
  assert.equal(topics.length,n);
  const info=id=>db.prepare('SELECT id,version FROM topics WHERE id=?').get(id);
  const edit=async(i,edit)=>{
   const input={...info(topics[i]),edit};
   const {confirm}=await active.editWiki(ctx,input);
   return active.editWiki(ctx,{...input,confirm});
  };
  const link=(i,j)=>edit(i,{kind:'link',target:topics[j],relation:'related'});
  await phase('arrange',async()=>{
   if(style==='sparse')return;
   await edit(0,{kind:'link',target:topics[1],relation:'depends',proof:data[n].id});
   for(let i=1;i<n;i++)await link(i-1,i);
   if(style==='hub'||style==='dense')for(let i=2;i<n;i++)await link(0,i);
   if(style==='dense')for(let i=1;i<n;i++)for(const j of [2,3,4])if((i+j)%n!==0)await link(i,(i+j)%n);
   if(style==='shared')for(let i=2;i<n;i++)await edit(0,{kind:'share',record:data[0].id,target:topics[i]});
   if(style==='cold')for(let i=2;i<n;i++)await active.archiveTopic(ctx,topics[i],info(topics[i]).version,true);
   if(style==='index'){
    for(let i=0;i<6;i+=2)topics.push((await edit(i,{kind:'index',target:topics[i+1],title:'目录'+i})).created);
    topics.push((await edit(n,{kind:'index',target:topics[n+1],title:'汇总'})).created);
    await edit(8,{kind:'rename',title:title(9)});
   }
   if(style==='invalid')await active.correctRecord(ctx,{id:data[n].id,expectedVersion:1,summary:'站点00使用独立线路。'});
  });
  const drain=async()=>{clock+=601000;await active.backgroundDrain();};
  const view=async()=>{
   const pages=(await active.libraryView(ctx)).topics;
   const visible=pages.map(p=>p.id),all=pages.flatMap(p=>p.members);
   const unique=new Map(all.map(m=>[m.id,m]));
   const facts=[...unique.values()].reduce((v,x)=>v+Buffer.byteLength(x.summary),0);
   const claims=pages.flatMap(p=>p.page?.summary??[]);
   const supported=claims.filter(c=>c.ids.length>0&&c.ids.every(id=>unique.has(id))).length;
   const exact=claims.filter(c=>c.ids.length===1&&unique.get(c.ids[0])?.summary===c.text).length;
   const subjects=pages.map(p=>p.title);
   const duplicateTitles=subjects.length-new Set(subjects).size;
   const liveCodes=[...unique.values()].filter(m=>m.summary.includes('行程代号为'));
   const covered=liveCodes.filter(m=>claims.some(c=>c.ids.includes(m.id)&&c.text===m.summary)).length;
   assert.equal(supported,claims.length);
   assert.ok(!claims.some(c=>rev!=='initial'&&c.text===amount(0)));
   const body=pages.reduce((v,p)=>v+Buffer.byteLength(p.summary.join('')),0);
   const edges=pages.flatMap(p=>p.links.map(e=>({from:p.id,...e})));
   const dead=edges.filter(e=>!visible.includes(e.id)).length;
   const depends=edges.filter(e=>e.kind==='depends'&&!e.incoming).length;
   assert.equal(dead,0);assert.equal(depends,['invalid','sparse'].includes(style)?0:1);
   const bytes=[active.dbPath,join(vault,'.scribe-ai/memory-v2/resident.sqlite')].map(f=>statSync(f).size);
   return {claims:claims.length,supported,exact,duplicateTitles,covered,codes:liveCodes.length,pages:pages.length,published:pages.filter(p=>p.page).length,unique:unique.size,members:all.length,body,facts,ratio:body/facts,dead,depends,
    empty:pages.filter(p=>!p.links.length).length,edges:edges.length,bytes,versions:pages.map(p=>[p.id,p.version,p.serial])};
  };
  await phase('build',drain);
  const initial=await view();assert.equal(initial.unique,100);
  const actor={...ctx,entry:'agent',taskId:'bench',conversationId:'loop',targetVersion:'v1',recipient:receiver};
  const grant=await active.captureGrant(ctx,{entry:'agent',recipient:receiver,workspace:ctx.workspace,taskId:actor.taskId,capturedBy:'submit',targetVersion:'v1',request:{conversationId:actor.conversationId,instruction:'核对行程',refs:[]}});
  const services={};
  const one=async(arm,index,cold,ask=false)=>{
   const tool='SearchMemory';
   const id=topics[index],instruction=title(index)+'的行程代号是什么？';
   const before=performance.now(),startReads=reads,startRows=rows;
   const create=()=>api[arm].makeService(t,vault,options);
   const svc=cold?create():services[arm]??=create();
   const query=input=>svc.search(actor,input,{grant,instruction,resultBudgetTokens:2000});
   const input={mode:'fast',query:instruction};
   const quick=await query(input);assert.equal(quick.status,'ok');
   const fast=performance.now()-before;
   const fastReads=reads-startReads,fastRows=rows-startRows;
   const material=new Map();
   let pack=0,extra=0,noise=0;
   const toolchain=[];
   async function take(input,result){
    const start=performance.now();
    const token=svc.allocateReceiptToken(tool),callId='sample-'+token;
    const saved=await svc.issueSearchReceipt(actor,token,result,{mode:input.mode,callId},{grant,instruction});
    const sent=await svc.projectToolReceipt(actor,{token,callId,grant,saved,instruction,tool});
    assert.ok(!sent.stale);
    const obj=JSON.parse(sent.content);
    toolchain.push({mode:input.mode,id:input.id,bytes:Buffer.byteLength(sent.content),count:obj.items.length});
    for(const m of obj.items)material.set(m.id,m.text);
    pack+=performance.now()-start;
    return obj;
   }
   await take(input,quick);
   if(arm!=='B'){
    const read=async id=>{const next={mode:'detail',id};return take(next,await query(next));};
    const page=await read(id);assert.equal(page.status,'ok');
    const dest=page.detail?.match(/(?:^|\n)依赖\n[^\n]* (T[a-f0-9]{16})/u)?.[1];
    if(style==='invalid'||style==='sparse')assert.ok(!dest);
    if(arm==='D'&&dest){
     const prior=new Set(material.keys());
     const peer=await read(dest);
     for(const x of peer.items)if(!prior.has(x.id)){extra++;if(!x.text.includes(title(index)))noise++;}
    }
   }
   const size=toolchain.reduce((n,op)=>n+op.bytes,0);
   const sample={arm,cold,index,fast,all:performance.now()-before,fastReads,fastRows,reads:reads-startReads,rows:rows-startRows,pack,size,extra,noise,ops:toolchain.length};
   if(ask){
    const text=[...material.values()].slice(0,5);
    const expected=rev==='initial'?code(0):'云'+batch(round);
    if(rev!=='initial')assert.ok(![...material.values()].includes(amount(0)));
    const messages=[{role:'system',content:'只按给出的材料回答行程代号，并附包含代号的材料编号，格式为“代号|编号”。无答案只答未知。'},
     {role:'user',content:instruction+'\n'+text.map((s,i)=>(i+1)+' '+s).join('\n')}];
    const reply=await generate(messages,64);
    const [value,ref,...rest]=reply.answer.trim().split('|');
    const applicable=Number.isInteger(Number(ref))&&Number(ref)>=1&&Number(ref)<=text.length;
    const hit=text.includes(title(index)+'行程代号为'+expected+'。');
    const ok=reply.finish_reason==='stop'&&hit&&!rest.length&&value===expected&&applicable&&text[Number(ref)-1]===title(index)+'行程代号为'+expected+'。';
    answers.push({arm,rev,question:instruction,expected,hit,ok,toolchain,messages,...reply,local:sample.all,full:performance.now()-before});
   }else samples.push(sample);
   if(cold)await svc.dispose();
  };
  const qa=async()=>{for(const arm of order())await one(arm,0,rev==='initial',true);};
  await phase('query',async()=>{
   if(live)return qa();
   for(let i=0;i<(pilot?4:150);i++){
    const index=i%4===0?0:Math.floor(random()*n);
    for(const arm of order())await one(arm,index,i<(pilot?1:30));
   }
  });
  rev='corrected';
  await phase('correct',async()=>{await active.correctRecord(ctx,{id:data[0].id,expectedVersion:1,summary:'站点00行程代号为云'+batch(round)+'。'});});
  const touched=await view();
  await phase('refresh',drain);
  if(live)await phase('correctedQA',qa);
  rev='withdrawn';
  await phase('withdraw',async()=>{for(const r of data.slice(-5))await active.forgetRecord(ctx,{id:r.id,expectedVersion:1});});
  await phase('repair',drain);
  const final=await view();assert.equal(final.unique,95);
  if(live)await phase('stableQA',qa);
  const changed=(a,b)=>a.versions.filter(([id,v])=>!b.versions.some(([x,y])=>x===id&&v===y)).length;
  const affected=[changed(initial,touched),changed(initial,final)];
  const dataOut=JSON.stringify({style,n,round,firstReady,phases,live,affected,initial,final,background,samples,answers,io:diff(io0,stamp()),calls,failures});
  if(measured)writeFileSync(join(runs,style+'-'+round+'.json'),dataOut,{flag:'wx'});
  if(!lane)console.log(dataOut);
  else console.error(JSON.stringify({lane,style,round,calls,failures}));
 }finally{for(const fn of cleanup.reverse())await fn();}
}
async function run(){
 if(!lane)await compile();
 const B=require(join(folder,'B.cjs')),D=require(join(folder,'D.cjs'));
 const hashes=['B','D'].map(name=>digest(readFileSync(join(folder,name+'.cjs'))));
 if(!lane)console.error(JSON.stringify({action,hashes}));
 if(measured&&!lane){
  const signature=join(runs,'build');
  if(existsSync(signature))assert.equal(readFileSync(signature,'utf8'),JSON.stringify(hashes));
  else writeFileSync(signature,JSON.stringify(hashes),{flag:'wx'});
  const children=[];
  try{
   await Promise.all([0,1,2,3].map(i=>new Promise((resolve,reject)=>{
    const child=fork(__filename,['qa'],{env:{...process.env,WORK:join(process.env.WORK,'..'),WIKI_LOAD_LANE:String(i)}});
    children.push(child);
    child.on('error',reject);
    child.on('exit',status=>status===0?resolve():reject(new Error('lane '+i+' exit '+status)));
   })));
   for(let round=1;round<=3;round++)for(const name of Object.keys(shapes))console.log(readFileSync(join(runs,name+'-'+round+'.json'),'utf8'));
   return;
  }finally{for(const child of children)if(child.exitCode===null)child.kill('SIGTERM');}
 }
 for(let round=1;round<=(pilot||pattern?1:3);round++)for(const [name,n] of Object.entries(shapes)){
  if(lane&&((Object.keys(shapes).indexOf(name)+round)%4!==Number(lane)||existsSync(join(runs,name+'-'+round+'.json'))))continue;
  if(pattern&&!new RegExp(pattern,'u').test(name))continue;
  await graph({B,D,D0:D},name,n,round);
 }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
