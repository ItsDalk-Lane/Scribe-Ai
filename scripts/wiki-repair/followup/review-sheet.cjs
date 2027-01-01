// 合并争议值和独立对照。复审用文件只有问题、两条依据、无引文的答值和盲号。
// 向复核人仅提供 review.html。反查或回填时不修改原始结果。
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {hash}=require('./design.cjs');
const [,,dir,...params]=process.argv;
const joint=params.includes('--joint'),baseOnly=params.includes('--base');
assert.ok(!(joint&&baseOnly));
const filled=params.find(s=>!s.startsWith('--'));
const read=f=>fs.readFileSync(join(process.env.EV,f),'utf8').trim().split('\n').map(JSON.parse);
const records=new Map(),keys=new Set();
function add(t,links){
 const value=t.value.replace(/(?:[|｜，,]\s*M-[0-9a-f]{16})(?:\s*[,，、]\s*M-[0-9a-f]{16})*\s*[。.]?$/u,'').trim();
 const data={question:t.question,facts:t.facts,value};
 assert.equal(t.facts.length,2);
 assert.doesNotMatch(JSON.stringify(data),/M-[0-9a-f]{8}|src_|T[0-9a-f]{16}|\/Users\//u);
 const id=hash('review-plain-348701'+JSON.stringify(data)).slice(0,16);
 const r=records.get(id)??{data,keys:[]};
 assert.deepEqual(r.data,data);
 for(const pair of links){
  const s=JSON.stringify(pair);assert.ok(!keys.has(s));keys.add(s);r.keys.push(pair);
 }
 records.set(id,r);
}
function addAnswers(set,count){
 const last=read(set+'/live-reading-map.ndjson');
 assert.equal(last.length,count);
 for(const item of read(set+'/live-reading.ndjson')){
  const refs=last.filter(r=>r.id===item.id).map(r=>({set,number:r.number}));
  assert.ok(refs.length);add(item,refs);
 }
}
if(joint){
 addAnswers('joint',192);assert.equal(keys.size,192);
}else{
 const base=new Map(read('second-extended-index.ndjson').map(r=>[r.id,r.keys]));
 for(const item of read('second-extended-read.ndjson'))add(item,base.get(item.id));
 assert.equal(keys.size,309);assert.equal(records.size,71);
 if(!baseOnly){
  addAnswers('current',60);assert.equal(keys.size,369);
 }
}
const sheet=[...records.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([id,r])=>({id,...r.data,accept:null,reason:''}));
const version=hash(JSON.stringify(sheet));
const index=sheet.map(({id})=>({id,keys:records.get(id).keys}));
const save=(name,body)=>{
 const f=join(dir,name);
 if(fs.existsSync(f))assert.equal(fs.readFileSync(f,'utf8'),body);
 else fs.writeFileSync(f,body,{flag:'wx'});
};
const details={version,values:sheet.length,answers:keys.size};
if(filled){
 const result=JSON.parse(fs.readFileSync(filled,'utf8'));
 assert.equal(result.version,version,'答卷版本不符');
 assert.equal(result.rows.length,sheet.length);
 const byId=new Map(result.rows.map(r=>[r.id,r]));
 let yes=0,affected=0;
 for(const row of sheet){
  const r=byId.get(row.id);
  assert.ok(r,'漏题或盲号有误');
  assert.deepEqual({...r,accept:null,reason:''},row);
  assert.ok(typeof r.accept==='boolean'&&typeof r.reason==='string'&&r.reason.trim().length>0&&r.reason.length<=600);
  if(r.accept){yes++;affected+=records.get(row.id).keys.length;}
 }
 console.log(JSON.stringify({...details,equivalent:yes,coveredByEquivalent:affected,digest:hash(JSON.stringify(result))}));
}else{
 fs.mkdirSync(dir,{recursive:true});
 const data=JSON.stringify({version,rows:sheet}).replace(/</gu,'\\u003c');
 const template=fs.readFileSync(join(__dirname,'review-sheet.html'),'utf8');
 assert.equal(template.split('/*REVIEW_DATA*/').length,2);
 save('review.html',template.replace('/*REVIEW_DATA*/',()=>data));
 save('index.ndjson',index.map(t=>JSON.stringify(t)).join('\n')+'\n');
 console.log(JSON.stringify(details));
}
