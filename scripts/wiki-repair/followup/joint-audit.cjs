// 逐对还原开场。分别报告去掉临时编号后顺序一致、以及只看目录集合的一致次数。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const [,,stage,folder='joint']=process.argv;
assert.ok(['dry','pilot','check','live'].includes(stage));
const main=['check','live'].includes(stage),real=['pilot','live'].includes(stage);
const read=name=>fs.readFileSync(join(process.env.EV,folder,name),'utf8');
const plan=JSON.parse(read('plan.json')),records=read(stage+'.ndjson').trim().split('\n').map(JSON.parse);
const pairs=new Map(),bodies=[];
let largest=0,calls=0,output=0,input=0;
assert.equal(records.length,main?240:12);
for(const r of records){
 const id=[r.arm,r.q.id,r.rep].join('-');
 const version=r.version==='new'?plan.candidate:plan.standard;
 for(const t of r.turns){
  calls++;
  const wire=JSON.stringify(t.body);
  assert.equal(Buffer.byteLength(wire),t.bytes);
  assert.ok(t.bytes<24000&&t.body.max_tokens===190&&t.body.temperature===0&&t.body.reasoning_effort==='none');
  largest=Math.max(largest,t.bytes);
  assert.equal(t.body.model,plan.model);
  assert.doesNotMatch(wire,/\/Users\/|\/var\/folders|\/tmp\/|未授权材料/u);
  if(t.body.tools){
   const tool=t.body.tools[0].function;
   assert.equal(tool.description.split(version).length,2);
   assert.ok(!tool.description.includes(version===plan.standard?plan.candidate:plan.standard));
  }
  if(real){
   assert.ok(t.usage.completion_tokens<=190);
   output+=t.usage.completion_tokens;input+=t.usage.prompt_tokens;
  }
 }
 assert.equal(r.attempts,r.turns.length);
 const normalized=JSON.stringify(r.turns[0].body).replace(version,plan.standard).replace(/T[a-f0-9]{16}/gu,'TT');
 const item=JSON.parse(normalized);
 const sorted=item.messages[1].content.split('\n');
 const titles=sorted.filter(line=>line.endsWith('｜TT'));
 assert.equal(titles.length,r.arm==='B'?0:r.q.values.length);
 if(titles.length)sorted.splice(3,titles.length,...[...titles].sort());
 item.messages[1].content=sorted.join('\n');
 const pair=pairs.get(id)??{};
 assert.ok(!pair[r.version]);
 pair[r.version]={normalized:hash(normalized),sorted:hash(JSON.stringify(item)),facts:hash(JSON.stringify(r.q)),first:titles[0]?.split('｜')[0]===r.q.title};
 pairs.set(id,pair);
}
for(const [id,{old:o,new:n}]of pairs){
 assert.equal(o.sorted,n.sorted);assert.equal(o.facts,n.facts);
 bodies.push({id,identical:o.normalized===n.normalized,bothFirst:o.first&&n.first,old:o.normalized,new:n.normalized});
}
const rebuilt=records.reduce((s,r)=>s+(r.discarded??0),0);
const planned=records.filter(r=>r.arm==='D0'&&r.q.other);
if(folder==='joint'){
 assert.ok(bodies.every(r=>r.identical));
 for(const r of planned){
  const before=r.turns[0].body.messages[1].content.split('\n').find(line=>line.includes('｜'));
  assert.equal(before.split('｜')[0],(r.q.id+r.rep)%2===0?r.q.title:r.q.other);
 }
}
const summary={rebuilt,calls,largest,input,output,pairs:bodies.length,matchedContents:bodies.length,matchedOrder:bodies.filter(r=>r.identical).length};
assert.ok(calls<=records.length*4);
console.log(JSON.stringify({summary,bodies},null,2));
