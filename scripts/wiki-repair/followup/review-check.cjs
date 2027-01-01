// 针对空白复审卷做本地交互与格式测试。填入的占位答复只保存在临时测试目录，检查后移除。
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const {join}=require('node:path');
const {spawnSync}=require('node:child_process');
const {Window}=require('happy-dom');
const dir=process.argv[2],params=process.argv.slice(3);
const src=fs.readFileSync(join(dir,'review.html'),'utf8');
const template=fs.readFileSync(join(__dirname,'review-sheet.html'),'utf8');
const js=s=>s.split('<script>')[1].split('</script>')[0];
const data=JSON.parse(js(src).split('const original=')[1].split(';\nconst $=')[0]);
assert.equal(src,template.replace('/*REVIEW_DATA*/',()=>JSON.stringify(data).replace(/</gu,'\\u003c')));
assert.doesNotMatch(src,/M-[a-f0-9]{12}|"arm"|"keys"|"expected"|"number"/u);
const window=new Window({settings:{disableJavaScriptEvaluation:true,disableJavaScriptFileLoading:true}});
const doc=window.document;
doc.write(template.split('<script>')[0]);
const get=id=>doc.getElementById(id);
const obj=vm.createContext({document:doc,window,structuredClone,confirm:()=>true});
vm.runInContext(js(src),obj);
const call=code=>vm.runInContext(code,obj);
const send=async body=>get('file').onchange({target:{files:[{size:500,text:async()=>JSON.stringify(body)}]}});
function fill(i){
 get(i%2?'yes':'no').click();
 get('reason').value='仅测试输入校验 '+i;
 get('reason').oninput();
}
async function check(){
 assert.ok(get('export').disabled&&get('prev').disabled&&!get('skip').disabled);
 fill(0);
 const draft=structuredClone({...data,rows:call('rows')});
 get('skip').click();
 assert.equal(get('where').textContent,'第 2 题');
 fill(1);
 await send(draft);
 assert.equal(get('reason').value,'');
 get('prev').click();assert.ok(get('no').checked);
 assert.equal(get('reason').value,'仅测试输入校验 0');
 const tamper=structuredClone(draft);tamper.rows[0].facts[0]='模拟损坏';
 await send(tamper);
 assert.ok(get('message').textContent.includes('有误'));
 assert.equal(get('reason').value,'仅测试输入校验 0');
 for(let i=1;i<data.rows.length;i++){get('next').click();fill(i)}
 assert.ok(!get('export').disabled&&get('skip').disabled&&get('next').disabled);
 console.log('通过选题、必填、草稿恢复、损坏草稿拒收、完整导出条件检查');
 const folder=fs.mkdtempSync(join(process.env.WORK,'format-only-'));
 const tmp=join(folder,'synthetic.json');
 try{
  const validate=(name,change,ok=false)=>{
   const rows=structuredClone(call('rows'));
   change(rows);
   fs.writeFileSync(tmp,JSON.stringify({...data,rows}));
   const r=spawnSync(process.execPath,[join(__dirname,'review-sheet.cjs'),dir,tmp,...params],{encoding:'utf8'});
   assert.equal(r.status===0,ok,name);
   if(!ok)assert.match(r.stderr,/AssertionError/u);
   console.log(name,ok?'格式有效':'已拒绝');
  };
  validate('完整占位输入',()=>{},true);
  validate('缺题',r=>r.pop());
  validate('重复',r=>r[0]=r[1]);
  validate('改材料',r=>r[1].facts[0]='损坏');
  validate('改答值',r=>r[2].value='篡改');
  validate('漏判',r=>r[3].accept=null);
  validate('空理由',r=>r[4].reason=' \t');
 }finally{
  fs.rmSync(tmp,{force:true});
  fs.rmdirSync(folder);
  await window.happyDOM.close();
 }
}
check().catch(e=>{console.error(e);process.exitCode=1;});
