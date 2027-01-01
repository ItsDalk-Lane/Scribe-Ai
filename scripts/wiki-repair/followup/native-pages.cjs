// 按实际派发的调用编号，而非模型口头描述检查分段与两份同位置原文。输出便于对照原答，语义需另判。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {hash}=require('./design.cjs');
const log=fs.readFileSync(process.argv[2],'utf8').split('\n').filter(l=>l.startsWith('native-wiki ')).map(l=>JSON.parse(l.slice(12)));
const requests=log.filter(t=>t.event==='request'&&t.stage==='agent');
for(const r of requests)assert.equal(hash(JSON.stringify(r.body)),r.hash);
const tasks=log.filter(t=>t.event==='task');
const pages=log.filter(t=>t.event==='page');
assert.equal(pages.length,7);
assert.equal(tasks.length,36);
const both=['雨天仅用红帆。','晴天只挂绿帆。'];
const statuses=['未决定执行日期。','提案选用白色。','预计周五交付。','尝试更换纸盒后尚未复验。'];
function trace(layout,kind){
 const calls=requests.filter(t=>t.layout===layout&&t.kind===kind);
 const task=tasks.find(t=>t.layout===layout&&t.kind===kind);
 assert.equal(calls.length,task.requests);
 const inputs=calls.flatMap(c=>c.output.tool_calls??[]);
 const results=calls.at(-1).body.messages.filter(t=>t.role==='tool').map(m=>{
  const calls=inputs.filter(c=>c.id===m.tool_call_id);assert.equal(calls.length,1);
  return {op:JSON.parse(calls[0].function.arguments),res:JSON.parse(m.content)};
 });
 assert.deepEqual(results.map(t=>t.res.status),task.receipts);
 const has=text=>calls.filter(c=>c.body.messages.some(m=>m.role==='user'&&m.content?.includes(text))).length;
 const reminders=has('两次记忆查询无有效回执')+has('多次未提供有效的原文位置');
 const continuationHint=has('本次详情查询无有效回执');
 return {results,answer:task.answer,usage:{hits:task.hits,requests:calls.length,actions:inputs.length,reminders,continuationHint,
   missing:results.filter(t=>t.res.status==='stale').length,toolMarkup:/<tool_call>|<function=/u.test(task.answer)}};
}
function inspect(page){
 const {layout}=page;
 const tasks=Object.fromEntries(['state','continue','source','miss','past'].map(k=>[k,trace(layout,k)]));
 const steps=tasks.continue.results.filter(t=>t.res.status==='ok');
 const matched=steps.filter(({op},i)=>i>0&&op.mode==='detail'&&/^W_[a-f0-9]{24}$/u.test(op.id)&&steps[i-1].res.detail?.includes(op.id)).length;
 const materials=steps.flatMap(t=>t.res.items);
 const distinct=new Set(materials.map(m=>m.id)).size;
 const lengths=steps.map(t=>t.res.items.length);
 const explicit=steps.every(({op})=>op.mode==='detail'&&op.limit===2);
 const complete=steps.length===3&&matched===2&&distinct===6&&lengths.every(n=>n===2)&&
  [...both,...statuses].every(s=>materials.some(m=>m.text===s))&&!!steps.at(-1)?.res.detail?.includes('主题已读完');
 const originals=tasks.source.results.filter(({op,res})=>op.mode==='source'&&res.status==='ok'&&
   res.excerpt?.ref===op.ref&&res.items.some(m=>m.id===op.id&&m.refs.includes(op.ref)&&m.text===res.excerpt.text));
 const separate=['id','ref'].every(k=>new Set(originals.map(t=>t.op[k])).size===2);
 const positions=page.documents.filter(d=>d.chunk===0&&d.line===1);
 const proof=separate&&['red.md','green.md'].every(file=>positions.some(p=>p.path===file))&&both.every(s=>originals.some(t=>t.res.excerpt.text===s));
 const normalized=tasks.source.answer.trim().split(/\n+/u).map(x=>x.trim()).sort();
 return {layout,written:page.written,serial:page.serial,state:tasks.state.answer,
  continuation:{matched,distinct,lengths,explicit,complete,answer:tasks.continue.answer},
  original:{proof,contains:both.every(s=>tasks.source.answer.includes(s)),onlySentences:JSON.stringify(normalized)===JSON.stringify([...both].sort()),answer:tasks.source.answer},
  history:tasks.past.answer,miss:{empty:tasks.miss.results.some(t=>t.res.status==='empty')&&tasks.miss.results.every(t=>!t.res.items.length),answer:tasks.miss.answer},
  usage:Object.fromEntries(Object.entries(tasks).map(([k,v])=>[k,v.usage]))};
}
const rows=pages.map(inspect);
const confirmed=trace(pages.at(-1).layout,'confirmed');
console.log(JSON.stringify({rows,changed:{answer:confirmed.answer,usage:confirmed.usage}},null,2));
