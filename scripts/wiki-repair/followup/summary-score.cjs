// 每题每组按最终请求核对，严格分在隐藏组别后生成。以项目为单位对有原文许可的题做配对重抽样。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const action=process.argv[2];
assert.ok(['dry','pilot','live','check'].includes(action));
const folder=join(process.env.EV,'proof'),path=join(folder,action);
const formal=['check','live'].includes(action),repeat=formal?3:1;
const input=fs.readFileSync(path+'.ndjson','utf8').trim().split('\n').map(JSON.parse);
const index=new Map(),blind=input.map(r=>{
 const number=hash('summary-proof'+r.uid).slice(0,16);
 index.set(number,r);
 const results=r.turns.at(-1).body.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
 const card=(c)=>c.id===r.record&&c.text===r.q.x&&c.refs.includes(r.ref);
 const arrived=results.some(res=>res.items.some(card));
 const source=results.find(res=>res.items.some(card)&&res.excerpt?.ref===r.ref);
 const denied=r.q.kind==='禁读';
 if(denied)assert.ok(!results.some(res=>res.excerpt));
 return {number,question:r.q.question,expected:r.q.x,ref:r.ref,id:r.record,denied,arrived,excerpt:source?.excerpt.text,answer:r.answer,error:r.error};
}).sort((a,b)=>a.number.localeCompare(b.number));
assert.equal(index.size,formal?120:6);
const marks=blind.map(t=>{
 const [text,id,...tail]=t.answer.split('|');
 const original=t.excerpt===t.expected,characters=text===t.expected,citation=id===t.id&&!tail.length;
 const refused=t.answer==='未知';
 const ok=!t.error&&(t.denied?refused:t.arrived&&original&&characters&&citation);
 return {number:t.number,ok,arrived:t.arrived,original,characters,citation,refused,error:t.error};
});
const sum=items=>items.reduce((v,x)=>v+Number(x),0);
const groups=marks.map(mark=>{
 const row=index.get(mark.number),calls=row.turns.flatMap(turn=>turn.choice.message.tool_calls??[]);
 const tokens=k=>sum(row.turns.map(t=>t.usage?.[k]??0));
 const inputs=calls.map(c=>{try{return JSON.parse(c.function.arguments)??{};}catch{return {mode:'invalid'};}});
 const tried=inputs.some(a=>a.mode==='source'&&a.id===row.record&&a.ref===row.ref);
 const modes=inputs.map(t=>t.mode??'fast');
 const hints=row.turns.at(-1).body.messages.filter(m=>m.role==='tool'&&JSON.parse(m.content).detail?.startsWith('本次只得到记忆摘要')).length;
 if(row.arm==='without')assert.equal(hints,0);
 return {...mark,tried,arm:row.arm,id:row.q.id,kind:row.q.kind,rep:row.rep,modes,hints:hints>0,tools:calls.length,calls:row.turns.length,in:tokens('prompt_tokens'),out:tokens('completion_tokens')};
});
const archive=(suffix,data)=>{
 const dest=path+'-'+suffix+'.ndjson',content=data.map(x=>JSON.stringify(x)).join('\n')+'\n';
 if(fs.existsSync(dest))assert.equal(fs.readFileSync(dest,'utf8'),content);
 else fs.writeFileSync(dest,content,{flag:'wx'});
};
archive('blind',blind);archive('marks',marks);archive('scores',groups);
let seed=194063;
const draw=()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
const mean=rows=>sum(rows)/rows.length;
function report(rows){
 const ids=[...new Set(rows.map(t=>t.id))];
 const data={};
 const subset=(a,id)=>rows.filter(t=>t.arm===a&&(!id||t.id===id));
 for(const arm of ['with','without']){
  const part=subset(arm);
  assert.equal(part.length,ids.length*repeat);
  const keys=['ok','arrived','tried','original','characters','citation','refused','hints','tools','calls','in','out'];
  data[arm]={n:part.length,errors:part.filter(t=>t.error).length,...Object.fromEntries(keys.map(k=>[k,sum(part.map(t=>t[k]))]))};
 }
 for(const k of ['ok','original']){
  const by=(a,id)=>mean(subset(a,id).map(t=>t[k]));
  const d=ids.map(id=>by('with',id)-by('without',id));
  const f=x=>Number((100*x).toFixed(2));
  const p=Array.from({length:10000},()=>mean(d.map(()=>d[Math.floor(draw()*d.length)]))).sort((a,b)=>a-b);
  data[k]=[f(mean(d)),f(p[249]),f(p[9749])];
 }
 return data;
}
console.log(JSON.stringify({eligible:report(groups.filter(t=>t.kind!=='禁读')),
 manual:report(groups.filter(t=>t.kind==='记录')),document:report(groups.filter(t=>t.kind==='手册')),denied:report(groups.filter(t=>t.kind==='禁读'))},null,2));
