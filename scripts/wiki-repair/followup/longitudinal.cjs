// 六个额外项目各自保持同一个库，初建、更正和稳定期重复同一道题。这些观察不增加正式留出题。
const assert=require('node:assert/strict');
const {join}=require('node:path');
const {readFileSync}=require('node:fs');
const {design,hash}=require('./design.cjs');
const live=process.argv[2]==='live';
process.env.WORK=join(process.env.WORK,'longitudinal'+(live?'-real':'-dry'));
const {compile,folder}=require('./fixture.cjs');
const plan=[
 ['互换市集','入场须带','蓝券','绿卡','接待员穿黄衣。','黄衣','入场要带什么，接待员穿什么？'],
 ['灯亭','电源设在','窗边','梁下','检修口朝南。','南','电源设在哪里，检修口朝哪一向？'],
 ['弦歌展','闭幕曲定为','白棋','清风','独奏人是林玉。','林玉','最后一曲叫什么，谁来独奏？'],
 ['邮路','先检查','门铃','电闸','备份信箱编号是乙三。','乙三','先查什么，备用信箱编号是什么？'],
 ['盐花节','装车时间调整为','九时','午后','出发点是铜桥。','铜桥','何时装车，从哪里出发？'],
 ['药草书','索引在','第二册','第三册','图版仅见于附录。','附录','索引在哪一册，哪里有图版？'],
];
const baseUrl='http://127.0.0.1:1234/v1',model='scribe-wiki-eval';
const recipient={model,baseUrl,providerId:'local-wiki',protocol:'openai-completions',fingerprint:'local-wiki'};
let calls=0;
async function ask(messages){
 assert.ok(live&&++calls<=108&&design.model===model&&design.host+'/v1'===baseUrl);
 const data=JSON.stringify({model,temperature:0,stream:false,max_tokens:128,reasoning_effort:'none',messages});
 assert.ok(Buffer.byteLength(data)<8192);
 assert.doesNotMatch(data,/\/Users\/|\/var\/folders|越界值/u);
 const start=performance.now();
 const response=await fetch(baseUrl+'/chat/completions',{method:'POST',body:data,headers:{'Content-Type':'application/json'},redirect:'error',signal:AbortSignal.timeout(90000)});
 assert.equal(response.status,200);
 const result=await response.json();assert.equal(result.model,model);assert.ok(result.usage);
 assert.equal(result.choices[0].finish_reason,'stop');
 return {ms:Math.round(performance.now()-start),answer:result.choices[0].message.content.trim(),usage:result.usage,hash:hash(data)};
}
async function trajectory(i,arm){
 const code=arm==='A'||arm==='B'?arm:'D';
 const a=require(join(folder,code+'.cjs'));
 const f=[],t={after:fn=>f.push(fn)};
 const vault=await a.tempVault(t),ctx=a.ownerContext({workspace:{mode:'vault',path:vault}});
 const [title,verb,initial,updated,second,extra,question]=plan[i],peer=title+'备查';
 const purpose=design.purposes[i],instruction=title+'，'+question;
 let now=Date.UTC(2026,5,5);
 const packets=[];
 const service=a.makeService(t,vault,{now:()=>now,background:{resolveReceiver:()=>recipient,idleDelayMs:3600000,send:async req=>{
  const endpoint=baseUrl+'/chat/completions';
  await req.beforeSend(endpoint);await req.onDispatch(endpoint,0);
  if(req.system!==a.WIKI_SYSTEM_PROMPT)return a.result(req);
  const p=a.payloadOf(req);packets.push({topic:p.topic,items:p.items.length,purpose:p.purpose});
  return a.json({summary:p.items.map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps:[]});
 }}});
 try{
  const add=async(topic,summary)=>(await service.createRecord(ctx,{topic,subject:topic,summary,scopeType:'workspace'})).record;
  const page=async title=>(await service.libraryView(ctx)).topics.find(p=>p.title===title);
  const edit=async(title,edit)=>{
   const {id,version}=await page(title);
   const input={id,version,edit};
   await service.editWiki(ctx,{...input,confirm:(await service.editWiki(ctx,input)).confirm});
  };
  await service.updateLibrarySettings(ctx,{masterEnabled:true});
  const fact=text=>title+verb+text+'。';
  const primary=await add(title,fact(initial));
  const flag=await add(title,title+'依赖'+peer+'。');
  const target=await add(peer,title+second);
  await add(peer,'新入场的标识暂未发布。');
  if(arm!=='B')await edit(title,{kind:'link',target:(await page(peer)).id,relation:'depends',proof:flag.id});
  if(arm==='E')for(const key of [title,peer])await edit(key,{kind:'purpose',purpose});
  const previous=[];
  for(const phase of [1,2,3]){
   const offset=packets.length;
   if(phase===2)await service.correctRecord(ctx,{id:primary.id,expectedVersion:1,summary:fact(updated)});
   now+=phase===3?86400000:601000;
   if(arm!=='B')await service.backgroundDrain();
   const current=await page(title),other=await page(peer);
   const taskId='visit-'+phase,conversationId='chat',entry='agent',targetVersion='v1';
   const actor={...ctx,entry,taskId,recipient,conversationId,targetVersion};
   const grant=await service.captureGrant(ctx,{entry,capturedBy:'submit',recipient,taskId,targetVersion,workspace:ctx.workspace,request:{conversationId,refs:[],instruction}});
   const quick=arm==='B'?null:await service.quickPrepare(actor,{instruction,grant,queryAvailable:true,readAvailable:true});
   const opening=quick?a.residentPayload(quick.residentCards):'';
   const sent=new Map(),tools=[];
   const stale=await Promise.all(previous.map(async project=>{const x=await project();return {expired:x.stale,leaked:x.content.includes(fact(initial))};}));
   if(phase===2&&arm!=='A')assert.ok(stale.every(x=>!x.leaked));
   previous.length=0;
   async function search(input,source){
    const tool='SearchMemory',token=service.allocateReceiptToken(tool),callId='call-'+token;
    const result=await service.search(actor,input,{grant,instruction,resultBudgetTokens:1600});
    const saved=await service.issueSearchReceipt(actor,token,result,{mode:input.mode,callId},{grant,instruction});
    const project=()=>service.projectToolReceipt(actor,{token,callId,saved,tool,grant,instruction});
    const packet=await project();
    assert.ok(!packet.stale);
    const r=JSON.parse(packet.content);
    tools.push({input,result:r});previous.push(project);
    const entity=input.id===current.id?current:other;
    for(const card of r.items){
     if(source!=='search'&&!entity.page?.summary.some(c=>c.ids.includes(card.id)&&c.text===card.text&&r.detail?.includes(c.text)))continue;
     if(sent.size<5||sent.has(card.id))sent.set(card.id,{id:card.id,v:card.v,text:card.text,source});
    }
    return r;
   }
   if(arm!=='C')await search({mode:'fast',query:instruction},'search');
   if(arm!=='B'&&opening.includes(current.id)){
    const page=await search({mode:'detail',id:current.id},'page');
    if(['D','E'].includes(arm)&&page.detail?.match(/(?:^|\n)依赖\n[^\n]* (T[a-f0-9]{16})/u)?.[1]===other.id&&opening.includes(other.id))
     await search({mode:'detail',id:other.id},'edge');
   }
   const cards=[...sent.values()];
   const expected=[phase===1?initial:updated,extra];
   const messages=[{role:'system',content:'根据资料依次回答两个值，用顿号分开，再写 | 和引用的材料编号，编号以英文逗号分开。例如 东门、绿叶|1,2。缺少答案只写未知。'},
    {role:'user',content:opening+'\n'+instruction+'\n'+cards.map((c,j)=>j+1+' '+c.text).join('\n')}];
   const leaked=phase>1&&JSON.stringify(messages).includes(fact(initial));assert.equal(leaked,false);
   const out=live?await ask(messages):{};
   const [values,cited='']=out.answer?.split('|')??[];
   const sources=cited.split(',').map(id=>cards[Number(id)-1]?.id);
   const ok=values===expected.join('、')&&sources.length===2&&[primary.id,target.id].every(id=>sources.includes(id));
   const both=cards.some(c=>c.id===primary.id&&c.text===fact(expected[0]))&&sent.has(target.id);
   console.log(JSON.stringify({arm,phase,i,title,purpose,serial:current.serial,strategy:current.written,packets:packets.slice(offset),stale,leaked,
    both,tools,cards,expected,messages,live,...out,ok:live?ok:null}));
  }
 }finally{for(const close of f.reverse())await close();}
}
async function run(){
 await compile();
 console.error(JSON.stringify(Object.fromEntries(['A','B','D'].map(arm=>[arm,hash(readFileSync(join(folder,arm+'.cjs')))]))));
 const tasks=plan.flatMap((_,i)=>design.arms.map(arm=>({i,arm,key:hash('version'+i+arm)}))).sort((a,b)=>a.key.localeCompare(b.key));
 let next=0;
 async function worker(){while(next<tasks.length){const {i,arm}=tasks[next++];await trajectory(i,arm);}}
 await Promise.all(Array.from({length:live?3:1},worker));
 console.error(JSON.stringify({live,calls}));
}
run().catch(e=>{console.error(e);process.exitCode=1;});
