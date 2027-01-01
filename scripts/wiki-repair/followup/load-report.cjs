// 每列的 P95 使用最近秩，所有冷启动与稳定期分开。模型的实际账按调用逐次相加。
const fs=require('node:fs'),assert=require('node:assert/strict');
const [,,path,model]=process.argv;
function read(f){
 const records=fs.readFileSync(f,'utf8').trim().split('\n').map(r=>JSON.parse(r));
 assert.equal(records.length,24);
 return records;
}
const rows=read(path),live=model?read(model):[];
const sum=a=>a.reduce((v,x)=>v+x,0),fixed=n=>Math.round(n*1000)/1000;
const stat=a=>{
 const sorted=[...a].sort((x,y)=>x-y);assert.ok(sorted.length);
 return {n:sorted.length,p50:fixed(sorted[Math.ceil(sorted.length*.5)-1]),p95:fixed(sorted[Math.ceil(sorted.length*.95)-1])};
};
const stats=(a,cols)=>Object.fromEntries(cols.map(k=>[k,stat(a.map(r=>r[k]))]));
function usage(a){
 const tokens=k=>sum(a.map(r=>r.usage[k]));
 const cache=a.map(r=>r.usage.prompt_tokens_details?.cached_tokens);
 return {n:a.length,in:tokens('prompt_tokens'),out:tokens('completion_tokens'),total:tokens('total_tokens'),cached:cache.every(Number.isInteger)?sum(cache):null,
  truncated:a.filter(x=>x.finish_reason!=='stop').length,ms:a.length?stat(a.map(r=>r.ms)):null};
}
const arms=['B','D0','D'],geometries=[...new Set(rows.map(r=>r.style))];assert.equal(geometries.length,8);
const grouped=(a,fn)=>Object.fromEntries([...new Set(a.map(fn))].map(k=>[k,usage(a.filter(x=>fn(x)===k))]));
const times=(rows,metric)=>stat(rows.map(metric));
const delta=(a,b)=>fixed(100*(a/b-1));
function local(records,cold){
 const values=records.flatMap(r=>r.samples.filter(s=>s.cold===cold));
 const result={};
 for(const a of arms){
  const samples=values.filter(s=>s.arm===a);
  if(a!=='B')assert.deepEqual(samples.map(s=>s.index),values.filter(s=>s.arm==='B').map(s=>s.index));
  result[a]={...stats(samples,['fast','all','pack','size','fastReads','fastRows','reads','rows','ops']),
   neighbours:sum(samples.map(s=>s.extra)),noise:sum(samples.map(s=>s.noise))};
 }
 for(const key of ['fast','all']){
  const p95=arm=>result[arm][key].p95;
  result[key]={DvsB:delta(p95('D'),p95('B')),DvsD0:delta(p95('D'),p95('D0')),D0vsB:delta(p95('D0'),p95('B'))};
 }
 return result;
}
function models(records){
 const authors=records.flatMap(r=>r.background),questions=records.flatMap(r=>r.answers);
 assert.equal(questions.length,records.length*9);
 const full=usage(authors);
 const report={background:full,stages:grouped(authors,x=>x.stage),when:grouped(authors,x=>x.rev),
  firstReady:times(records,x=>x.firstReady),published:times(records,x=>x.initial.published),
  writing:times(records,x=>x.phases.build.ms),maintenance:times(records,x=>x.phases.refresh.ms+x.phases.repair.ms)};
 for(const a of arms){
  const items=questions.filter(s=>s.arm===a);
  const ok=items.filter(s=>s.ok).length;
  const foreground=usage(items);
  const total=foreground.total+(a==='B'?0:full.total);
  const statsOf=items=>({n:items.length,hit:items.filter(s=>s.hit).length,ok:items.filter(s=>s.ok).length,...stats(items,['local','full','ms','bytes'])});
  report[a]={...statsOf(items),cold:statsOf(items.filter(x=>x.rev==='initial')),warm:statsOf(items.filter(x=>x.rev!=='initial')),
   when:grouped(items,s=>s.rev),foreground,total,perQuestion:fixed(total/items.length),perQualified:ok?fixed(total/ok):null};
 }
 return report;
}
function details(records){
 const groups={};
 for(const phase of Object.keys(records[0].phases))groups[phase]=stats(records.map(r=>r.phases[phase]),['ms','reads','rows','writes','changes','calls','diskRead','diskWritten']);
 return {count:records.length,firstReady:times(records,r=>r.firstReady),phases:groups,
  io:stats(records.map(r=>r.io),['reads','rows','writes','changes','diskRead','diskWritten']),
  correction:times(records,r=>r.affected[0]),withdrawalAndCorrection:times(records,r=>r.affected[1]),
  coverage:records.map(r=>[r.initial,r.final].map(v=>({...v,versions:undefined,ratio:fixed(v.ratio)}))),
  cold:local(records,true),warm:local(records,false)};
}
for(const row of [...rows,...live]){
 assert.ok(row.initial.unique===100&&row.final.unique===95&&!row.initial.dead&&!row.final.dead);
 if(!row.live)assert.ok([198,450].includes(row.samples.length));
}
const output={geometries,bench:{},qa:{}};
for(const key of [...geometries,'all']){
 const filter=rows=>key==='all'?rows:rows.filter(r=>r.style===key);
 output.bench[key]=details(filter(rows));
 if(model)output.qa[key]=models(filter(live));
}
console.log(JSON.stringify(output,null,2));
