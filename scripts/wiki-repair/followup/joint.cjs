// 冻结的上一套会话不能改写。在临时目录派生相同入口，仅更换题库、分组、试验用的多问说明和漏转提醒。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const {spawnSync}=require('node:child_process');
const {hash}=require('./design.cjs');
const stage=process.argv[2];
assert.ok(['dry','check','pilot','live'].includes(stage));
const path=name=>join(__dirname,name);
const read=p=>fs.readFileSync(p,'utf8');
const dir=join(process.env.WORK,'joint-runner');
fs.mkdirSync(dir,{recursive:true});
const existing=JSON.parse(read(join(process.env.EV,'current','plan.json')));
let code=read(path('current.cjs'));
assert.equal(hash(code),existing.driver);
function change(original,next){
 assert.equal(code.split(original).length,2,original);
 code=code.replace(original,()=>next);
}
const standard='有多个问题时，先用快速搜索查完整问题。从主题页只得到部分依据时，继续查缺项。逐问核对后按提问顺序回答所有部分，不把主题名或关系当答案。';
const candidate='多问时，除非要求分查，首次快搜 query 须同时写入所有对象名和各自要点，不按目录拆查。逐问核对，补缺后按序答全。主题名和关系不能当答案。';
const examples=[
 '桑云塘堤|由小林巡查。|平竹运输|每周四出车。|桑云塘堤谁来巡查，平竹运输哪天出车？|小林|周四',
 '莓果器材|仓库在北门。|渔鹰灯展|闭展后拆灯。|必须分开查询。莓果器材的仓库在哪，渔鹰灯展什么时候拆灯？|北门|闭展后',
 '静湖展台|摆放两块灯牌。|逐字抄录静湖展台的灯牌说明。'
];
const extra={standard,candidate,gate:'D0 ordinary first and first evidence increase, fewer calls. B and D0 must retain material, citations, answer meaning, quote checks and separate instructions. No loss of strict passes per kind, no permission errors. No change in automatic defaults.',
 wrapper:hash(read(__filename)),reader:hash(read(path('joint-read.cjs'))),original:existing.driver,originalJudge:existing.judge};
change("process.env.WORK,'current'","process.env.WORK,'joint'");
change("process.env.EV,'current'","process.env.EV,'joint'");
code=code.replaceAll('current-cases.txt','joint-cases.txt');
change("const pilot="+code.split('const pilot=')[1].split(';\n')[0],"const pilot="+JSON.stringify(examples));
change('main?30:3','main?36:5');
change('return {id,title,other:b,question,','return {id,title,other:b,split:main?id>=12:id===1,question,');
change('seed:619453,','seed:728193,...'+JSON.stringify(extra)+',');
change('current-score.cjs','joint-score.cjs');
change('4 answers at most 16 calls, live 120 at most 480 calls','12 answers at most 48 calls, live 240 at most 960 calls');
change('D0 minus B by question type.','New minus old within B and D0, ordinary, split and quote.');
change('arm=>Array.from({length:main?3:1}',"arm=>['old','new'].flatMap(version=>Array.from({length:main?3:1}");
change('q,arm,rep,key:hash(JSON.stringify([plan.seed,q.id,arm,rep]))','q,arm,rep,version,key:hash(JSON.stringify([plan.seed,q.id,arm,rep,version]))');
change('})))).sort','}))))).sort');
// 同一毫秒更新时按随机主题号排序。事先平衡目录顺序，只看尚未发出的开场，不按结果筛选。
change('async function run(api,task){','async function run(api,task,discarded){\n let rebuild=false;');
change("   if(searchOnly)schema.properties.mode.enum=",`   if(!searchOnly&&q.other&&!turns.length){
    const first=dir[0].split('\\n').find(line=>line.includes('｜'))?.split('｜')[0];
    assert.ok(first===q.title||first===q.other);
    const planned=(q.id+task.rep)%2===0?q.title:q.other;
    if(first!==planned){
     rebuild=true;
     return api.emptyModelResponse('仅作建库预检。');
    }
   }
   if(searchOnly)schema.properties.mode.enum=`);
change("  if(done.status!=='done')",`  if(rebuild){
   assert.equal(turns.length,0);assert.equal(used,0);
   assert.equal((await h.store.load(admin.conversationId)).runs.flatMap(r=>r.deliveries??[]).filter(api.isMemoryV2Attempt).length,0);
   return 'again';
  }
  if(done.status!=='done')`);
change('JSON.stringify({...task,proof,','JSON.stringify({...task,discarded,proof,');
change('   await run(api[task.arm],task);',`   let count=0;
   while(await run(api[task.arm],task,count)==='again')assert.ok(++count<24);`);
change('const tools=[{',String.raw`assert.equal(spec.description.split(plan.standard).length,2);
   assert.equal(api.MULTI_QUESTION_GUIDANCE,plan.standard);
   const description=spec.description.replace(plan.standard,task.version==='old'?plan.standard:plan.candidate);
   const tools=[{`);
change('description:spec.description','description');
change('api.MEMORY_SOURCE_STOP_HINT]', 'api.MEMORY_SOURCE_STOP_HINT,api.MEMORY_DETAIL_RETRY_HINT]');
change(' if(main)save(', ' assert.deepEqual(plan.bundles,'+JSON.stringify(existing.bundles)+');\n if(main)save(');
change("const output=join(ev,step+'.ndjson');",String.raw`const output=join(ev,step+'.ndjson');
if(real){
 for(const file of step==='live'?['dry','check','pilot']:['dry','check']){
  const review=JSON.parse(read(join(ev,file+'.json')));
  for(const item of Object.values(review))assert.ok(item.totals.every(g=>!g.errors));
 }
}`);
code=code.replaceAll('__dirname','process.env.FIX').replace("require('./design.cjs')","require(join(process.env.FIX,'design.cjs'))");
const file=join(dir,'runner.cjs');
fs.writeFileSync(file,code);
const run=spawnSync(process.execPath,[file,stage],{stdio:'inherit',env:{...process.env,FIX:__dirname,NODE_PATH:join(process.cwd(),'node_modules')}});
assert.equal(run.status,0);
