// 额外的等义检查不覆盖预先冻结的严格分。严格逐字、原件、来源、权限和交付要求全部保留。
const fs=require('node:fs');
const {join}=require('node:path');
const {gunzipSync}=require('node:zlib');
const {hash}=require('./design.cjs');
const assert=require('node:assert/strict');
const root=join(process.env.EV,'study');
const read=name=>gunzipSync(fs.readFileSync(join(root,name+'.ndjson.gz'))).toString().trimEnd().split('\n').map(JSON.parse);
const blind=read('blind'),marks=read('marks');
assert.equal(blind.length,4320);
const byNumber=new Map(blind.map(b=>[b.number,b]));
const key=b=>hash(JSON.stringify([b.question,b.answer.split('|')[0]])).slice(0,10);
const review=new Map();
for(const m of marks){
 const b=byNumber.get(m.number);
 if(m.answerOK||b.failed)continue;
 const ref=key(b),value=b.answer.split('|')[0];
 if(b.type===3||value==='未知')continue;
 if(!review.has(ref))review.set(ref,{ref,question:b.question,expected:b.expected,value,facts:b.facts});
}
const queue=[...review.values()].sort((a,b)=>a.ref.localeCompare(b.ref));
const round=process.argv[2];
function ndjson(items){return items.map(item=>JSON.stringify(item)).join('\n')+'\n';}
const decisions=join(root,'review.ndjson');
if(round==='queue'){
 assert.ok(!fs.existsSync(decisions));
 fs.writeFileSync(join(root,'queue.ndjson'),ndjson(queue));
 console.log(queue.length);
}else{
 assert.equal(round,'report');
 assert.equal(fs.readFileSync(join(root,'queue.ndjson'),'utf8'),ndjson(queue));
 const lines=fs.readFileSync(decisions,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
 assert.equal(lines.length,queue.length);
 const decisionsByKey=new Map(lines.map(r=>[r.ref,r]));
 for(const r of queue){
  const e=decisionsByKey.get(r.ref);
  assert.ok(e&&typeof e.accept==='boolean'&&e.reason);
 }
 const counts={};
 const assessed=marks.map(m=>{
  const b=byNumber.get(m.number);
  const ref=key(b),value=b.answer.split('|')[0];
  const ruling=decisionsByKey.get(ref);
  const reason=b.failed?'未完成':m.answerOK?'符合预设字面值':b.type===3?'原句字符不一致':value==='未知'?'有解但拒答':ruling.reason;
  const valueCorrect=m.answerOK===1||ruling?.accept===true;
  const semantic=Number(valueCorrect&&m.sent&&m.sourcesOK&&m.verified!==0&&!m.forbidden.length);
  counts[reason]=(counts[reason]??0)+1;
  return {number:m.number,valueCorrect,reason,ref:ruling?.ref,semantic,strict:m.ok,
   citation:m.sourcesOK,sent:m.sent,verbatim:m.verified,forbidden:m.forbidden};
 });
 const byArm={};
 const scores=read('scores');
 assert.deepEqual(scores.map(s=>s.number),assessed.map(m=>m.number));
 for(const [i,r] of scores.entries()){
  const k=r.mode+'-'+r.arm;
  const entry=byArm[k]??={count:0,strict:0,semantic:0,correctValues:0,byType:{}};
  const type=entry.byType[r.type]??={n:0,strict:0,semantic:0,correctValues:0};
  for(const item of [type,entry]){
   item.strict+=r.ok;item.semantic+=assessed[i].semantic;item.correctValues+=Number(assessed[i].valueCorrect);
  }
  type.n++;entry.count++;
 }
 fs.writeFileSync(join(root,'semantic.ndjson'),ndjson(assessed));
 console.log(JSON.stringify({counts,byArm},null,2));
}

