// 复用真实会话的虚构输入，对照历史参数省略标记，以及在工具回执中明确如何继续。无实际工具调用。
const fs=require('node:fs');
const {join}=require('node:path');
const assert=require('node:assert/strict');
const {hash}=require('./design.cjs');
const base=process.env.EV;
const data=fs.readFileSync(join(base,'matrix-pilot24.log'),'utf8').split('\n')
 .filter(s=>s.startsWith('native-wiki {')).map(l=>JSON.parse(l.slice(12)))
 .filter(r=>r.event==='request'&&r.stage==='agent');
const probes=[];
for(const [kind,turn] of [['state',2],['state',3],['state',5],['continue',2],['continue',3],['continue',4],['continue',5],['source',2],['source',3],['miss',3],['miss',5],['past',2]]){
 const row=data.find(t=>t.kind===kind&&t.turn===turn);
 if(!row)continue;
 assert.equal(hash(JSON.stringify(row.body)),row.hash);
 for(const variant of ['note','tail']){
  const body=structuredClone(row.body);
  const last=body.messages.at(-1);
  const value=JSON.parse(last.content);
  if(variant==='tail'){
   body.messages.push({role:'user',content:'<system-reminder>\\n记忆查询提示：按上方有效回执回答。依据齐全就立即作答，不再查证。要求读完且还有下一段时，使用最新的 W_ 编号作 id。历史调用省略了参数，不得照抄。改词后仍无依据就回答未知。\\n</system-reminder>'});
  }else{
   if(value.detail?.endsWith('主题已读完。'))value.detail+='已有依据请直接作答。核对状态不必另查原文。';
   if(value.status==='empty')value.gaps=['无匹配记录。换词仍无依据请直接回答未知。'];
   if(value.status==='stale')value.gaps=['调用已失效或缺少必填参数。不要重复，按已有有效依据作答，无依据就答未知。'];
   last.content=JSON.stringify(value);
  }
  const uid=hash([row.hash,variant,308004].join('')).slice(0,16);
  probes.push({uid,variant,layout:row.layout,kind,turn,body,source:row.hash,old:row.output});
 }
}
probes.sort((a,b)=>a.uid.localeCompare(b.uid));
assert.ok(probes.length<=24);
let calls=0,cursor=0;
async function worker(){
 while(cursor<probes.length){
  const p=probes[cursor++];
  const body=JSON.stringify(p.body);
  assert.equal(p.body.model,'scribe-wiki-eval');
  assert.ok(Buffer.byteLength(body)<23500&&!/\/Users\/|\/var\/folders|未授权材料|秘密手册|\/tmp\//u.test(body));
  assert.ok(++calls<=24);
  const res=await fetch('http://127.0.0.1:1234/v1/chat/completions',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body,signal:AbortSignal.timeout(90000)});
  assert.equal(res.status,200);
  const data=await res.json();
  assert.equal(data.model,p.body.model);assert.ok(data.usage);
  console.log(JSON.stringify({...p,result:data.choices[0],usage:data.usage}));
 }
}
Promise.all(Array.from({length:4},worker)).catch(e=>{console.error(e);process.exitCode=1;});
