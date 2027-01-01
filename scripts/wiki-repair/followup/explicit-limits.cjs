// 同一份已授权的虚构上下文，只改查询说明及状态边界。在首个工具动作和最终答复处验证，不执行工具。
const assert=require('node:assert/strict'),fs=require('node:fs');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const actions=fs.readFileSync(join(process.env.EV,'native-live38.log'),'utf8').split('\n').filter(l=>l.startsWith('native-wiki ')).map(l=>JSON.parse(l.slice(12)));
const decision='只有提案、候选或建议时，是否选定未知，不能断言已选或未选。采纳或否决须有依据。';
const intro='用户限定每段条数时，务必传 limit 整数，别只写在说明里。';
const tail='传 query 查记忆。timeline、relation 只查记忆，需 query 或 id。detail 传记录或主题 id，按回执编号跳转。同任务续读用 detail 和 W_ 编号，保留筛选。重复编号仍读原段。列表结束仍提示正文另读时，用成员 id 查 detail 核对完整条件和例外。待核实项不能当事实。历史隐藏参数，详情 ok 且依据足够就答，勿因看不到 id 重查。scope 只能缩小。空结果不证明从未发生。';
const prior='只有提案、候选或建议时，是否选定未知。明确采纳才算选定。';
const rows=actions.filter(t=>t.event==='task'&&['state','continue','confirmed'].includes(t.kind));
const payloads=rows.map(t=>{
 const sent=actions.filter(d=>d.event==='request'&&d.kind===t.kind&&d.layout===t.layout);
 const q=t.kind==='continue'?sent[0]:sent.at(-1);
 assert.equal(q.hash,hash(JSON.stringify(q.body)));
 const body=structuredClone(q.body);
 const system=body.messages[0].content;
 assert.ok(system.includes(prior));
 body.messages[0].content=system.replace(prior,decision);
 if(body.tools){
  const search=body.tools.find(t=>t.function.name==='SearchMemory').function;
  const parts=search.description.split('\n');
  assert.ok(parts.at(-1).startsWith('仅查记忆传 query。'));
  parts[0]+=intro;
  parts[parts.length-1]=tail;
  search.description=parts.join('\n');
 }
 const data=JSON.stringify(body);
 assert.ok(Buffer.byteLength(data)<23500&&body.model==='scribe-wiki-eval'&&body.max_tokens===320);
 assert.doesNotMatch(data,/\/Users\/|\/var\/folders|未授权材料|秘密手册|\/tmp\//u);
 return {id:hash('shape-840236'+q.hash),source:q.hash,kind:t.kind,layout:t.layout,prior:q.output,body};
}).sort((a,b)=>a.id.localeCompare(b.id));
async function run(){
 console.error('validated',payloads.length);
 if(process.argv[2]!=='live')return;
 assert.equal(payloads.length,15);
 for(const row of payloads){
  const start=Date.now();
  const res=await fetch('http://127.0.0.1:1234/v1/chat/completions',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify(row.body),signal:AbortSignal.timeout(90000)});
  assert.equal(res.status,200);
  const data=await res.json();assert.equal(data.model,row.body.model);assert.ok(data.usage);
  console.log(JSON.stringify({...row,ms:Date.now()-start,result:data.choices[0],usage:data.usage}));
  assert.ok(['stop','tool_calls'].includes(data.choices[0].finish_reason));
 }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
