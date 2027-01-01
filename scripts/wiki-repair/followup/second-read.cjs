// 生成不含组别、原判和预期分数的独立复审材料。只验证回填格式，不改变预注册分数或推断复核人身份。
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {gunzipSync}=require('node:zlib');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const root=process.env.EV;
const read=file=>{
 const path=join(root,file);
 const raw=file.endsWith('.gz')?gunzipSync(fs.readFileSync(path)).toString():fs.readFileSync(path,'utf8');
 return raw.trim().split('\n').map(JSON.parse);
};
const records=new Map();
function include(set,number,question,facts,answer){
 const value=answer.split('|')[0];
 const id=hash(JSON.stringify([question,value])).slice(0,12);
 const record=records.get(id)??{id,question,facts,value,keys:[]};
 assert.equal(record.question,question);
 assert.equal(record.value,value);
 record.keys.push({set,number});records.set(id,record);
}
for(const name of ['study','confirm/study','paired-live']){
 const paired=name==='paired-live';
 const rows=read(name+(paired?'-blind.ndjson':'/blind.ndjson.gz'));
 const marks=read(name+(paired?'-marks.ndjson':'/marks.ndjson.gz'));
 assert.equal(rows.length,marks.length);
 const controls=new Set();
 for(const [i,r] of rows.entries()){
  const mark=marks[i];assert.equal(r.number,mark.number);
  if(r.failed||r.failure||r.type===3||r.answer.split('|')[0]==='未知')continue;
  if(paired?mark.values:mark.answerOK){
   if(!paired&&r.type!==1||controls.has(r.question)||controls.size>=5)continue;
   controls.add(r.question);
  }
  include(name,r.number,r.question,paired?r.values:r.facts,r.answer);
 }
}
// 增补卷含故障恢复试验。先移除引用部分，再按原字面归并。只判断答值和材料的意思是否相同。
const extended=process.argv[2]==='--extended';
if(extended){
 const actual=new Map(read('retry/live.ndjson').map(r=>[r.uid,r.q]));
 for(const r of read('retry/live-blind.ndjson')){
  assert.ok(!r.error);
  const q=actual.get(r.uid);
  assert.equal(q.question,r.question);
  include('retry',r.number,r.question,[q.x,q.y],r.answer.split(/\s*[|｜]/u)[0]);
 }
}
const rows=[...records.values()].sort((a,b)=>a.id.localeCompare(b.id));
const sheet=rows.map(({id,question,facts,value})=>({id,question,facts,value,accept:null,reason:''}));
const txt=data=>data.map(r=>JSON.stringify(r)).join('\n')+'\n';
const prefix=extended?'second-extended':'second';
const dest=join(root,prefix+'-read.ndjson');
const index=join(root,prefix+'-index.ndjson');
const filled=process.argv[extended?3:2];
if(!filled){
 for(const [path,body] of [[dest,sheet],[index,rows.map(({id,keys})=>({id,keys}))]]){
  if(fs.existsSync(path))assert.equal(fs.readFileSync(path,'utf8'),txt(body));
  else fs.writeFileSync(path,txt(body),{flag:'wx'});
 }
 console.log(JSON.stringify({rows:rows.length,answers:rows.reduce((n,t)=>n+t.keys.length,0),file:hash(txt(sheet))}));
}else{
 const answers=read(filled);
 assert.equal(answers.length,sheet.length);
 const decisions=new Map(answers.map(r=>[r.id,r]));
 for(const input of sheet){
  const output=decisions.get(input.id);assert.ok(output);
  assert.deepEqual({...output,accept:null,reason:''},input);
  assert.ok(typeof output.accept==='boolean'&&typeof output.reason==='string'&&output.reason.trim().length>0);
 }
 console.log(JSON.stringify({reviewed:answers.length,content:hash(txt(answers))}));
}
