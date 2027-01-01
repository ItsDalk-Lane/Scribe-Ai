// 只解释格式与语义差异。先取盲号，再按答案值归并，填写理由后才与组别汇总。不得更改原判。
const assert=require('node:assert/strict'),fs=require('node:fs');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const [,,stage,review]=process.argv;
assert.ok(['check','live','pilot'].includes(stage));
const folder=join(process.env.EV,'joint');
const read=name=>fs.readFileSync(join(folder,name),'utf8').trim().split('\n').map(JSON.parse);
const save=(name,values)=>{
 const file=join(folder,stage+'-'+name+'.ndjson');
 const data=values.map(t=>JSON.stringify(t)).join('\n')+'\n';
 if(fs.existsSync(file))assert.equal(fs.readFileSync(file,'utf8'),data);
 else fs.writeFileSync(file,data,{flag:'wx'});
};
const cases=fs.readFileSync(join(__dirname,'joint-cases.txt'),'utf8').trim().split('\n').map(line=>line.split('|'));
const facts=new Map(cases.filter(row=>row.length===7).map(([a,v,b,w,q])=>[q,[a+v,b+w]]));
const answers=read(stage+'-blind.ndjson');
const values=new Map();
const casesByNumber=answers.filter(r=>r.detail.length===2).map(r=>{
 const value=r.answer.split(/[|｜]/u)[0].trim();
 const id=hash(JSON.stringify([r.question,value])).slice(0,12);
 const content={id,question:r.question,facts:facts.get(r.question)??[r.expected],value,accept:null,reason:''};
 if(values.has(id))assert.deepEqual(content,values.get(id));
 values.set(id,content);
 const refs=r.answer.match(/M-[0-9a-f]{16}/gu)??[];
 const sourceOK=r.detail.every(p=>p.hit&&refs.includes(p.id))&&refs.length===r.detail.length;
 return {number:r.number,id,sourceOK};
});
const sheet=[...values.values()].sort((a,b)=>a.id.localeCompare(b.id));
save('reading',sheet);
save('reading-map',casesByNumber);
if(!review)console.log(JSON.stringify({values:sheet.length,answers:casesByNumber.length}));
else{
 const rows=read(review);
 assert.equal(rows.length,sheet.length);
 const byId=new Map(rows.map(r=>[r.id,r]));
 for(const t of sheet){
  const r=byId.get(t.id);assert.ok(r);
  assert.deepEqual({...r,accept:null,reason:''},t);
  assert.ok(typeof r.accept==='boolean'&&typeof r.reason==='string'&&r.reason.trim().length>0);
 }
 const marks=read(stage+'-scores.ndjson');
 const pairs=new Map(casesByNumber.map(t=>[t.number,t]));
 for(const arm of ['B','D0'])for(const version of ['old','new'])for(const kind of ['pair','split']){
  const data=marks.filter(t=>t.arm===arm&&t.kind===kind&&t.version===version);
  const why={};
  for(const r of data){
   const k=pairs.get(r.number);
   const result=r.error?'请求异常':!r.evidence?'材料不全':!k.sourceOK?'引文缺失或不符':!byId.get(k.id).accept?'意思不符':r.ok?'严格合格':'格式或措辞';
   why[result]=(why[result]??0)+1;
  }
  console.log(JSON.stringify({arm,version,kind,answers:data.length,why}));
 }
}
