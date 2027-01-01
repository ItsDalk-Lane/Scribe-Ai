// 与既有计分分列。只补语义核对和工具路径分解，不替代预注册的逐字指标。
const fs=require('node:fs'),assert=require('node:assert/strict');
const {join}=require('node:path'),{gunzipSync}=require('node:zlib');
const folder=join(process.env.EV,'confirm','study');
const read=name=>gunzipSync(fs.readFileSync(join(folder,name+'.ndjson.gz'))).toString().trimEnd().split('\n').map(JSON.parse);
const blind=read('blind'),marks=read('marks');
const decisions=new Map([
 ['陶罐、八','问题明确“几秒”，单位随题，回答为八秒。'],['石榴石、七十册','七十册比七十多了问题中已有的单位。'],
 ['燕尾、竖放在矮架','矮架地点相同，附加的竖放也有原句支持。'],['《雪房》、泉队','剧名含有原文书名号，内容一致。'],
]);
const verdicts=marks.map((m,i)=>{
 const b=blind[i];assert.equal(m.number,b.number);
 const note=b.type===1&&!m.answerOK?decisions.get(b.answer.split('|')[0]):undefined;
 if(b.type===1&&!m.answerOK)assert.ok(note);
 return {number:m.number,note,original:b.original,semantic:Number(m.ok||!!(note&&m.sent&&m.sourcesOK&&!m.forbidden.length)),strict:m.ok};
});
assert.equal(verdicts.length,600);
fs.writeFileSync(join(folder,'review.ndjson'),verdicts.map(r=>JSON.stringify(r)).join('\n')+'\n');
const scores=read('scores'),raw=new Map(read('answers').map(x=>[x.uid,x]));
const summary={};
for(const [i,s] of scores.entries()){
 const v=verdicts[i];assert.equal(v.number,s.number);
 const a=raw.get(s.uid);
 const r=summary[s.type+'-'+s.arm]??={n:0,searched:0,page:0,repeat:0,source:0,original:0,sent:0,values:0,citations:0,correct:0,semantic:0,requests:0,input:0,output:0};
 r.n++;r.searched+=Number(a.tools[0]?.input?.mode==='fast');r.page+=Number(a.tools[0]?.input?.mode==='detail');
 const locations=a.tools.filter(t=>t.input?.mode==='source').map(t=>t.input.ref);
 r.source+=Number(!!locations.length);r.repeat+=Number(locations.length!==new Set(locations).size);
 r.original+=Number(v.original);r.sent+=s.sent;r.values+=s.answerOK;r.citations+=s.sourcesOK;
 r.correct+=s.ok;r.semantic+=v.semantic;r.requests+=s.requests;r.input+=s.inputs;r.output+=s.outputs;
}
console.log(JSON.stringify(summary,null,2));
