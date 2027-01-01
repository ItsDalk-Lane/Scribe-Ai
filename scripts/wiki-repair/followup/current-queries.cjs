// 事后定位：固定已实际执行过的第一轮查询，交换搜索组。只取材，不调用模型，不覆盖正式答卷。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const {spawnSync}=require('node:child_process');
const {hash}=require('./design.cjs');
const root=join(process.env.EV,'current');
const codefile=join(__dirname,'current.cjs');
const read=file=>fs.readFileSync(file,'utf8');
const rows=p=>read(p).trim().split('\n').map(JSON.parse);
const plan=JSON.parse(read(join(root,'plan.json')));
assert.equal(hash(read(codefile)),plan.driver);
const trial=fs.mkdtempSync(join(process.env.WORK,'first-search-'));
const original=rows(join(root,'live.ndjson')).filter(r=>r.q.other);
assert.equal(original.length,60);
const first=r=>JSON.parse(r.turns[0].choice.message.tool_calls[0].function.arguments);
const requests=original.flatMap((r,i)=>['B','D0'].map(arm=>{
 const input=first(r);
 assert.equal(input.mode??'fast','fast');
 return {q:r.q,arm,key:r.key,rep:r.rep,i,input};
}));
fs.writeFileSync(join(trial,'first.json'),JSON.stringify(requests));
const file=join(trial,'swap.cjs');
const originalCode=read(codefile);
function swap(code,left,right,replacement){
 const i=code.indexOf(left),j=code.indexOf(right,i+left.length);
 assert.ok(i>=0&&j>i);return code.slice(0,i)+replacement+'\n'+code.slice(j);
}
const prep=swap(originalCode,'const tasks=cases.flatMap','async function bundle(arm)',"const tasks=JSON.parse(read(join(process.env.WORK,'first.json')));");
const replay=swap(prep,'   if(real){','    choice={message:{content:\'\',tool_calls:',"   assert.equal(real,false);if(!used){\n    const input=task.input;")
 .replaceAll('__dirname','process.env.FIX').replace("require('./design.cjs')","require(join(process.env.FIX,'design.cjs'))");
assert.ok(!replay.includes('await api.local('));
fs.writeFileSync(file,replay);
const test=spawnSync(process.execPath,[file,'check'],{encoding:'utf8',env:{...process.env,WORK:trial,EV:trial,FIX:__dirname,NODE_PATH:join(process.cwd(),'node_modules')}});
assert.equal(test.status,0,test.stderr);
const actual=JSON.parse(read(join(trial,'current','plan.json')));
assert.deepEqual(actual.bundles,plan.bundles);
const outputs=rows(join(trial,'current','check.ndjson'));
assert.equal(outputs.length,120);
function returned(r){
 const messages=r.turns[1].body.messages.filter(m=>m.role==='tool');
 assert.equal(messages.length,1);
 const result=JSON.parse(messages[0].content);
 return {cards:result.items.map(x=>x.text),hits:r.q.values.map(t=>result.items.some(x=>x.text===t))};
}
const audit=original.map((r,i)=>{
 const match=outputs.filter(t=>t.i===i);
 assert.equal(match.length,2);
 for(const m of match){assert.deepEqual(first(m),first(r));assert.ok(!m.error);}
 const b=returned(match.find(t=>t.arm==='B')),d=returned(match.find(t=>t.arm==='D0')),actual=returned(r);
 const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
 return {id:hash('turn-v1'+r.key).slice(0,16),project:r.q.id,group:r.arm,query:first(r).query,both:first(r).query.includes(r.q.other),
  afterSpaceRemoval:[r.q.title,r.q.other].every(name=>first(r).query.replace(/\s+/gu,'').includes(name)),
  sameCards:same([...b.cards].sort(),[...d.cards].sort()),
  steps:r.attempts-1,b,d,actual,consistent:same(actual.hits,(r.arm==='B'?b:d).hits),match:same(b.hits,d.hits),order:same(b.cards,d.cards)};
});
const count=f=>audit.filter(f).length;
const summary={libraries:outputs.length,queries:audit.length,originalMatched:count(x=>x.consistent),sameEvidence:count(x=>x.match),sameOrder:count(x=>x.order),
 literalSecond:count(x=>x.both),bothTitles:count(x=>x.afterSpaceRemoval),sameCards:count(x=>x.sameCards),bothFacts:count(x=>x.actual.hits.every(Boolean)),secondCall:count(x=>x.steps===2),
 splitAndWholeMismatch:count(x=>x.afterSpaceRemoval!==x.actual.hits.every(Boolean)),
 unnecessarySecondCall:count(x=>x.steps===2&&x.actual.hits.every(Boolean))};
console.log(JSON.stringify({summary,bundles:actual.bundles,audit},null,2));
