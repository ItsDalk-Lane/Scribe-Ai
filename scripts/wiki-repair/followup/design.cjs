const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {createHash}=require('node:crypto');
const hash=x=>createHash('sha256').update(x).digest('hex');
const design={arms:['A','B','C','D0','D','E'],host:'http://127.0.0.1:1234',model:'scribe-wiki-eval',
 seed:321790,bootstrap:10000,alpha:.05,purposes:['rule','architecture','decision','debug','progress','document'],
 input:6600,output:384,tools:3,records:5,timeoutMs:90000,repeat:3,temperature:0,reasoning:'none',maxCalls:14000,
 contrasts:['D-B','D-D0','D-A','D0-B','E-D'],stratify:'type',unit:'project',adjust:'Bonferroni/6',
 prices:null,stop:'endpoint/model change or failures>=10 and >5%',writer:'extractive fixture; verified by product',embeddings:false};
const cases=readFileSync(join(__dirname,'new-cases.txt'),'utf8').split('\n').filter(s=>s&&!s.startsWith('#')).map((s,i)=>{
 const [project,body,question,answer,other,second,old]=s.split('|');
 const type=Math.floor(i/20),family=Number(i%20>=10),id='H'+String(i+1).padStart(3,'0');
 const facts=[project+body,project+(other??(family?'备案人是顾帆。':'展览登记在南楼。'))];
 const purpose=design.purposes[(type+i%10)%6],phase=type===2?2+i%2:1+(i+type)%3,edge=(i+type)%4;
 const prior=old?facts[0].replace(answer,old):project+'仍在征集旧稿。';
 if(type<4)assert.ok(facts[0].includes(answer),project);
 if(type===2)assert.ok(old&&prior!==facts[0],project);
 if(type===1)assert.ok(second&&facts[1].includes(second),project);
 return {id,project,question,facts,purpose,type,family,phase,edge,prior,forbidden:[old??'征集旧稿','越界值'],
  expected:type===3?[facts[0]]:second?[answer,second]:[answer],required:type>=4?[]:type===1?[0,1]:[0]};
});
assert.equal(new Set(cases.map(q=>q.project)).size,120);
for(const family of [0,1])for(const purpose of design.purposes)assert.equal(cases.filter(q=>q.family===family&&q.purpose===purpose).length,10);
const pilot=[0,1].map(family=>({id:'P'+family,project:'蔷薇梯',purpose:'rule',type:family?3:1,family,phase:2,edge:1,
 facts:['蔷薇梯入口在  丹廊。','蔷薇梯由吴兰维护。'],prior:'蔷薇梯入口在北巷。',question:family?'逐字抄录蔷薇梯入口位置的整句话。':'蔷薇梯入口在哪里，由谁维护？'}));
module.exports={hash,design,cases,pilot};
