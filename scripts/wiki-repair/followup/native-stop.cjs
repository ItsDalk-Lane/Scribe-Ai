// 只回放既有虚构题的一次决策，比较完整系统段和新的停止条件，不连续执行模型的工具动作。
const fs=require('node:fs');
const {join}=require('node:path');
const assert=require('node:assert/strict');
const {hash}=require('./design.cjs');
const base=process.env.EV;
const read=name=>fs.readFileSync(join(base,name+'.log'),'utf8').split('\n')
 .filter(s=>s.startsWith('native-wiki {')).map(l=>JSON.parse(l.slice(12)))
 .filter(r=>r.event==='request'&&r.stage==='agent');
const raw=read('native-live');
const system=read('matrix23')[0].body.messages[0].content;
assert.ok(system.includes('<memory-rules>')&&system.includes('依据足够就停止查询'));
const rule='查看回执再决定。各问已有依据就直接回答。只在要求逐字引用时才逐条查 source，excerpt.text 已给出的原句无需再查。用户指定每段条数时传 limit。空结果换词仍为空就说明未知。历史调用只显示 mode，参数已隐藏，绝不能照抄。每次重新填写所需的 query 或 id，source 还要填写同一条的 ref。遇到 stale 不重放。';
const proposed=rule;
const probes=[];
for(const layout of ['general','rule']){
 for(const [kind,turn] of [['state',2],['continue',1],['source',2],['source',3],['source',4],['miss',3],['past',2]]){
  const row=raw.find(t=>t.layout===layout&&t.kind===kind&&t.turn===turn);
  if(!row)continue;
  assert.equal(hash(JSON.stringify(row.body)),row.hash);
  for(const variant of ['full','guide']){
   const body=structuredClone(row.body);
   body.messages[0].content=system;
   const tool=body.tools[0].function;
   if(variant==='guide')tool.description+='\n'+proposed;
   const uid=hash([row.hash,variant,308001].join('')).slice(0,16);
   probes.push({uid,variant,layout,kind,turn,body,source:row.hash,old:row.output});
  }
 }
}
probes.sort((a,b)=>a.uid.localeCompare(b.uid));
assert.ok(probes.length<=28);
let calls=0,cursor=0;
async function worker(){
 while(cursor<probes.length){
  const p=probes[cursor++];
  const body=JSON.stringify(p.body);
  assert.equal(p.body.model,'scribe-wiki-eval');
  assert.ok(Buffer.byteLength(body)<23500&&!/\/Users\/|\/var\/folders|未授权材料|秘密手册|\/tmp\//u.test(body));
  assert.ok(++calls<=28);
  const res=await fetch('http://127.0.0.1:1234/v1/chat/completions',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body,signal:AbortSignal.timeout(90000)});
  assert.equal(res.status,200);
  const data=await res.json();
  assert.equal(data.model,p.body.model);assert.ok(data.usage);
  console.log(JSON.stringify({...p,result:data.choices[0],usage:data.usage}));
 }
}
Promise.all(Array.from({length:4},worker)).catch(e=>{console.error(e);process.exitCode=1;});
