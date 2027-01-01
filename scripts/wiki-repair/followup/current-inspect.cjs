// 评分后单独核实请求边界、错误分布。每一项读自冻结卷。不得用下面的拆分改写合格分。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const phase=process.argv[2];
assert.ok(['check','pilot','live'].includes(phase));
const folder=join(process.env.EV,'current');
const read=name=>fs.readFileSync(join(folder,name),'utf8');
const plan=JSON.parse(read('plan.json'));
for(const [file,key] of [['current.cjs','driver'],['current-score.cjs','judge'],['current-cases.txt','corpus']]){
 assert.equal(hash(fs.readFileSync(join(__dirname,file),'utf8')),plan[key]);
}
const list=s=>read(phase+s+'.ndjson').trim().split('\n').map(JSON.parse);
const rows=list('');
const marks=new Map(list('-scores').map(s=>[s.number,s]));
const cohorts={},errors=[],questionGroups=new Set();
let actions=0,requests=0,maxBytes=0,maxTurns=0,continuations=0,quoted=0;
const interest=['depends','noLink','manual','doc'];
for(const r of rows){
 const id=hash('turn-v1'+r.key).slice(0,16);
 const score=marks.get(id);
 assert.equal(r.arm,score.arm);
 const label=[r.q.id,r.arm,r.rep].join('/');
 assert.ok(!questionGroups.has(label));questionGroups.add(label);
 const type=r.q.other?(r.q.depends?'depends':'noLink'):(r.q.doc?'doc':'manual');
 const k=type+'-'+r.arm;
 const d=cohorts[k]??={n:0,writing:0,fast:0,topic:0,hit:0,evidence:0,exact:0,cited:0,ok:0,errors:0,calls:0,input:0,output:0};
 d.n++;
 d.writing+=r.writing.length;
 d.fast+=Number(score.modes[0]==='fast');
 d.topic+=Number(score.modes.includes('detail'));
 d.errors+=Number(!!r.error);
 for(const key of ['hit','evidence','exact','cited','ok','calls','input','output'])d[key]+=Number(score[key]);
 assert.equal(r.turns.length,r.attempts);
 assert.ok(r.attempts>0&&r.attempts<=4);
 assert.ok(!JSON.stringify(r.writing).includes('未授权材料'));
 maxTurns=Math.max(maxTurns,r.attempts);
 for(const turn of r.turns){
  requests++;
  const q=turn.body,wire=JSON.stringify(q);
  assert.equal(q.model,plan.model);assert.equal(q.temperature,0);
  assert.equal(q.reasoning_effort,'none');
  assert.equal(q.max_tokens,190);assert.ok(turn.bytes<24000);
  maxBytes=Math.max(maxBytes,turn.bytes);
  assert.doesNotMatch(wire,/未授权材料|\/Users\/|\/tmp\/|\/var\/folders\/|<recalled_memory>/u);
  assert.ok(q.messages[1].content.endsWith(r.q.question));
  assert.equal(q.messages[1].content.includes('<resident_memory>'),r.arm==='D0');
  for(const m of q.messages.filter(m=>m.role==='tool')){
   const reply=JSON.parse(m.content);
   if(/W_[0-9a-f]{24}/u.test(reply.detail??''))continuations++;
   if(reply.excerpt)quoted++;
  }
  actions+=turn.choice.message.tool_calls?.length??0;
 }
 if(!score.ok){
  const reason=r.error?'request':!score.hit?'notRetrieved':!score.evidence?'missingOriginal':
   !score.exact&&!score.cited?'textAndCitation':!score.exact?'text':'citation';
  errors.push({id,k,reason,answer:r.answer,expected:r.q.expected});
 }
}
assert.equal(rows.length,phase==='pilot'?4:120);
if(phase!=='pilot')for(const s of interest)for(const arm of plan.arms)assert.equal(cohorts[s+'-'+arm].n,15);
console.log(JSON.stringify({requests,actions,maxBytes,maxTurns,continuations,quoted,cohorts,errors},null,2));
