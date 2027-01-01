// 仅比较下一步选择。用批准的本机虚构请求，保留模型、限制和已验证回执，不执行建议动作。
const assert=require('node:assert/strict'),fs=require('node:fs');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const hint='本次详情查询无有效回执。如需继续读，请原样使用上一次成功详情末尾的「下一段参数」对象，必须包含完整的 W_ 编号作为 id。不要只传 mode 和 limit。没有有效的下一段参数就不要猜。';
const lines=fs.readFileSync(join(process.env.EV,'native-live39.log'),'utf8').split('\n').filter(s=>s.startsWith('native-wiki ')).map(s=>JSON.parse(s.slice(12)));
const candidates=[];
const action=m=>(m.tool_calls??[]).map(t=>JSON.parse(t.function.arguments));
for(const r of lines){
 if(r.event!=='request'||r.kind!=='continue'||r.stage!=='agent')continue;
 const msgs=r.body.messages;
 const tail=msgs.at(-1);
 if(tail.role!=='tool'||msgs.at(-3)?.role!=='tool'||![-2,-4].every(i=>action(msgs.at(i))[0]?.mode==='detail'))continue;
 const prior=JSON.parse(msgs.at(-3).content);
 if(JSON.parse(tail.content).status!=='stale'||prior.status!=='ok'||!prior.truncated)continue;
 const param=prior.detail?.split('\n').at(-1);
 if(!param?.startsWith('下一段参数 '))continue;
 const target=JSON.parse(param.slice(6));
 assert.match(target.id,/^W_[0-9a-f]{24}$/u);
 assert.equal(r.hash,hash(JSON.stringify(r.body)));
 const body=structuredClone(r.body);
 body.messages.push({role:'user',content:'<system-reminder>\n'+hint+'\n</system-reminder>'});
 assert.equal(body.model,'scribe-wiki-eval');
 assert.equal(body.max_tokens,320);
 const data=JSON.stringify(body);
 assert.ok(Buffer.byteLength(data)<23500);
 assert.doesNotMatch(data,/\/Users\/|\/var\/folders|\/tmp\/|未授权材料|秘密手册/u);
 const check=m=>action(m).length===1&&action(m)[0].mode==='detail'&&action(m)[0].id===target.id&&action(m)[0].limit===target.limit;
 candidates.push({layout:r.layout,source:r.hash,data,check,prior:check(r.output)});
}
async function run(){
 console.error('eligible',candidates.length,'old correct',candidates.filter(r=>r.prior).length);
 if(process.argv[2]!=='live')return;
 assert.equal(lines.filter(r=>r.event==='end').length,1);
 assert.ok(candidates.length>0&&candidates.length<=21);
 for(const {layout,source,data,check,prior} of candidates){
  const time=Date.now();
  const reply=await fetch('http://127.0.0.1:1234/v1/chat/completions',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:data,signal:AbortSignal.timeout(90000)});
  assert.equal(reply.status,200);
  const r=await reply.json();
  assert.equal(r.model,'scribe-wiki-eval');assert.ok(r.usage);
  const result=r.choices[0];
  console.log(JSON.stringify({layout,source,prior,hint,hash:hash(data),ms:Date.now()-time,usage:r.usage,result,correct:check(result.message)}));
  assert.ok(['stop','tool_calls'].includes(result.finish_reason));
 }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
