// 从实际请求独立重算字节与包装开销。分开记录失效提示、经签发的结果与服务端整包用量。
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {hash}=require('./design.cjs');
const lines=fs.readFileSync(process.argv[2],'utf8').split('\n').filter(s=>s.startsWith('native-wiki ')).map(s=>JSON.parse(s.slice(12)));
const events=k=>lines.filter(r=>r.event===k);
const requests=events('request');
const replies=events('task'),pages=events('page');
const sum=a=>a.reduce((x,y)=>x+y,0);
function usage(list){
 const tokens=k=>sum(list.map(r=>r.usage[k]));
 return {calls:list.length,input:tokens('prompt_tokens'),output:tokens('completion_tokens'),bytes:sum(list.map(r=>r.bytes))};
}
for(const r of requests){
 assert.ok(r.real&&r.usage);
 assert.equal(hash(JSON.stringify(r.body)),r.hash);
 assert.equal(Buffer.byteLength(JSON.stringify(r.body)),r.bytes);
 assert.ok(!JSON.stringify(r.body).includes('未授权材料'));
}
const stats={calls:0,checked:0,receipts:0,stale:0,staleEstimate:0,signedEstimate:0};
function audit(request,ledger){
 stats.calls++;
 const sent=request.body.messages.filter(m=>m.role==='tool').map(t=>{
  const data=JSON.parse(t.content);
  const bytes=Buffer.byteLength(t.content),tokens=Math.ceil(bytes/2)+16;
  return {status:data.status,bytes,tokens,items:data.items.length};
 });
 const counted=[];
 for(const t of sent){
  if(t.status==='stale'){stats.stale++;stats.staleEstimate+=t.tokens;}
  else{stats.receipts++;stats.signedEstimate+=t.tokens;counted.push(t);}
 }
 assert.deepEqual(ledger.map(x=>x[0]),counted.map(x=>x.tokens));
 for(const [i,t] of ledger.entries())if(t[1])assert.equal(counted[i].items,t[1].members);
 stats.checked++;
 return {bytes:request.bytes,prompt:request.usage.prompt_tokens,completion:request.usage.completion_tokens,sent,ledger};
}
const tasks=replies.map(t=>{
 const list=requests.filter(x=>x.stage==='agent'&&x.kind===t.kind&&x.layout===t.layout);
 assert.equal(t.requests,t.attempts);
 assert.ok(t.hits<=1);
 assert.equal(list.length,t.requests);
 const trace=list.map((r,i)=>audit(r,t.audit[i].tools));
 const source=list.flatMap(r=>r.output.tool_calls??[]).map(c=>JSON.parse(c.function.arguments));
 const actual=list.at(-1).body.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
 const cards=actual.flatMap(m=>m.items),ids=new Set(cards.map(x=>x.id));
 const content=actual.flatMap(m=>[m.detail,m.excerpt?.text,...m.items.map(i=>i.text)]).join('\n');
 const required={confirmed:['已决定周六执行。','最终已选定白色。','周五已交付。','更换纸盒后复验通过。'],state:['未决定执行日期。','提案选用白色。','预计周五交付。','尝试更换纸盒后尚未复验。'],
  continue:['雨天仅用红帆。','晴天只挂绿帆。','尝试更换纸盒后尚未复验。'],past:['苍兰厅改在二楼。']};
 const evidence=t.kind==='source'?t.verbatim.length===2:t.kind==='miss'?actual.some(x=>x.status==='empty')&&cards.length===0:
   required[t.kind].every(v=>content.includes(v));
 return {group:t.layout,kind:t.kind,status:t.status,answer:t.answer,usage:usage(list),hit:t.hits,evidence,unique:ids.size,
  actions:source.map(s=>s.mode??'fast'),receipts:t.receipts,trace};
});
const extension=events('extension')[0];
if(extension){
 const final=requests.find(r=>r.kind==='one-hop'&&r.stage==='agent');
 const trace=audit(final,extension.audit.at(-1).map(t=>[t.tokens,t.counts]));
 assert.deepEqual(trace.sent.map(t=>t.bytes),extension.bytes);
 assert.deepEqual([...extension.counted].sort(),[...extension.ids].sort());
 extension.trace=trace;
}
const result={summary:{...usage(requests),writer:usage(requests.filter(r=>r.stage==='wiki')),ledger:stats,
 tasks:tasks.length,evidence:tasks.filter(t=>t.evidence).length,done:tasks.filter(t=>t.status==='done').length,
 actions:sum(tasks.map(t=>t.actions.length)),invalid:sum(tasks.map(t=>t.receipts.filter(s=>s==='stale').length))},
 pages:pages.map(t=>({layout:t.layout,serial:t.serial,written:t.written,states:t.states.map(s=>s.kind),members:t.members,
  claims:t.claims,documents:t.documents,attempts:t.attempts})),tasks,extension,end:events('end')[0]};
console.log(JSON.stringify(result,null,2));
