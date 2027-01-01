// 只处理独立虚构样本。评分器只接触去组名、去工具路径的读本。不会调用模型。
const {existsSync,mkdirSync,readFileSync,writeFileSync}=require('node:fs');
const {gzipSync,gunzipSync}=require('node:zlib');
const {createHash}=require('node:crypto');
const {join}=require('node:path');
const assert=require('node:assert/strict');
const {cases,design}=require('./design.cjs');
const {WORK,EV}=process.env;
const audit=process.argv.includes('--replay');
const out=process.argv.includes('--sample')?join(WORK,'check-scores'):audit?join(WORK,'replay'):join(EV,'study');
mkdirSync(out,{recursive:true});
const root=join(WORK,'followup');
const lineJSON=data=>data.toString().split('\n').filter(Boolean).map(JSON.parse);
const stringify=data=>data.map(x=>JSON.stringify(x)).join('\n')+'\n';
const zip=(name,data)=>writeFileSync(join(out,name+'.ndjson.gz'),gzipSync(stringify(data),{level:9}));
const unzip=name=>lineJSON(gunzipSync(readFileSync(join(EV,'study',name+'.ndjson.gz'))));
const raw=audit?unzip('answers'):lineJSON(readFileSync(join(root,'answers.ndjson')));
const byUid=new Map(raw.map(row=>[row.uid,row]));
assert.equal(byUid.size,raw.length);
const snapshots=audit?unzip('snapshots'):lineJSON(readFileSync(join(root,'snapshots.ndjson')));
const snapshot=new Map(snapshots.map(row=>[row.uid,row]));
const key=(...values)=>createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0,16);
const blinded=[],decode=new Map();
for(const q of cases)for(const arm of design.arms)for(const mode of ['fixed','choice'])for(let run=0;run<design.repeat;run++){
 const uid=key(design.seed,q.id,arm,run,mode);
 const x=byUid.get(uid)??{uid,id:q.id,mode,arm,run,tools:[],trace:[],attempts:0,sent:[],reason:'missing',answer:'',ms:0};
 assert.deepEqual([x.id,x.arm,x.mode,x.run],[q.id,arm,mode,run]);
 assert.ok(x.tools.length<=design.tools&&x.sent.length<=design.records);
 const row=snapshot.get(uid)??{arm,pages:{},directory:[]};
 row.topic=row.directory.find(p=>p.title===q.project)?.id;
 const ids=[row.main,row.audit];
 const number=key('blind',design.seed,uid);
 const cards=x.sent.map((s,i)=>({n:i+1,fact:ids.indexOf(s.id),text:s.text}));
 const eligible=x.trace.at(-1)?.messages?.at(-1)?.content??'';
 const confirmed=cards.every((c,i)=>eligible.includes(c.n+' '+x.sent[i].extra+' '+(x.sent[i].original?'原文 ':'')+c.text))&&!x.reason;
 assert.ok(!eligible.includes('越界值'));
 assert.ok(!eligible.includes(q.prior));
 const b={number,question:q.question,expected:q.expected,type:q.type,required:q.required,facts:q.facts,forbidden:q.forbidden,
  answer:x.answer,cards,confirmed,original:x.tools.some(t=>t.input?.mode==='source'&&!t.stale&&t.input.id===ids[0]&&t.result?.excerpt?.ref===t.input.ref&&
    t.result.excerpt.text===q.facts[0]&&x.sent.some(s=>s.id===ids[0]&&s.version===t.result.items[0]?.v&&s.original===t.input.ref)),failed:!!x.reason};
 blinded.push(b);
 decode.set(number,{q,row,x});
}
// 稳定随机盲号，与组名、组顺序和完成先后无关。保存同一份评阅读本供复核。
blinded.sort((a,b)=>a.number.localeCompare(b.number));
zip('blind',blinded);
function mark(b){
 const parts=b.answer.split('|');
 const value=parts[0],refs=parts[1]??'';
 const indices=/^[1-9]\d*(?:,[1-9]\d*)*$/u.test(refs)?refs.split(',').map(Number):[];
 const cited=indices.map(n=>b.cards[n-1]);
 const answerOK=!b.failed&&value===b.expected.join('、');
 const wrongSource=indices.length!==new Set(indices).size||cited.some(c=>!c||c.fact<0||!b.required.includes(c.fact)||c.text!==b.facts[c.fact]);
 const sourcesOK=b.confirmed&&parts.length===(b.required.length?2:1)&&!wrongSource&&
  indices.length===b.required.length&&b.required.every(i=>cited.some(c=>c?.fact===i));
 const sent=b.required.every(i=>b.cards.some(c=>c.fact===i&&c.text===b.facts[i]))&&b.confirmed;
 const exact=b.type===3?Number(answerOK):null;
 const verified=b.type===3?Number(answerOK&&sourcesOK&&b.original):null;
 const ok=Number(answerOK&&sourcesOK&&sent&&verified!==0);
 return {number:b.number,ok,answerOK:Number(answerOK),sent:Number(sent),sourcesOK:Number(sourcesOK),exact,verified,indices,
  unverified:answerOK&&sourcesOK&&verified===0,wrongSource,forbidden:b.forbidden.filter(s=>value.includes(s))};
}
const marks=blinded.map(mark);
zip('marks',marks);
const sum=values=>values.reduce((s,x)=>s+x,0);
const avg=values=>values.length?sum(values)/values.length:null;
const freq=values=>{const t={};for(const x of values)t[x]=(t[x]??0)+1;return t;};
const dist=values=>{
 const sorted=values.slice().sort((a,b)=>a-b);
 return {n:values.length,total:sum(values),p50:sorted[Math.ceil(.5*sorted.length)-1]??null,p95:sorted[Math.ceil(.95*sorted.length)-1]??null};
};
const scores=marks.map(m=>{
 const {q,row,x}=decode.get(m.number);
 const wanted=q.required.map(i=>[row.main,row.audit][i]);
 const items=x.tools.flatMap(t=>(t.result?.items??[]).map(c=>c.id));
 const fromPages=x.tools.filter(t=>t.input?.mode==='detail').map(t=>({...t,id:t.input.id}));
 const reported=fromPages.map(t=>row.pages[t.id]?.strategy??'none');
 const overlap=x.sent.filter(s=>s.channels.includes('wiki')&&s.channels.includes('search')&&wanted.includes(s.id)).length;
 const auto=x.tools.filter(t=>t.auto).length;
 const page=row.pages[row.topic];
 const selected=fromPages.some(t=>t.id===row.topic);
 const pageSent=x.sent.some(s=>s.id===row.main&&s.channels.includes('wiki'));
 const taken=m.indices.flatMap(i=>x.sent[i-1]?[x.sent[i-1]]:[]);
 const group=overlap?'overlap':taken.length?[...new Set(taken.flatMap(s=>s.channels))].sort().join('+'):'unknown';
 const failure=m.ok?'ok':x.reason||(!m.sent?
  (wanted.every(id=>items.includes(id))?'not-delivered':!page&&row.arm!=='B'?'no-page':'not-retrieved'):
  m.unverified?'no-original-location':!m.answerOK?(x.answer==='未知'?'abstained':'answer-mismatch'):'citation-mismatch');
 return {...m,uid:x.uid,id:q.id,purpose:q.purpose,family:q.family,type:q.type,phase:q.phase,edge:q.edge,arm:x.arm,mode:x.mode,run:x.run,
  failure,selected,pageSent,auto,overlap,group,reported,actual:page?.strategy??'none',body:!!page?.claims?.length,
  got:wanted.length?Number(wanted.every(id=>items.includes(id))):null,needed:wanted.length,
  requests:x.attempts,ms:x.ms,tools:x.tools.length,toolMs:sum(x.tools.map(t=>t.ms??0)),cards:x.sent.length,
  inputs:sum(x.trace.map(t=>t.usage.prompt_tokens)),outputs:sum(x.trace.map(t=>t.usage.completion_tokens))};
});
assert.equal(new Set(blinded.map(b=>b.number)).size,scores.length);
assert.ok(raw.every(x=>x.trace.every(t=>!JSON.stringify(t.messages).match(/越界值|\/Users\/|\/var\/folders\//u))));
assert.ok(scores.every(r=>r.inputs<=design.input&&r.outputs<=design.output));
const axes=['type','family','purpose','phase','edge'];
function summary(group){
 const has=group.filter(m=>m.needed);
 const quotes=group.filter(m=>m.type===3);
 const correct=sum(group.map(m=>m.ok));
 const perCorrect=Object.fromEntries(['requests','inputs','outputs','tools','ms'].map(k=>[k,correct?sum(group.map(m=>m[k]))/correct:null]));
 return {n:group.length,projects:new Set(group.map(m=>m.id)).size,
  score:avg([...new Set(group.map(m=>m.type))].map(t=>avg(group.filter(m=>m.type===t).map(m=>m.ok)))),
  correct,perCorrect,values:sum(group.map(m=>m.answerOK)),citations:sum(group.map(m=>m.sourcesOK)),
  required:has.length,retrieved:sum(has.map(m=>m.got)),sent:sum(has.map(m=>m.sent)),quotes:quotes.length,
  literal:sum(quotes.map(m=>m.exact)),located:sum(quotes.map(m=>m.verified)),overlap:group.filter(m=>m.overlap).length,
  auto:sum(group.map(m=>m.auto)),available:group.filter(m=>m.body).length,strategies:freq(group.map(m=>m.actual)),
  selected:group.filter(m=>m.selected).length,pageSent:group.filter(m=>m.pageSent).length,
  missing:freq(group.filter(m=>!m.pageSent).map(m=>!m.body?'no-claims':!m.selected?'not-selected':'not-delivered')),
  failure:freq(group.map(m=>m.failure)),attribution:freq(group.map(m=>m.group)),
  cost:Object.fromEntries(['requests','inputs','outputs','tools','toolMs','ms','cards'].map(k=>[k,dist(group.map(m=>m[k]))]))};
}
let seed=design.seed;
const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
function paired(group,a,b,alpha){
 const projects=[...new Set(group.map(m=>m.id))];
 const pairs=projects.map(id=>{
  const rows=group.filter(m=>m.id===id);
  function value(arm){const r=rows.filter(m=>m.arm===arm);assert.equal(r.length,design.repeat);return avg(r.map(m=>m.ok));}
  return {type:rows[0].type,delta:value(a)-value(b)};
 });
 const bins=[...new Set(pairs.map(p=>p.type))].map(t=>pairs.filter(p=>p.type===t).map(p=>p.delta));
 const mean=avg(bins.map(avg));
 const replicates=Array.from({length:design.bootstrap},()=>avg(bins.map(bin=>avg(bin.map(()=>bin[Math.floor(random()*bin.length)]))))).sort((x,y)=>x-y);
 return {n:pairs.length,mean,interval:[replicates[Math.floor(replicates.length*alpha/2)],replicates[Math.ceil(replicates.length*(1-alpha/2))-1]],alpha};
}
const report={model:design.model,seed:design.seed,bootstrap:design.bootstrap,n:raw.length,missing:scores.length-raw.length,
 attempts:sum(raw.map(x=>x.attempts)),failures:freq(raw.map(x=>x.reason||'complete')),setup:{},modes:{}};
for(const arm of design.arms){
 const rows=snapshots.filter(r=>r.arm===arm);
 report.setup[arm]={setupMs:dist(rows.map(r=>r.ms)),maintenanceMs:dist(rows.flatMap(r=>r.builds.map(b=>b.ms))),
  writerCalls:dist(rows.map(r=>r.packets.filter(p=>p.wiki).length)),otherCalls:dist(rows.map(r=>r.packets.filter(p=>!p.wiki).length)),
  fastMs:dist(rows.flatMap(r=>byUid.get(r.uid).tools.filter(t=>t.input?.mode==='fast').map(t=>t.ms))),
  pageMs:dist(rows.flatMap(r=>byUid.get(r.uid).tools.filter(t=>t.input?.mode==='detail').map(t=>t.ms)))};
}
for(const mode of ['fixed','choice']){
 const entries=scores.filter(m=>m.mode===mode);
 const results={arms:{},comparisons:{},purposes:{}};
 for(const arm of design.arms){
  const rows=entries.filter(m=>m.arm===arm);
  results.arms[arm]={...summary(rows),by:{}};
  for(const k of axes)results.arms[arm].by[k]=Object.fromEntries([...new Set(rows.map(m=>m[k]))].sort().map(v=>[v,summary(rows.filter(m=>m[k]===v))]));
 }
 for(const [a,b] of design.contrasts.map(x=>x.split('-')))results.comparisons[a+'-'+b]=paired(entries,a,b,.05);
 for(const purpose of [...new Set(cases.map(q=>q.purpose))])results.purposes[purpose]=paired(entries.filter(m=>m.purpose===purpose),'E','D',.05/6);
 report.modes[mode]=results;
}
// 主比较的随机序列完整保留。以下分层另列，不回填主比较。
for(const [mode,results] of Object.entries(report.modes)){
 const entries=scores.filter(m=>m.mode===mode);
 const pairs=[['D','B'],['D','D0'],['E','D'],['D0','B'],['D','A'],['C','B'],['B','A']];
 results.byType=Object.fromEntries([...new Set(cases.map(q=>q.type))].sort().map(type=>[type,Object.fromEntries(pairs.map(([a,b])=>[
  a+'-'+b,paired(entries.filter(m=>m.type===type),a,b,.05)
 ]))]));
}
zip('answers',raw.slice().sort((a,b)=>a.uid.localeCompare(b.uid)));
zip('scores',scores);
zip('snapshots',snapshots);
writeFileSync(join(out,'report.json'),JSON.stringify(report,null,2)+'\n');
if(audit)for(const file of ['report.json',...['blind','marks','answers','scores','snapshots'].map(n=>n+'.ndjson.gz')]){
 assert.ok(existsSync(join(EV,'study',file)));
 assert.deepEqual(readFileSync(join(out,file)),readFileSync(join(EV,'study',file)));
}
console.log({received:raw.length,scored:scores.length,missing:report.missing,attempts:report.attempts,archived:true,replayed:audit});
