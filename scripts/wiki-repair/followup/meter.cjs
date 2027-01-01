// W25 每次实际生成或计算都与该子进程留下的调用清单核对。故障发生前的准备调用独立于被测任务。
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const root=process.env.EV;
const files=process.argv.slice(2);
if(!files.length)files.push('recovery-live');
function read(file,suffix){
 return readFileSync(join(root,file+suffix),'utf8').split('\n').filter(l=>l.startsWith('{')).map(JSON.parse);
}
const data=files.flatMap(f=>read(f,'.ndjson')),calls=files.flatMap(f=>read(f,'.log'));
assert.equal(data.length,32);
assert.equal(new Set(data.map(r=>r.kind+'/'+r.step)).size,32);
const all=data.flatMap(r=>r.measuredAll.map((c,index)=>({kind:r.kind,step:r.step,role:c.role,stage:c.stage,...c.usage,
 preparation:index<r.measuredAll.length-r.attempts.length})));
assert.equal(all.length,calls.length);
for(const r of data){
 assert.deepEqual(r.measuredAll.slice(-r.attempts.length),r.attempts);
 assert.equal(r.remaining,0);
 assert.equal(r.retry,false);
}
for(const row of all){
 const i=calls.findIndex(c=>['kind','step','role','stage','model','ms','stop'].every(t=>row[t]===c[t])&&JSON.stringify(c.usage)===JSON.stringify(row.usage));
 assert.ok(i!==-1,JSON.stringify(row));
 calls.splice(i,1);
}
const freq=arr=>arr.reduce((m,key)=>{m[key]=(m[key]??0)+1;return m;},{});
const totals=arr=>{
 const sum=k=>arr.every(t=>Number.isSafeInteger(t.usage[k]))?arr.reduce((n,t)=>n+t.usage[k],0):null;
 return {requests:arr.length,input:sum('prompt_tokens'),output:sum('completion_tokens'),total:sum('total_tokens'),ms:arr.reduce((n,t)=>n+t.ms,0),
  stop:freq(arr.map(t=>t.stop??'embedding')),model:freq(arr.map(t=>t.model))};
};
const groups=(arr,key)=>Object.fromEntries([...new Set(arr.map(r=>r[key]))].map(k=>[k,totals(arr.filter(r=>r[key]===k))]));
const tasks=all.filter(r=>!r.preparation);
const unknown=data.filter(r=>r.after.dispatch_outcome==='unknown');
assert.ok(unknown.every(r=>r.attempts.filter(a=>a.stage===r.kind).length===1));
console.log(JSON.stringify({rows:freq(data.map(r=>r.kind)),after:freq(data.map(r=>r.after.status)),unknown:unknown.length,
 released:data.flatMap(r=>r.entries).filter(x=>x.outcome==='released').length,
 totals:groups(all,'model'),preparation:groups(all.filter(r=>r.preparation),'stage'),task:groups(tasks,'stage'),
 taskRoles:groups(tasks,'role'),recovered:data.map(r=>({kind:r.kind,step:r.step,attempts:r.attempts.length,calls:r.measuredAll.length,status:r.after.status,
  result:r.after.dispatch_outcome,remaining:r.remaining}))},null,2));
