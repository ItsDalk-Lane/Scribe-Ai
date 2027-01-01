// 由隔离探针加载。只给本次固定文档建索引，提炼为受控应答，嵌入限定本机已装实例。
const assert=require('node:assert/strict');
const http=require('node:http');
module.exports=async ({p,root,app,ctx,out,add,view,mission})=>{
 assert.match(root,/\/wiki-r9-[\w-]+\/vault$/u);
 const service=p.services.memoryV2,host=p.services.knowledge;
 await host.start();
 const base='http://127.0.0.1:1234/v1',endpoint=base+'/embeddings';
 const providerId='synthetic',embeddingModel={providerId,model:'scribe-wiki-embed'},extractionModel={providerId,model:'controlled'};
 const file=mission?.file??'isolated/sea.md',text=mission?.text??'银沙号周三停靠青松岛。';
 out.index={embedding:embeddingModel.model,extractor:extractionModel.model,requests:0,extracts:0,items:0,tokens:0};
 const info=out.index;
 const sender=(ref,address)=>({...ref,address,identity:ref.model+'-'+address,api:'openai',local:true,restricted:false});
 const gateway=host.gateway;
 assert.ok(gateway);
 const bind=ref=>ref.model===embeddingModel.model?{...sender(ref,endpoint),space:'bge-small-zh-512',endpoint,dimensions:512,api:'embedding'}:undefined;
 Object.assign(gateway,{
  completionBinding:ref=>ref.model===extractionModel.model?sender(ref,base+'/controlled'):undefined,
  embeddingBinding:bind,contextLimits:()=>({contextWindow:8192,maxTokens:1024}),
  modelCapabilities:()=>({structuredOutput:false}),modelPrice:()=>undefined,
  async complete(req){
   const binding=this.completionBinding(req.choice);
   assert.ok(binding);req.authorize({binding,address:binding.address});
   assert.equal(req.purpose,'extract');assert.ok(++info.extracts<=3);
   const v=JSON.parse(req.user);assert.equal(v['文档路径'],file);assert.equal(v['片段原文'].trim(),text);
   const content=JSON.stringify(mission?{knowledgePoint:{title:'计划变更',summary:text,content:text,category:'进展',keywords:['桥面']},entities:[],relations:[]}: {knowledgePoint:{title:'银沙号',summary:text,content:text,category:'试航',keywords:['青松岛']},
    entities:[{name:'银沙号',type:'船只',description:'客船',aliases:[]}],
    relations:[{source:{kind:'entity',name:'银沙号'},target:{kind:'knowledge',name:'银沙号'},type:'包含',description:'客船试航'}]});
   const usage={inputTokens:1,outputTokens:1};
   req.onUsage?.(usage);return {content,usage};
  },
  async embed(req){
   const binding=bind(req.ref);assert.ok(binding);req.authorize(binding);
   assert.ok(++info.requests<=10);assert.ok((info.items+=req.texts.length)<=24);
   const body=JSON.stringify({model:embeddingModel.model,input:req.texts});
   assert.ok(body.length<3500);assert.ok(req.texts.every(s=>/银沙号|青松岛|sea|客船|试航|计划|桥面|brief/u.test(s)));
   if(mission?.dry){
    info.simulated=true;req.onDispatch?.();req.authorize(binding);
    return req.texts.map(()=>Float32Array.from({length:512},(_,i)=>Number(i===0)));
   }
   const now=Date.now();
   req.signal.throwIfAborted();req.onDispatch?.();
   const res=await new Promise((resolve,reject)=>{
    const r=http.request(endpoint,{method:'POST',signal:req.signal,headers:{'Content-Type':'application/json'}},response=>{
     let data='';response.setEncoding('utf8');response.on('data',s=>data+=s);
     response.on('end',()=>{try{assert.equal(response.statusCode,200);resolve(JSON.parse(data));}catch(e){reject(e);}});
    });
    r.setTimeout(15000,()=>r.destroy(new Error('timeout')));r.on('error',reject);r.end(body);
   });
   assert.equal(res.model,embeddingModel.model);req.authorize(binding);
   const tokens=res.usage?.prompt_tokens??0;
   info.tokens+=tokens;
   req.onUsage?.({count:req.texts.length,tokens,durationMs:Date.now()-now});
   return res.data.map(d=>{assert.equal(d.embedding.length,512);return Float32Array.from(d.embedding);});
  },
 });
 if(mission?.reopen){
  await host.serviceInstance.flush();return;
 }
 await service.updateLibrarySettings(ctx,{masterEnabled:true});
 if(!mission)await add('银沙号','银沙号从白鹭码头出发。');
 await app.vault.createFolder('isolated');
 await app.vault.create(file,text);
 const review=await host.prepareReview({scope:{kind:'directory',path:'isolated'},embeddingModel,extractionModel,deepModel:null,extractionBatching:'off'},{enable:true});
 info.authorized=review.receivers.every(r=>r.available&&r.local);
 assert.ok(info.authorized);
 await host.confirmReview(review.token);
 await host.serviceInstance.flush();
 const status=host.getStatus();
 info.ready=status.ready;info.access=status.authorization;
 info.file=host.getFileDetail(file).document.status;
 assert.equal(info.file,'indexed');assert.ok(info.requests>0);
 if(mission)return;
 const subject=await view('银沙号');
 const batch={topic:subject.id,retain:true,sources:[{path:file,chunk:0,line:1}]};
 const preview=async()=>await service.wikiDocuments(ctx,batch);
 const count=async()=>(await view('银沙号')).members.length;
 const preview1=await preview();info.preview=await count();
 assert.equal(preview1.entries[0].text,text);assert.equal(info.preview,1);
 const keep=async confirm=>service.wikiDocuments(ctx,{...batch,confirm});
 const a=await keep(preview1.confirm);info.kept=await count();assert.equal(info.kept,2);
 const check=async n=>{
  for(let i=0;i<25;i++){if(await count()===n)return n;await new Promise(r=>setTimeout(r,80));}
  return count();
 };
 await host.pause();info.paused=await check(1);assert.equal(info.paused,1);
 await host.resume();await host.serviceInstance.flush();
 info.resumed=await check(2);assert.equal(info.resumed,2);
 const b=await keep((await preview()).confirm);info.same=a.saved[0]===b.saved[0];assert.ok(info.same);
 info.reconfirmed=await count();assert.equal(info.reconfirmed,2);
 await host.disable();info.revoked=await check(1);assert.equal(info.revoked,1);
 await assert.rejects(preview);
 info.sourcePreserved=(await app.vault.adapter.read(file))===text;assert.ok(info.sourcePreserved);
};
