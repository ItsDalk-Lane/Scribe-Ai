// WORK/host-run 需有 obsidian-launcher 3.5.0。只操作新建的隔离目录，应用程序来自本机。
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
const {WORK,OLD,SEVEN}=process.env;
const folder=join(WORK,'host-run');
const loader=new (createRequire(join(folder,'package.json'))('obsidian-launcher').default)({cacheDir:folder+'/cache'});
loader.resolveVersion=async(v,i)=>[v,i];
const hash=x=>createHash('sha256').update(x).digest('hex');
const cat=path=>fs.readFileSync(path);
const app='/Applications/Obsidian.app/Contents/';
async function run(source){
 const doc=fs.realpathSync(fs.mkdtempSync(folder+'/wiki-r9-'));
 console.error(doc);
 const root=doc+'/vault',config=root+'/.obsidian',plugins=config+'/plugins',scribe=plugins+'/scribe-ai',probe=plugins+'/wiki-check';
 const data=root+'/.scribe-ai/memory-v2';
 fs.mkdirSync(scribe,{recursive:true});fs.mkdirSync(probe);
 fs.writeFileSync(doc+'/isolated','synthetic');
 fs.writeFileSync(config+'/community-plugins.json',JSON.stringify(['scribe-ai','wiki-check']));
 fs.writeFileSync(probe+'/manifest.json',JSON.stringify({id:'wiki-check',version:'1.0.0',minAppVersion:'1.10.0',isDesktopOnly:true,author:'local',name:'Local Wiki Check',description:'Synthetic scratch vault'}));
 fs.copyFileSync(new URL('host-knowledge.cjs',import.meta.url),probe+'/knowledge.cjs');
 fs.copyFileSync(new URL('host-probe.cjs',import.meta.url),probe+'/main.js');
 if(['mission','dry','layouts','panels'].includes(source)){
  for(const script of ['mission','controls'])fs.copyFileSync(new URL('followup/'+script+'.cjs',import.meta.url),probe+'/'+script+'.cjs');
  fs.writeFileSync(doc+'/sender',source==='layouts'?'mission':source);
 }
 fs.writeFileSync(scribe+'/data.json',JSON.stringify({storageVersion:2}));
 const profile=await loader.setupConfigDir({appVersion:'1.16.2',installerVersion:'1.16.2',appPath:app+'Resources/obsidian.asar',vault:root});
 const index=JSON.parse(cat(profile+'/obsidian.json'));
 fs.mkdirSync(doc+'/profile');
 fs.writeFileSync(doc+'/profile/obsidian.json',JSON.stringify({...index,locale:'zh',cli:false}));
 fs.renameSync(profile+'/Local Storage',doc+'/profile/Local Storage');
 async function launch(mode,src=process.cwd()){
  for(const path of ['main.js','manifest.json','styles.css'])fs.copyFileSync(join(src,path),scribe+'/'+path);
  fs.writeFileSync(doc+'/mode',mode);
  const fd=fs.openSync(doc+'/'+mode+'.log','a');
  const child=spawn(app+'MacOS/Obsidian',['--user-data-dir='+doc+'/profile','--disable-background-timer-throttling','--disable-background-networking','--disable-component-update','--no-first-run'],{stdio:['ignore',fd,fd]});
  const exited=once(child,'exit');
  try{
   for(let n=0;n<(mode.startsWith('journey')?1800:160)&&!fs.existsSync(doc+'/'+mode+'.json')&&child.exitCode===null;n++){
    if(n>=100&&['journey1','journeyLayouts'].includes(mode)&&!fs.existsSync(data))throw Error('isolated plugin not started');
    await sleep(250);
   }
   const v=JSON.parse(cat(doc+'/'+mode+'.json'));
   console.log(JSON.stringify(v));
   assert.equal(v.sha256,hash(cat(join(src,'main.js'))));
   assert.ok(!v.error,v.error);
   return v;
  }finally{
   if(child.exitCode===null)child.kill('SIGTERM');await exited;fs.closeSync(fd);await sleep(500);
  }
 }
 if(['layouts','panels'].includes(source)){await launch('journeyLayouts');return;}
 if(['mission','dry'].includes(source)){
  for(const mode of ['journey1','journey5','journey8'])await launch(mode);
  const states=['snapshot3','snapshot6'].map(k=>JSON.parse(cat(doc+'/'+k+'.json')));
  const latest=JSON.parse(cat(doc+'/journey8.json'));
  for(const state of states){
   assert.equal(state.identity,latest.final.identity);
   assert.ok(Number(state.seq)<Number(latest.final.seq));
   assert.notEqual(state.hash,latest.final.hash);
  }
  console.log(JSON.stringify({rollbackAfterCorrectionAndRevocation:'refused',before:states.map(s=>s.seq),after:latest.final.seq}));
  return;
 }
 if(source==='knowledge'){await launch('knowledge');return;}
 if(!source){
  const a=await launch('fresh'),b=await launch('restart');
  assert.ok(a.windows>0&&a.back&&a.retry&&a.hasPeer&&b.hasPeer&&b.count===2&&b.retry&&b.revoked==='denied');
  return;
 }
 const seed=await launch('seed',source);
 assert.ok([7,8].includes(seed.schema));
 const files=['archive.sqlite','resident.sqlite'];
 function read(){
  const pair=files.map(file=>new DatabaseSync(data+'/'+file));
  try{
   for(const db of pair)db.exec('BEGIN EXCLUSIVE');
   const metadata=pair.map(db=>Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(r=>[r.key,r.value])));
   for(const key of ['published','schema_version','library_id','pair_id','owner_context'])assert.equal(metadata[0][key],metadata[1][key]);
   const versions=pair.map(db=>db.prepare('PRAGMA integrity_check').get().integrity_check);
   assert.deepEqual(versions,['ok','ok']);
   const stable=['records','record_versions','sources','source_blocks','operations','settings','grants','purge_tombstones','workspaces','record_sources'].map(t=>pair[0].prepare('SELECT * FROM '+t).all());
   return {identity:hash(JSON.stringify(metadata.map(m=>[m.library_id,m.owner_context,m.pair_id]))),seq:metadata[0].published,
    digest:hash(JSON.stringify(stable)),version:metadata[0].schema_version,versions,raw:files.map(f=>hash(cat(data+'/'+f)))};
  }finally{for(const db of pair)db.close();}
 }
 const initial=read();
 fs.cpSync(data,doc+'/backup',{recursive:true});
 const upgrade=await launch('verify');
 assert.ok(upgrade.original&&upgrade.schema===9);
 assert.deepEqual(upgrade.preMigration,{status:'ok',stale:false,found:true,schema:seed.schema});
 assert.deepEqual(upgrade.postMigration,{status:'ok',stale:false,found:true,schema:9});
 const clean=read();
 console.log(JSON.stringify({initial,clean}));
 const safe=()=>clean.identity===initial.identity&&Number(clean.seq)===Number(initial.seq)+1&&initial.digest===clean.digest&&initial.raw.every((h,i)=>h===hash(cat(doc+'/backup/'+files[i])))&&JSON.stringify(read())===JSON.stringify(clean);
 if(safe()){
  // 只在隔离快照内切换成对目录，保留原目录。
  fs.renameSync(data,doc+'/verified');fs.cpSync(doc+'/backup',data,{recursive:true});
  assert.deepEqual(read(),initial);
  const restored=await launch('restored',source);
  assert.equal(restored.original,true);
  fs.renameSync(data,doc+'/old-checked');fs.renameSync(doc+'/verified',data);
  console.log(JSON.stringify({allowed:true,restored:restored.schema}));
 }else console.log(JSON.stringify({allowed:false,reason:'protected-state-changed'}));
 const changed=await launch('upgrade');
 assert.equal(changed.count,2);
 assert.ok(!safe());
 const last=read();assert.notEqual(last.digest,initial.digest);
 console.log(JSON.stringify({rollbackAfterWrite:'refused',last}));
 const refused=await launch('refuse',source);
 assert.equal(refused.rejected,true);
 assert.equal(read().digest,last.digest);
 await launch('restart');
}
for(const key of process.argv.slice(2))await run(({fresh:null,mission:'mission',layouts:'layouts',panels:'panels',dry:'dry',knowledge:'knowledge','7':SEVEN,'8':OLD})[key]);
