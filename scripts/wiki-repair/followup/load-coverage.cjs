// 只读分析。核实重名页是否混编、是否有空摘要、问答所需的站点代号出现在哪一环。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const partial=process.argv.includes('--progress');
const traces=join(process.env.WORK,'load-qa/traces');
const read=p=>fs.readFileSync(p,'utf8');
const data=partial?fs.readdirSync(traces).filter(f=>f.endsWith('.json')).map(f=>JSON.parse(read(join(traces,f)))):
 read(join(process.env.EV,'qa.ndjson')).trim().split('\n').map(JSON.parse);
if(!partial)assert.equal(data.length,24);
const collisions=[],omissions=[],answers=[],empty=[],invalid=[];
for(const t of data){
 const key=t.style+'-'+t.round;
 const writes=[];
 for(const [i,r] of t.background.entries()){
  if(r.stage!=='wiki')continue;
  const m=JSON.parse(r.messages[1].content.split('\n').slice(1).join('\n'));
  const id=key+'-'+i;
  let out;
  try{out=JSON.parse(r.answer);}catch{invalid.push(id);}
  const cards=Array.isArray(out?.summary)?out.summary:[];
  const copied=cards.filter(c=>c.ids?.length===1&&m.items.some(s=>s.id===c.ids[0]&&s.text===c.text));
  const codes=m.items.filter(x=>x.text.includes('行程代号为'));
  for(const c of codes)if(!copied.some(e=>e.ids[0]===c.id))omissions.push({id,rev:r.rev,topic:m.topic,text:c.text});
  if(!cards.length&&out)empty.push({id,topic:m.topic,rev:r.rev});
  writes.push({id,stage:r.rev,topic:m.topic,codes,copied,items:m.items});
 }
 if(t.style==='index'){
  const pair=writes.filter(w=>w.topic==='站点09'&&w.stage==='initial');
  assert.equal(pair.length,2);
  const expected=['站点08','站点09'];
  for(const title of expected){
   const p=pair.find(x=>x.items[0].text.startsWith(title));
   assert.ok(p&&p.items.length===5&&p.items.every(x=>x.text.startsWith(title)));
   const code=p.codes[0];assert.ok(code);
   collisions.push({key,request:p.id,shown:p.topic,actual:title,items:p.items.length,verbatim:p.copied.length,withCode:p.copied.some(s=>s.ids[0]===code.id)});
  }
  assert.equal(new Set(pair.flatMap(p=>p.items.map(x=>x.id))).size,10);
 }
 for(const a of t.answers){
  const value='站点00行程代号为'+a.expected+'。';
  const w=writes.findLast(x=>x.topic==='站点00'&&(a.rev==='withdrawn'||a.rev==='corrected'&&x.stage!=='withdrawn'||x.stage==='initial'));
  const idx=a.messages[1].content.split('\n').findIndex((v,i)=>v===i+' '+value);
  assert.equal(a.hit,idx>0);
  const output=w?.copied.some(s=>s.text===value)??false;
  answers.push({key,rev:a.rev,arm:a.arm,question:a.question,writingInput:w?.codes.some(s=>s.text===value)??false,output,position:idx,hit:a.hit,ok:a.ok});
 }
}
function summary(rows){
 return {n:rows.length,writingInput:rows.filter(x=>x.writingInput).length,writingOutput:rows.filter(x=>x.output).length,
  hit:rows.filter(x=>x.hit).length,ok:rows.filter(x=>x.ok).length,
  missingInDraftButSent:rows.filter(x=>!x.output&&x.hit).length,first:rows.filter(x=>x.position===1).length};
}
const totals=Object.fromEntries(['B','D0','D'].map(v=>[v,summary(answers.filter(a=>a.arm===v))]));
console.log(JSON.stringify({totals,collisions,empty,invalid,omissions,answers},null,2));
