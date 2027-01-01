import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startEntry, ordinaryMessages, messagesEntry, conversationStore, makeService, ownerContext, tempVault, seedConversation, tempDirectory, workspaceObject } from './fixtures';
import { ADDRESS, BELIEF, CHAT, R, R2, payloadOf } from './s5Fix2Harness';
import { json, result } from './s5Fix3CoreHelpers';
import { EXTRACT_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT, type BackgroundCard } from '../backgroundContract';
import type { MemoryV2ServiceOptions } from '../internal';
import { wikiStrategies, writingGuides, heading } from '../wikiPresentation';
import { estimateTokens, recallPayload, recordBudgetCard } from '../budget';
import { searchResult } from '../searchOps';
import type { WikiEdit } from '../wikiGraph';
import type { MemoryV2SearchInput } from '../toolTypes';

type Packet={topic:string;purpose:string;items:BackgroundCard[]};
void test('Wiki W29 未命中提示不覆盖截断、权限和已有说明',()=>{
	assert.deepEqual(searchResult('empty').gaps,['无匹配记录。换词仍无依据请直接回答未知。']);
	assert.deepEqual(searchResult('empty',{truncated:true}).gaps,[]);
	assert.deepEqual(searchResult('empty',{gaps:['另有缺口']}).gaps,['另有缺口']);
	assert.deepEqual(searchResult('denied').gaps,[]);
});

const start=Date.UTC(2026,5,11,8);
async function lab(t:TestContext,config:Partial<MemoryV2ServiceOptions>={},gaps:string[]=[],isolated?:string) {
	let now=start;
	const vault=isolated??await tempVault(t),packets:Packet[]=[];
	const ctx=ownerContext({workspace:{mode:'vault',path:vault}});
	const options:Partial<MemoryV2ServiceOptions>={documentChat:()=>CHAT,authorization:()=>({originalTextAuthorized:true}),
		background:{resolveReceiver:()=>R,send:async req=>{
			await req.beforeSend?.(ADDRESS);
			await req.onDispatch!(ADDRESS,0);
			if(req.system!==WIKI_SYSTEM_PROMPT) return result(req);
			const p=payloadOf(req) as Packet;
			packets.push(p);
			return json({summary:p.items.slice(0,4).map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps});
		}},...config,now:()=>now};
	const svc=makeService(t,vault,options);
	await svc.updateLibrarySettings(ctx,{masterEnabled:true});
	const add=async(topic:string,summary:string,extra={})=>(await svc.createRecord(ctx,{scopeType:'workspace',subject:topic,topic,summary,...extra})).record;
	const pages=async()=>(await svc.libraryView(ctx)).topics;
	const find=async(title:string)=>(await pages()).find(p=>p.title===title)!;
	const byId=async(id:string)=>(await pages()).find(p=>p.id===id)!;
	const preview=async(id:string,edit:WikiEdit)=>{
		const input={id,version:(await byId(id)).version,edit};
		const changes=await svc.editWiki(ctx,input);
		return {changes,apply:()=>svc.editWiki(ctx,{...input,confirm:changes.confirm})};
	};
	const edit=async(id:string,op:WikiEdit)=>(await preview(id,op)).apply();
	const task=async(taskId:string,originalTextAuthorized=true,instruction='查阅当前材料')=>{
		const actor={...ctx,entry:'agent' as const,taskId,conversationId:'chat',targetVersion:'v1',recipient:CHAT};
		const grant=await svc.captureGrant(ctx,{entry:'agent',taskId,targetVersion:'v1',recipient:CHAT,workspace:ctx.workspace!,
			capturedBy:'submit',originalTextAuthorized,request:{conversationId:'chat',instruction,refs:[]}});
		const query=(input:MemoryV2SearchInput)=>svc.search(actor,input,{grant,instruction});
		const issue=async(input:MemoryV2SearchInput)=>{
			const tool='SearchMemory',token=svc.allocateReceiptToken(tool),callId='call-'+token;
			const response=await query(input);
			const saved=await svc.issueSearchReceipt(actor,token,response,{mode:input.mode??'fast',callId,excerptRef:input.ref},{grant,instruction});
			const project=()=>svc.projectToolReceipt(actor,{token,callId,tool,saved,grant,instruction});
			return {response,saved,project};
		};
		const prepare=()=>svc.quickPrepare(actor,{grant,instruction,queryAvailable:true,readAvailable:true});
		const use=async(...extra:string[])=>{
			const {selection}=await prepare();
			await svc.dispatched({...selection!,recall:{...selection!.recall,items:[]}},undefined,extra);
		};
		return {actor,grant,query,issue,prepare,use,instruction};
	};
	const rows=(sql:string,...args:string[])=>{
		const db=new DatabaseSync(svc.dbPath,{readOnly:true});
		try{return db.prepare(sql).all(...args);}finally{db.close();}
	};
	const run=async(ms=600001)=>{now+=ms;await svc.backgroundDrain();};
	return {svc,ctx,vault,options,packets,find,pages,byId,task,preview,edit,rows,add,run,advance:(ms:number)=>{now+=ms;}};
}

void test('Wiki W15 W20 多次合并保持人工标题，旧号压平，任务去重，预览与撤销不吞并发读取',async t=>{
	const h=await lab(t);
	for(const [name,text] of [['海报','预算为三百元。'],['传单','预算为四百元。'],['宣传','册页用彩印。'],['独立','窗户朝南。']] as const)
		await h.add(name,text);
	const [a,b,c,d]=await Promise.all(['海报','传单','宣传','独立'].map(async name=>(await h.find(name)).id));
	const first=await h.task('one'),second=await h.task('two');
	await first.use(a!,b!,d!,a!);
	const queued=await first.issue({mode:'detail',id:a!});
	const op={kind:'merge',target:b!} as const;
	const old=await h.preview(a!,op);
	await h.edit(b!,{kind:'rename',title:'印刷品'});
	await assert.rejects(old.apply());
	const stale=await h.preview(a!,op);
	await second.use(a!);
	await assert.rejects(stale.apply());
	const ready=await h.preview(a!,op);
	const applied=await ready.apply();
	assert.deepEqual(ready.changes.impact,applied.impact);
	assert.equal(applied.conflicts.length,2);
	const impact=applied.impact.find(r=>r.id===b)!;
	assert.ok(impact.protectedTitle);
	assert.equal(impact.tasksBefore,1);
	assert.equal(impact.tasksAfter,2);
	assert.ok((await queued.project()).stale);
	const next=await h.edit(b!,{kind:'merge',target:c!});
	assert.deepEqual(next.redirected,[a]);
	for(const id of [a!,b!,c!])assert.equal((await second.query({mode:'detail',id})).items.length,3);
	const redirects=h.rows('SELECT merged_into FROM topics WHERE merged_into IS NOT NULL');
	assert.deepEqual(redirects.map(r=>r.merged_into),[c,c]);
	assert.equal(h.rows('SELECT * FROM topic_usage WHERE topic_id=?',c!).length,2);
	await h.edit(c!,{kind:'undo',action:next.action!});
	assert.equal((await h.byId(b!)).title,'印刷品');
	assert.equal((await first.query({mode:'detail',id:a!})).items.length,2);
	assert.equal(h.rows('SELECT * FROM topic_usage WHERE topic_id=?',b!).length,2);
	assert.equal(h.rows('SELECT * FROM topic_usage WHERE topic_id=?',d!).length,1);
	t.diagnostic(JSON.stringify({redirects,impact,conflicts:applied.conflicts.length,independent:1}));
});

for(const kind of ['rule','newer','withdraw','lost'] as const) for(const reply of ['success','empty','failure'] as const)
void test('Wiki W07 晚到的'+reply+'不覆盖另一连接的'+kind,async t=>{
	let before='',sends=0;
	const dbState=(db:DatabaseSync)=>JSON.stringify([
		db.prepare('SELECT * FROM wiki_policy').all(),db.prepare('SELECT * FROM wiki_revision').all(),
		db.prepare('SELECT version FROM topics').all(),db.prepare('SELECT seq,done FROM maintenance_changes').all(),
		db.prepare("SELECT content FROM derived_items WHERE kind='wiki'").all(),
	]);
	const h=await lab(t,{background:{resolveReceiver:()=>R,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if(req.system!==WIKI_SYSTEM_PROMPT)return result(req);
		sends++;
		const {items}=payloadOf(req) as Packet;
		if(sends===1){
			// 故障注入只改变竞争者的提交标识。即便基础材料与主题版本没有变化也要识别。
			const peer=new DatabaseSync(h.svc.dbPath);
			try{
				peer.exec('BEGIN IMMEDIATE');
				const tid=String(peer.prepare('SELECT id FROM topics').get()!.id);
				if(kind==='lost')peer.exec("UPDATE background_jobs SET claim_generation=claim_generation+1 WHERE kind='wiki' AND status='running'");
				else {
					peer.prepare("INSERT OR REPLACE INTO wiki_policy VALUES(?,?,'general',?,90,80,70,?)")
						.run(tid,'independent',kind==='rule'?'evidence-next':'evidence-3',kind==='withdraw'?'empty-topic':'published');
					if(kind==='withdraw')peer.exec("UPDATE derived_items SET status='invalid',content=NULL WHERE kind='wiki'");
				}
				peer.exec('COMMIT');
				before=dbState(peer);
			}finally{peer.close();}
			if(reply==='failure')throw new Error('timeout');
		}
		return json({summary:reply==='empty'?[]:items.map(i=>({text:i.text,ids:[i.id]})),timeline:[],links:[],gaps:[]});
	}}});
	for(const text of ['风铃在北门。','风铃用竹子制作。'])await h.add('风铃',text);
	await h.run();
	const db=new DatabaseSync(h.svc.dbPath,{readOnly:true});
	try{
		assert.equal(sends,1);
		assert.equal(dbState(db),before);
		const jobs=db.prepare("SELECT status,error,dispatch_outcome FROM background_jobs WHERE kind='wiki'").all();
		assert.ok(!jobs.some(j=>j.status==='success'));
		t.diagnostic(JSON.stringify({kind,reply,sends,jobs,checkpoint:db.prepare('SELECT seq,done FROM maintenance_changes').all()}));
	}finally{db.close();}
});

void test('Wiki W07 合规空页不重发，更换核验规则后相同材料可以再次核验',async t=>{
	let calls=0;
	const h=await lab(t,{background:{resolveReceiver:()=>R,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if(req.system!==WIKI_SYSTEM_PROMPT)return result(req);
		calls++;
		return json({summary:[],timeline:[],links:[],gaps:[]});
	}}});
	await h.add('丝网','只保留细线。');
	const id=(await h.find('丝网')).id;
	const rebuild=async()=>{
		await h.svc.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace',topicId:id,topic:'丝网'});
		await h.run();
	};
	await rebuild();await rebuild();
	assert.equal(calls,1);
	const peer=new DatabaseSync(h.svc.dbPath);
	try{peer.exec("UPDATE wiki_policy SET rule='evidence-previous'");}finally{peer.close();}
	await rebuild();
	assert.equal(calls,2);
});

void test('Wiki W24 同一问题共用同一版本才归组，移除多余导航保留唯一事实和人工选择',async t=>{
	const gap='原因是否已经确认？';
	const h=await lab(t,{},[gap]);
	const proof=await h.add('游艇','游艇延期，原因待查。');
	await h.add('游艇','只允许南门装货，雨天除外。');
	await h.add('日历','仅记下首场彩排。');
	await h.add('山路','山路延误，原因待查。');
	await h.add('山路','山上挂红旗。');
	const a=(await h.find('游艇')).id,b=(await h.find('日历')).id;
	await h.edit(a,{kind:'share',target:b,record:proof.id});
	await h.edit(a,{kind:'link',target:b,relation:'contains'});
	await h.run();
	const one=await h.byId(a),two=await h.byId(b),third=await h.find('山路');
	assert.deepEqual(one.sharedQuestions,[{question:gap,owner:a,other:[b]}]);
	assert.deepEqual(two.sharedQuestions,[{question:gap,owner:a,other:[a]}]);
	assert.deepEqual(third.gaps,[gap]);
	assert.deepEqual(third.sharedQuestions,[]);
	const suggestion=async()=>(await h.pages()).flatMap(p=>p.proposals.map(s=>({...s,id:p.id}))).find(s=>s.edit.kind==='unlink');
	const old=(await suggestion())!;
	assert.equal(old.edit.kind,'unlink');
	await h.edit(old.id,{kind:'dismiss',key:old.key});
	assert.equal(await suggestion(),undefined);
	const untouched=await h.byId(a);
	assert.equal(untouched.links.length,2);
	await h.add('日历','排练队先出发。');
	await h.run();
	const fresh=(await suggestion())!;
	assert.notEqual(fresh.key,old.key);
	const remove=await h.preview(fresh.id,fresh.edit);
	assert.deepEqual(remove.changes.impact.map(i=>i.removed.map(l=>l.kind)),[['related'],['related']]);
	await remove.apply();
	assert.deepEqual((await h.byId(a)).links.map(l=>l.kind),['contains']);
	assert.ok((await h.byId(a)).members.some(m=>m.summary.includes('雨天除外')));
	await h.edit(a,{kind:'link',target:b,relation:'related'});
	assert.equal(await suggestion(),undefined);
	await h.svc.disableRecord(h.ctx,{id:proof.id,expectedVersion:1});
	for(const id of [a,b])assert.deepEqual((await h.byId(id)).sharedQuestions,[]);
	assert.deepEqual((await h.find('山路')).gaps,[gap]);
	t.diagnostic(JSON.stringify({questions:3,groups:2,removed:remove.changes.impact,manualRestored:true}));
});

void test('Wiki W24 分拆只提议移动主成员，附加引用和人工固定标题不被自动改写',async t=>{
	const h=await lab(t);
	await h.add('海运','船运采用双层木箱。');
	const a=(await h.pages())[0]!;
	await h.edit(a.id,{kind:'rename',title:'运输总览'});
	const move=[];
	for(const text of ['车队有三人。','车队在东口等候。'])move.push((await h.add('海运',text,{topic:'车队'})).id);
	const other=await h.add('外部','车队借用外部车辆。',{topic:'借调'});
	const b=(await h.pages()).find(p=>p.primary.includes(other.id))!;
	await h.edit(b.id,{kind:'share',target:a.id,record:other.id});
	await h.run();
	const proposal=async()=>(await h.byId(a.id)).proposals.find(p=>p.edit.kind==='split'&&p.edit.title==='车队');
	assert.equal(await proposal(),undefined,'只见一批不拆');
	await h.svc.backgroundEnqueueConsolidation(h.ctx,{topic:'运输总览',topicId:a.id,scopeType:'workspace'});
	await h.run();
	assert.equal(await proposal(),undefined,'原样重跑不算新证据');
	const next=await h.add('海运','车队归来时先洗车。',{topic:'车队'});
	move.push(next.id);
	await h.run();
	t.diagnostic(JSON.stringify({after:h.rows('SELECT topic,state,proposal FROM wiki_review'),pages:(await h.pages()).map(p=>[p.title,p.primary,p.members.map(m=>m.topic)]),titles:h.rows('SELECT title,aliases FROM topics')}));
	const split=(await proposal())!.edit;
	assert.ok(split.kind==='split');
	assert.deepEqual(new Set(split.records),new Set(move));
	const p=await h.preview(a.id,split);
	assert.equal(p.changes.shared,1);
	const made=await p.apply();
	assert.deepEqual(made.impact,p.changes.impact);
	assert.equal((await h.byId(a.id)).title,'运输总览');
	assert.deepEqual((await h.byId(b.id)).primary,[other.id]);
	assert.deepEqual(new Set((await h.byId(made.created!)).primary),new Set(move));
});

for(const conflict of ['suppress','occupied','later','same-source'] as const)
void test('Wiki W24 跨批独立来源、同名页与拆分驳回 '+conflict,async t=>{
	const h=await lab(t);
	await h.add('灯会','入口有地图。');
	const id=(await h.pages())[0]!.id;
	await h.edit(id,{kind:'rename',title:'灯会布置'});
	const initial=await h.add('灯会','灯车停在北场。',{topic:'灯车'});
	if(conflict==='occupied')await h.add('灯车','灯车分队今晚休息。');
	const proposal=async()=>(await h.byId(id)).proposals.find(p=>p.edit.kind==='split');
	await h.run();assert.equal(await proposal(),undefined);
	const added=await h.add('灯会','灯车要挂红牌。',{topic:'灯车'});
	if(conflict==='same-source'){
		const db=new DatabaseSync(h.svc.dbPath);
		try{db.prepare('UPDATE sources SET independence_key=(SELECT independence_key FROM sources WHERE id=?) WHERE id=?')
			.run(initial.sourceIds[0]!,added.sourceIds[0]!);}finally{db.close();}
	}
	await h.run();
	if(conflict==='occupied'||conflict==='same-source'){
		assert.equal(await proposal(),undefined);
		return;
	}
	const ready=(await proposal())!;
	assert.ok(ready);
	if(conflict==='later'){
		await h.add('灯车','灯车分队今晚休息。');
		assert.equal(await proposal(),undefined,'后来出现同名页');
		return;
	}
	await h.edit(id,{kind:'dismiss',key:ready.key});
	await h.add('灯会','换场要清点地图。');
	await h.run();assert.equal(await proposal(),undefined);
	await h.add('灯会','灯车出发前要点名。',{topic:'灯车'});
	await h.run();
	const next=await proposal();
	assert.ok(next&&next.edit.kind==='split'&&next.edit.records.length===3&&next.key!==ready.key);
	t.diagnostic(JSON.stringify({initial:false,independent:true,irrelevant:false,third:true}));
});

void test('Wiki W27 单批核对只向已确认接收方送一次，不落地，拦截重试与成文冒充原话',async t=>{
	let calls=0,valid=true,received='',model=R;
	const lines=['夜班应使用  蓝纸。','雨雪天不得使用蓝纸。'];
	const h=await lab(t,{wikiDocument:p=>p.path==='a.md'||valid?{text:lines[p.path==='a.md'?0:1]!,identity:'id-'+p.path}:undefined,
		background:{resolveReceiver:()=>model,send:async req=>{
			assert.equal(req.tools.length,0);
			assert.equal(req.maxTokens,1024);
			assert.equal(req.maxRetries,0);
			assert.ok(req.system);
			assert.match(req.system,/每条 text 逐字复制一条 items 的完整 text/u);
			assert.doesNotMatch(req.system,/不要产生.+原文引语/u);
			assert.ok(req.containsLocalEvidence);
			await req.beforeSend!(ADDRESS);
			await req.authorizeWire!(ADDRESS,5120);
			await req.onDispatch!(ADDRESS,0);
			await assert.rejects(req.authorizeWire!(ADDRESS,5120));
			await assert.rejects(req.onDispatch!(ADDRESS,1));
			calls++;
			received=JSON.stringify(req.messages);
			const p=payloadOf(req) as {items:BackgroundCard[];documents:{location:string}[]};
			assert.equal(new Set(p.documents.map(d=>d.location)).size,2);
			return json({summary:[{text:lines[0],ids:['M1']},{text:'永远可以用蓝纸。',ids:['M2']}],timeline:[],links:[],gaps:[]});
		}}});
	await h.add('夜班','只在东门登记。');
	const topic=(await h.find('夜班')).id;
	const sources=['a.md','b.md'].map(path=>({path,chunk:0,line:1}));
	const batch={topic,sources,retain:false,review:true};
	const check=(confirm?:string,signal?:AbortSignal)=>h.svc.wikiDocuments(h.ctx,{...batch,confirm,signal});
	const token=(await check()).confirm;
	assert.equal(calls,0);
	const done=await check(token);
	assert.deepEqual(done.review?.selected,[1]);
	assert.ok(lines.every(line=>received.includes(line)));
	assert.doesNotMatch(received,/a\.md|b\.md|东门/u);
	await assert.rejects(check(token));
	const invalid=await check();
	valid=false;
	await assert.rejects(check(invalid.confirm));
	valid=true;
	const controller=new AbortController();
	const cancelled=await check(undefined,controller.signal);
	controller.abort();
	await assert.rejects(check(cancelled.confirm));
	const before=await check();
	model={...R,model:'different'};
	await assert.rejects(check(before.confirm));
	model=R;
	const expired=await check();
	h.advance(300001);
	await assert.rejects(check(expired.confirm));
	await assert.rejects(h.svc.wikiDocuments(h.ctx,{...batch,retain:true}));
	assert.equal(calls,1);
	assert.equal((await h.byId(topic)).members.length,1);
	assert.equal(h.rows("SELECT * FROM background_jobs WHERE kind='wiki'").length,0);
	assert.equal(h.rows('SELECT * FROM wiki_documents').length,0);
	const leftover=(await check()).confirm;
	await h.svc.dispose();
	const reopened=makeService(t,h.vault,h.options);
	await assert.rejects(reopened.wikiDocuments(h.ctx,{...batch,confirm:leftover}));
	const db=new DatabaseSync(reopened.dbPath,{readOnly:true});
	try{
		const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
		for(const {name} of tables) {
			const text=JSON.stringify(db.prepare('SELECT * FROM "' + String(name).replace(/"/gu,'""') + '"').all());
			assert.ok(!lines.some(line=>text.includes(line))&&!text.includes('永远可以用蓝纸'),String(name));
		}
		t.diagnostic(JSON.stringify({tables:tables.length,calls,selected:done.review?.selected,budget:done.review?.budget}));
	}finally{db.close();}
});

for(const phase of ['oversize','mutate','cancel','interrupted','returned','output-limit'] as const)
void test('Wiki W27 核对中断及最终载荷复验 '+phase,async t=>{
	let live=true,transmitted=0;
	const controller=new AbortController();
	const h=await lab(t,{wikiDocument:site=>live||site.path==='first.md'?{text:'约定紫色。',identity:site.path}:undefined,
		background:{resolveReceiver:()=>R,send:async req=>{
			await req.beforeSend!(ADDRESS);
			if(phase==='mutate')live=false;
			if(phase==='cancel')controller.abort();
			await req.authorizeWire!(ADDRESS,phase==='oversize'?24577:4200);
			await req.onDispatch!(ADDRESS,0);
			transmitted++;
			if(phase==='interrupted')throw new Error('timeout');
			if(phase==='output-limit')return {...json({partial:'约定紫色。'}),stopReason:'limit' as const};
			live=false;
			return json({summary:[{text:'约定紫色。',ids:['M1']}],timeline:[],links:[],gaps:[]});
		}}});
	await h.add('布料','布料使用棉线。');
	const batch={topic:(await h.find('布料')).id,sources:['first.md','last.md'].map(path=>({path,chunk:0,line:1})),retain:false,review:true,signal:controller.signal};
	const {confirm}=await h.svc.wikiDocuments(h.ctx,batch);
	const send=()=>h.svc.wikiDocuments(h.ctx,{...batch,confirm});
	if(phase==='output-limit')await assert.rejects(send(),{details:{reason:'document-check-limit'}});
	else await assert.rejects(send());
	live=true;
	await assert.rejects(send());
	assert.equal(transmitted,phase==='interrupted'||phase==='returned'||phase==='output-limit'?1:0);
	assert.equal(h.rows('SELECT * FROM wiki_documents').length,0);
	assert.equal(h.rows('SELECT owner FROM executor')[0]!.owner,null);
});

void test('Wiki W28 管理窗口漏通知时只按新序号重读，撤权主动通知一次，重复核对不打断编辑',async t=>{
	let live=true;
	const h=await lab(t,{wikiDocument:Object.assign(
		()=>live?{text:'挂牌在木楼。',identity:'same'}:undefined,{failure:()=>'revoked' as const})});
	await h.add('挂牌','挂牌已登记。');
	const topic=(await h.find('挂牌')).id;
	const batch={topic,sources:[{path:'登记.md',chunk:0,line:1}],retain:true};
	await h.svc.wikiDocuments(h.ctx,{...batch,confirm:(await h.svc.wikiDocuments(h.ctx,batch)).confirm});
	const view=await h.svc.libraryView(h.ctx,true);
	assert.equal(view.topics[0]?.documents.length,1);
	assert.ok(await view.isCurrent?.());
	assert.ok(!JSON.stringify(view).includes('isCurrent'));
	let changes=0;
	const stop=h.svc.subscribe(event=>{if(event.kind==='source')changes++;});
	t.after(stop);
	await h.svc.recheckDocuments();
	assert.equal(changes,0);
	assert.ok(await view.isCurrent?.());
	live=false;
	await h.svc.recheckDocuments();
	assert.equal(changes,1);
	assert.equal(await view.isCurrent?.(),false);
	const current=await h.svc.libraryView(h.ctx,true);
	assert.equal(current.topics[0]?.documents.length,0);
	await h.svc.recheckDocuments();
	assert.equal(changes,1);
	assert.equal(await current.isCurrent?.(),true);
	assert.equal((await h.svc.libraryView(h.ctx)).isCurrent,undefined);
});

void test('Wiki W21 W27 W28 只读取当下获准的一行，撤权重授后搜索、原文、详情、动态旧凭据均不可恢复',async t=>{
	let allowed=true,original=true;
	const line='北港泊位在  丙区。';
	const h=await lab(t,{authorization:()=>({originalTextAuthorized:original}),wikiDocument:Object.assign(
		()=>allowed?{text:line,identity:'stable'}:undefined,{failure:()=>'revoked' as const})});
	await h.add('北港','北港开放预约。');
	const id=(await h.find('北港')).id;
	const batch={topic:id,sources:[{path:'港口.md',chunk:0,line:1}],retain:true};
	const retain=async()=>h.svc.wikiDocuments(h.ctx,{...batch,confirm:(await h.svc.wikiDocuments(h.ctx,batch)).confirm});
	const saved=await retain();
	const reader=await h.task('doc',true,'查询北港泊位在什么位置');
	const fast=await reader.issue({mode:'fast',query:'北港泊位'});
	const card=fast.response.items.find(c=>c.text===line)!;
	const input={mode:'source' as const,id:card.id,ref:card.refs[0]!};
	const pending=await reader.query(input);
	const source=await reader.issue(input);
	assert.equal(source.response.excerpt?.text,line);
	assert.match(source.response.detail??'',/不重复读取/u);
	assert.equal((JSON.parse((await source.project()).content) as typeof source.response).detail,source.response.detail);
	assert.equal((await (await h.task('no',false)).query(input)).status,'unavailable');
	const tickets=[fast,source,await reader.issue({mode:'detail',id})];
	for(const ticket of tickets)assert.ok((await ticket.project()).content.includes(line));
	const recall=await reader.prepare();
	assert.ok(recall.recallCards.some(c=>c.text===line));
	original=false;
	assert.ok((await source.project()).stale);
	original=true;allowed=false;
	for(const ticket of tickets)assert.ok(!(await ticket.project()).content.includes('丙区'));
	allowed=true;
	assert.equal((await reader.query(input)).status,'unavailable');
	assert.deepEqual((await retain()).saved,saved.saved);
	for(const ticket of tickets)assert.ok(!(await ticket.project()).content.includes('丙区'));
	const restored=await h.svc.quickRestore(reader.actor,{instruction:reader.instruction,grant:reader.grant,selection:recall.selection});
	assert.ok(!restored.recallCards.some(c=>c.text===line));
	const tool='SearchMemory',token=h.svc.allocateReceiptToken(tool),callId='late-issue';
	const lagged=await h.svc.issueSearchReceipt(reader.actor,token,pending,{mode:'source',excerptRef:input.ref,callId},reader);
	const projected=await h.svc.projectToolReceipt(reader.actor,{token,saved:lagged,callId,tool,grant:reader.grant,instruction:reader.instruction});
	assert.doesNotMatch(projected.content,/丙区/u);
	const fresh=await h.task('fresh');
	assert.equal((await fresh.query(input)).excerpt?.text,line);
	assert.equal((await h.byId(id)).members.length,2);
	t.diagnostic(JSON.stringify({tickets:tickets.length,restored:restored.recallCards.length,fresh:2}));
});

void test('Wiki W27 W28 文档向量单独授权，换模型不沿用，清除只删除关联缓存，未完成清理重启再试',async t=>{
	const {fictionalEmbedder}=await import('./s5Fix2Harness');
	const {memoryV2VectorCachePath}=await import('../quickVectors');
	const {readFile,writeFile,access}=await import('node:fs/promises');
	const line='塔台花束名称是  青荷。';
	let identity='local-archive-01';
	const embedder=fictionalEmbedder();
	embedder.identity=()=>identity;
	const h=await lab(t,{quick:{embedder},wikiDocument:()=>({identity:'only-doc',text:line})});
	await h.add('塔台','塔台每周巡检。');
	const topic=(await h.find('塔台')).id;
	const batch={topic,sources:[{path:'tower.md',chunk:0,line:1}],retain:true};
	const authorize=async(embed:boolean)=>{
		const input={...batch,embed};
		const preview=await h.svc.wikiDocuments(h.ctx,input);
		assert.equal(!!preview.embeddingTarget,embed);
		return (await h.svc.wikiDocuments(h.ctx,{...input,confirm:preview.confirm})).saved[0]!;
	};
	const path=memoryV2VectorCachePath(h.vault);
	const keys=async()=> (JSON.parse(await readFile(path,'utf8')) as {rows:{key:string}[]}).rows.map(r=>r.key);
	const count=()=>embedder.calls.flat().filter(text=>text.includes('青荷')).length;
	const rebuild=async()=>{await h.svc.backgroundRebuildIndex(h.ctx);await h.run();};
	const id=await authorize(false);
	await rebuild();
	const plain=await keys();
	assert.equal(plain.length,1);assert.equal(count(),0);
	await authorize(true);await rebuild();
	assert.equal((await keys()).length,2);assert.ok(count()>0);
	const prev=count();
	identity='local-archive-02';
	await rebuild();
	assert.equal(count(),prev);assert.equal((await keys()).length,1);
	const solo=await keys();
	await authorize(true);await rebuild();
	assert.equal((await keys()).length,2);
	await authorize(false);
	assert.deepEqual(await keys(),solo);
	await authorize(true);await rebuild();
	const temporary=path+'.tmp-1723f754-8b83-450e-81a6-c939dd3d37e7';
	await writeFile(temporary,await readFile(path));
	const {token}=await h.svc.preparePurge(h.ctx,id);
	// 隔离库模拟中断，另一个窗口仍持有执行权，当前服务只能先登记待清理。
	const db=new DatabaseSync(h.svc.dbPath);
	db.prepare("UPDATE executor SET owner='busy',pid=?,generation=generation+1,expires=? WHERE id=1").run(process.pid,start+9000000);
	await h.svc.purgeRecord(h.ctx,{id,token});
	assert.equal(h.rows("SELECT * FROM meta WHERE key='prune_document_vectors'").length,1);
	assert.equal((await h.byId(topic)).members.length,1);
	await h.svc.dispose();
	db.exec('UPDATE executor SET owner=NULL,pid=NULL,expires=NULL WHERE id=1');
	db.close();
	const fresh=makeService(t,h.vault,h.options);
	await fresh.backgroundRecover();
	assert.deepEqual(await keys(),solo);
	await assert.rejects(access(temporary));
	assert.equal(h.rows("SELECT * FROM meta WHERE key='prune_document_vectors'").length,0);
	const preview=await fresh.wikiDocuments(h.ctx,batch);
	await assert.rejects(fresh.wikiDocuments(h.ctx,{...batch,confirm:preview.confirm}));
	assert.equal((await fresh.libraryView(h.ctx)).topics[0]!.members.length,1);
	t.diagnostic(JSON.stringify({vectors:[1,2,1,2,1,2,1],calls:count(),survived:solo.length,recovered:true}));
});

for(const role of ['agent','dialog','note','plan','side','subagent','off','review','selection','automation','goal','notice','deep','extract','consolidate','wiki'] as const)
void test('Wiki W21 入口、查询、签发与回执重验 '+role,async t=>{
	const vault=await tempVault(t);
	const {store}=await seedConversation(vault,{id:'old',taskId:'historic',instruction:'纸鸢曾在柳原放飞。'});
	const h=await lab(t,{conversations:store,authorizeSource:()=>({allowed:true}),historyPolicy:()=>'consent',
		wikiDocument:()=>({text:'纸鸢归档在石楼。',identity:'archived-paper'})},[],vault);
	h.advance(Date.now()-start+1000);await h.svc.updateLibrarySettings(h.ctx,{historyEnabled:true});
	await h.add('纸鸢','纸鸢须使用青线。');
	await h.add('纸鸢','纸鸢不在夜间放飞。');
	await h.add('针盒','针盒里存放别针。');
	const a=(await h.find('纸鸢')).id,b=(await h.find('针盒')).id;
	const detail={mode:'detail' as const,id:a,limit:1};
	const index=(await h.edit(a,{kind:'index',target:b,title:'节庆清单'})).created!;
	const batch={topic:a,sources:[{path:'kite.md',chunk:0,line:1}],retain:true};
	const id=(await h.svc.wikiDocuments(h.ctx,{...batch,confirm:(await h.svc.wikiDocuments(h.ctx,batch)).confirm})).saved[0]!;
	const other={...h.ctx,workspace:workspaceObject(await tempDirectory(t))};
	await h.svc.createRecord(other,{summary:'纸鸢越界值。',topic:'纸鸢',subject:'纸鸢',scopeType:'workspace'});
	const parentCtx={...h.ctx,conversationId:'chat',taskId:'main',targetVersion:'v1'};
	const personal=(await h.svc.createRecord(parentCtx,{summary:'纸鸢个人登记。',scopeType:'personal',confirmations:{scopeExpansion:true}})).record;
	const chat=(await h.svc.createRecord(parentCtx,{summary:'纸鸢本会话登记。',scopeType:'conversation'})).record;
	const task=(await h.svc.createRecord(parentCtx,{summary:'纸鸢任务进展登记。',scopeType:'task',kind:'task'})).record;
	const instruction='查纸鸢放飞规定';
	const master=await h.task('main',true,instruction);
	const parentResult=await master.query(detail);
	const parentCursor=parentResult.detail!.match(/W_[a-f0-9]{24}/u)![0];
	const sourceCard=(await master.query({mode:'detail',id})).items[0]!;
	const source={mode:'source' as const,id:sourceCard.id,ref:sourceCard.refs[0]!};
	const history={mode:'history' as const,query:'柳原'};
	assert.equal((await master.query(history)).status,'ok');
	const delegated=role==='side'||role==='subagent';
	const entry=role==='note'?'dialog':role==='off'?'subagent':role;
	const actor={...h.ctx,entry,recipient:CHAT,conversationId:delegated?'child':'chat',taskId:delegated?'child-task':'main',
		targetVersion:'v1',...delegated?{scopeConversationId:'chat'}:{},...entry==='dialog'?{conversationKind:'dialog' as const}:{}};
	const request={conversationId:actor.conversationId,instruction,refs:[],...role==='side'?{sideChatParentId:'chat'}:
		role==='subagent'?{subagentCallerTaskId:'main',subagentMemory:{conversationId:'chat',parentGrantId:master.grant.id}}:
		role==='note'?{activeFile:'kite.md'}:{}};
	const grant=role==='agent'?master.grant:await h.svc.captureGrant(actor,{entry,request,recipient:CHAT,capturedBy:'submit',
		taskId:actor.taskId,targetVersion:'v1',originalTextAuthorized:true,...delegated?{parentGrant:master.grant}:{}});
	const auth=await h.svc.evaluateTaskGrant(actor,{grant,current:{recipient:CHAT}});
	const canQuery=role==='agent'||delegated;
	assert.equal(auth.tools.query,canQuery);
	const query=(input:MemoryV2SearchInput,context:typeof actor=actor)=>h.svc.search(context,input,{grant,instruction});
	const cases:MemoryV2SearchInput[]=[detail,{mode:'detail',id:b},{mode:'detail',id:index},{mode:'fast',query:'纸鸢'},history,source,
		...[personal,chat,task].map(r=>({mode:'detail' as const,id:r.id}))];
	const positive=await query(detail);
	if(canQuery){
		assert.match(positive.detail!,/节庆清单/u);
		const cursor=positive.detail!.match(/W_[a-f0-9]{24}/u)![0];
		cases.push({mode:'detail',id:cursor});
		if(delegated)assert.notEqual((await query({mode:'detail',id:parentCursor})).status,'ok');
	}
	const denied=/越界值|柳原|石楼|青线|针盒|纸鸢|节庆清单|任务进展|个人登记|本会话|W_[a-f0-9]{24}/u;
	const track=[];
	const out=[];
	for(const [n,input] of cases.entries()){
		const r=await query(input);
		const visible=canQuery&&(![4,5,8].includes(n)||role==='agent');
		assert.equal(r.status==='ok',visible,JSON.stringify({role,n,status:r.status}));
		if(!visible){assert.doesNotMatch(JSON.stringify(r),denied);continue;}
		assert.doesNotMatch(JSON.stringify(r),/越界值/u);
		const switched={...actor,recipient:R2};
		assert.doesNotMatch(JSON.stringify(await query(input,switched)),denied);
		const tool='SearchMemory',token=h.svc.allocateReceiptToken(tool),callId='q'+n;
		const saved=await h.svc.issueSearchReceipt(actor,token,r,{mode:input.mode!,callId,excerptRef:input.ref},{grant,instruction});
		const send=(context:typeof actor)=>h.svc.projectToolReceipt(context,{tool,token,callId,saved,grant,instruction});
		const projected=await send(actor);
		assert.ok(!projected.stale,JSON.stringify({n,role,saved}));
		assert.doesNotMatch(projected.content,/越界值/u);
		assert.doesNotMatch((await send(switched)).content,denied);
		out.push({n,bytes:Buffer.byteLength(projected.content)});
		track.push({input,send});
	}
	await assert.rejects(h.svc.wikiDocuments(actor,batch));
	await h.svc.updateLibrarySettings(h.ctx,{masterEnabled:false});
	for(const {input,send} of track){
		assert.doesNotMatch((await send(actor)).content,denied);
		assert.doesNotMatch(JSON.stringify(await query(input)),denied);
	}
	t.diagnostic(JSON.stringify({role,tools:auth.tools,deep:auth.deep,learn:auth.autoLearn,original:auth.originalText,scopes:auth.scopes,out,revoked:track.length}));
});

void test('Wiki W27 保留文档不能被编辑、取代、借用来源或提升为铁律',async t=>{
	const h=await lab(t,{wikiDocument:()=>({text:'只有雨天才用白篷。',identity:'fixed'})});
	await h.add('篷布','篷布放在架上。');
	const batch={topic:(await h.find('篷布')).id,retain:true,sources:[{path:'a.md',chunk:0,line:1}]};
	const {confirm}=await h.svc.wikiDocuments(h.ctx,batch);
	const id=(await h.svc.wikiDocuments(h.ctx,{...batch,confirm})).saved[0]!;
	const record=(await h.svc.getRecord(h.ctx,id))!;
	assert.equal(record.evidenceKind,'unverified');
	const copy={summary:'每天都用白篷。',expectedVersion:1,confirmations:{pin:true,scopeExpansion:true}};
	await assert.rejects(h.svc.setPin(h.ctx,{id,pinned:true,confirmations:{pin:true}}));
	await assert.rejects(h.svc.correctRecord(h.ctx,{id,...copy}));
	await assert.rejects(h.svc.supersedeRecord(h.ctx,{id,...copy}));
	await assert.rejects(h.svc.createRecord(h.ctx,{scopeType:'workspace',sourceIds:record.sourceIds,...copy}));
	assert.equal((await h.svc.getRecord(h.ctx,id))!.summary,'只有雨天才用白篷。');
	await h.svc.forgetRecord(h.ctx,{id,expectedVersion:1});
	assert.equal((await h.byId(batch.topic)).members.length,1);
});

for(const cause of ['block','expire','disable','forget','correct'] as const)
void test('Wiki W10 三页联动检查旧回执、动态内容、标题、关系和再编写 '+cause,async t=>{
	const h=await lab(t);
	const titles=['北岸','船坞','售票'];
	for(const name of titles)for(let n=0;n<3;n++)await h.add(name,name+'独立约定 '+n+'。');
	const pages=await Promise.all(titles.map(h.find));
	const shared=await h.add('北岸','北岸专用紫桨仅限晴天。',cause==='expire'?{validity:{from:1,until:start+700000}}:{});
	for(const p of pages.slice(1))await h.edit(pages[0]!.id,{kind:'share',record:shared.id,target:p.id});
	await h.run();
	const active=await h.task('original',true,'北岸专用紫桨');
	const recall=await active.prepare();
	assert.ok(recall.recallCards.some(c=>c.text.includes('紫桨')));
	const old=[];
	for(const p of pages){
		const v=await h.byId(p.id);
		assert.equal(v.members.length,4);
		assert.deepEqual(v.members.filter(m=>m.id===shared.id).map(m=>m.independentSourceCount),[1]);
		const ticket=await active.issue({mode:'detail',id:p.id});
		assert.match((await ticket.project()).content,/紫桨/u);
		old.push(ticket);
	}
	if(cause==='expire')h.advance(100000);
	if(cause==='correct')await h.svc.correctRecord(h.ctx,{id:shared.id,expectedVersion:1,summary:'北岸改用青桨。'});
	if(cause==='block')await h.svc.blockSource(h.ctx,{sourceId:shared.sourceIds[0]});
	if(cause==='disable')await h.svc.disableRecord(h.ctx,{id:shared.id,expectedVersion:1});
	if(cause==='forget')await h.svc.forgetRecord(h.ctx,{id:shared.id,expectedVersion:1});
	for(const ticket of old)assert.doesNotMatch((await ticket.project()).content,/紫桨/u);
	const restored=await h.svc.quickRestore(active.actor,{instruction:active.instruction,grant:active.grant,selection:recall.selection});
	assert.doesNotMatch(restored.cardsPayload,/紫桨/u);
	const reader=await h.task('next');
	const audit=async(count:number)=>{
		const counts=[];
		for(const p of pages){
			const page=await h.byId(p.id);
			const ticket=await reader.issue({mode:'detail',id:p.id});
			const sent=await ticket.project();
			assert.equal(page.title,p.title);
			assert.doesNotMatch(JSON.stringify([page,sent.content]),/紫桨/u);
			assert.equal(page.members.length,count);assert.equal(ticket.response.items.length,count);
			assert.equal(sent.stale,false);
			if(cause!=='correct')assert.equal(page.links.length,0);
			counts.push([page.members.length,ticket.response.items.length]);
		}
		return counts;
	};
	const after=await audit(cause==='correct'?4:3);
	for(const p of pages)await h.add(p.title,p.title+'新成员。');
	const cut=h.packets.length;
	await h.run();
	const rebuilt=await audit(cause==='correct'?5:4);
	const requests=h.packets.slice(cut);
	assert.doesNotMatch(JSON.stringify(requests),/紫桨/u);
	assert.equal(new Set(requests.map(r=>r.topic)).size,3);
	for(const page of await h.pages())assert.ok(page.page);
	t.diagnostic(JSON.stringify({cause,after,rebuilt,old:old.length,requests:requests.length}));
});

for(const target of [799,800,801,0])void test('Wiki W20 完整转义后的动态召回边界 '+target,async t=>{
	const h=await lab(t);
	const cards=[];
	for(let i=1;i<=(target?3:5);i++){
		let summary='水色规则'+i+' 北岸通行';
		if(target)summary+='蓝'.repeat(100);
		if(target&&i===3){
			const probe=recordBudgetCard(await h.add('演练',summary));
			const payload=recallPayload([...cards,probe]);
			const need=2*(target-estimateTokens(payload))+(Buffer.byteLength(payload)%2);
			assert.ok(need>=0&&need<=300,String(need));
			summary+='青'.repeat(Math.floor(need/3))+'a'.repeat(need%3);
			await h.svc.disableRecord(h.ctx,{id:probe.recordId,expectedVersion:1});
		}
		cards.push(recordBudgetCard(await h.add('北岸通行',summary)));
	}
	const user=await h.task('recall',true,'水色规则 北岸通行');
	const quick=await user.prepare();
	const selected=quick.selection!.recall;
	const tokens=estimateTokens(recallPayload(quick.recallCards));
	const raw=estimateTokens(recallPayload(cards));
	t.diagnostic(JSON.stringify({target,raw,tokens,count:selected.items.length,overflow:selected.overflow.map(i=>i.reason)}));
	assert.equal(selected.budgetTokens,800);
	assert.equal(selected.tokens,tokens);
	if(target)assert.equal(raw,target);
	assert.equal(selected.items.length,target>800?2:3);
	if(!target||target>800)assert.ok(selected.overflow.some(i=>i.reason===(target?'召回超额':'召回已满')));
	assert.ok(tokens<=800);
	const restored=await h.svc.quickRestore(user.actor,{grant:user.grant,instruction:user.instruction,selection:quick.selection});
	assert.deepEqual(restored.recallCards,quick.recallCards);
});

void test('Wiki W21 拒绝错误的子代理上级、跨区管理和查询后签发前撤权',async t=>{
	const h=await lab(t);
	const mark='岭上移至石塔';
	const item=await h.add('岭上',mark);
	const detail={mode:'detail' as const,id:(await h.find('岭上')).id};
	const other={...h.ctx,workspace:workspaceObject(await tempDirectory(t))};
	await h.svc.createRecord(other,{summary:'隔壁的材料。',topic:'隔壁',subject:'隔壁',scopeType:'workspace'});
	const managed={...other,managementViewWorkspaceKey:item.scope.key};
	assert.ok((await h.svc.management(managed)).readOnly);
	assert.equal((await h.svc.libraryView(managed)).topics[0]?.title,'岭上');
	await assert.rejects(h.svc.wikiDocuments(managed,{topic:detail.id,retain:false,sources:[{path:'a.md',chunk:0,line:1}]}));
	await assert.rejects(h.svc.backgroundEnqueueConsolidation(managed,{scopeType:'workspace',topicId:detail.id}));
	assert.equal(h.rows('SELECT * FROM topic_usage').length,0);
	const parent=await h.task('master');
	const info=parent.grant;
	for(const variant of ['wrong-key','wrong-chat','wrong-parent','wrong-job','allowed']){
		const entry='subagent' as const,conversationId='child',taskId='side-'+variant,instruction='岭上';
		const actor={...h.ctx,entry,taskId,conversationId,targetVersion:'v1',recipient:CHAT,scopeConversationId:'chat',
			...variant==='wrong-key'?{workspace:other.workspace}:{}};
		const request={conversationId,instruction,refs:[],subagentCallerTaskId:variant==='wrong-job'?'other':'master',
			subagentMemory:{parentGrantId:variant==='wrong-parent'?'fake':info.id,conversationId:variant==='wrong-chat'?'other':'chat'}};
		const grant=await h.svc.captureGrant(actor,{entry,taskId,parentGrant:info,targetVersion:'v1',recipient:CHAT,capturedBy:'submit',request});
		const r=await h.svc.search(actor,detail,{grant,instruction});
		if(variant!=='allowed'){assert.doesNotMatch(JSON.stringify(r),/岭上|石塔/u);continue;}
		assert.match(JSON.stringify(r),/石塔/u);
		const tool='SearchMemory',token=h.svc.allocateReceiptToken(tool),callId='gap';
		await h.svc.revokeGrant(h.ctx,{grantId:info.id,purposes:['read']});
		const saved=await h.svc.issueSearchReceipt(actor,token,r,{mode:'detail',callId},{grant,instruction});
		const sent=await h.svc.projectToolReceipt(actor,{tool,token,callId,saved,grant,instruction});
		assert.doesNotMatch(sent.content,/石塔|岭上/u);
		assert.doesNotMatch(JSON.stringify(await h.svc.search(actor,detail,{grant,instruction})),/石塔|岭上/u);
	}
});

void test('Wiki W26 原话查询、分叉和历史补缺，已确认的答案可反查，遗忘后不重复提炼',async t=>{
	const vault=await tempVault(t);
	const topic='灯展',question='日期是否已经确认？',quote='以后灯展日期为周五。';
	const store=conversationStore(vault);
	await store.append('archive',[startEntry('archive','chosen',quote,{workspace:{mode:'vault',path:vault}}),
		messagesEntry('chosen',ordinaryMessages(quote)),{type:'finish',taskId:'chosen',status:'done',turn:1,finishedAt:start}]);
	await seedConversation(vault,{id:'offlimits',taskId:'denied',instruction:'以后灯展日期为周三。'});
	const fork=await store.fork('archive','chosen');
	const logs:string[]=[];
	const h=await lab(t,{conversations:store,historyPolicy:()=>'consent',authorizeSource:ref=>({allowed:ref.conversationId!=='offlimits'}),
		background:{resolveReceiver:()=>R,send:async req=>{
			await req.onDispatch!(ADDRESS,0);
			if(req.system===EXTRACT_SYSTEM_PROMPT){
				logs.push(JSON.stringify(req.messages));
				return json({candidates:[{...BELIEF,topic,subject:topic,when:'',quote,summary:quote.slice(2)}]});
			}
			if(req.system!==WIKI_SYSTEM_PROMPT)return result(req,'add');
			const {items}=payloadOf(req) as Packet;
			return json({summary:items.map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps:[question]});
		}}},[],vault);
	h.advance(Date.now()-start+1000);
	const {svc,ctx}=h;
	await svc.updateLibrarySettings(ctx,{historyEnabled:true});
	await h.add('展务','日期待核实。');await h.add('展务','会场开放。');
	await h.edit((await h.find('展务')).id,{kind:'rename',title:topic});
	await h.run();
	const user=await h.task('reader',true,'灯展');
	const raw=await user.issue({mode:'history',query:'灯展日期'});
	const content=(await raw.project()).content;
	assert.match(content,/周五/u);assert.doesNotMatch(content,/周三/u);
	assert.match(content,/不能用临时编号查 source/u);
	const jobCount=()=>h.rows("SELECT * FROM background_jobs WHERE kind='extract'").length;
	assert.equal(jobCount(),0);
	const {id,version,gaps}=await h.find(topic);
	const view=()=>h.byId(id);
	assert.deepEqual(gaps,[question]);
	const input={wiki:{topic:id,version,question},recipient:R,conversationIds:['archive',fork.id,'offlimits']};
	const all=await svc.previewHistoryExtraction(ctx,input);
	assert.equal(all.suggestions?.length,1);
	assert.equal(all.available.length,1);assert.equal(all.skipped.length,2);
	const {conversationId,taskId,day}=all.suggestions[0]!;
	assert.equal(day,'2026-06-11');
	const narrowed={...input,conversationIds:[conversationId],taskIds:[taskId],dateStart:day,dateEnd:day};
	const approve=(token:string)=>svc.authorizeHistoryExtraction(ctx,{token,confirm:true,recipient:R});
	await svc.cancelHistoryPreview(ctx,all.token);
	await assert.rejects(approve(all.token));
	const first=await svc.previewHistoryExtraction(ctx,narrowed);
	const again=await svc.previewHistoryExtraction(ctx,{conversationIds:[fork.id],recipient:R});
	assert.equal(logs.length,0);
	const grant=await approve(first.token);
	assert.equal(await svc.backgroundEnqueueHistory(ctx,grant),1);
	await assert.rejects(approve(first.token));
	const duplicate=await approve(again.token);
	const added=await svc.backgroundEnqueueHistory(ctx,duplicate);
	await svc.backgroundDrain();
	await h.run();
	const inspect=()=>h.rows("SELECT topic,question,state,solution FROM wiki_gaps");
	t.diagnostic(JSON.stringify({gap:inspect(),pages:(await h.pages()).map(p=>[p.id,p.title,p.members.length,p.history.length]),
		jobs:h.rows('SELECT kind,status,error FROM background_jobs')}));
	await h.run();
	const page=await h.byId(id),link=page.history[0]!;
	const results=await svc.listRecords(ctx,{});
	t.diagnostic(JSON.stringify({day,accepted:all.available.length,skipped:all.skipped.map(i=>i.reason),jobs:jobCount(),added,sends:logs.length,
		status:link?.status,linked:link?.linked,solution:link?.solution,gaps:page.gaps,records:results.map(r=>[r.summary,r.status,r.independentSourceCount])}));
	assert.equal(added,0);assert.equal(logs.length,1);assert.equal(jobCount(),1);
	assert.doesNotMatch(JSON.stringify(logs),/周三/u);
	assert.equal((await svc.getGrant(link.batch))?.batch?.items?.[0]?.taskId,taskId);
	assert.equal(link.batch,grant.id);assert.equal(link.question,question);
	assert.equal(link.linked.length,1);assert.equal(link.solution,link.linked[0]);
	assert.deepEqual(page.gaps,[]);
	const answer=(await svc.getRecord(ctx,link.solution!))!;
	assert.equal(answer.summary,'灯展日期为周五。');
	assert.equal(answer.independentSourceCount,1);
	await svc.forgetRecord(ctx,{id:answer.id,expectedVersion:answer.version});
	assert.equal((await view()).history[0]?.solution,undefined);
	assert.deepEqual((await view()).gaps,[question]);
	const blocked=await svc.previewHistoryExtraction(ctx,{conversationIds:input.conversationIds,recipient:R});
	assert.equal(blocked.available.length,0);
	await h.run();
	assert.equal(logs.length,1);
});

for(const purpose of wikiStrategies)void test('Wiki W29 七种用途逐一打断、重建、翻页及同位置原文 '+purpose,async t=>{
	const facts=['未决定执行日期。','提案选用白色。','预计周五交付。','尝试更换纸盒后尚未复验。'];
	const states=['未决','备选方案','预计','未决'];
	const title='会务准备';
	const sent:(Packet&{structure:string;documents:{location:string}[]})[]=[];
	let interrupt=false;
	const h=await lab(t,{wikiDocument:s=>({identity:'file-'+s.path,text:s.path==='red.md'?'雨天仅用红帆。':'晴天只挂绿帆。'}),
		background:{resolveReceiver:()=>R,send:async req=>{
			await req.beforeSend?.(ADDRESS);
			if(req.system===WIKI_SYSTEM_PROMPT&&interrupt){interrupt=false;throw new Error('stopped before dispatch');}
			await req.onDispatch!(ADDRESS,0);
			if(req.system!==WIKI_SYSTEM_PROMPT)return result(req);
			const p=payloadOf(req) as typeof sent[number];
			sent.push(p);
			const summary=facts.map(text=>({text,ids:[p.items.find(i=>i.text===text)!.id]}));
			return json({summary,timeline:[],links:[],gaps:[]});
		}}});
	for(const s of facts)await h.add(title,s);
	const id=(await h.find(title)).id;
	const batch={topic:id,sources:['red.md','green.md'].map(path=>({path,chunk:0,line:1})),retain:true};
	await h.svc.wikiDocuments(h.ctx,{...batch,confirm:(await h.svc.wikiDocuments(h.ctx,batch)).confirm});
	const base=purpose==='general'?'decision':'general';
	await h.edit(id,{kind:'purpose',purpose:base});
	await h.run();
	const existing=await h.byId(id);
	assert.equal(existing.written,base);
	assert.equal(existing.members.length,6);
	const reader=await h.task('read-'+purpose,true,'核对会务准备');
	const old=await reader.issue({mode:'detail',id,limit:1});
	const cursor=old.response.detail!.match(/W_[a-f0-9]{24}/u)![0];
	await h.edit(id,{kind:'purpose',purpose});
	assert.equal(sent.length,1);
	const interim=await reader.query({mode:'detail',id});
	assert.match(interim.detail!,/待按新用途重建/u);
	assert.notEqual((await reader.query({mode:'detail',id:cursor})).status,'ok');
	assert.ok((await old.project()).stale);
	const readOnly=await h.byId(id);
	assert.equal(readOnly.written,base);
	assert.equal(readOnly.serial,existing.serial);
	assert.equal(sent.length,1);
	interrupt=true;
	await h.svc.backgroundEnqueueConsolidation(h.ctx,{topic:title,scopeType:'workspace',topicId:id});
	await h.run();
	const jobs=h.rows("SELECT id,status,error,dispatched FROM background_jobs WHERE kind='wiki' ORDER BY rowid");
	const interrupted=jobs.at(-1)!;
	t.diagnostic(JSON.stringify({purpose,jobs}));
	assert.equal(interrupted.dispatched,0);
	assert.equal((await h.byId(id)).written,base);
	assert.ok(await h.svc.backgroundRetry(String(interrupted.id),h.ctx));
	await h.run();
	const p=sent.at(-1)!;
	assert.equal(sent.length,2);assert.equal(p.purpose,purpose);assert.equal(p.structure,writingGuides[purpose]);
	if(purpose==='architecture')assert.match(p.structure,/没有.+依赖.+原句/u);
	const strategy=h.rows("SELECT json_extract(payload_json,'$.writing') AS policy FROM background_jobs WHERE id=?",String(interrupted.id));
	assert.equal(strategy[0]?.policy,purpose==='architecture'?'writing-4':'writing-3');
	assert.equal(new Set(p.documents.map(x=>x.location)).size,2);
	const written=await h.byId(id);
	assert.equal(written.purpose,purpose);
	assert.equal(written.written,purpose);
	assert.notEqual(written.serial,existing.serial);
	const found=new Set<string>();
	const totals=[0,0,0,0];
	let detail='',next:string|undefined=id,turn=0;
	while(next){
		assert.ok(++turn<=10);
		const ticket=await reader.issue({mode:'detail',id:next,limit:1});
		const actual=await ticket.project();
		assert.equal(actual.stale,false);
		const data=JSON.parse(actual.content) as typeof ticket.response;
		assert.equal(data.status,'ok');
		assert.equal(data.items.length,1);
		const proof=actual.descriptor;
		assert.ok(proof?.tool==='SearchMemory'&&proof.wiki?.counts);
		proof.wiki.counts.forEach((n,i)=>{totals[i]=totals[i]!+n;});
		found.add(data.items[0]!.id);
		detail+=data.detail;
		next=data.detail?.match(/W_[a-f0-9]{24}/u)?.[0];
		if(next)assert.deepEqual(JSON.parse(data.detail!.split('下一段参数 ').at(-1)!),{mode:'detail',id:next,limit:1});
	}
	assert.equal(turn,6);assert.equal(found.size,6);
	assert.match(detail,/已有依据请直接作答/u);
	assert.deepEqual(totals,[0,4,4,2]);
	for(const [i,text] of facts.entries()){
		assert.equal(heading(text,purpose),states[i]);
		assert.ok(detail.includes(states[i]+' · 主题概要\n'+text));
	}
	for(const d of p.documents)assert.ok(detail.includes(d.location));
	const raw=[];
	for(const r of written.members.filter(r=>r.documentBound)){
		const ticket=await reader.issue({mode:'source',id:r.id,ref:r.sourceIds[0]});
		const actual=await ticket.project();
		assert.ok(!actual.stale&&actual.content.includes(r.summary));
		raw.push(r.summary);
	}
	assert.equal(raw.length,2);
	const miss=await reader.query({mode:'fast',query:'鹅卵石熔点'});
	assert.equal(miss.items.length,0);
	assert.equal(sent.length,2);
	t.diagnostic(JSON.stringify({purpose,written:written.written,states,parts:turn,documents:raw,miss:miss.status}));
});

for (const [name,allowed,instruction,wants] of [
	['literal',true,'逐字引用溪湖水闸的校对说明。',true],
	['denied',false,'找出溪湖水闸的记录原句。',true],
	['english',true,'Quote the exact wording of 溪湖水闸.',true],
	['default',true,'溪湖水闸需要谁校对？',false],
] as const) void test('Wiki W30 摘要提示不受卡片及查询参数诱导，不代替授权 '+name,async t=>{
	const h=await lab(t);
	await h.add('溪湖水闸','溪湖水闸原文由苏怡逐字校对。');
	const reader=await h.task('quote-'+name,allowed,instruction);
	const fast=await reader.issue({mode:'fast',query:'溪湖水闸 原文 逐字'});
	assert.equal(fast.response.status,'ok');
	const entry=fast.response.items[0]!;
	assert.equal(fast.response.excerpt,null);
	assert.equal(fast.response.detail?.startsWith('本次只得到记忆摘要')??false,wants);
	assert.equal((JSON.parse((await fast.project()).content) as typeof fast.response).detail,fast.response.detail);
	const source=await reader.issue({mode:'source',id:entry.id,ref:entry.refs[0]!});
	assert.equal(source.response.status,allowed?'ok':'unavailable');
	assert.equal(source.response.excerpt?.text,allowed?entry.text:undefined);
	h.svc.releaseDeepTask(reader.actor);
	const restored=await fast.project();
	assert.equal(restored.stale,false);
	assert.equal((JSON.parse(restored.content) as typeof fast.response).detail,fast.response.detail);
	assert.ok(fast.saved.binding);
	const prior={...fast.saved,binding:{...fast.saved.binding,templateVersion:'2.7.0'}};
	const old=await h.svc.projectToolReceipt(reader.actor,{tool:'SearchMemory',token:fast.saved.token,saved:prior,
		callId:fast.saved.callId!,grant:reader.grant,instruction});
	assert.equal(old.stale,false);
	assert.equal((JSON.parse(old.content) as typeof fast.response).detail,fast.response.detail);
});

void test('Wiki W21 W30 缺失的原件和未获准的原件在签发及重放中相同，不能拿摘要冒充引文', async t=>{
	const h=await lab(t);
	await h.add('紫苏糖罐','紫苏糖罐在一楼东柜。');
	const reader=await h.task('denied-source',false,'请逐字引用紫苏糖罐的原句');
	const card=(await reader.query({mode:'fast',query:'紫苏糖罐'})).items[0]!;
	const denied=await reader.issue({mode:'source',id:card.id,ref:card.refs[0]!});
	const missing=await reader.issue({mode:'source',id:'M-bbbbbbbbbbbbbbbb',ref:'no-source'});
	assert.equal(denied.response.status,'unavailable');
	assert.deepEqual(missing.response,denied.response);
	assert.match(denied.response.gaps[0]??'',/只答未知/u);
	for(const release of [false,true]){
		if(release)h.svc.releaseDeepTask(reader.actor);
		const a=await denied.project(),b=await missing.project();
		assert.equal(a.content,b.content);
		assert.deepEqual(JSON.parse(a.content),denied.response);
		assert.ok(!a.content.includes(card.id)&&!a.content.includes(card.text));
	}
});

for(const phase of ['active','expired','future','during','starts'] as const)void test('Wiki W10 W21 邻页成员有效期与编写派发 '+phase,async t=>{
	const sent:Packet[]=[];
	const h=await lab(t,{background:{resolveReceiver:()=>R,send:async req=>{
		await req.beforeSend?.(ADDRESS);
		if(req.system!==WIKI_SYSTEM_PROMPT){await req.onDispatch!(ADDRESS,0);return result(req);}
		const p=payloadOf(req) as Packet & {candidates:{title:string}[]};
		if(p.topic==='杏果屋顶'){
			assert.ok(p.candidates.some(c=>c.title==='东桃墙面'));
			if(phase==='during'||phase==='starts')h.advance(2000);
		}
		await req.onDispatch!(ADDRESS,0);
		sent.push(p);
		return json({summary:p.items.map(m=>({ids:[m.id],text:m.text})),timeline:[],links:[],gaps:[]});
	}}});
	const link=await h.add('东桃墙面','东桃墙面依赖杏果屋顶。');
	await h.add('东桃墙面','东桃墙面用杏色灰浆。');
	await h.add('杏果屋顶','杏果屋顶雨后检修。');
	await h.add('杏果屋顶','杏果屋顶定期清点。');
	const id=(await h.find('东桃墙面')).id,target=(await h.find('杏果屋顶')).id;
	await h.edit(id,{kind:'link',relation:'depends',target,proof:link.id});
	const validity=phase==='starts'?{from:start+601000}:phase==='future'?{from:start+1700000}:phase==='expired'?{until:start-1}:phase==='during'?{until:start+601000}:{};
	const extra=await h.add('东桃墙面','东桃墙面第三批只涂西侧。',{validity});
	await h.run();
	const neighbour=sent.filter(p=>p.topic==='杏果屋顶');
	const jobs=h.rows("SELECT status,error,dispatched FROM background_jobs WHERE kind='wiki' AND json_extract(payload_json,'$.topic')='杏果屋顶'");
	t.diagnostic(JSON.stringify({phase,neighbours:neighbour.length,jobs}));
	assert.equal(jobs.length,1);
	assert.ok(jobs[0]);
	const blocked=phase==='during'||phase==='starts';
	assert.equal(neighbour.length,blocked?0:1);
	assert.equal(jobs[0].dispatched,blocked?0:1);
	assert.equal(jobs[0].status==='success',!blocked);
	assert.equal((await h.find('杏果屋顶')).summary.includes('杏果屋顶雨后检修。'),!blocked);
	if(blocked) {
		assert.equal(jobs[0].error,'version-changed');
		await h.run();
		assert.equal(sent.filter(p=>p.topic==='杏果屋顶').length,1);
		assert.ok((await h.find('杏果屋顶')).summary.includes('杏果屋顶雨后检修。'));
	} else {
		assert.equal(sent.filter(p=>p.topic==='东桃墙面').length,1);
		assert.equal(sent.some(p=>p.items.some(i=>i.id===extra.id)),phase==='active');
		assert.doesNotMatch(JSON.stringify(neighbour),new RegExp(extra.id+'|第三批只涂西侧'));
		await h.run();
		assert.equal(sent.length,2);
	}
});

void test('Wiki W14 W31 人工改名后与另一页同名，一侧编写空缺仍按各自编号取齐并签发',async t=>{
	const packets:Packet[]=[];
	const h=await lab(t,{background:{resolveReceiver:()=>R,send:async req=>{
		await req.beforeSend?.(ADDRESS);
		await req.onDispatch!(ADDRESS,0);
		if(req.system!==WIKI_SYSTEM_PROMPT)return result(req);
		const p=payloadOf(req) as Packet;
		packets.push(p);
		const summary=p.items.some(c=>c.text.startsWith('站点08'))?[]:p.items.slice(0,4).map(c=>({text:c.text,ids:[c.id]}));
		return json({summary,timeline:[],links:[],gaps:[]});
	}}});
	const names=['站点08','站点09'];
	const topics=[];
	for(const name of names){
		const text=name+'行程代号为桂'+name.slice(-2)+'。';
		const code=await h.add(name,text);
		for(let i=0;i<4;i++)await h.add(name,name+'按条款 '+i+' 核对行程。');
		const {id,members}=await h.find(name);
		topics.push({id,name,text,code:code.id,members:members.map(m=>m.id).sort()});
	}
	await h.edit(topics[0]!.id,{kind:'rename',title:'站点09'});
	await h.run();
	const reader=await h.task('same-title');
	assert.equal(packets.length,2);
	for(const topic of topics){
		const page=await h.byId(topic.id);
		assert.equal(page.title,'站点09');
		assert.equal(!!page.page,topic.name==='站点09');
		const packet=packets.find(p=>p.items.some(c=>c.id===topic.code))!;
		assert.equal(packet.topic,'站点09');
		assert.deepEqual(packet.items.map(c=>c.id).sort(),topic.members);
		const receipt=await reader.issue({mode:'detail',id:topic.id});
		assert.deepEqual(receipt.response.items.map(c=>c.id).sort(),topic.members);
		const sent=await receipt.project();
		assert.ok(!sent.stale&&sent.content.includes(topic.text));
		assert.ok(!sent.content.includes(topics.find(t=>t.id!==topic.id)!.text));
		const quick=await reader.issue({mode:'fast',query:topic.text});
		assert.ok(quick.response.items.some(i=>i.id===topic.code&&i.text===topic.text));
		assert.ok((await quick.project()).content.includes(topic.text));
		t.diagnostic(JSON.stringify({name:topic.name,shown:page.title,summary:page.summary.length,delivered:receipt.response.items.length}));
	}
	await h.run();
	assert.equal(packets.length,2);
});
