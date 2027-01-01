// 盲号按值、签发记录和模型最后一轮实际收到的原件判分。仅在评分后再接回组名。
const {readFileSync,existsSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const assert=require('node:assert/strict');
const {hash}=require('./design.cjs');
const stage=process.argv[2],prefix=join(process.env.EV,'current',stage);
assert.ok(['dry','pilot','check','live'].includes(stage));
const main=['check','live'].includes(stage),real=['pilot','live'].includes(stage);
const records=readFileSync(prefix+'.ndjson','utf8').trim().split('\n').map(JSON.parse);
function save(suffix,body){
 const p=prefix+'-'+suffix+'.ndjson',data=body.map(t=>JSON.stringify(t)).join('\n')+'\n';
 if(existsSync(p))assert.equal(readFileSync(p,'utf8'),data);
 else writeFileSync(p,data,{flag:'wx'});
}
const key=r=>hash('turn-v1'+r.key).slice(0,16);
const results=records.map(r=>{
 assert.equal(r.attempts,r.turns.length);
 for(const t of r.turns){
  assert.equal(t.bytes,Buffer.byteLength(JSON.stringify(t.body)));
  assert.ok(!real||t.usage);
 }
 const replies=r.turns.at(-1).body.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
 const detail=r.proof.map(({id,ref},i)=>{
  const found=p=>p.items.some(x=>x.id===id&&x.text===r.q.values[i]&&x.refs.includes(ref));
  const hit=replies.some(found);
  const source=replies.some(p=>found(p)&&p.excerpt?.ref===ref&&p.excerpt.text===r.q.values[i]);
  return {id,hit,source};
 });
 return {number:key(r),question:r.q.question,expected:r.q.expected,detail,answer:r.answer,error:r.error};
}).sort((a,b)=>a.number.localeCompare(b.number));
assert.equal(results.length,main?120:4);
save('blind',results);
const marks=results.map(({number,expected,detail,answer,error})=>{
 const [text,refs,...extra]=answer.split('|');
 const ids=refs?.split(',')??[];
 const cited=!extra.length&&ids.length===detail.length&&detail.every(r=>ids.includes(r.id));
 const hit=detail.every(r=>r.hit);
 const evidence=hit&&(detail.length===2||detail[0].source);
 const exact=text===expected;
 const ok=!error&&evidence&&exact&&cited;
 return {number,hit,evidence,exact,cited,ok,error};
});
save('marks',marks);
const byKey=new Map(records.map(r=>[key(r),r]));
assert.equal(byKey.size,records.length);
const scores=marks.map(t=>{
 const r=byKey.get(t.number);
 const tokens=k=>r.turns.reduce((n,s)=>n+(s.usage?.[k]??0),0);
 const modes=r.turns.flatMap(s=>s.choice.message.tool_calls??[]).map(c=>{
  try{return JSON.parse(c.function.arguments)?.mode??'fast';}catch{return 'invalid';}
 });
 return {...t,arm:r.arm,project:r.q.id,kind:r.q.other?'pair':'quote',rep:r.rep,document:!!r.q.doc,depends:!!r.q.depends,
  modes,calls:r.attempts,input:tokens('prompt_tokens'),output:tokens('completion_tokens')};
});
save('scores',scores);
let seed=619453;
const random=()=>(seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296;
function total(g,k){return g.reduce((s,x)=>s+Number(x[k]),0);}
const summary={};
for(const kind of ['pair','quote']){
 const q=scores.filter(t=>t.kind===kind);
 const groups=['B','D0'].map(a=>q.filter(t=>t.arm===a));
 const totals=groups.map(g=>({arm:g[0].arm,n:g.length,errors:g.filter(x=>x.error).length,
  firstFast:g.filter(x=>x.modes[0]==='fast').length,page:g.filter(x=>x.modes.includes('detail')).length,
  ...Object.fromEntries(['calls','hit','evidence','exact','cited','ok','input','output'].map(k=>[k,total(g,k)]))}));
 const diff={};
 for(const k of ['evidence','ok']){
  const delta=[...new Set(q.map(t=>t.project))].map(id=>{
   const [b,d]=groups.map(g=>g.filter(t=>t.project===id));
   assert.equal(d.length,main?3:1);assert.equal(b.length,d.length);
   return 100*(total(d,k)-total(b,k))/d.length;
  });
  assert.equal(delta.length,main?10:1);
  const mean=a=>Number((a.reduce((n,x)=>n+x,0)/a.length).toFixed(2));
  const sample=Array.from({length:10000},()=>mean(delta.map(()=>delta[Math.floor(random()*delta.length)]))).sort((a,b)=>a-b);
  diff[k]=[mean(delta),sample[249],sample[9749]];
 }
 summary[kind]={totals,diff};
}
console.log(JSON.stringify(summary,null,2));
if(!real)assert.ok(scores.every(t=>t.ok));
