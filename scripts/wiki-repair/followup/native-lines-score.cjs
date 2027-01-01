// 正确原文、可核对位置和抄写字符分别判定。重复按同一记录加同一原件定位统计。
const {readFileSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const assert=require('node:assert/strict');
const {hash}=require('./design.cjs');
const stage=process.argv[2];
assert.ok(['pilot','live','dry'].includes(stage));
const root=join(process.env.EV,'native-lines'),prefix=join(root,'paired-'+stage);
const read=file=>readFileSync(file,'utf8');
const protocol=JSON.parse(read(join(root,'protocol.json')));
assert.equal(hash(read(__filename)),protocol.scorer);
const input=read(prefix+'.ndjson').trimEnd().split('\n').map(JSON.parse);
const formal=stage==='live',n=formal?20:2,reps=formal?3:1;
assert.equal(input.length,n*reps*2);
const index=new Map(),samples=input.map(r=>{
 const number=hash('original'+r.uid).slice(0,16);
 if(formal){
  const q=protocol.items.find(i=>i.id===r.id);
  assert.equal(q.question,r.question);assert.equal(q.x,r.expected[0]);
 }
 index.set(number,r);
 const result=r.turns.at(-1).body.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
 return {number,question:r.question,answer:r.answer,expected:r.expected[0],id:r.key[0],result,failure:r.failure};
}).sort((a,b)=>a.number.localeCompare(b.number));
assert.equal(index.size,input.length);
const marks=samples.map(b=>{
 const contains=t=>t.items?.some(c=>c.id===b.id&&c.text===b.expected);
 const sent=b.result.some(contains);
 const original=b.result.some(t=>t.status==='ok'&&t.excerpt?.text===b.expected&&t.items?.some(c=>c.id===b.id&&c.refs.includes(t.excerpt.ref)));
 const [text,id,...more]=b.answer.split('|'),exact=text===b.expected,citation=id===b.id&&!more.length;
 return {number:b.number,sent,original,exact,citation,ok:!!(sent&&original&&exact&&citation&&!b.failure)};
});
const sum=a=>a.reduce((n,t)=>n+t,0);
const scores=marks.map(m=>{
 const r=index.get(m.number);
 const actions=r.turns.flatMap(t=>t.message.tool_calls??[]).map(c=>{try{return JSON.parse(c.function.arguments);}catch{return {mode:'invalid'};}});
 const locators=actions.filter(a=>a.mode==='source').map(a=>a.id+'/'+a.ref);
 const usage=k=>sum(r.turns.map(t=>t.usage?.[k]??0));
 return {...m,id:r.id,rep:r.rep,arm:r.arm,dep:r.dependency,attempted:locators.length>0,repeated:locators.length!==new Set(locators).size,
  actions:actions.map(a=>a.mode??'fast').join('→'),first:actions.length?actions[0].mode??'fast':'none',queries:actions.length,calls:r.turns.length,
  input:usage('prompt_tokens'),output:usage('completion_tokens'),ms:r.ms,error:r.failure??null};
});
for(const [k,rows] of Object.entries({blind:samples,marks,scores}))writeFileSync(prefix+'-'+k+'.ndjson',rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
const freq=arr=>arr.reduce((m,key)=>{m[key]=(m[key]??0)+1;return m;},{});
const stats={};
for(const arm of ['guide','plain']){
 const a=scores.filter(s=>s.arm===arm);
 assert.equal(a.length,n*reps);
 const totals=Object.fromEntries(['sent','attempted','original','exact','citation','ok','repeated','queries','calls','input','output','ms'].map(k=>[k,sum(a.map(s=>Number(s[k])))]));
 stats[arm]={n:a.length,...totals,first:freq(a.map(s=>s.first)),actions:freq(a.map(s=>s.actions)),errors:freq(a.map(s=>s.error??'none'))};
}
const ids=[...new Set(scores.map(s=>s.id))];assert.equal(ids.length,n);
let seed=protocol.seed;
const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
for(const k of ['ok','original','exact','citation','repeated']){
 const diffs=ids.map(id=>{
  const get=arm=>{
   const set=scores.filter(s=>s.id===id&&s.arm===arm);
   assert.equal(new Set(set.map(s=>s.rep)).size,reps);
   return sum(set.map(s=>Number(s[k])))/reps;
  };
  return get('guide')-get('plain');
 });
 const res=Array.from({length:protocol.bootstrap},()=>sum(ids.map(()=>diffs[Math.floor(random()*n)]))/n).sort((a,b)=>a-b);
 stats[k]={mean:sum(diffs)/n,lower:res[250],upper:res[9749]};
}
if(stage==='dry')assert.equal(stats.guide.ok+stats.plain.ok,4);
console.log(JSON.stringify(stats,null,2));
