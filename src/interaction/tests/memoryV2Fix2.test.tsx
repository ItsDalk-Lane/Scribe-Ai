import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { makeService, ownerContext, tempVault, workspaceObject, TEST_DEVICE } from '../../orchestration/memoryV2/tests/fixtures';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

configure({ getElementError: message => new Error(message ?? 'element not found') });

async function until(check: () => void | Promise<void>, timeout = 8000) {
	let last: unknown;
	const deadline = Date.now() + timeout;
	for (;;) {
		try { await check(); return; }
		catch (error) { last = error; }
		if (Date.now() >= deadline) throw last;
		await new Promise<void>(resolve => window.setTimeout(resolve, 10));
	}
}

async function chooseOption(label: string, optionText: string | RegExp) {
	const trigger = within(document.body).getByRole<HTMLButtonElement>('combobox', { name: label });
	trigger.focus();
	dispatchInDom(() => { fireEvent.mouseDown(trigger, { button: 0 }); fireEvent.click(trigger); });
	await until(() => assert.equal(Boolean(document.querySelector('[role="option"]')), true));
	const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
		.find(item => typeof optionText === 'string' ? item.textContent?.trim().includes(optionText) : optionText.test(item.textContent ?? ''));
	assert.ok(option, '选项存在: ' + String(optionText));
	dispatchInDom(() => { fireEvent.pointerDown(option, { pointerType: 'mouse' }); fireEvent.click(option); });
}

async function mountCenter(t: TestContext, service: ReturnType<typeof makeService>, context: ReturnType<typeof ownerContext>) {
	const { MemoryV2Content } = await import('../memoryV2/MemoryV2Center');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const rendered = renderInDom(t, <PortalProvider root={portal}><MemoryV2Content service={service} context={context} /></PortalProvider>);
	return { ...rendered, screen: within(rendered.container) };
}

void test('S2-FIX2 修复2：真实表单扩大共享只生成确认短摘要，新增常驻/扩大范围必须预览并显式确认，改字段后重确认', async t => {
	mockModalHost(t);
	const vault = await tempVault(t);
	const alphaDir = join(vault, 'alpha');
	const betaDir = join(vault, 'beta');
	await mkdir(alphaDir, { recursive: true });
	await mkdir(betaDir, { recursive: true });
	const service = makeService(t, vault);
	const alphaCtx = ownerContext({ workspace: workspaceObject(alphaDir), conversationId: 'conv-ui-fix2' });
	const betaCtx = ownerContext({ workspace: workspaceObject(betaDir) });
	await service.updateLibrarySettings(alphaCtx, { masterEnabled: true });
	const privateRecord = await service.createRecord(alphaCtx, {
		summary: '原私有短文', title: 'PRIVATE-UI-TITLE 原私有标题', body: 'PRIVATE-UI-BODY 原私有正文',
		conditions: 'PRIVATE-UI-COND 原私有条件', scopeType: 'workspace',
	});
	const { container, screen } = await mountCenter(t, service, alphaCtx);
	await until(() => assert.ok(screen.getByRole('button', { name: /PRIVATE-UI-TITLE/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /PRIVATE-UI-TITLE/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));

	// 只修改短摘要、勾选常驻并切换到全部工作区。
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '对外确认的新短摘要' } }));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	await chooseOption('Scope', 'All workspaces');
	// 未预览、未确认前保存必须被禁止。
	const saveButton = () => screen.getByRole('button', { name: 'Save changes' });
	assert.equal(saveButton().hasAttribute('disabled'), true, '扩大范围并新增常驻前必须先预览确认');

	// 预览必须展示准确短文与可见范围；预览后改动相关字段要重新确认。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	assert.match(container.textContent ?? '', /对外确认的新短摘要/u);
	assert.match(container.textContent ?? '', /All verified workspaces/u);
	assert.ok(screen.getByLabelText('I confirm sharing this memory with all workspaces in this library'));
	assert.ok(screen.getByLabelText('I confirm making this memory resident'));
	// 预览后改动短摘要：旧预览与勾选必须失效。
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm sharing this memory with all workspaces in this library')));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm making this memory resident')));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '再次确认后的短摘要' } }));
	assert.equal(saveButton().hasAttribute('disabled'), true, '改动相关字段后必须重新预览确认');
	// 重新预览并显式确认两项。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => {
		const text = container.textContent ?? '';
		assert.match(text, /再次确认后的短摘要/u);
	});
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm sharing this memory with all workspaces in this library')));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm making this memory resident')));
	await waitFor(() => assert.equal(saveButton().hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(saveButton()));
	await until(async () => {
		const records = await service.listRecords(betaCtx);
		assert.equal(records.some(item => item.scope.type === 'personal' && item.summary === '再次确认后的短摘要'), true);
	});
	const shared = (await service.listRecords(betaCtx)).find(item => item.scope.type === 'personal' && item.summary === '再次确认后的短摘要')!;
	const sharedJson = JSON.stringify(shared);
	for (const secret of ['PRIVATE-UI-TITLE', 'PRIVATE-UI-BODY', 'PRIVATE-UI-COND', '原私有短文']) {
		assert.equal(sharedJson.includes(secret), false, `扩大共享后 B 不得读到 ${secret}`);
	}
	assert.equal(shared.body, '再次确认后的短摘要');
	assert.equal(shared.conditions, '');
	assert.equal(shared.pinned, true);
	// B 的列表/详情/版本里都不能出现私有原文。
	assert.equal(JSON.stringify(await service.getRecord(betaCtx, shared.id)).includes('PRIVATE'), false);
	assert.equal(JSON.stringify(await service.getVersions(betaCtx, shared.id)).includes('PRIVATE'), false);
	// 原记录保持独立不变。
	const original = await service.getRecord(alphaCtx, privateRecord.record.id);
	assert.equal(original?.body, 'PRIVATE-UI-BODY 原私有正文');
	assert.equal(original?.title, 'PRIVATE-UI-TITLE 原私有标题');
	assert.equal(original?.scope.type, 'workspace');
	assert.equal(original?.version, 1);
});

void test('S2-FIX2 修复3：真实宿主入口保留签名工作区；活动会话缺失有效绑定时拒绝而非补库根', async t => {
	mockModalHost(t);
	const vault = await tempVault(t);
	const { memoryV2ContextForApp } = await import('../memoryV2/MemoryV2Center');
	const { openMemoryCenter, openMemories } = await import('../MemoryManager');
	const { normalizeSettings } = await import('../../orchestration/settings/defaults');
	const app = { vault: { adapter: { getBasePath: () => vault } }, modalHost: document.body, scope: {}, keymap: { pushScope() { return {}; }, popScope() {} } } as never;
	const dir = await (async () => { await mkdir(join(vault, 'signed-dir'), { recursive: true }); return join(vault, 'signed-dir'); })();
	const signedWorkspace = {
		mode: 'directory' as const, path: dir, device: TEST_DEVICE,
		version: '12345678-1234-4234-8234-123456789012',
	};
	// 上下文转换保留完整对象及签名字段，不通过重构目录对象绕过检查。
	const ctx = memoryV2ContextForApp(app, dir, 'conv-ui-3', TEST_DEVICE, { workspace: signedWorkspace });
	assert.deepEqual(ctx.workspace, signedWorkspace, '必须原样保留签名工作区对象');
	// 活动会话无有效工作区绑定时明确拒绝，不能回填库根。
	assert.throws(() => memoryV2ContextForApp(app, vault, 'conv-ui-3', TEST_DEVICE), /no verified workspace|workspace path is unverified/u);
	// 设置/命令入口：存在活动会话但没有可验证工作区对象时必须拒绝打开，而不是回退库根。
	const settings = normalizeSettings(null);
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const host = {
		app,
		services: { settings, retrieval: undefined, memoryV2: undefined, localState: { memoryScope: TEST_DEVICE } },
		workspacePath: vault,
		activeChatConversationId: 'conv-active-agent',
	} as never;
	assert.throws(() => openMemoryCenter(host, {}), /no verified workspace|workspace path is unverified/u);
	const plugin = {
		app,
		services: { settings, memoryV2: undefined, localState: { memoryScope: TEST_DEVICE } },
		activeChatConversationId: 'conv-active-agent',
		activeChatWorkspacePath: vault,
	} as never;
	assert.throws(() => openMemories(plugin), /no verified workspace|workspace path is unverified/u);
	// 普通对话入口不附加目录。
	const dialogCtx = memoryV2ContextForApp(app, dir, 'conv-dialog-3', TEST_DEVICE, { conversationKind: 'dialog', workspace: signedWorkspace });
	assert.equal(dialogCtx.workspace, undefined);
	assert.equal(dialogCtx.conversationKind, 'dialog');
});
