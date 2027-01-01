// 逐字定位补充试验。复用冻结的取材、出题协议和判分，保留原始程序，不覆盖前一轮档案。
const fs=require('node:fs');
const {join,resolve}=require('node:path');
const {spawnSync}=require('node:child_process');
const assert=require('node:assert/strict');
const {design,hash,cases}=require('./design.cjs');
const action=process.argv[2];
const pilot=['pilot','sample'].includes(action),grade=['score','replay','sample'].includes(action);
assert.ok(['pilot','run','score','replay','sample','prepare'].includes(action));
const {WORK,EV}=process.env;
const folder=join(WORK,pilot?'confirm-pilot':'confirm'),ev=join(EV,pilot?'confirm-pilot':'confirm');
fs.mkdirSync(join(ev,'study'),{recursive:true});
fs.mkdirSync(join(folder,'followup'),{recursive:true});
const read=f=>fs.readFileSync(join(__dirname,f),'utf8');
const lines=f=>read(f).trimEnd().split('\n');
const items=lines('confirm-cases.txt').concat(lines('quotes.txt'));
const splits=items.map((line,i)=>{
 const [project,body,question,first,second,last]=line.split('|');
 const type=i<20?1:3, family=Number(i%20>=10);
 const facts=[project+body,project+(second??(family?'复核表放在底层。':'每周一重新编号。'))];
 assert.ok(type===1?body.includes(first)&&second.includes(last):question.includes('逐字'));
 assert.ok(question.includes(project));
 return {id:'V'+String(i+1).padStart(3,'0'),project,facts,question,type,family,edge:(i+1)%4,phase:i%3+1,
  prior:project+'尚待登记。',expected:type===1?[first,last]:[facts[0]],required:type===1?[0,1]:[0],
  purpose:design.purposes[i%6],forbidden:['尚待登记','越界值']};
});
assert.equal(new Set([...cases,...splits].map(q=>q.project)).size,160);
const list=pilot?cases.filter(q=>['H021','H063','H075'].includes(q.id)):splits;
const config={...design,arms:['B','Bprev','D0','D','Dprev'],contrasts:['D-Dprev','B-Bprev','D-B','D-D0','D0-B'],
 seed:402918,repeat:pilot?1:3,maxCalls:pilot?60:2400,adjust:'primary = D−Dprev for type 3, other comparisons exploratory'};
const created={config,list,driver:hash(fs.readFileSync(__filename)),product:hash(fs.readFileSync('src/orchestration/memoryV2/toolContract.ts'))};
for(const file of ['fixture.cjs','run.cjs','score.cjs','design.cjs']){
 const match=fs.readFileSync(join(EV,'study','protocol.sha256'),'utf8').split('\n').find(l=>l.endsWith('  '+file));
 assert.equal(hash(read(file)),match.slice(0,64));created[file]=hash(read(file));
}
function replace(source,before,after){
 assert.ok(source.includes(before),before);
 return source.replaceAll(before,after);
}
// 全部组用相同构建。prev 仅移除新增的逐字指引，其他系统指令、工具预算与权限均与原实验相同。
let run=read('run.cjs');
run=replace(run,"['fixed','choice']","['choice']");
run=replace(run,"searchAllowed=arm!=='C'","searchAllowed=true");
run=replace(run,"expanded=['D','E'].includes(arm)","expanded=['D','Dprev'].includes(arm)");
run=replace(run,run.match(/ const guide=arm.*\n/u)[0],
 " assert.ok(api.VERBATIM_GUIDANCE&&api.MULTI_QUESTION_GUIDANCE);\n const guide=[api.MULTI_QUESTION_GUIDANCE,...arm.endsWith('prev')?[]:[api.VERBATIM_GUIDANCE]].join('\\n');\n");
run=replace(run,"prepare(task.q,task.arm,task.uid,(...args)=>answer(task,...args))",
 "prepare(task.q,task.arm.replace('prev',''),task.uid,(row,...args)=>answer(task,{...row,arm:task.arm},...args))");
let scoring=read('score.cjs');
scoring=replace(scoring,"['fixed','choice']","['choice']");
scoring=replace(scoring,"!page&&row.arm!=='B'","!page&&!row.arm.startsWith('B')");
scoring=replace(scoring,scoring.match(/ for\(const purpose of .*\n/u)[0],'');
scoring=replace(scoring,scoring.match(/ const pairs=\[\['D','B'.*\n/u)[0]," const pairs=design.contrasts.map(k=>k.split('-'));\n");
created.run=hash(run);created.scoring=hash(scoring);
const lock=join(ev,'parameters.json');
const data=JSON.stringify(created,null,2)+'\n';
if(fs.existsSync(lock))assert.equal(fs.readFileSync(lock,'utf8'),data);
else fs.writeFileSync(lock,data,{flag:'wx'});
const modules=JSON.stringify(resolve(__dirname,'design.cjs'));
fs.writeFileSync(join(folder,'design.cjs'),"module.exports={...require("+modules+"),design:"+JSON.stringify(config)+",cases:"+JSON.stringify(list)+"};");
const fixture=replace(read('fixture.cjs'),"require('esbuild')","require("+JSON.stringify(require.resolve('esbuild'))+")");
fs.writeFileSync(join(folder,'fixture.cjs'),fixture);
fs.writeFileSync(join(folder,'run.cjs'),run);
fs.writeFileSync(join(folder,'score.cjs'),scoring);
if(action!=='prepare'){
 const result=spawnSync(process.execPath,[join(folder,grade?'score.cjs':'run.cjs'),grade?(action==='replay'?'--replay':''):'heldout'],
  {env:{...process.env,WORK:folder,EV:ev},stdio:'inherit'});
 assert.equal(result.status,0);
 if(!grade)fs.copyFileSync(join(folder,'followup','freeze.json'),join(ev,'study','freeze.json'));
}

