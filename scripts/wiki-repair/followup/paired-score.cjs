// 原生工具补充试验。先打散组名，逐次在最后一轮重建证据，再按项目配对。
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const root=process.env.EV,stage=process.argv[2]??'live';
assert.ok(['live','pilot','dry'].includes(stage));
const prefix='paired-'+stage;
const input=fs.readFileSync(join(root,prefix+'.ndjson'),'utf8').trimEnd().split('\n').map(JSON.parse);
const seed=729694,repeat=stage==='live'?3:1;
assert.equal(input.length,stage==='live'?120:4);
const map=new Map();
const blind=input.map(r=>{
 const number=hash('masked'+r.uid).slice(0,16);
 const delivered=r.turns.at(-1).body.messages.filter(m=>m.role==='tool').flatMap(m=>JSON.parse(m.content).items??[]);
 const cards=r.key.map((id,i)=>delivered.some(v=>v.id===id&&v.text===r.values[i]));
 assert.equal(cards.filter(Boolean).length,r.received);
 map.set(number,r);
 return {number,question:r.question,key:r.key,values:r.values,expected:r.expected,answer:r.answer,cards,failure:r.failure};
}).sort((a,b)=>a.number.localeCompare(b.number));
assert.equal(map.size,input.length);
const marks=blind.map(b=>{
 const [val,ids,...extra]=b.answer.split('|');
 const refs=ids?.split(',')??[];
 const values=val===b.expected.join('、');
 const citations=!extra.length&&refs.length===2&&b.key.every(id=>refs.includes(id));
 const both=b.cards.every(Boolean);
 const ok=values&&citations&&both&&!b.failure;
 return {number:b.number,values,citations,both,ok,failure:b.failure??(!both?'缺材料':!values?'答案值':!citations?'引文':'')};
});
function archive(name,rows){fs.writeFileSync(join(root,prefix+'-'+name+'.ndjson'),rows.map(x=>JSON.stringify(x)).join('\n')+'\n');}
archive('blind',blind);
archive('marks',marks);
const sum=a=>a.reduce((x,y)=>x+y,0),mean=a=>sum(a)/a.length;
const freq=rows=>{
 const c={};for(const x of rows)c[x]=(c[x]??0)+1;
 return c;
};
const records=marks.map(m=>{
 const r=map.get(m.number);
 const actions=r.turns.flatMap(t=>t.message.tool_calls??[]).map(c=>{
  try{
   const input=JSON.parse(c.function.arguments);
   return input.mode==='detail'?input.id===r.entry?'first-page':input.id===r.peer?'second-page':'other-page':(input.mode??'fast');
  }catch{return 'malformed';}
 });
 const usage=k=>sum(r.turns.map(t=>t.usage?.[k]??0));
 return {...m,id:r.id,arm:r.arm,rep:r.rep,uid:r.uid,dep:r.dependency,first:actions[0]??'none',actions:actions.join('→'),
  ms:r.ms,calls:r.turns.length,queries:actions.length,in:usage('prompt_tokens'),out:usage('completion_tokens')};
});
archive('scores',records);
let rng=seed;
const random=()=>((rng=Math.imul(rng,1664525)+1013904223>>>0)/4294967296);
const keys=['both','values','citations','ok','calls','queries','in','out','ms'];
function analyze(rows){
 const ids=[...new Set(rows.map(r=>r.id))];
 const stats={};
 for(const arm of ['guide','plain']){
  const data=rows.filter(r=>r.arm===arm);
  assert.equal(data.length,ids.length*repeat);
  stats[arm]={n:data.length,...Object.fromEntries(keys.map(k=>[k,sum(data.map(r=>Number(r[k])))])),
   first:freq(data.map(r=>r.first)),actions:freq(data.map(r=>r.actions)),failure:freq(data.map(r=>r.failure||'ok'))};
 }
 for(const k of ['ok','both','values','citations']){
  const differences=ids.map(id=>{
   const get=arm=>{
    const rowsFor=rows.filter(x=>x.id===id&&x.arm===arm);
    assert.equal(new Set(rowsFor.map(r=>r.rep)).size,repeat);
    return mean(rowsFor.map(r=>Number(r[k])));
   };
   return get('guide')-get('plain');
  });
  const samples=Array.from({length:10000},()=>mean(ids.map(()=>differences[Math.floor(random()*ids.length)]))).sort((a,b)=>a-b);
  stats[k]={n:ids.length,mean:mean(differences),lower:samples[250],upper:samples[9749]};
 }
 return stats;
}
const result={seed,all:analyze(records),depends:analyze(records.filter(x=>x.dep)),independent:analyze(records.filter(x=>!x.dep))};
console.log(JSON.stringify(result,null,2));
