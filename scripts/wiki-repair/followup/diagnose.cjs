// 只读上一轮合成问答，复算选择、取材和回答。live 仅可向本机指定实例请求。
const {readFileSync,appendFileSync,existsSync,writeFileSync}=require('node:fs');
const {gunzipSync}=require('node:zlib');
const {join}=require('node:path');
const assert=require('node:assert/strict');
const {PREV,EV}=process.env;
const data=f=>gunzipSync(readFileSync(join(PREV,'study',f+'.ndjson.gz'))).toString().trimEnd().split('\n').map(JSON.parse);
const scores=data('scores').filter(r=>r.type===1);
const orig=new Map(data('answers').map(a=>[a.uid,a]));
const blind=new Map(data('blind').map(a=>[a.number,a]));
const counts=(list,key)=>list.reduce((obj,x)=>{const v=key(x);obj[v]=(obj[v]??0)+1;return obj;},{});
const report={};
for(const arm of ['A','B','C','D0','D','E']){
 for(const mode of ['fixed','choice']){
  const all=scores.filter(r=>r.arm===arm&&r.mode===mode);
  const tally=r=>({n:r.length,got:r.filter(m=>m.got).length,sent:r.filter(m=>m.sent).length,ok:r.filter(m=>m.ok).length,
   missedSecond:r.filter(m=>m.sent&&!orig.get(m.uid).answer.split('|')[0].includes(blind.get(m.number).expected[1])).length,
   chooser:mode==='choice'?counts(r,m=>orig.get(m.uid).trace[0].content):{},failure:counts(r,x=>x.failure)});
  report[arm+'-'+mode]={...tally(all),edge:[0,1,2,3].map(e=>tally(all.filter(m=>m.edge===e)))};
 }
}
const picked=scores.filter(s=>s.mode==='choice'&&s.run===0&&s.arm==='D');
const guide='有多个问题时，先用快速搜索查完整问题。从主题页只得到部分依据时，继续查缺项。逐问核对后按提问顺序回答所有部分，不把主题名或关系当答案。';
const q=[];
for(const s of picked){
 const b=blind.get(s.number),d=orig.get(s.uid);
 const fixed=orig.get(scores.find(m=>m.mode==='fixed'&&m.arm==='D'&&m.run===0&&m.id===s.id).uid);
 for(const [name,messages] of [['choice',d.trace[0].messages],['partial',d.trace[1].messages],['all',fixed.trace[0].messages]]){
  for(const hint of [true,false])q.push({id:s.id,name,hint,expected:b.expected,
   messages:messages.map((m,i)=>hint&&i===0?{...m,content:guide+'\n'+m.content}:m)});
 }
}
const file=join(EV,'old-factor.ndjson');
const rows=existsSync(file)?readFileSync(file,'utf8').trimEnd().split('\n').map(JSON.parse):[];
const key=x=>[x.id,x.name,x.hint].join(':');
const done=new Set(rows.map(key));
let pos=0;
async function worker(){
 while(pos<q.length){
  const r=q[pos++];if(done.has(key(r)))continue;
  assert.ok(q.length===120&&!JSON.stringify(r.messages).includes('越界值'));
  const model='scribe-wiki-eval';
  const res=await fetch('http://127.0.0.1:1234/v1/chat/completions',{method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify({model,temperature:0,reasoning_effort:'none',max_tokens:r.name==='choice'?20:64,messages:r.messages})});
  assert.ok(res.ok);const result=await res.json();assert.equal(result.model,model);
  const raw=result.choices[0].message.content;
  const row={...r,raw,usage:result.usage,finish:result.choices[0].finish_reason};
  appendFileSync(file,JSON.stringify(row)+'\n');rows.push(row);
  if(rows.length%20===0)console.log(rows.length);
 }
}
async function main(){
 if(process.argv[2]==='live')await Promise.all(Array.from({length:4},worker));
 for(const name of ['choice','partial','all'])for(const hint of [false,true]){
  const group=rows.filter(x=>x.hint===hint&&x.name===name);
  report['old-'+name+'-'+hint]={n:group.length,search:group.filter(x=>/\bS\b/u.test(x.raw)).length,
   exact:group.filter(x=>x.raw.trim().split('|')[0]===x.expected.join('、')).length,
   both:group.filter(x=>x.expected.every(e=>x.raw.split('|')[0].includes(e))).length};
 }
 writeFileSync(join(EV,'diagnosis.json'),JSON.stringify(report,null,2)+'\n');
 console.log(Object.entries(report).slice(-6));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
