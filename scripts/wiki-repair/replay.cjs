// node scripts/wiki-repair/replay.cjs。读取、撤权和重放仅在本次新建的虚构库执行。
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join,resolve}=require('node:path');
const {spawnSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const {buildSync}=require('esbuild');
const instruction='核对登船日期。',tool='SearchMemory';
const denied='月桂船坞',independent='通行证';
async function verify(api,vault,packet) {
 const clean=[],t={after:f=>clean.push(f)},workspace={mode:'vault',path:vault};
 const ctx=api.ownerContext({workspace});
 let receiver=api.R;
 const options={documentChat:()=>api.CHAT,
  wikiDocument:()=>({identity:createHash('sha256').update('synthetic').digest('hex'),text:'登船地点为月桂船坞。'}),
  background:{resolveReceiver:()=>receiver,send:()=>assert.fail('unexpected send')}};
 const svc=api.makeService(t,vault,options);
 const project=(actor,grant,saved)=>svc.projectToolReceipt(actor,{token:saved.token,callId:saved.callId,tool,saved,grant,instruction});
 try {
  if(packet) {
   const {actor,grant,parts,markers,id}=JSON.parse(fs.readFileSync(packet,'utf8'));
   const map=api.memoryV2ReceiptsAt(parts);
   assert.equal(map.size,90);
   for(const broken of [parts.slice(1),[...parts].reverse(),[...parts,parts[0]]])assert.equal(api.memoryV2ReceiptsAt(broken).size,0);
   let blocked=0;
   for(const marker of markers){
    const parsed=api.parseMemoryV2ReceiptMarker(marker);
    assert.equal(parsed.tool,tool);
    const receipt=map.get(parsed.token);
    const replayed=await project(actor,grant,receipt);
    assert.ok(replayed.stale);
    assert.ok(!replayed.content.includes(denied));
    blocked++;
   }
   const page=(await svc.libraryView(ctx)).topics.find(p=>p.id===id);
   assert.equal(page.members.length,1);
   assert.ok(JSON.stringify(page.members).includes(independent));
   assert.ok(!JSON.stringify(page).includes(denied));
   console.log(JSON.stringify({phase:'reopen',blocked,parts:parts.length,invalidGroups:3,manual:1}));
   return;
  }
  await svc.updateLibrarySettings(ctx,{masterEnabled:true});
  const add=async(topic,summary)=>svc.createRecord(ctx,{scopeType:'workspace',topic,subject:topic,summary});
  await add('登船','登船带通行证。');
  await add('舱位','舱位在二层。');
  const find=async title=>(await svc.libraryView(ctx)).topics.find(p=>p.title===title);
  const page=await find('登船'),id=page.id;
  const batch={topic:id,sources:[{path:'trip.md',line:1,chunk:0}],retain:true};
  await svc.wikiDocuments(ctx,{...batch,confirm:(await svc.wikiDocuments(ctx,batch)).confirm});
  const edit={kind:'index',title:'行程表',target:(await find('舱位')).id};
  const op={id,version:(await find('登船')).version,edit};
  const index=(await svc.editWiki(ctx,{...op,confirm:(await svc.editWiki(ctx,op)).confirm})).created;
  const actor={...ctx,entry:'agent',recipient:api.CHAT,taskId:'trip',conversationId:'flight',targetVersion:'v1'};
  const grant=await svc.captureGrant(ctx,{...actor,capturedBy:'submit',request:{conversationId:'flight',instruction,refs:[]}});
  const read=async id=>svc.search(actor,{mode:'detail',id,limit:1},{grant,instruction});
  // 只更正邻页的依赖证明。被查询页的独立成员不变。
  const proof=(await add('泊位','泊位依赖拖船。')).record;
  await add('拖船','拖船按班次轮换。');
  const source=await find('泊位'),target=await find('拖船');
  const relation={id:source.id,version:source.version,edit:{kind:'link',target:target.id,relation:'depends',proof:proof.id}};
  await svc.editWiki(ctx,{...relation,confirm:(await svc.editWiki(ctx,relation)).confirm});
  const related=await read(target.id);
  assert.ok(related.detail.includes(source.id));
  const savedLink=await svc.issueSearchReceipt(actor,svc.allocateReceiptToken(tool),related,{mode:'detail',callId:'4100'},{grant,instruction});
  assert.ok(!(await project(actor,grant,savedLink)).stale);
  await svc.correctRecord(ctx,{id:proof.id,expectedVersion:1,summary:'泊位开放预约。'});
  assert.ok((await project(actor,grant,savedLink)).stale);
  const fresh=await read(target.id);
  assert.ok(!fresh.detail.includes(source.id)&&fresh.items[0].text.includes('按班次轮换'));
  console.log(JSON.stringify({phase:'relation',oldStale:true,manual:1,links:0}));
  const first=await read(id);
  const next=first.detail.match(/W_[a-f0-9]{24}/u)[0];
  const last=await read(next),links=await read(index);
  assert.equal(links.items.length,0);
  assert.ok(links.detail.includes(id));
  assert.ok(JSON.stringify([first,last]).includes(denied));
  const entries=[];
  for(let i=0;i<90;i++){
   const token=svc.allocateReceiptToken(tool);
   const saved=await svc.issueSearchReceipt(actor,token,[first,last,links][i%3],{mode:'detail',callId:String(30000+i)},{grant,instruction});
   if(i<3)assert.equal((await project(actor,grant,saved)).stale,false);
   entries.push(saved);
  }
  const projections=await Promise.all(entries.slice(0,3).map(async saved=>({
   role:'tool',toolName:tool,toolCallId:saved.callId,memoryV2Receipt:saved,content:(await project(actor,grant,saved)).content
  })));
  const audit=messages=>api.describeDispatch({resident:{overflow:[]},recall:{overflow:[]}},true,0,[],messages,key=>entries.find(r=>r.token===key));
  const sent=audit(projections);
  assert.equal(sent.unresolved,0);
  assert.deepEqual(sent.tools.map(r=>r.wiki.members),[1,1,0]);
  assert.equal(sent.tools[2].wiki.links,2);
  assert.ok(sent.tools[1].wiki.continuation&&sent.tools.every(r=>r.tokens>0));
  assert.ok(!JSON.stringify(sent).includes(denied));
  assert.equal(audit([{...projections[0],toolCallId:'bad'}]).unresolved,1);
  assert.equal(audit([{...projections[0],content:'{}'}]).unresolved,1);
  console.log(JSON.stringify({phase:'audit',tools:sent.tools,tamperRejected:2}));
  const parts=api.serializeMemoryV2ReceiptParts(entries,4);
  assert.ok(parts.length>=2&&!JSON.stringify(parts).includes(denied));
  const markers=entries.map(s=>api.memoryV2ReceiptMarker(tool,s.token));
  const peer=api.makeService(t,vault,options);
  receiver=api.R2;
  await peer.recheckDocuments();
  receiver=api.R;
  for(const saved of entries.slice(0,3)){
   const r=await project(actor,grant,saved);
   assert.ok(r.stale&&!r.content.includes(denied));
  }
  const dest=join(vault,'synthetic.json');
  fs.writeFileSync(dest,JSON.stringify({actor,grant,parts,markers,id}));
  console.log(JSON.stringify({phase:'active',verified:3,afterRevocation:3,parts:parts.length,markers:markers.length}));
  return dest;
 } finally {for(const fn of clean.reverse())await fn();}
}
async function main(){
 const dir=fs.realpathSync(fs.mkdtempSync(join(require('node:os').tmpdir(),'wiki-replay-')));
 const outfile=join(dir,'service.cjs');
 try {
  const source=['tests/fixtures','tests/s5Fix2Harness','toolReceipts','dispatchAudit'].map(f=>"export * from './"+f+"';").join('\n');
  buildSync({stdin:{resolveDir:resolve('src/orchestration/memoryV2'),contents:source},outfile,platform:'node',bundle:true,external:['obsidian','electron']});
  const packet=await verify(require(outfile),dir);
  const runner="("+verify.toString()+")(require('./service.cjs'),process.cwd(),'synthetic.json').catch(e=>{console.error(e);process.exitCode=1;})";
  const code=['const assert=require("node:assert/strict"),fs=require("node:fs"),{createHash}=require("node:crypto");',
   ...Object.entries({instruction,tool,denied,independent}).map(([name,v])=>'const '+name+'='+JSON.stringify(v)+';'),runner].join('\n');
  assert.equal(packet,join(dir,'synthetic.json'));
  const child=spawnSync(process.execPath,['-e',code],{cwd:dir,encoding:'utf8',timeout:60000});
  assert.equal(child.status,0,child.stderr);
  process.stdout.write(child.stdout);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
