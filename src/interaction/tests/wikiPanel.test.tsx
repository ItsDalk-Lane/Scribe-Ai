import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { makeService, ownerContext, tempVault, workspaceObject } from '../../orchestration/memoryV2/tests/fixtures';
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
