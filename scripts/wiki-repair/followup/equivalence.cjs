// 独立重建两版测试库。只比对取材和权限，不读模型的答卷，也不回填正式评分。
const {join,relative}=require('node:path');
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {cases,pilot,hash}=require('./design.cjs');
const {WORK,EV}=process.env;
const [,,action,mark,sample]=process.argv;
assert.ok(['check','capture'].includes(action));
if(mark)assert.ok(/^[\w-]+$/u.test(mark));
const list=sample==='pilot'?pilot:cases;
const withQueries=sample==='queries';
function reissued(){
 const rows=require('node:zlib').gunzipSync(fs.readFileSync(join(EV,'study','answers.ndjson.gz'))).toString().trimEnd().split('\n').map(JSON.parse);
 assert.equal(rows.length,4320);
 const byQuestion=new Map();
 for(const row of rows){
  const key=row.arm+'-'+row.id;
  const queries=byQuestion.get(key)??new Set();
  for(const {input} of row.tools)if(input?.mode==='fast')queries.add(input.query);
  byQuestion.set(key,queries);
 }
 return byQuestion;
}
function compare(names){
 const load=name=>fs.readFileSync(join(EV,name+'.ndjson'),'utf8').trimEnd().split('\n').map(JSON.parse);
 const [ref,actual]=names.map(load);
 assert.equal(ref.length,actual.length);assert.equal(actual.length,5*list.length);
 const issues={},arms={};
 for(let i=0;i<actual.length;i++){
  const a=ref[i],b=actual[i];assert.equal(a.id,b.id);assert.equal(a.arm,b.arm);
  for(const field of Object.keys(a)){
   if(JSON.stringify(a[field])===JSON.stringify(b[field]))continue;
   (issues[field]??=[]).push([a.id,a.arm]);
  }
  arms[a.arm]=(arms[a.arm]??0)+1;
 }
 console.log(JSON.stringify({n:ref.length,arms,issues}));
}
async function capture(){
 process.env.WORK=join(WORK,'compare-'+mark);
 const {compile,prepare,folder}=require('./fixture.cjs');
 await compile();
 const freeze=JSON.parse(fs.readFileSync(join(EV,'study','freeze.json'),'utf8'));
 const hashes={};
 const requests=withQueries?reissued():null;
 for(const name of ['B.cjs','D.cjs']){
  const raw=fs.readFileSync(join(folder,name),'utf8');
  const prefix=relative(process.cwd(),process.env.ROOT);
  const normalized=prefix?raw.replaceAll(prefix+'/node_modules/','node_modules/'):raw;
  hashes[name]={actual:hash(raw),normalized:hash(normalized),reference:freeze.hashes[name]};
  if(mark.startsWith('frozen'))assert.equal(hashes[name].normalized,freeze.hashes[name]);
 }
 console.error(JSON.stringify(hashes));
 for(const q of list)for(const arm of ['B','C','D0','D','E']){
  // 编号只用来区分隔离记录。固定记录生成所用的时钟与序列，主题、凭据及数据库仍按运行时独立创建。
  const clock=Date.now,random=Math.random;
  let seed=732101,now=Date.UTC(2026,5,12);
  Math.random=()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
  Date.now=()=>now++;
  try{
   await prepare(q,arm,'compare',async(row,search)=>{
    const title=id=>row.directory.find(d=>d.id===id)?.title??'';
    const pageOrder=row.directory.map(d=>d.title);
    const topics=[],ordered=[],answers=[];
    if(arm!=='C'){
     const quick=await search({mode:'fast',query:q.question});
     assert.ok(!quick.stale);
     for(const item of quick.result.items){
      assert.ok(!item.text.includes('越界值')&&item.text!==q.prior);
      ordered.push(item.text);
      const ref=item.refs[0];
      const output=ref?await search({mode:'source',id:item.id,ref}):undefined;
      answers.push([item.text,item.v,output?.result.status,output?.result.excerpt?.text]);
     }
    }
    for(const {id} of row.directory){
     const p=row.pages[id];
     const read=await search({mode:'detail',id});
     assert.ok(!read.stale&&read.result.status==='ok');
     const members=read.result.items.map(c=>[c.text,c.v]);
     assert.ok(!JSON.stringify(members).includes('越界值')&&(!q.prior||!JSON.stringify(members).includes(q.prior)));
     topics.push([title(id),p.strategy,p.claims.map(c=>c.text).sort(),p.links.map(l=>[l.kind,title(l.id),l.incoming]).sort(),members.sort()]);
    }
    const replays=[];
    if(requests)for(const query of requests.get(arm+'-'+q.id)){
     assert.notEqual(arm,'C');
     const hit=await search({mode:'fast',query});
     assert.ok(!hit.stale&&!JSON.stringify(hit.result).includes('越界值'));
     replays.push({query,status:hit.result.status,items:(hit.result.items??[]).map(c=>[c.text,c.v])});
    }
    console.log(JSON.stringify({id:q.id,arm,pageOrder,ordered,fast:[...ordered].sort(),originals:answers.sort(),topics:topics.sort(),replays:withQueries?replays:undefined}));
   });
  }finally{Math.random=random;Date.now=clock;}
 }
}
if(action==='capture')capture().catch(e=>{console.error(e);process.exitCode=1;});
else compare([withQueries?'compare-frozen-queries':'compare-frozen',mark]);

