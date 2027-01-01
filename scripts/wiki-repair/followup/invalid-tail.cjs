// 同一决策位置，查询工具仍可用。只发送已隔离合成对话。严禁读取桌面库。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const reason='连续两次记忆查询无有效回执。停止重复查询，直接按上面已核实的依据回答。没有依据的部分答未知，未核对原文不得逐字引用。';
const data=fs.readFileSync(join(process.env.EV,'native-live26.log'),'utf8').split('\n').filter(s=>s.startsWith('native-wiki ')).map(s=>JSON.parse(s.slice(12)));
const probes=[],seen=new Set();
const stale=m=>m?.role==='tool'&&JSON.parse(m.content).status==='stale';
for(const r of data){
 if(r.event!=='request'||r.stage!=='agent')continue;
 const key=r.layout+'-'+r.kind;
 if(seen.has(key))continue;
 const all=r.body.messages;
 if(!stale(all.at(-1))||!stale(all.at(-3)))continue;
 seen.add(key);
 assert.equal(hash(JSON.stringify(r.body)),r.hash);
 for(const strategy of ['tail','trim']){
  const body=structuredClone(r.body);
  if(strategy==='trim'){
   while(stale(body.messages.at(-1))){
    const prev=body.messages.at(-2);
    assert.equal(prev.tool_calls.length,1);assert.equal(prev.content,'');
    body.messages.splice(-2);
   }
  }
  body.messages.push({role:'user',content:'<system-reminder>\n'+reason+'\n</system-reminder>'});
  const uid=hash([r.hash,strategy,19497].join('')).slice(0,16);
  probes.push({uid,key,strategy,prior:r.output,source:r.hash,turn:r.turn,body});
 }
}
assert.ok(probes.length>0&&probes.length<=28);
probes.sort((a,b)=>a.uid.localeCompare(b.uid));
let cursor=0;
async function worker(){
 while(cursor<probes.length){
  const p=probes[cursor++];
  const body=JSON.stringify(p.body);assert.equal(p.body.model,'scribe-wiki-eval');
  assert.ok(Buffer.byteLength(body)<23500&&!/\/Users\/|\/var\/folders|未授权材料|秘密手册|\/tmp\//u.test(body));
  const res=await fetch('http://127.0.0.1:1234/v1/chat/completions',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body,signal:AbortSignal.timeout(90000)});
  assert.equal(res.status,200);const data=await res.json();
  assert.equal(data.model,p.body.model);assert.ok(data.usage);
  console.log(JSON.stringify({...p,result:data.choices[0],usage:data.usage}));
 }
}
if(process.argv[2]==='live')Promise.all(Array.from({length:4},worker)).catch(e=>{console.error(e);process.exitCode=1;});
else console.log(probes.length);
