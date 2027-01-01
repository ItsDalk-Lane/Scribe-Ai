// 按真实请求摘要逐一对账。相同消息重复调用不能去重。核对每次声称合格的答案指向原句。
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const rows=file=>fs.readFileSync(join(process.env.EV,file),'utf8').trim().split('\n').map(JSON.parse);
const trial=process.argv[2]==='pilot';
const ledger=rows('load-requests.ndjson');
assert.ok(ledger.length<=1150);
const all=[];
for(const file of trial?['qa-pilot']:['qa-pilot','qa']){
 const data=rows(file+'.ndjson');
 assert.equal(data.length,file==='qa'?24:1);
 const requests=[];
 const caps=new Map(),counts={};
 const verify=(r,isAnswer)=>{
  const cap=isAnswer?64:1100;
  const body=JSON.stringify({model:'scribe-wiki-eval',messages:r.messages,temperature:0,reasoning_effort:'none',max_tokens:cap,stream:false});
  assert.equal(hash(body),r.request);
  assert.equal(Buffer.byteLength(body),r.bytes);
  assert.doesNotMatch(body,/\/Users\/|\/var\/folders|\/tmp\//u);
  assert.ok(r.bytes<15360&&r.usage.completion_tokens<=cap);
  assert.equal(r.usage.total_tokens,r.usage.prompt_tokens+r.usage.completion_tokens);
  requests.push(r);
  if(!isAnswer)caps.set(cap,(caps.get(cap)??0)+1);
 };
 for(const graph of data){
  assert.ok(graph.live);
  assert.equal(graph.answers.length,9);
  for(const rev of ['initial','corrected','withdrawn']){
   assert.deepEqual(graph.answers.filter(r=>r.rev===rev).map(r=>r.arm).sort(),['B','D','D0']);
  }
  for(const r of graph.background)verify(r,false);
  for(const r of graph.answers){
   verify(r,true);
   const raw=r.messages[1].content.split('\n');
   assert.equal(raw[0],r.question);
   const cite=r.answer.trim().split('|');
   const text='站点00行程代号为'+r.expected+'。';
   const i=Number(cite[1]);
   assert.equal(r.hit,raw.slice(1).some((s,n)=>s===String(n+1)+' '+text));
   const pass=r.finish_reason==='stop'&&cite.length===2&&cite[0]===r.expected&&i>=1&&i<raw.length&&raw[i]===String(i)+' '+text;
   assert.equal(r.ok,pass);
   counts[r.arm]=(counts[r.arm]??0)+Number(pass);
  }
 }
 const pilot=file==='qa-pilot';
 const traces=ledger.filter(r=>r.request&&!!r.pattern===pilot);
 assert.deepEqual(traces.map(r=>r.request).sort(),requests.map(r=>r.request).sort());
 const input=requests.reduce((s,r)=>s+r.usage.prompt_tokens,0);
 const output=requests.reduce((s,r)=>s+r.usage.completion_tokens,0);
 all.push({file,libraries:data.length,backgroundCaps:Object.fromEntries(caps),requests:requests.length,nonstop:requests.filter(r=>r.finish_reason!=='stop').length,input,output,counts});
}
assert.equal(all.reduce((s,r)=>s+r.nonstop,0),ledger.filter(r=>r.failed).length);
console.log(JSON.stringify(all,null,2));
