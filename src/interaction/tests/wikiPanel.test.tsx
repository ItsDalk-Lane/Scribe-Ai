import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { makeService, ownerContext, tempVault, workspaceObject } from '../../orchestration/memoryV2/tests/fixtures';
import { ADDRESS, R, BELIEF, harness, payloadOf, seedOldTask } from '../../orchestration/memoryV2/tests/s5Fix2Harness';
import { EXTRACT_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT, type BackgroundCard } from '../../orchestration/memoryV2/backgroundContract';
import { json, result } from '../../orchestration/memoryV2/tests/s5Fix3CoreHelpers';
configure({getElementError:message=>new Error(message??'element not found')});

void test('Wiki W15 W19 记忆中心两个入口共享稳定编号，改名必须预览确认',async t=>{
	mockModalHost(t);
	const {MemoryV2Content}=await import('../memoryV2/MemoryV2Center');
	const {PortalProvider}=await import('../../ui/host/PortalProvider');
	const vault=await tempVault(t),service=makeService(t,vault);
	const context=ownerContext({workspace:workspaceObject(vault)});
	await service.updateLibrarySettings(context,{masterEnabled:true});
	await service.createRecord(context,{scopeType:'workspace',summary:'甲船周五出发。',topic:'甲船',subject:'航线'});
	const original=(await service.libraryView(context)).topics[0]!;
	const portal=document.body.createDiv();t.after(()=>portal.remove());
	const {container}=renderInDom(t,<PortalProvider root={portal}>
		<MemoryV2Content service={service} context={context} options={{tab:'directory'}}/>
	</PortalProvider>);
	const screen=within(container);
	const find=async(text:string)=>waitFor(()=>screen.getByText(text),{timeout:6000});
	const click=async(text:string)=>{const target=await find(text);dispatchInDom(()=>fireEvent.click(target));};
	await click('Edit structure');
	const input=screen.getByLabelText('New title');
	dispatchInDom(()=>fireEvent.change(input,{target:{value:'北方航线'}}));
	await click('Rename');
	await find('Confirm change');
	assert.equal((await service.libraryView(context)).topics[0]!.title,'甲船');
	await click('Confirm change');
	await waitFor(()=>assert.ok(container.textContent?.includes('北方航线') && !screen.queryByText('Confirm change')));
	assert.equal((await service.libraryView(context)).topics[0]!.id,original.id);
	await click('Organize & history');
	await click('Topics');
	await find('Edit structure');
	assert.ok(container.textContent?.includes(original.id));
	assert.ok(container.textContent?.includes('北方航线'));
});

void test('Wiki W27 W29 两入口本地比对，取消及关闭时清除本批内容',async t=>{
	mockModalHost(t);
	const {MemoryV2Content}=await import('../memoryV2/MemoryV2Center');
	const {PortalProvider}=await import('../../ui/host/PortalProvider');
	const vault=await tempVault(t);
	let calls=0;
	const service=makeService(t,vault,{background:{resolveReceiver:()=>R,send:async req=>{
		await req.beforeSend!(ADDRESS);
		await req.authorizeWire!(ADDRESS,4096);
		await req.onDispatch!(ADDRESS,0);
		calls++;
		return json({summary:[{ids:['M2'],text:'临时实验材料 乙'}],timeline:[],links:[],gaps:[]});
	}},wikiDocument:s=>({identity:'doc-'+s.path,text:'临时实验材料 '+(s.path==='Y.md'?'乙':'甲')})});
	const context=ownerContext({workspace:workspaceObject(vault)});
	await service.updateLibrarySettings(context,{masterEnabled:true});
	await service.createRecord(context,{scopeType:'workspace',summary:'未决定执行日期。',topic:'航线',subject:'航线'});
	const {id,version}= (await service.libraryView(context)).topics[0]!;
	const input={id,version,edit:{kind:'purpose' as const,purpose:'decision'}};
	const p=await service.editWiki(context,input);
	await service.editWiki(context,{...input,confirm:p.confirm});
	const portal=document.body.createDiv();t.after(()=>portal.remove());
	const {container}=renderInDom(t,<PortalProvider root={portal}>
		<MemoryV2Content service={service} context={context} options={{tab:'directory'}}/>
	</PortalProvider>);
	const screen=within(container);
	const find=async(text:string)=>waitFor(()=>screen.getByText(text),{timeout:5000});
	const click=async(text:string)=>{const target=await find(text);dispatchInDom(()=>fireEvent.click(target));};
	const select=(value:string)=>dispatchInDom(()=>fireEvent.change(screen.getByLabelText('Vault path'),{target:{value}}));
	for(const cancel of [true,false]){
		if(!cancel){await click('Organize & history');await click('Topics');}
		await click('Check an indexed document');
		assert.match(container.textContent,/Reading layout · Decisions/u);
		select('X.md');await click('Add another line');select('Y.md');
		await click('Compare these lines locally');
		await find('Each line differs');
		assert.ok(container.textContent?.includes('临时实验材料 乙'));
		await click('Preview one-time model review');
		await find('Confirm and send once');
		assert.equal(calls,0);
		assert.match(container.textContent,/24576/u);
		if(cancel) await click('Cancel batch');
		else {
			await click('Confirm and send once');
			await find('Verbatim lines selected by the model · 2');
			assert.equal(calls,1);
			assert.ok(!screen.queryByText('Confirm and send once'));
			await click('Check an indexed document');
		}
		await waitFor(()=>assert.doesNotMatch(container.textContent,/临时实验材料/u));
		assert.equal(screen.getByLabelText<HTMLInputElement>('Vault path').value,'');
		assert.equal((await service.libraryView(context)).topics[0]!.members.length,1);
	}
});

for(const event of ['block','disable','correct','forget','expire','expire-history','expire-history-refresh','expire-paused','expire-missed','expire-history-missed','block-missed','forget-history-missed'] as const)
void test('Wiki W10 两处管理页在共享依据变化后逐页核对独立材料 '+event,async t=>{
	mockModalHost(t);
	const {MemoryV2Content}=await import('../memoryV2/MemoryV2Center');
	const {PortalProvider}=await import('../../ui/host/PortalProvider');
	const vault=await tempVault(t),service=makeService(t,vault);
	const context=ownerContext({workspace:workspaceObject(vault)});
	await service.updateLibrarySettings(context,{masterEnabled:true});
	const titles=['南港','北港','西港'];
	const add=(topic:string,summary:string)=>service.createRecord(context,{scopeType:'workspace',summary,topic,subject:topic});
	for(const title of titles)for(let i=1;i<=3;i++)await add(title,title+'独有底稿'+i+'。');
	const expires=event.startsWith('expire');
	if(event==='expire-paused')service.backgroundPause();
	if(event.endsWith('-missed'))service.subscribe=()=>()=>undefined;
	const {record}=await service.createRecord(context,{scopeType:'workspace',summary:'共用旧渡轮。',topic:'南港',subject:'南港',
		...expires?{validity:{from:1,until:Date.now()+2600}}:{}});
	const topics=async()=>(await service.libraryView(context)).topics;
	for(const target of (await topics()).filter(p=>p.title!=='南港')){
		const {id,version}=(await topics()).find(p=>p.title==='南港')!;
		const input={id,version,edit:{kind:'share' as const,target:target.id,record:record.id}};
		const {confirm}=await service.editWiki(context,input);
		await service.editWiki(context,{...input,confirm});
	}
	const portal=document.body.createDiv();t.after(()=>portal.remove());
	const {container}=renderInDom(t,<PortalProvider root={portal}>
		<MemoryV2Content service={service} context={context} options={{tab:'directory'}}/>
	</PortalProvider>);
	const screen=within(container);
	const find=async(text:string)=>waitFor(()=>screen.getByText(text),{timeout:6000});
	const click=async(text:string)=>{const target=await find(text);dispatchInDom(()=>fireEvent.click(target));};
	await find('Underlying memories · 4');
	const advance=async()=>{await click('Organize & history');await click('Topics');};
	if(event.includes('-history')){await advance();await find('Underlying memories · 4');}
	if(event.startsWith('block'))await service.blockSource(context,{sourceId:record.sourceIds[0]});
	if(event==='disable')await service.disableRecord(context,{id:record.id,expectedVersion:1});
	if(event.startsWith('forget'))await service.forgetRecord(context,{id:record.id,expectedVersion:1});
	if(event==='correct')await service.correctRecord(context,{id:record.id,expectedVersion:1,summary:'共用新客轮。'});
	const count=event==='correct'?4:3;
	const label='Underlying memories · '+count;
	// 过期或漏通知后先核对停留中的页面，不点击刷新，也不触发其他记忆操作。
	if(expires||event.endsWith('-missed')){
		await find(label);
		assert.doesNotMatch(container.textContent,/共用旧渡轮/u);
		// 到期边界与后台任务通知可能各触发一次重读。先确认旧文已消失，再等当前控件稳定后操作。
		await waitFor(async()=>{
			const ready=screen.getByText(label);
			await new Promise<void>(resolve=>window.setTimeout(resolve,140));
			assert.ok(ready.isConnected);
		},{timeout:3000});
	}
	await waitFor(()=>assert.doesNotMatch(container.textContent,/共用旧渡轮/u),{timeout:4500});
	for(const mode of event.includes('-history')?['history']:['directory','topics']){
		if(mode==='topics')await advance();
		await find(label);
		for(const name of titles){
			// 延迟的刷新可能重建选择器。只给当前仍挂载的控件发事件，不复用前一页的元素。
			let opened:HTMLElement|undefined;
			const currentOption=()=>{
				const trigger=screen.queryByRole('combobox',{name:'Topic pages'});
				assert.ok(trigger?.isConnected&&!trigger.hasAttribute('disabled'));
				if(opened!==trigger){
					opened=trigger;
					dispatchInDom(()=>fireEvent.keyDown(trigger,{key:'ArrowDown'}));
				}
				const list=within(document.body).queryByRole('listbox',{name:'Topic pages'});
				assert.ok(list?.isConnected&&trigger.getAttribute('aria-controls')===list.id&&trigger.getAttribute('aria-expanded')==='true');
				const current=within(list).queryByRole('option',{name:new RegExp('^'+name,'u')});
				assert.ok(current?.isConnected&&trigger.isConnected);
				return current;
			};
			if(event==='expire-history-refresh'&&name==='北港'){
				const option=await waitFor(currentOption,{timeout:4000});
				// 强制覆盖找到控件后、实际点击前刷新导致的卸载。
				dispatchInDom(()=>fireEvent.click(screen.getByRole('button',{name:'Refresh'})));
				await waitFor(()=>assert.equal(option.isConnected,false));
				await find(label);
				t.diagnostic('旧菜单已卸载，选择目标 '+name);
			}
			// 重查所属菜单和点击必须同步完成。只等待可用控件，不因结果不合预期而重复点击。
			let sent=false;
			await waitFor(()=>{
				assert.ok(!sent);
				const option=currentOption();
				sent=true;
				dispatchInDom(()=>{fireEvent.pointerDown(option,{pointerType:'mouse',button:0});fireEvent.click(option,{detail:1});});
			},{timeout:4000});
			const summary=await waitFor(()=>{
				const selected=screen.getByText(label);
				assert.ok(selected.parentElement?.textContent?.includes(name+'独有底稿3'));
				return selected;
			});
			assert.doesNotMatch(container.textContent,/共用旧渡轮/u);
			const reload=await waitFor(()=>{
				const control=screen.queryByRole('button',{name:'Refresh'});
				assert.ok(control?.isConnected&&!control.hasAttribute('disabled'));
				return control;
			});
			dispatchInDom(()=>fireEvent.click(reload));
			await waitFor(()=>assert.equal(summary.isConnected,false));
			const refreshed=await find(label);
			if(event==='correct')assert.ok(refreshed.parentElement?.textContent?.includes('共用新客轮'));
			assert.ok(refreshed.parentElement?.textContent?.includes(name+'独有底稿3'),mode+' 刷新保留 '+name);
			assert.doesNotMatch(container.textContent,/共用旧渡轮/u);
		}
	}
});

void test('Wiki W26 管理页从待核问题选日、取消、再次预览，按核实记录反查批次',async t=>{
	mockModalHost(t);
	const {MemoryV2Content}=await import('../memoryV2/MemoryV2Center');
	const {PortalProvider}=await import('../../ui/host/PortalProvider');
	const question='日期是否已经确认？',quote='以后花展日期为周五。';
	let now=Date.UTC(2026,5,10),calls=0;
	const h=await harness(t,{now:()=>now,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if(req.system===EXTRACT_SYSTEM_PROMPT){
			calls++;
			return json({candidates:[{...BELIEF,topic:'花展',subject:'花展',when:'',quote,summary:quote.slice(2)}]});
		}
		if(req.system!==WIKI_SYSTEM_PROMPT)return result(req);
		const {items}=payloadOf(req) as {items:BackgroundCard[]};
		return json({summary:items.map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps:[question]});
	}});
	const {service}=h,context={actor:h.ctx.actor,workspace:h.ctx.workspace};
	const read=async()=>(await service.libraryView(context)).topics;
	for(const summary of ['日期待核实。','会场已开放。'])await service.createRecord(context,{scopeType:'workspace',topic:'筹备事项',subject:'筹备事项',summary});
	const {id,version}=(await read())[0]!;
	const input={id,version,edit:{kind:'rename' as const,title:'花展'}};
	const {confirm}=await service.editWiki(context,input);
	await service.editWiki(context,{...input,confirm});
	const cycle=async()=>{now+=600001;await service.backgroundDrain();};
	await cycle();
	await seedOldTask(h,'event','a1',quote);
	await seedOldTask(h,'event','a2','以后花展日期为周六。',{finishedAt:Date.UTC(2026,5,4)});
	const portal=document.body.createDiv();t.after(()=>portal.remove());
	const {container}=renderInDom(t,<PortalProvider root={portal}>
		<MemoryV2Content service={service} context={context} options={{tab:'history'}}/>
	</PortalProvider>);
	const screen=within(container);
	const find=async(text:string)=>waitFor(()=>screen.getByText(text),{timeout:4000});
	const click=async(text:string)=>{const target=await find(text);dispatchInDom(()=>fireEvent.click(target));};
	await click('Topics');
	await click('Choose chats for extraction · '+question);
	const ids=await waitFor(()=>screen.getByLabelText('Conversation IDs'));
	dispatchInDom(()=>fireEvent.change(ids,{target:{value:'event'}}));
	await click('Preview');
	await waitFor(()=>screen.getByText('Eligible tasks · 2',{selector:'summary'}));
	await click('event · a1 · 2026-06-03 UTC');
	assert.equal(screen.getByLabelText<HTMLInputElement>('From (inclusive)').value,'2026-06-03');
	assert.equal(screen.getByLabelText<HTMLTextAreaElement>('Task IDs (optional)').value,'a1');
	await click('Preview');await waitFor(()=>screen.getByText('Eligible tasks · 1',{selector:'summary'}));
	await click('Cancel');
	assert.equal(calls,0);
	await click('Preview');await waitFor(()=>screen.getByText('Eligible tasks · 1',{selector:'summary'}));
	const check=screen.getByRole('checkbox',{name:/Allow this batch/u});
	dispatchInDom(()=>fireEvent.click(check));
	await click('Authorize once and queue');
	await find('Queued · 1');
	await service.backgroundDrain();
	await cycle();await cycle();
	const page=(await read()).find(p=>p.id===id)!;
	const job=page.history[0]!;
	assert.equal(calls,1);
	assert.ok(job.solution&&job.linked.includes(job.solution));
	await click('Topics');
	const trigger=await waitFor(()=>screen.getByRole('combobox',{name:'Topic pages'}));
	dispatchInDom(()=>fireEvent.keyDown(trigger,{key:'ArrowDown'}));
	const list=await within(document.body).findByRole('listbox',{name:'Topic pages'});
	const option=within(list).getByRole('option',{name:new RegExp(id,'u')});
	dispatchInDom(()=>{fireEvent.pointerDown(option,{pointerType:'mouse',button:0});fireEvent.click(option,{detail:1});});
	await click('Verified answer · '+job.solution);
	await click('Related questions and batches');
	await find('花展 · '+question+' · '+job.batch);
});
