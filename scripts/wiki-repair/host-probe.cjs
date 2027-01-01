// 只由 host.mjs 安装到带随机标记的临时测试库。
const {Plugin,apiVersion}=require('obsidian');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
module.exports=class extends Plugin {
 onload(){this.app.workspace.onLayoutReady(()=>setTimeout(()=>this.probe(),1750))}
 async probe(){
  const root=fs.realpathSync(this.app.vault.adapter.getBasePath()), dir=path.dirname(root);
  if(!/\/wiki-r9-[\w-]+\/vault$/u.test(root)||!fs.existsSync(dir+'/isolated'))return;
  const mode=fs.readFileSync(dir+'/mode','utf8').trim();
  const out={mode,apiVersion,platform:process.platform,arch:process.arch,electron:process.versions.electron,node:process.versions.node};
  try {
   const p=this.app.plugins.plugins['scribe-ai'];
   out.sha256=crypto.createHash('sha256').update(fs.readFileSync(root+'/.obsidian/plugins/scribe-ai/main.js')).digest('hex');
   out.plugin=p?.manifest.version;
   const service=p.services.memoryV2;
   const workspace={mode:'vault',path:root},ctx={workspace};
   const info=await service.status();
   out.before=info.schemaVersion;out.available=info.available;out.reason=info.reason;
   const add=(topic,summary)=>service.createRecord(ctx,{topic,subject:topic,summary,scopeType:'workspace'});
   const pages=async()=>(await service.libraryView(ctx)).topics;
   const view=async title=>(await pages()).find(t=>t.title===title);
   const change=async(title,edit)=>{
    const {id,version}=await view(title);
    const input={id,version,edit};
    const preview=await service.editWiki(ctx,input);
    return service.editWiki(ctx,{...input,confirm:preview.confirm});
   };
   if(mode.startsWith('journey')){
    await require(root+'/.obsidian/plugins/wiki-check/mission.cjs')({p,root,dir,mode,app:this.app,ctx,out,add,view,change});
   }else if(mode==='knowledge'){
    await require(root+'/.obsidian/plugins/wiki-check/knowledge.cjs')({p,root,app:this.app,ctx,out,add,view});
   }else if(mode==='refuse'){
    try{await add('拒绝测试','此写入应拒绝。');out.rejected=false;}catch{out.rejected=true;}
   }else if(mode==='restored'){
    out.original=(await pages()).some(t=>t.title==='旧库记录');
   }else if(mode==='seed'){
    await service.updateLibrarySettings(ctx,{masterEnabled:true});
    await add('旧库记录','红帆号每月出航。');
    out.first=(await pages()).length;
    const recipient={providerId:'local',model:'scribe-wiki-eval',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',fingerprint:'local-test'};
    const conversationId='old-task',taskId='queued',targetVersion='v1',entry='agent',instruction='红帆号';
    const actor={...ctx,taskId,conversationId,targetVersion,recipient,entry};
    const grant=await service.captureGrant(ctx,{request:{conversationId,instruction,refs:[]},entry,capturedBy:'submit',recipient,workspace,taskId,targetVersion});
    fs.writeFileSync(dir+'/old-task.json',JSON.stringify({actor,grant,instruction}));
   }else if(mode==='verify'){
    const {actor,grant,instruction}=JSON.parse(fs.readFileSync(dir+'/old-task.json','utf8'));
    const resume=async()=>{
     const payload=await service.search(actor,{mode:'fast',query:instruction},{grant,instruction});
     const tool='SearchMemory',token=service.allocateReceiptToken(tool),callId='read-old';
     const saved=await service.issueSearchReceipt(actor,token,payload,{mode:'fast',callId},{grant,instruction});
     const result=await service.projectToolReceipt(actor,{token,callId,saved,grant,instruction,tool});
     return {status:payload.status,stale:result.stale,found:result.content.includes('红帆号每月出航。'),schema:(await service.status()).schemaVersion};
    };
    out.preMigration=await resume();
    const prior=(await pages()).find(t=>t.title==='旧库记录');
    const preview=page=>service.editWiki(ctx,{id:page.id,version:page.version,edit:{kind:'rename',title:'仅作预览'}});
    try{await preview(prior);}catch(e){
     if((await service.status()).schemaVersion!==9)throw e;
     out.previousPreview=String(e).slice(0,85);
     await preview((await pages()).find(t=>t.title==='旧库记录'));
    }
    out.original=(await pages()).some(t=>t.title==='旧库记录');
    out.postMigration=await resume();
   }else{
    if(mode!=='restart'){
     await service.updateLibrarySettings(ctx,{masterEnabled:true});
     await add('虚构航线','海鸥号从白鹭码头出发。');
     await add('虚构航线','海鸥号在青松岛停靠。');
     await add('虚构票务','门票在码头领取。');
     await change('虚构航线',{kind:'link',target:(await view('虚构票务')).id,relation:'related'});
     if(mode==='fresh'){
      out.layouts=[];
      for(const purpose of ['general','rule','architecture','decision','debug','document','progress']){
       await change('虚构航线',{kind:'purpose',purpose});
       const after=await view('虚构航线');
       if((after.purpose??'general')!==purpose||after.written)throw Error('purpose mismatch '+purpose);
       out.layouts.push(purpose);
      }
      const renamed=await change('虚构票务',{kind:'rename',title:'虚构车票'});
      out.renamed=!!await view('虚构车票');
      await change('虚构车票',{kind:'undo',action:renamed.action});
      out.undo=!!await view('虚构票务');
      if(!out.renamed||!out.undo)throw Error('undo mismatch');
     }else await change('虚构航线',{kind:'purpose',purpose:'progress'});
    }
    const a=await view('虚构航线');
    out.topics=(await pages()).length;out.members=a?.members.length;out.links=a?.links.length;
    out.purpose=a?.purpose;
    const recipient={providerId:'local',model:'scribe-wiki-eval',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',fingerprint:'local-test'};
    const taskId='probe-'+mode,conversationId='c',targetVersion='v1',entry='agent';
    const context={...ctx,recipient,taskId,conversationId,targetVersion,entry};
    const grant=await service.captureGrant(ctx,{request:{conversationId,instruction:'查航线',refs:[]},entry,capturedBy:'submit',recipient,workspace,taskId,targetVersion});
    const read=(id)=>service.search(context,{mode:'detail',id,limit:1},{grant});
    const first=await read(a.id);
    const next=first.detail?.match(/W_[0-9a-f]{24}/u)?.[0];
    out.first=first.status;out.hasPeer=first.detail?.includes('虚构票务');
    if(next){
     const second=await read(next),retry=await read(next);
     out.count=new Set([...first.items,...second.items].map(c=>c.id)).size;
     out.retry=JSON.stringify(second)===JSON.stringify(retry);
     if(mode==='restart'){
      await service.updateLibrarySettings(ctx,{masterEnabled:false});
      out.revoked=(await read(next)).status;
     }
    }
    if(mode==='fresh'){
     const leaf=this.app.workspace.getLeaf('window');
     await leaf.setViewState({type:'empty',active:true});
     await new Promise(r=>setTimeout(r,550));
     out.windows=this.app.workspace.floatingSplit.children.length;
     this.app.workspace.setActiveLeaf(this.app.workspace.getLeaf('tab'),{focus:false});
     out.back=(await view('虚构航线'))?.id===a.id;
     leaf.detach();
    }
   }
   out.schema=(await service.status()).schemaVersion;
  }catch(e){out.error=String(e).slice(0,240);if(mode.startsWith('journey'))out.stack=String(e.stack).split('\n').slice(1,5);}
  fs.writeFileSync(dir+'/'+mode+'.json',JSON.stringify(out));
 }
};
