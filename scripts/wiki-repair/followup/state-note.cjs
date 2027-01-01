// 在相同的最后一份请求上只改状态说明。这里不执行工具，若模型要求继续查也记入。
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const input=fs.readFileSync(join(process.env.EV,'native-live32.log'),'utf8').split('\n').filter(l=>l.startsWith('native-wiki ')).map(l=>JSON.parse(l.slice(12)));
const memo='区分事实、推断和缺口，不编造经历、日期或引文。';
const note='严格保留状态限定。只有提案、候选或建议时，是否选定仍未知。有明确的选择、采纳或批准记录才算已选定。预计或到期不能证明已完成，尝试后未复验不能判断已解决。已有明确结果时按结果回答。';
assert.ok(fs.readFileSync('src/orchestration/memoryV2/prompt.ts','utf8').includes(memo+note));
const tasks=input.filter(e=>e.kind==='state'&&e.event==='task').flatMap(e=>{
 const r=input.findLast(t=>t.kind===e.kind&&t.event==='request'&&t.layout===e.layout);
 assert.equal(hash(JSON.stringify(r.body)),r.hash);
 assert.equal(r.body.messages[0].content.split(memo).length,2);
 assert.equal(r.output.content,e.answer);
 return ['old','new'].map(strategy=>{
  const body=structuredClone(r.body);
  if(strategy==='new')body.messages[0].content=body.messages[0].content.replace(memo,memo+note);
  return {id:hash(r.hash+strategy+'96128'),layout:r.layout,original:r.hash,strategy,body};
 });
}).sort((a,b)=>a.id.localeCompare(b.id));
assert.equal(tasks.length,14);
async function run(){
 for(const t of tasks){
  const body=JSON.stringify(t.body);
  assert.equal(t.body.model,'scribe-wiki-eval');
  assert.equal(t.body.max_tokens,320);
  assert.ok(Buffer.byteLength(body)<24000&&!/\/Users\/|\/var\/folders|未授权材料|秘密手册|\/tmp\//u.test(body));
  const when=Date.now();
  if(process.argv[2]!=='live')continue;
  const res=await fetch('http://127.0.0.1:1234/v1/chat/completions',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body,signal:AbortSignal.timeout(90000)});
  assert.equal(res.status,200);
  const reply=await res.json();
  assert.equal(reply.model,t.body.model);assert.ok(reply.usage);
  console.log(JSON.stringify({...t,ms:Date.now()-when,reply:reply.choices[0],usage:reply.usage}));
  assert.ok(['stop','tool_calls'].includes(reply.choices[0].finish_reason));
 }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
