// 诊断时只容忍空格、全角分隔符及列出的有据措辞。对照原件编号，严格原分不变。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path');
const base=join(process.env.EV,'retry');
const read=f=>fs.readFileSync(join(base,f+'.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
const data=new Map(read('live').map(r=>[r.uid,r]));
const variants=new Map([['黄袋罩住','黄袋'],['向右转','向右'],['折三折','三折'],['前厅寄放','前厅'],['王婶处','王婶']]);
const review=read('live-blind').map(r=>{
 const {q}=data.get(r.uid);
 const [values,refs,...extra]=r.answer.split(/\s*[|｜]\s*/u);
 const ids=refs?.split(/\s*[,、]\s*/u)??[];
 const parts=values.split('、');
 const same=parts.length===2&&parts.every((v,i)=>{
  const expected=[q.left,q.right][i];
  return expected===v||variants.get(v)===expected&&[q.x,q.y][i].includes(v);
 });
 const idMatch=ids.length===2&&!extra.length&&r.keys.every(id=>ids.includes(id));
 const meaning=r.both&&same&&idMatch&&!r.error;
 const reason=!r.both?'仍缺材料':!meaning?'需再核对':values===r.expected?'分隔或空格':'保留材料中的完整短语';
 return {number:r.number,meaning,idMatch,reason,fullwidth:r.answer.includes('｜'),uid:r.uid};
});
assert.equal(review.length,72);
fs.writeFileSync(join(base,'quality.ndjson'),review.map(x=>JSON.stringify(x)).join('\n')+'\n');
for(const arm of ['before','after'])for(const missing of [1,2]){
 const set=review.filter(r=>data.get(r.uid).arm===arm&&data.get(r.uid).q.both===(missing===2));
 assert.equal(set.length,18);
 const reasons={};for(const r of set)reasons[r.reason]=(reasons[r.reason]??0)+1;
 console.log(JSON.stringify({arm,missing,reasons,acceptable:set.filter(t=>t.meaning).length}));
}
