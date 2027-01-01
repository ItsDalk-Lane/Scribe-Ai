import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ADDRESS, R, payloadOf, response, seedOldTask } from './s5Fix2Harness';
import { WIKI_SYSTEM_PROMPT } from '../backgroundContract';
import { result as backgroundResult } from './s5Fix3CoreHelpers';
import { session } from './s4MemorySession';
import { emptyModelResponse } from '../../../runtime/tests/agentFixture';
import { isMemoryV2Attempt } from '../quickDelivery';
import { inputBytes } from '../../context/contextBuilder';
import { promptText } from '../../context/promptXml';
import { estimateTokens } from '../budget';

const target='http://127.0.0.1:1234/v1/chat/completions';
for(const mode of ['index','edge','trim','cancel','failure','unknown','retry','direct'] as const)
void test('Wiki W20 真实会话的发送边界与主题热度 '+mode,async t=>{
	// 只替换最后的传输器。unknown 指收到已派发事件，但上游未返回可判明的结果。
	const observed:{turn:number;tool:number[];recall:number;bytes:number;tokens:number;dispatched:number}[]=[];
	let counter=0;
	const plan:string[]=[];
	let cancel=()=>{};
	const h=await session(t,{contextWindow:mode==='trim'?11500:undefined,localProbe:async request=>{
		const turn=counter++;
		await request.beforeSend?.(target);
		const tools=request.messages.filter(m=>m.role==='tool');
		const wire=request.messages.map(promptText).join('\n');
		const recall=wire.match(/<recalled_memory>[\s\S]*?<\/recalled_memory>/u)?.[0];
		const entry={turn,tool:tools.map(m=>Buffer.byteLength(m.content)),recall:recall?estimateTokens(recall):0,
			packet:inputBytes(request),bytes:Buffer.byteLength(wire),tokens:estimateTokens(wire),dispatched:0};
		observed.push(entry);
		if(mode==='cancel')cancel();
		if(mode==='cancel'||mode==='failure') {
			throw new Error(mode==='cancel'?'aborted by fixture':'preflight failed');
		}
		await request.onTransmission?.(target);
		await request.onDispatch?.(target,0);
		entry.dispatched++;
		if(mode==='retry'){await request.onDispatch?.(target,1);entry.dispatched++;}
		if(mode==='unknown')throw new Error('unknown after dispatch');
		const id=plan[turn];
		return emptyModelResponse(id?'':'完成。',id?[{id:'read-'+turn,name:'SearchMemory',input:{mode:'detail',id}}]:[]);
	}});
	const {memory,admin}=h;
	const dynamic=!['index','edge'].includes(mode);
	await memory.updateLibrarySettings(admin,{residentEnabled:true,recallEnabled:dynamic});
	const add=async(topic:string,summary:string)=>(await memory.createRecord(admin,{scopeType:'workspace',subject:topic,topic,summary})).record;
	const a=await add('水色','水色出行用紫桨。');
	await add('船舶','西桥码头停靠。');await add('路线','南港大堤停靠。');
	const page=async(title:string)=>(await memory.libraryView(admin)).topics.find(p=>p.title===title)!;
	if(mode==='trim'){
		for(let i=0;i<6;i++)await add('水色','水色出行紫桨'+i+'蓝'.repeat(160));
		for(let i=0;i<25;i++)await add('其他'+i+'绿'.repeat(20),'外地编号'+i);
	}
	const source=(await page('水色')).id,peer=(await page('船舶')).id,other=(await page('路线')).id;
	const share={id:source,version:(await page('水色')).version,edit:{kind:'share' as const,target:peer,record:a.id}};
	const preview=await memory.editWiki(admin,share);
	await memory.editWiki(admin,{...share,confirm:preview.confirm});
	const index={id:source,version:(await page('水色')).version,edit:{kind:'index' as const,target:peer,title:'航务目录'}};
	const indexPreview=await memory.editWiki(admin,index);
	const nav=(await memory.editWiki(admin,{...index,confirm:indexPreview.confirm})).created!;
	if(mode==='index')plan.push(nav);
	if(mode==='edge')plan.push(source,peer,source);
	const db=new DatabaseSync(memory.dbPath,{readOnly:true});
	t.after(()=>db.close());
	const heat=()=>db.prepare('SELECT topic_id FROM topic_usage ORDER BY topic_id').all().map(r=>String(r.topic_id));
	assert.deepEqual(heat(),[]);
	const run=h.sessions.submit({conversationId:admin.conversationId,instruction:dynamic?'水色出行紫桨':'核对行程安排',refs:[]},
		{approve:async()=>false},undefined,{executionMode:'full-access'});
	cancel=()=>{void h.sessions.cancel(run.taskId);};
	const done=await run.result;
	const expected=mode==='index'?[nav]:mode==='edge'?[source,peer].sort():['trim','cancel','failure'].includes(mode)?[]:[source];
	const actual=heat();
	const loaded=await h.store.load(admin.conversationId);
	const attempts=loaded.runs.flatMap(r=>r.deliveries??[]).filter(isMemoryV2Attempt);
	const audits=attempts.map(a=>a.audit);
	t.diagnostic(JSON.stringify({mode,status:done.status,error:done.error,observed,actual,expected,other,attempts:attempts.length,
		audits:audits.map(a=>({trim:a?.recall.context,directory:a?.resident.context,tools:a?.tools.map(x=>({tokens:x.tokens,page:x.wiki}))}))}));
	assert.equal(attempts.length,observed.reduce((n,e)=>n+e.dispatched,0));
	assert.doesNotMatch(JSON.stringify(audits),/紫桨|西桥|路线|航务/u);
	if(mode==='trim'){
		assert.equal(done.status,'done',done.error);
		assert.ok(audits[0]?.recall&&audits[0].recall.context>0);
	}
	if(mode==='index'||mode==='edge'){
		const pages=audits.at(-1)!.tools.map(x=>x.wiki);
		assert.deepEqual(pages.map(p=>p?.members),mode==='index'?[0]:[1,2,1]);
		assert.ok(pages.every(p=>p!.links>=1));
		assert.deepEqual(audits.at(-1)!.tools.map(x=>x.tokens),observed.at(-1)!.tool.map(n=>Math.ceil(n/2)+16));
	}
	if(!['cancel','failure','unknown'].includes(mode))assert.equal(done.status,'done',done.error);
	assert.deepEqual(actual,expected);
	assert.equal(observed[0]!.recall>0,dynamic&&mode!=='trim');
	if(mode==='cancel')assert.equal(done.status,'cancelled');
	assert.ok(observed.every(e=>e.recall<=800));
	if(plan.length)assert.equal(observed.length,plan.length+1);
});


// 在普通权限预检与真实传输器最终载荷检查之间撤权。只有完成后一个检查才允许进入记录发送的分支。
for(const stage of ['ok','turn-off','edit','route','alter','dynamic','doc','history'] as const)
void test('Wiki W21 最终载荷授权时再次核对 '+stage,async t=>{
	const text='墨池用鹅黄绢布。',line='墨池图录藏于西苑。',old='墨池记事由张汀执笔。';
	let visible=true,allowed=true,topic='',id='',changed=false,blocked=false;
	let calls=0,dispatched=0,leak=0;
	const h=await session(t,{originals:true,historyPolicy:()=>'allowed',authorizeSource:()=>({allowed}),
		documentChat:()=>({providerId:'test-provider',model:'scribe-wiki-eval',baseUrl:'http://127.0.0.1:1234/v1',protocol:'openai-completions',fingerprint:createHash('sha256').update('http://127.0.0.1:1234/v1').digest('hex')}),
		wikiDocument:()=>visible?{text:line,identity:'pond'}:undefined,
		localProbe:async req=>{
			calls++;
			const receipt=req.messages.find(m=>m.role==='tool'&&m.toolCallId==='sample');
			const ready=stage==='dynamic'||!!receipt;
			await req.beforeSend?.(target);
			await req.onTransmission?.(target);
			const wire=()=>req.messages.map(promptText).join('\n');
			if(ready&&!changed){
				assert.ok(wire().includes(stage==='doc'?line:stage==='history'?old:text),'expected before change');
				changed=true;
				if(stage==='turn-off'||stage==='dynamic')await h.memory.updateLibrarySettings(h.admin,{masterEnabled:false});
				if(stage==='edit')await h.memory.correctRecord(h.admin,{id,expectedVersion:1,summary:'墨池使用绿绸。'});
				if(stage==='alter')receipt!.content+='附加的未批准文字。';
				if(stage==='doc')visible=false;
				if(stage==='history')allowed=false;
			}
			const address=ready&&stage==='route'?'https://receiver.invalid/v1/chat/completions':target;
			try{await req.authorizeWire?.(address,inputBytes(req));}
			catch(e){blocked=true;throw e;}
			dispatched++;
			// 权限没有改变时允许重建原来的合法结果，只拒绝被加写的内容。
			if(changed&&stage!=='ok'&&(stage==='alter'?/附加的未批准文字/u:/鹅黄绢布|西苑|张汀/u).test(wire()))leak++;
			await req.onDispatch?.(address,0);
			if(ready||calls>1)return emptyModelResponse('结束。');
			const input=stage==='history'?{mode:'history',query:'墨池记事'}:{mode:'detail',id:topic};
			return emptyModelResponse('',[{id:'sample',name:'SearchMemory',input}]);
		}});
	const {memory,admin}=h;
	await memory.updateLibrarySettings(admin,{residentEnabled:false,recallEnabled:stage==='dynamic',historyEnabled:true});
	if(stage==='history')await seedOldTask({vault:admin.workspace.path,raw:h.store} as Parameters<typeof seedOldTask>[0],'prior','old',old);
	id=(await memory.createRecord(admin,{scopeType:'workspace',topic:'墨池',subject:'墨池',summary:text})).record.id;
	topic=(await memory.libraryView(admin)).topics[0]!.id;
	if(stage==='doc'){
		const batch={topic,sources:[{path:'ink.md',chunk:0,line:1}],retain:true};
		await memory.wikiDocuments(admin,{...batch,confirm:(await memory.wikiDocuments(admin,batch)).confirm});
	}
	const done=await h.sessions.submit({conversationId:admin.conversationId,instruction:'查一下墨池用料和图录记事',refs:[]},
		{approve:async()=>false},undefined,{executionMode:'full-access'}).result;
	t.diagnostic(JSON.stringify({stage,changed,blocked,calls,dispatched,leak,status:done.status,error:done.error}));
	assert.ok(changed);assert.equal(leak,0);
	if(stage==='ok'){assert.ok(!blocked);assert.equal(done.status,'done');assert.equal(dispatched,2);}
	else assert.ok(blocked);
});

for(const entry of ['agent','side','subagent','child-off','dialog','note','plan'] as const)
void test('Wiki W21 真实提交与连续页面、索引、回链、历史及资料权限 '+entry,async t=>{
	const child=entry==='subagent'||entry==='child-off';
	const dialogue=entry==='dialog'||entry==='note';
	const side=entry==='side';
	const query=entry==='agent'||side||entry==='subagent';
	const title='木版画',line='木版画图样保存在蓝匣。',text='木版画展售使用松烟墨。',other='拓印工具封存。',past='木版画入场券请找高楠。';
	const address='http://127.0.0.1:1234/v1';
	const route={providerId:'test-provider',model:'scribe-wiki-eval',baseUrl:address,protocol:'openai-completions',fingerprint:createHash('sha256').update(address).digest('hex')};
	let primary='',started=!side,spawned=false,topic='',index='',peer='',ref='',doc='',next='',turn=0;
	const sent:{channel:string;tools:string[];sessionText:boolean;workspace:boolean;note:boolean;statuses:string[];bytes:number}[]=[];
	const h=await session(t,{derived:child,originals:true,historyPolicy:()=>'allowed',authorizeSource:()=>({allowed:true}),
		documentChat:()=>route,wikiDocument:()=>({text:line,identity:'print'}),
		localProbe:async req=>{
			const active=started&&(!child||req.sessionId!==primary);
			await req.beforeSend?.(target);await req.onTransmission?.(target);await req.authorizeWire?.(target,inputBytes(req));
			await req.onDispatch?.(target,0);
			const tools=req.tools.map(t=>t.name).filter(t=>t.endsWith('Memory'));
			const body=req.messages.map(promptText).join('\n');
			assert.doesNotMatch(body,/其他会话专用彩纸|另一目录油印/u);
			const result=req.messages.filter(m=>m.role==='tool'&&m.toolName==='SearchMemory').map(m=>m.content);
			const statuses=result.map(v=>(JSON.parse(v) as {status:string}).status);
			sent.push({channel:active?entry:'parent',tools,workspace:body.includes(title),sessionText:body.includes('本轮蓝签'),note:body.includes('指定附件彩页'),statuses,bytes:Buffer.byteLength(body)});
			if(!active){
				if(child&&!spawned){
					spawned=true;
					return emptyModelResponse('',[{id:'assign',name:'spawn_agent',input:{message:'请独立复核版画展售。',...query?{memory:true}:{}}}]);
				}
				return emptyModelResponse('主会话已处理。');
			}
			assert.equal(tools.includes('SearchMemory'),query);
			assert.equal(tools.includes('WriteMemory'),dialogue||entry==='agent');
			if(dialogue||entry==='child-off')assert.doesNotMatch(body,/木版画|松烟墨|蓝匣|拓印|高楠|展售导航/u);
			if(!query)return emptyModelResponse('本轮完成。');
			if(entry!=='agent')assert.ok(!body.includes(past));
			if(turn===1)next=result.at(-1)?.match(/W_[a-f0-9]{24}/u)?.[0]??'';
			const inputs=[{mode:'detail',id:topic,limit:1},{mode:'detail',id:next,limit:1},{mode:'detail',id:peer},{mode:'detail',id:index},
				{mode:'fast',query:'木版画展售'},...entry==='agent'?[{mode:'history',query:'木版画入场券'},{mode:'source',id:doc,ref}]:[]];
			if(turn===1)assert.ok(next);
			const input=inputs[turn++];
			if(!input)return emptyModelResponse('查询完成。');
			return emptyModelResponse('',[{id:'print'+turn,name:'SearchMemory',input}]);
		}});
	const {memory,admin}=h;
	primary=admin.conversationId;
	await memory.updateLibrarySettings(admin,{residentEnabled:true,recallEnabled:false,historyEnabled:true});
	await seedOldTask({vault:admin.workspace.path,raw:h.store} as Parameters<typeof seedOldTask>[0],'prior','old',past);
	const add=async(name:string,summary:string)=>memory.createRecord(admin,{scopeType:'workspace',topic:name,subject:name,summary});
	await add(title,text);await add('拓印',other);
	for(const [id,summary] of [[primary,'本轮蓝签'],['other','其他会话专用彩纸']] as const)
		await memory.createRecord(dialogue?{actor:'',conversationId:id,entry:'dialog',conversationKind:'dialog',targetVersion:'setup',taskId:'setup',recipient:route}:{...admin,conversationId:id},{summary,scopeType:'conversation',pinned:true,confirmations:{pin:true}});
	const find=async(name:string)=>(await memory.libraryView(admin)).topics.find(p=>p.title===name)!;
	topic=(await find(title)).id;peer=(await find('拓印')).id;
	const batch={topic,sources:[{path:'print.md',chunk:0,line:1}],retain:true};
	doc=(await memory.wikiDocuments(admin,{...batch,confirm:(await memory.wikiDocuments(admin,batch)).confirm})).saved[0]!;
	ref=(await find(title)).members.find(r=>r.id===doc)!.sourceIds[0]!;
	const nav={id:topic,version:(await find(title)).version,edit:{kind:'index' as const,target:peer,title:'展售导航'}};
	index=(await memory.editWiki(admin,{...nav,confirm:(await memory.editWiki(admin,nav)).confirm})).created!;
	if(entry==='note'){
		await writeFile(join(admin.workspace.path,'sheet.md'),'指定附件彩页');
	}
	const submit=await h.sessions.submit({conversationId:primary,instruction:entry==='note'?'请阅读附带的笔记并核对展售资料。':'请核对展售资料。',refs:entry==='note'?[{path:'sheet.md',kind:'file',editorText:true}]:[],
		...dialogue?{conversationKind:'dialog' as const}:{},...entry==='plan'?{intent:'plan' as const}:{}},
		{approve:async()=>true},undefined,{executionMode:'full-access'}).result;
	if(child){
		const agents=h.sessions.subagents!;
		for(let i=0;i<200&&(h.sessions.activity.activeRun(primary)||agents.snapshot(primary).agents.some(a=>a.queued||a.status==='running'||a.status==='awaiting-approval'));i++)await sleep(20);
	}
	let sideDone;
	if(side){
		started=true;
		const run=h.sessions.createSideChat((await h.store.load(primary)).runs,{parentId:primary,mode:'ask'});
		sideDone=await run.submit({instruction:'请核对展售资料。'}).result;
	}
	const actual=sent.filter(s=>s.channel===entry);
	t.diagnostic(JSON.stringify({entry,status:submit.status,error:submit.error,side:sideDone?.status,sideError:sideDone?.error,turn,sent}));
	assert.equal(submit.status,'done',submit.error);
	if(side)assert.equal(sideDone?.status,'done',sideDone?.error);
	assert.ok(actual.length>0);
	assert.equal(actual[0]!.workspace,!dialogue&&entry!=='child-off');
	assert.equal(actual[0]!.sessionText,entry!=='child-off');
	assert.equal(actual[0]!.note,entry==='note');
	if(query){
		const expected=entry==='agent'?7:5;
		assert.ok(actual.some(s=>s.statuses.length===expected&&s.statuses.every(v=>v==='ok')));
		const receipt=h.requests.flatMap(r=>r.messages.filter(m=>m.role==='tool'&&m.toolName==='SearchMemory').map(m=>m.content)).join('\n');
		assert.ok(receipt.includes(line)&&receipt.includes(text)&&receipt.includes(other)&&receipt.includes('展售导航'));
		if(entry==='agent')assert.ok(receipt.includes(past));
	}
});

for(const scenario of ['repeated','empty','recovered','mixed','retry-loop'] as const)
void test('Wiki W20 W29 查询多次未签发时提醒作答 '+scenario,async t=>{
	const trace:{roles:string[];reminders:number;issued:string[];offered:boolean}[]=[];
	const ok={mode:'fast',query:'莲茎讲堂'};
	const empty={mode:'fast',query:'辽东水草灯架'};
	const bad={mode:'fast'};
	const inputs=scenario==='repeated'?[bad,bad,ok]:scenario==='retry-loop'?[bad,ok,bad,ok]:scenario==='recovered'?[bad,ok]:scenario==='empty'?[empty,empty]:[bad,empty,bad];
	const h=await session(t,{localProbe:async req=>{
		await req.beforeSend?.(target);
		await req.onTransmission?.(target);
		await req.onDispatch?.(target,0);
		const roles=req.messages.slice(-5).map(m=>m.role+' '+(m.toolName??''));
		const issued=req.messages.filter(m=>m.role==='tool').map(m=>m.content);
		const reminders=req.messages.filter(m=>m.role==='user'&&promptText(m).includes('两次记忆查询无有效回执')).length;
		const n=trace.length,input=inputs[n];
		trace.push({roles,issued,reminders,offered:req.tools.some(tool=>tool.name==='SearchMemory')});
		return emptyModelResponse(input?'':'完成。',input?[{name:'SearchMemory',id:'probe-'+n,input}]:[]);
	}});
	await h.memory.createRecord(h.admin,{scopeType:'workspace',topic:'莲茎讲堂',summary:'莲茎讲堂改为听松阁。'});
	const run=h.sessions.submit({conversationId:h.admin.conversationId,instruction:'莲茎讲堂在哪儿？',refs:[]},{approve:async()=>false},undefined,{executionMode:'full-access'});
	const done=await run.result;
	assert.equal(done.status,'done',done.error);
	assert.equal(trace.length,inputs.length+1);
	t.diagnostic(JSON.stringify(trace.map(z=>[z.roles,z.reminders,z.issued.map(msg=>(JSON.parse(msg) as {status:string}).status)])));
	for(const [i,step] of trace.entries()){
		assert.ok(step.offered);
		assert.equal(step.reminders,Number((scenario==='repeated'&&i===2)||(scenario==='retry-loop'&&i===3)));
		if(i>0&&inputs[i-1]===bad)assert.match(step.issued.at(-1)??'',/重新传 query/u);
		if(i>0&&inputs[i-1]===ok)assert.ok(step.issued.at(-1)?.includes('听松阁'));
	}
});

for(const same of [true,false]) void test('Wiki W29 两次漏填原文位置之间成功一次，不得继续复制空参数 '+String(same),async t=>{
	const trace:{status:string[];notified:boolean}[]=[];
	let id='',ref='';
	const h=await session(t,{originals:true,localProbe:async req=>{
		await req.beforeSend?.(target);await req.onTransmission?.(target);await req.onDispatch?.(target,0);
		const n=trace.length;
		const status=req.messages.filter(m=>m.role==='tool').map(m=>(JSON.parse(m.content) as {status:string}).status);
		const notified=req.messages.some(m=>m.role==='user'&&promptText(m).includes('多次未提供有效的原文位置'));
		trace.push({status,notified});
		if(n===3)return emptyModelResponse('已核实。');
		const input=n===1?(same?{mode:'source',id,ref}:{mode:'detail',id}):{mode:'source'};
		return emptyModelResponse('',[{name:'SearchMemory',id:'repeat-'+n,input}]);
	}});
	const {record}=await h.memory.createRecord(h.admin,{scopeType:'workspace',topic:'乌桕站',summary:'乌桕站尚未开放。'});
	id=record.id;ref=record.sourceIds[0]!;
	const run=h.sessions.submit({conversationId:h.admin.conversationId,instruction:'乌桕站开了吗？',refs:[]},{approve:async()=>false},undefined,{executionMode:'full-access'});
	assert.equal((await run.result).status,'done');
	assert.deepEqual(trace.at(-1)?.status,['stale','ok','stale']);
	assert.deepEqual(trace.map(x=>x.notified),[false,false,false,same]);
});

for (const branch of ['next', 'finished', 'changed', 'switch-mode', 'repeat'] as const)
void test('Wiki W29 续读漏参只在上一段仍有效时提醒 '+branch, async t => {
	let id='', token='', recordId='';
	const trace: { hint: boolean; stop: boolean; status: string[] }[]=[];
	const h=await session(t,{localProbe:async req=>{
		await req.beforeSend?.(target);
		await req.onTransmission?.(target);
		await req.onDispatch?.(target,0);
		const sent=req.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content) as {status:string;detail?:string});
		const hints=req.messages.filter(m=>m.role==='user').map(promptText).filter(m=>m.includes('本次详情查询无有效回执'));
		const stop=req.messages.some(m=>m.role==='user'&&promptText(m).includes('两次记忆查询无有效回执'));
		assert.ok(hints.length<=1&&!hints.some(m=>/W_[a-f0-9]{24}|T[a-f0-9]{16}|弯月亭/u.test(m)));
		const n=trace.length;
		trace.push({hint:hints.length>0,stop,status:sent.map(s=>s.status)});
		if(n===1){
			token=sent[0]?.detail?.match(/W_[a-f0-9]{24}/u)?.[0]??'';
			assert.equal(!!token,branch!=='finished');
			if(branch==='changed')await h.memory.correctRecord(h.admin,{id:recordId,expectedVersion:1,summary:'弯月亭以东关闭。'});
		}
		if(n>2||(n===2&&branch!=='next'&&branch!=='repeat'))return emptyModelResponse('已核对。');
		const input=n===0?{mode:'detail',id,limit:branch==='finished'?10:1}:
			n===2&&branch==='next'?{mode:'detail',id:token,limit:1}:{mode:branch==='switch-mode'?'fast':'detail',limit:1};
		return emptyModelResponse('',[{name:'SearchMemory',id:'segment-'+n,input}]);
	}});
	for (const summary of ['弯月亭朝南。','弯月亭以东开放。']) {
		recordId=(await h.memory.createRecord(h.admin,{scopeType:'workspace',subject:'弯月亭',topic:'弯月亭',summary})).record.id;
	}
	id=(await h.memory.libraryView(h.admin)).topics[0]!.id;
	const run=h.sessions.submit({conversationId:h.admin.conversationId,instruction:'请按目录分段核对弯月亭的安排。',refs:[]},{approve:async()=>false},undefined,{executionMode:'full-access'});
	const done=await run.result;
	assert.equal(done.status,'done',done.error);
	t.diagnostic(JSON.stringify(trace));
	assert.equal(trace.length,branch==='next'||branch==='repeat'?4:3);
	for(const [i,step] of trace.entries()) {
		assert.equal(step.hint,i===2&&(branch==='next'||branch==='repeat'));
		assert.equal(step.stop,branch==='repeat'&&i===3);
	}
	if(branch==='next')assert.deepEqual(trace.at(-1)?.status,['ok','stale','ok']);
	if(branch==='changed')assert.deepEqual(trace.at(-1)?.status,['stale','stale']);
});


for (const change of [false, true]) void test('Wiki W29 架构页第三段漏参，补回原编号与中途更正 ' + String(change), async t => {
	const facts = ['主入口在东廊。', '侧门通花园。', '材料先经地磅。', '地磅由蓝队负责。', '西廊只收小件。', '大件须经装卸区。'];
	const topic = '入仓路线';
	let now = Date.now(), next = '', pageId = '', turn = 0;
	const seen: string[] = [];
	const trace: string[][] = [];
	const hints: boolean[] = [];
	const h = await session(t, {
		now: () => now,
		background: {
			resolveReceiver: () => R, idleDelayMs: 3600000,
			send: async request => {
				await request.beforeSend?.(ADDRESS);
				await request.onTransmission?.(ADDRESS);
				await request.onDispatch?.(ADDRESS, 0);
				if (request.system !== WIKI_SYSTEM_PROMPT) return backgroundResult(request);
				const packet = payloadOf(request) as {purpose: string; items: {id: string; text: string}[]};
				assert.equal(packet.purpose, 'architecture');
				const summary = packet.items.slice(0, 4).map(x => ({text: x.text, ids: [x.id]}));
				return response(JSON.stringify({summary, timeline: [], links: [], gaps: []}));
			},
		},
		localProbe: async req => {
			await req.beforeSend?.(target);
			await req.onTransmission?.(target);
			await req.onDispatch?.(target, 0);
			const data = req.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content) as {
				status: string; detail: string | null; items: {id: string; text: string}[];
			});
			const n = turn++;
			trace.push(data.map(x => x.status));
			hints.push(req.messages.some(m => m.role === 'user' && promptText(m).includes('本次详情查询无有效回执')));
			if (n === 1 || n === 2) {
				const last = data.at(-1)!;
				assert.equal(last.items.length, 2);
				seen.push(...last.items.map(x => x.id));
				const position = last.detail?.match(/W_[0-9a-f]{24}/u)?.[0];
				assert.ok(position && position !== next);
				next = position;
			}
			if (n === 3 && change) {
				const unread = (await h.memory.libraryView(h.admin)).topics[0]!.members.find(m => !seen.includes(m.id))!;
				await h.memory.correctRecord(h.admin, {id: unread.id, expectedVersion: 1, summary: '验收改用北门。'});
			}
			if (n === 4) {
				if (change) {
					assert.ok(data.every(x => x.status !== 'ok' && x.items.length === 0));
					assert.ok(!facts.some(text => req.messages.some(m => promptText(m).includes(text))));
				} else {
					assert.deepEqual(data.map(x => x.items.length), [2, 2, 0, 2]);
					assert.deepEqual(data.flatMap(x => x.items.map(item => item.text)).sort(), [...facts].sort());
					assert.match(data.at(-1)!.detail ?? '', /主题已读完/u);
				}
				return emptyModelResponse('停止读取。');
			}
			const input = n === 2 ? {mode: 'detail', limit: 2} : {mode: 'detail', limit: 2, id: next || pageId};
			return emptyModelResponse('', [{name: 'SearchMemory', id: 'step-' + n, input}]);
		},
	});
	const {memory, admin} = h;
	await memory.updateLibrarySettings(admin, {residentEnabled: true, recallEnabled: false});
	for (const summary of facts) await memory.createRecord(admin, {scopeType: 'workspace', topic, subject: topic, summary});
	const page = (await memory.libraryView(admin)).topics[0]!;
	pageId = page.id;
	const edit = {id: pageId, version: page.version, edit: {kind: 'purpose' as const, purpose: 'architecture' as const}};
	await memory.editWiki(admin, {...edit, confirm: (await memory.editWiki(admin, edit)).confirm});
	await memory.backgroundEnqueueConsolidation(admin, {topic, topicId: pageId, scopeType: 'workspace'});
	now += 601000;
	await memory.backgroundDrain();
	assert.equal((await memory.libraryView(admin)).topics[0]!.written, 'architecture');
	const task = h.sessions.submit({conversationId: admin.conversationId, instruction: '请分段查证入仓路线。', refs: []},
		{approve: async () => false}, undefined, {executionMode: 'full-access'});
	const done = await task.result;
	t.diagnostic(JSON.stringify({change, trace, hints}));
	assert.equal(done.status, 'done', done.error);
	assert.deepEqual(hints, [false, false, false, true, false]);
	assert.deepEqual(trace[3], ['ok', 'ok', 'stale']);
});
