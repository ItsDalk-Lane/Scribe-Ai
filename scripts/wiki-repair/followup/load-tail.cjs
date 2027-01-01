// 直接查找的两份同代码对照。计时到首次 search 返回即止，未执行补读。
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const data=readFileSync(join(process.env.EV,'load3.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
assert.equal(data.length,24);
const counts={B:0,D0:0,D:0},result=[];
const trim=x=>+x.toFixed(4);
function distribution(g){
 const a=g.map(x=>x.fast).sort((x,y)=>x-y);
 return {n:a.length,p50:trim(a[Math.ceil(a.length*.5)-1]),p95:trim(a[Math.ceil(a.length*.95)-1])};
}
for(const r of data){
 assert.equal(r.samples.length,450);
 for(const cold of [true,false]){
  const rows=r.samples.filter(x=>x.cold===cold);
  const [b,d0,d]=Object.keys(counts).map(arm=>rows.filter(x=>x.arm===arm));
  assert.equal(d.length,cold?30:120);
  for(const i of d.keys()){
   assert.equal(b[i].index,d[i].index);
   assert.equal(d0[i].index,d[i].index);
  }
  const same=d.filter((v,i)=>v.fastReads===d0[i].fastReads&&v.fastRows===d0[i].fastRows).length;
  const extra=d.map((x,i)=>[x.fastReads-b[i].fastReads,x.fastRows-b[i].fastRows]);
  const stats={B:distribution(b),D0:distribution(d0),D:distribution(d)};
  const diff=other=>trim(100*(stats.D.p95/stats[other].p95-1));
  result.push({style:r.style,round:r.round,cold,same,...stats,vsB:diff('B'),vsD0:diff('D0'),extra:[...new Set(extra.map(x=>x.join('/')))]});
  for(const x of rows)counts[x.arm]++;
 }
}
const totals={counts,same:result.reduce((a,b)=>a+b.same,0)};
console.log(JSON.stringify({totals,result},null,2));
