// 事后机制检查。只看模型第一步，所有题都已见过。不会执行工具，不生成问答成绩。
const assert=require('node:assert/strict'),fs=require('node:fs');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const step=process.argv[2];
assert.ok(['plan','pilot','live','report'].includes(step));
const base=join(process.env.EV,'current'),ev=join(process.env.EV,'first-choice');
fs.mkdirSync(ev,{recursive:true});
const read=p=>fs.readFileSync(p,'utf8');
const readRows=p=>read(p).trim().split('\n').map(JSON.parse);
const spec=JSON.parse(read(join(base,'plan.json')));
const file=n=>join(ev,n+'.ndjson');
const source=n=>join(base,n+'.ndjson');
const save=(file,body)=>fs.existsSync(file)?assert.equal(read(file),body):fs.writeFileSync(file,body,{flag:'wx'});
const design={purpose:'Post hoc. First fast search contains both topic names after removing spaces. No tools executed.',
 seed:162158,arms:['short','shortDir','full','fullDir'],rep:3,unit:'project',bootstrap:10000,
 effects:['shortDir-short','fullDir-full','full-short','fullDir-shortDir'],
 url:spec.url,model:spec.model,protocol:spec.protocol,driver:hash(read(__filename)),
 from:hash(read(source('live'))),pilot:hash(read(source('pilot'))),
 budget:'4 pilot, 120 live, 24000 bytes, 190 output tokens, 90 s per request. Four slots. Stop issuing after 6 failures, no retries.'};
assert.equal(design.url,'http://127.0.0.1:1234/v1/chat/completions');
assert.equal(design.model,'scribe-wiki-eval');
const plan=join(ev,'plan.json');
if(step!=='plan')assert.ok(fs.existsSync(plan));
save(plan,JSON.stringify(design,null,2)+'\n');
function tasks(phase){
 const rows=readRows(source(phase)).filter(r=>r.q.other);
 const set=rows.filter(t=>t.arm==='D0').flatMap(t=>{
  const {q,rep}=t;
  const b=rows.find(x=>x.q.id===q.id&&x.rep===rep&&x.arm==='B');
  assert.deepEqual(b.q,q);
  const full=t.turns[0].body,short=b.turns[0].body;
  const question=short.messages[1].content;
  assert.equal(q.question,question);
  assert.deepEqual(full.messages.length,2);
  assert.ok(full.messages[1].content.startsWith('<resident_memory>')&&full.messages[1].content.endsWith('</resident_memory>\n'+question));
  assert.equal(full.messages[0].content+'\n本组只开放 fast 和 source。',short.messages[0].content);
  const restricted=structuredClone(full);
  restricted.messages=short.messages;
  restricted.tools[0].function.parameters.properties.mode.enum=['fast','source'];
  assert.deepEqual(restricted,short);
  return design.arms.map(arm=>{
   const body=structuredClone(arm.startsWith('full')?full:short);
   body.messages[1]=arm.endsWith('Dir')?full.messages[1]:short.messages[1];
   const wire=JSON.stringify(body);
   assert.ok(Buffer.byteLength(wire)<24000&&body.model===design.model&&body.max_tokens===190&&body.temperature===0&&body.reasoning_effort==='none');
   assert.doesNotMatch(wire,/\/Users\/|\/var\/folders|\/tmp\/|未授权材料|秘密手册|src_manual|M-[a-f0-9]{16}|<recalled_memory>/u);
   const id=hash(JSON.stringify([design.seed,phase,q.id,rep,arm])).slice(0,18);
   return {id,q,arm,rep,wire};
  });
 }).sort((x,y)=>x.id.localeCompare(y.id));
 assert.equal(set.length,phase==='pilot'?4:120);return set;
}
function classify(t,reply){
 const calls=reply.message?.tool_calls??[];
 let arg;
 if(calls.length===1&&calls[0].function.name==='SearchMemory'){
  try{arg=JSON.parse(calls[0].function.arguments);}catch{arg=null;}
 }
 const mode=arg?.mode??(arg?'fast':'none');
 const query=typeof arg?.query==='string'?arg.query:'';
 const compact=query.replace(/\s+/gu,'');
 const first=compact.includes(t.q.title),second=compact.includes(t.q.other);
 return {mode,query,first,second,both:mode==='fast'&&first&&second};
}
async function generate(){
 const trial=tasks('pilot'),data=tasks('live');
 if(step==='plan'){console.log(JSON.stringify({trial:trial.length,main:data.length,version:hash(read(plan))}));return;}
 const rows=step==='pilot'?trial:data;
 if(step==='live'){
  const pre=readRows(file('pilot'));
  assert.equal(pre.length,4);assert.ok(pre.every(r=>!r.failed&&r.usage));
 }
 const output=file(step);
 assert.ok(!fs.existsSync(output),'fresh experiment directory required');
 let cursor=0,errors=0;
 async function worker(){
  while(cursor<rows.length&&errors<6){
   const t=rows[cursor++],start=Date.now();
   const res=await fetch(design.url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:t.wire,signal:AbortSignal.timeout(90000)});
   assert.equal(res.status,200);
   const r=await res.json();assert.equal(r.model,design.model);assert.ok(r.usage);
   const result=r.choices[0],failed=!['stop','tool_calls'].includes(result.finish_reason);
   if(failed)errors++;
   fs.appendFileSync(output,JSON.stringify({id:t.id,request:hash(t.wire),input:JSON.parse(t.wire),ms:Date.now()-start,result,failed,usage:r.usage})+'\n');
  }
 }
 await Promise.all(Array.from({length:4},worker));
 assert.equal(readRows(output).length,rows.length);
 console.log(JSON.stringify({step,cursor,errors}));
}
function report(){
 const data=tasks('live');
 const blinded=readRows(file('live')).map(r=>{
  const t=data.find(x=>x.id===r.id);
  assert.equal(hash(t.wire),r.request);assert.equal(t.wire,JSON.stringify(r.input));
  return {id:r.id,...classify(t,r.result),failed:r.failed,usage:r.usage};
 }).sort((a,b)=>a.id.localeCompare(b.id));
 assert.equal(new Set(blinded.map(t=>t.id)).size,120);
 save(file('marks'),blinded.map(t=>JSON.stringify(t)).join('\n')+'\n');
 const rows=blinded.map(r=>{const t=data.find(y=>y.id===r.id);return {...r,project:t.q.id,arm:t.arm,rep:t.rep};});
 save(file('groups'),rows.map(t=>JSON.stringify(t)).join('\n')+'\n');
 const total=(a,f)=>a.reduce((n,x)=>n+Number(f(x)),0);
 const stats=design.arms.map(arm=>{
  const a=rows.filter(x=>x.arm===arm);
  return {arm,n:a.length,first:total(a,x=>x.first),both:total(a,x=>x.both&&!x.failed),
   fast:total(a,x=>x.mode==='fast'),errors:total(a,x=>x.failed),input:total(a,x=>x.usage.prompt_tokens),output:total(a,x=>x.usage.completion_tokens)};
 });
 let seed=design.seed;
 const rand=()=>(seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296;
 const mean=a=>Number((a.reduce((s,x)=>s+x,0)/a.length).toFixed(2));
 const effects={};
 for(const e of design.effects){
  const [a,b]=e.split('-');
  const d=Array.from({length:10},(_,j)=>{
   const score=arm=>total(rows.filter(r=>r.project===j&&r.arm===arm),x=>x.both&&!x.failed);
   return 100*(score(a)-score(b))/3;
  });
  const trials=Array.from({length:design.bootstrap},()=>mean(d.map(()=>d[Math.floor(rand()*d.length)]))).sort((x,y)=>x-y);
  effects[e]=[mean(d),trials[249],trials[9749]];
 }
 console.log(JSON.stringify({stats,effects},null,2));
}
if(step==='report')report();
else generate().catch(e=>{console.error(e);process.exitCode=1;});
