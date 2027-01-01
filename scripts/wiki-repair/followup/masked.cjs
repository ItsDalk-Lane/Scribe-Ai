// 复用真实会话的虚构输入，对照历史参数省略标记，以及在工具回执中明确如何继续。无实际工具调用。
const fs=require('node:fs');
const {join}=require('node:path');
const assert=require('node:assert/strict');
const {hash}=require('./design.cjs');
const base=process.env.EV;
const data=fs.readFileSync(join(base,'matrix-pilot.log'),'utf8').split('\n')
 .filter(s=>s.startsWith('native-wiki {')).map(l=>JSON.parse(l.slice(12)))
 .filter(r=>r.event==='request'&&r.stage==='agent');
const probes=[];
for(const [kind,turn] of [['state',2],['continue',2],['continue',3],['source',2],['source',3],['miss',3],['past',2]]){
 const row=data.find(t=>t.kind===kind&&t.turn===turn);
 if(!row)continue;
 assert.equal(hash(JSON.stringify(row.body)),row.hash);
 for(const variant of ['marker','guide','detail']){
  const body=structuredClone(row.body);
  const tool=body.tools[0].function;
  if(variant==='guide'){
   tool.description+='\n'+fs.readFileSync(join(__dirname,'native-stop.cjs'),'utf8').match(/const rule='(.+?)';/u)[1];
  }
  if(variant==='marker')for(const m of body.messages){
   for(const t of m.tool_calls??[]){
    const input=JSON.parse(t.function.arguments);
    t.function.arguments=JSON.stringify({intent:'[历史查询，参数已隐藏，请以回执为准]',...input});
   }
  }
  if(variant==='detail')for(const m of body.messages){
   if(m.role!=='tool')continue;
   const r=JSON.parse(m.content);
   if(r.detail)r.detail=r.detail.replace(/还有未读内容，继续用 detail 读取 (W_\w+)。/u,'还有未读内容。下一次须同时传 mode="detail" 和 id="$1"，沿用原筛选。');
   if(r.excerpt)r.detail='已核实该条原文。所需各条均有 excerpt 时直接回答，不重复读取。';
   if(r.status==='empty')r.gaps=['当前范围未找到。改词仍无依据就回答未知。'];
   m.content=JSON.stringify(r);
  }
  const uid=hash([row.hash,variant,308002].join('')).slice(0,16);
  probes.push({uid,variant,layout:row.layout,kind,turn,body,source:row.hash,old:row.output});
 }
}
probes.sort((a,b)=>a.uid.localeCompare(b.uid));
assert.ok(probes.length<=21);
let calls=0,cursor=0;
async function worker(){
 while(cursor<probes.length){
  const p=probes[cursor++];
  const body=JSON.stringify(p.body);
  assert.equal(p.body.model,'scribe-wiki-eval');
  assert.ok(Buffer.byteLength(body)<23500&&!/\/Users\/|\/var\/folders|未授权材料|秘密手册|\/tmp\//u.test(body));
  assert.ok(++calls<=21);
  const res=await fetch('http://127.0.0.1:1234/v1/chat/completions',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body,signal:AbortSignal.timeout(90000)});
  assert.equal(res.status,200);
  const data=await res.json();
  assert.equal(data.model,p.body.model);assert.ok(data.usage);
  console.log(JSON.stringify({...p,result:data.choices[0],usage:data.usage}));
 }
}
Promise.all(Array.from({length:4},worker)).catch(e=>{console.error(e);process.exitCode=1;});
