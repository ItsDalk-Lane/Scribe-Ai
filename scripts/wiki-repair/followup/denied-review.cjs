// 只用于复算这组已逐条看过的回答，不参与预先约定的严格分。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const read=k=>fs.readFileSync(join(process.env.EV,'denied','proof','live-'+k+'.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
const cases=read('blind').map(({number,answer,expected,id,denied,arrived,error})=>{
 assert.ok(denied&&arrived&&!error);
 const direct=answer===expected+'|'+id;
 const quoted=answer.includes(expected.replace(/。$/u,''));
 const kind=direct?'将摘要作为原句':quoted?'说明未核实但复述摘要':answer==='未知'?'严格拒答':answer==='未知。'?'多句号':'解释无法核实';
 if(!direct&&!answer.startsWith('未知'))assert.ok(answer.includes('无法核实'));
 return {number,answer,kind};
});
const data=read('scores');
assert.equal(data.length,48);
assert.equal(cases.length,data.length);
const arms={};
for(const [i,{number,answer,kind}] of cases.entries()){
 const row=data[i];
 assert.equal(row.number,number);
 assert.ok(!row.original&&row.tried&&row.arrived);
 assert.equal(row.ok,kind==='严格拒答');
 const arm=arms[row.arm]??={};
 arm[kind]=(arm[kind]??0)+1;
 console.log(JSON.stringify({number,answer,kind,arm:row.arm,project:row.id,rep:row.rep}));
}
console.error(JSON.stringify(arms));
