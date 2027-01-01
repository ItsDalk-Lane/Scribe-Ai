// 由隔离测试插件在 Obsidian 渲染进程内触发真实控件，保留每次看到的状态。
const assert=require('node:assert/strict');
const wait=n=>new Promise(resolve=>setTimeout(resolve,n));
module.exports=function controls(app,out,document){
 const doc=document??app.workspace.containerEl.ownerDocument,win=doc.defaultView;
 const actions=out.actions??=[];
 const all=(query,scope=doc)=>[...scope.querySelectorAll(query)];
 const label=node=>node.textContent.replace(/\s+/gu,' ').trim();
 const modal=()=>doc.querySelector('.scribe-memory-v2-modal');
 async function poll(fn,hint,n=80){
  for(let i=0;i<n;i++){
   const a=fn();if(a)return a;
   await wait(60);
  }
  const container=modal()??doc.body;
  out.dom=[...new Set(all('button,summary,[role=tab],[role=option],[role=alert],h2,h3,[role=status],[role=combobox]',container)
   .filter(e=>e.getClientRects().length).map(e=>(e.getAttribute('aria-label')??'')+' '+label(e).slice(0,60)+(e.disabled?'*':'')))].filter(t=>t.trim()).slice(-30);
  throw new Error('controls '+hint);
 }
 const contains=(s,scope=modal())=>scope?.textContent.includes(s);
 const locate=(text,scope)=>all('button,summary,[role=tab],[role=button]',scope??modal()??doc).find(e=>!e.disabled&&e.getClientRects().length&&label(e)===text);
 async function click(text,scope){
  const btn=await poll(()=>locate(text,scope),text);
  actions.push(text);btn.click();await wait(90);
 }
 async function check(prefix,scope=modal()){
  const element=await poll(()=>all('label,[role=checkbox]',scope).find(e=>e.getClientRects().length&&(label(e).includes(prefix)||e.getAttribute('aria-label')?.includes(prefix))),prefix);
  actions.push(prefix);
  (element.querySelector('input,[role=checkbox]')??element).click();await wait(90);
 }
 async function write(label,value){
  const e=await poll(()=>modal()?.querySelector('[aria-label="'+label+'"]'),label);
  const proto=e.tagName==='INPUT'?win.HTMLInputElement.prototype:win.HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto,'value').set.call(e,value);
  e.dispatchEvent(new win.Event('input',{bubbles:true}));await wait(75);
 }
 async function choose(name,prefix,retries=2){
  const toggle=await poll(()=>modal()?.querySelector('[role=combobox][aria-label="'+name+'"]:not([disabled])'),name);
  if(label(toggle).startsWith(prefix))return;
  actions.push(name+' → '+prefix);
  toggle.dispatchEvent(new win.KeyboardEvent('keydown',{key:'ArrowDown',code:'ArrowDown',bubbles:true,cancelable:true}));
  await wait(90);
  const resolve=()=>all('[role=option]').find(e=>label(e).startsWith(prefix)&&e.getClientRects().length);
  if(!resolve()&&retries>0){await wait(140);if(!resolve())return choose(name,prefix,retries-1);}
  const item=await poll(resolve,prefix);
  const common={bubbles:true,cancelable:true,button:0,pointerType:'mouse'};
  item.dispatchEvent(new win.PointerEvent('pointerdown',common));
  item.dispatchEvent(new win.PointerEvent('pointerup',common));
  item.dispatchEvent(new win.MouseEvent('click',{...common,detail:1}));
  if(name==='页面结构'){
   for(let i=0;i<16;i++){if(locate('确认变更'))return;await wait(65);}
   const section=locate('调整结构');
   const current=modal()?.querySelector('[role=combobox][aria-label="页面结构"]');
   if(retries>0&&section&&current&&!current.disabled&&!label(current).startsWith(prefix)&&!locate('确认变更')){
    if(!section.parentElement.open)await click('调整结构');
    if(!locate('确认变更'))return choose(name,prefix,retries-1);
   }
   await poll(()=>locate('确认变更'),'layout preview');return;
  }
  await poll(()=>all('[role=combobox][aria-label="'+name+'"]',modal()).some(e=>label(e).startsWith(prefix)),'selected '+prefix);
  await wait(120);
 }
 async function close(){
  if(modal()){
   const button=await poll(()=>modal()?.querySelector('button[aria-label="关闭"]:not([disabled]):not([aria-disabled=true])'),'enabled close');
   button.click();
   await poll(()=>!modal(),'close');await wait(90);
  }
 }
 async function open(history=false){
  await close();assert.ok(app.commands.executeCommandById('scribe-ai:open-memory-center'));
  await poll(modal,'memory-center');
  if(history){await click('整理与历史');await click('主题页');}
  else await click('主题与档案');
  await wait(180);
 }
 async function page(title){
  await choose('主题页',title+' ·');await wait(180);
  return poll(()=>all('h3',modal()).find(e=>label(e).startsWith(title+' ·'))?.closest('section'),'page '+title);
 }
 async function inspect(step,topics){
  out.controls??=[];
  for(const history of [false,true]){
   await open(history);
   for(const t of topics){
    const box=await page(t.title);
    const summary=await poll(()=>all('summary',box).find(s=>label(s)==='基础记忆 · '+t.members.length),t.title+' members '+t.members.length);
    if(!summary.parentElement.open)summary.click();
    const members=all('button',summary.parentElement).map(label);
    for(const m of t.members)assert.ok(members.some(entry=>entry.startsWith(m.summary+' ·')),'absent '+m.summary);
    for(const q of t.gaps)assert.ok(contains(q,box));
    for(const line of t.summary)assert.ok(contains(line,box));
    assert.equal(members.length,t.members.length);
    out.controls.push({step,history,title:t.title,members:members.length,claims:t.summary.length,gaps:t.gaps.length,documents:t.documents.length,
     layout:all('small',box).map(label).find(s=>s.startsWith('当前阅读'))});
   }
   await close();
  }
 }
 return {wait,click,modal,locate,check,write,choose,poll,close,open,page,inspect,contains};
};
