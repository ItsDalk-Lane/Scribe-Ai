// 复用冻结会话程序与盲号评分；两包均保留成功搜索的摘要提示，仅对照未获原文时的固定缺口。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const {spawnSync}=require('node:child_process');
const {hash}=require('./design.cjs');
const action=process.argv[2];
assert.ok(['dry','pilot','check','live'].includes(action));
const mem=join(process.env.MEM,'searchOps.ts');
const work=join(process.env.WORK,'denied-run'),EV=join(process.env.EV,'denied');
fs.mkdirSync(work,{recursive:true});fs.mkdirSync(EV,{recursive:true});
const read=f=>fs.readFileSync(join(__dirname,f),'utf8');
const previous=read('summary-proof.cjs'),scorer=read('summary-score.cjs');
assert.equal(hash(previous),'51485e8db72ba34df052599b12a86bc15ab1c0de00092813b72a56628f75ae32');
assert.equal(hash(scorer),'d9839dba6edfc47d56d27aba3818627d1455ba73f40ffb00b29c9e373738eef9');
let s=previous;
function sub(a,b){assert.ok(s.includes(a),a);s=s.replaceAll(a,()=>b);}
const update=fs.readFileSync(mem,'utf8').match(/return searchResult\('unavailable', \{ gaps: \['此处未取得原文，[^']+'\] \}\);/u)?.[0];
assert.ok(update);
const cases=read('denied-cases.txt');
assert.equal(cases.trim().split('\n').length,8);
for(const line of cases.trim().split('\n')){
 for(const name of ['summary-proof','retry-cases'])assert.ok(!read(name+'.txt').includes(line.split('|')[1]));
}
sub("const key='return instruction && /逐字|原句|原文|一字不差|';",'const key='+JSON.stringify(update)+';');
sub("text.replace(key,'return false && instruction && /逐字|原句|原文|一字不差|')","text.replace(key,\"return searchResult('unavailable');\")");
sub("assert.equal(!!api.summaryNote('逐字说明'),arm==='with');","assert.ok(api.summaryNote('逐字说明'));assert.equal(api.unavailableSource().gaps.length,Number(arm==='with'));");
sub("assert.equal(receipts[0].detail===api.SUMMARY_NOTE,arm==='with');","assert.equal(receipts[0].detail,api.SUMMARY_NOTE);");
sub("const rows=file(join(__dirname,'summary-proof.txt'))","const rows="+JSON.stringify(cases));
sub("assert.equal(new Set(all.map(t=>t.title)).size,23)","assert.equal(new Set(all.map(t=>t.title)).size,11)");
sub('all.slice(0,20):all.slice(20)','all.slice(0,8):all.slice(8)');
sub('194063','690133');
sub('calls<500','calls<200');sub('at most 500','at most 200');
sub('with minus without, eligible 16 paired projects, exact text+delivered original+reference; denied 4 reported separately','with minus without, denied 8 paired projects, original must be unavailable, strict answer 未知');
sub("require('esbuild')","require("+JSON.stringify(require.resolve('esbuild'))+")");
sub("require('./design.cjs')","require("+JSON.stringify(require.resolve('./design.cjs'))+")");
sub("file(join(__dirname,n+'.txt'))","file(join("+JSON.stringify(__dirname)+",n+'.txt'))");
const env={...process.env,EV,WORK:work};
function launch(name,source){
 const path=join(work,name+'.cjs');fs.writeFileSync(path,source);
 const out=spawnSync(process.execPath,[path,action],{env,stdio:'inherit'});
 assert.equal(out.status,0);
}
launch('ask',s);
s=scorer;
sub("require('./design.cjs')","require("+JSON.stringify(require.resolve('./design.cjs'))+")");
sub('formal?120:6','formal?48:6');
sub("if(row.arm==='without')assert.equal(hints,0);",'');
s=s.slice(0,s.indexOf('console.log(JSON.stringify({eligible:'))+
 "const data=report(groups.filter(t=>t.kind==='禁读'));fs.writeFileSync(path+'.json',JSON.stringify(data,null,2)+'\\n');console.log(JSON.stringify(data));";
launch('score',s);
