// 仅作错误拆解。按实际材料核定五种完整回答，保留原有逐字及 ASCII 格式评分和匿名复审表。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const base=process.env.EV;
const read=key=>fs.readFileSync(join(base,'paired-live-'+key+'.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
const longer=[
 ['方框','方框标识','给出圈出错误的标识方法，与指定图形相同。'],
 ['长廊','沿长廊退场','保留动作，未改变通道。'],
 ['长廊','观众沿长廊退场','保留主体和动作，与嘉宾通道有明确区分。'],
 ['花名','自己的花名','保留申请人身份限定，与材料一致。'],
 ['桂嫂','桂嫂接收登记','保留接收动作，没有改变登记人。'],
];
const blind=read('blind'),marks=read('marks');
const review=blind.map((r,i)=>{
 const m=marks[i];assert.equal(m.number,r.number);
 const [v,id,...tail]=r.answer.split(/[|｜]/u),ids=id?.split(/[,、]/u)??[];
 const refs=ids.length===2&&!tail.length&&r.key.every(k=>ids.includes(k));
 const [x,y,...more]=v.split('、'),[a,b]=r.expected;
 const literal=v===r.expected.join('、');
 const reason=longer.find(([value,wording])=>x===a&&b===value&&y===wording&&!more.length&&r.values[1].includes(wording));
 const label=m.ok?'严格通过':!m.both?'未取齐':m.values?'编号待核':literal&&refs?'全角标点':reason&&refs?'完整措辞':'另查';
 const equivalent=m.both&&(literal||!!reason)&&refs&&!r.failure;
 return {number:r.number,label,strict:m.ok,references:refs,equivalent,reason:reason?.[2]};
});
const scores=read('scores');
const data=review.map((r,i)=>{
 assert.equal(r.number,scores[i].number);
 return {...r,arm:scores[i].arm,id:scores[i].id,actions:scores[i].actions};
});
const counts=(values,fn)=>values.reduce((acc,v)=>{const k=fn(v);acc[k]=(acc[k]??0)+1;return acc;},{});
const report={};
for(const arm of ['guide','plain']){
 const d=data.filter(t=>t.arm===arm);assert.equal(d.length,60);
 report[arm]={cases:counts(d,r=>r.label),complete:counts(d,r=>r.equivalent),remaining:d.filter(r=>!r.equivalent)};
}
fs.writeFileSync(join(base,'paired-review.ndjson'),review.map(r=>JSON.stringify(r)).join('\n')+'\n');
console.log(JSON.stringify(report,null,2));
