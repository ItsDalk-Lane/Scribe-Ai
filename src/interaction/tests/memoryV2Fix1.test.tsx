import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { makeService, ownerContext, tempVault } from '../../orchestration/memoryV2/tests/fixtures';
import { normalizeSettings } from '../../orchestration/settings/defaults';

// 本文件为 S2 原有两项测试的完整重建（原文件在 S4-FIX1 中被覆盖）。
// 依据 s4-old-memory-regression.log:19–20 的测试标题与 S2 审查范围重建；不是原件原样副本。
configure({ getElementError: message => new Error(message ?? 'element not found') });

async function until(check: () => void | Promise<void>, timeout = 3000) {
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

void test('修复9（重建）：预览后改内容或作用域必须重新预览；编辑完整保存常驻/期限/分类；遗忘后可清除且重启仍可撤销', async t => {
	mockModalHost(t);
	const { MemoryV2Content } = await import('../memoryV2/MemoryV2Center');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ workspace: { mode: 'vault', path: vault }, conversationId: 'conv-s2-fix9' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const { container } = renderInDom(t, <PortalProvider root={portal}><MemoryV2Content service={service} context={ctx} /></PortalProvider>);
	const screen = within(container);
	await waitFor(() => assert.match(container.textContent ?? '', /No memories yet/u));

	// 预览后改内容必须重新预览。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'New memory' })));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Title'), { target: { value: '预览后改内容' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '预览短文甲。' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Full content'), { target: { value: '完整内容甲。' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '修改后的预览短文乙。' } }));
	const saveAfterEdit = screen.getByRole<HTMLButtonElement>('button', { name: 'Save memory' });
	assert.equal(saveAfterEdit.disabled, true, '改内容后未重新预览不能保存');
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await waitFor(() => assert.match(container.textContent ?? '', /修改后的预览短文乙/u));
	// 预览后改作用域到个人共享也必须重新预览并明确确认共享。
	await chooseOption('Scope', 'All workspaces');
	const saveAfterScope = screen.getByRole<HTMLButtonElement>('button', { name: 'Save memory' });
	assert.equal(saveAfterScope.disabled, true, '改作用域后未重新预览不能保存');
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByRole('checkbox', { name: /I confirm sharing this memory/u })));
	await waitFor(() => assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Save memory' }).disabled, false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save memory' })));
	await until(async () => assert.equal((await service.listRecords(ctx)).length, 1));
	const created = (await service.listRecords(ctx))[0]!;
	assert.equal(created.summary, '修改后的预览短文乙。');
	assert.equal(created.scope.type, 'personal');

	// 编辑完整保存标题、正文、条件、分类、期限与常驻。
	await waitFor(() => assert.ok(screen.getByRole('button', { name: '预览后改内容' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: '预览后改内容' })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Title'), { target: { value: '完整编辑标题' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '完整编辑短文。' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Full content'), { target: { value: '完整编辑正文与说明。' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Conditions'), { target: { value: '仅在整理时' } }));
	await chooseOption('Category', 'Episode');
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Valid from'), { target: { value: '2026-06-01' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Valid until'), { target: { value: '2026-07-01' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByRole('checkbox', { name: /I confirm making this memory resident/u })));
	await waitFor(() => assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Save changes' }).disabled, false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await until(async () => {
		const edited = await service.getRecord(ctx, created.id);
		assert.equal(edited?.summary, '完整编辑短文。');
	});
	const edited = (await service.getRecord(ctx, created.id))!;
	assert.equal(edited.title, '完整编辑标题');
	assert.equal(edited.body, '完整编辑正文与说明。');
	assert.equal(edited.conditions, '仅在整理时');
	assert.equal(edited.kind, 'episode');
	assert.equal(edited.pinned, true);
	assert.equal(edited.validity.from, Date.parse('2026-06-01T00:00:00Z'));
	assert.equal(edited.validity.until, Date.parse('2026-07-01T00:00:00Z'));

	// 遗忘后可彻底清除。
	await waitFor(() => assert.ok(screen.getByRole('button', { name: '完整编辑标题' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: '完整编辑标题' })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Forget' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Forget' })));
	assert.ok(screen.getByText(/Stop loading this memory/u));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Forget' })));
	await until(async () => assert.equal((await service.getRecord(ctx, created.id, { includeForgotten: true }))?.status, 'forgotten'));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Purge permanently' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Purge permanently' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Confirm permanent purge/u));
	assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm permanent purge' }).disabled);
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I understand this cannot be undone')));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Confirm permanent purge' })));
	await until(async () => assert.equal((await service.getRecord(ctx, created.id, { includeForgotten: true, includePurged: true }))?.status, 'purged'));

	// 另一条遗忘后在重启服务实例上仍可撤销。
	const second = await service.createRecord(ctx, { summary: '重启后仍可撤销的规则。', scopeType: 'workspace' });
	const forgotten = await service.forgetRecord(ctx, { id: second.record.id, expectedVersion: 1 });
	const reopened = makeService(t, vault);
	await reopened.updateLibrarySettings(ctx, { masterEnabled: true });
	const undone = await reopened.undo(ctx, { operationId: forgotten.operationId, versions: { [second.record.id]: forgotten.record.version } });
	assert.equal(undone.applied, true);
	assert.equal((await reopened.getRecord(ctx, second.record.id))?.status, 'active');
});

void test('修复9/10（重建）：普通对话上下文绑定、路径校验与 V2 不可用时不回退旧管理器', async t => {
	mockModalHost(t);
	const { memoryV2ContextForApp } = await import('../memoryV2/MemoryV2Center');
	const { openMemoryCenter } = await import('../MemoryManager');
	const vault = await tempVault(t);
	const app = {
		vault: { adapter: { getBasePath: () => vault } },
		modalHost: document.body,
		scope: { register: () => ({}) },
		keymap: { register: () => ({}) },
	} as never;
	// 普通对话必须携带会话编号并只绑定本对话，不继承路径或工作区。
	assert.throws(() => memoryV2ContextForApp(app, vault, undefined, 'owner', { conversationKind: 'dialog' }), /A conversation ID is required/u);
	const dialogContext = memoryV2ContextForApp(app, '/不受信任/目录', 'conv-dialog', 'owner', { conversationKind: 'dialog' });
	assert.equal(dialogContext.conversationKind, 'dialog');
	assert.equal(dialogContext.conversationId, 'conv-dialog');
	assert.equal(dialogContext.workspace, undefined);
	// 路径必须已验证；活动会话无完整工作区对象时拒绝，不退回库根。
	assert.throws(() => memoryV2ContextForApp(app, '/tmp/未验证目录', 'conv-agent', 'owner'), /no verified workspace/u);
	const rootContext = memoryV2ContextForApp(app, vault, undefined, 'owner');
	assert.deepEqual(rootContext.workspace, { mode: 'vault', path: vault });
	assert.throws(() => memoryV2ContextForApp(app, vault, 'conv-agent', 'owner', {
		workspace: { mode: 'directory', path: vault } as never,
	}), /current device binding/u);
	assert.throws(() => memoryV2ContextForApp(app, '相对/未验证路径', undefined, 'owner'), /workspace path is unverified/u);

	// V2 运行模式不可用或服务缺失时保持 V2 明确不可用，不回退旧记忆管理器。
	const settings = normalizeSettings(null);
	settings.memory = { enabled: true };
	settings.memoryV2 = { runtime: 'v2' };
	const host = {
		app, workspacePath: vault,
		services: { settings, localState: { memoryScope: 'owner' } },
	} as never;
	openMemoryCenter(host, { workspacePath: vault });
	await waitFor(() => assert.match(document.body.textContent ?? '', /Memory storage is unavailable/u));
	assert.equal(document.querySelector('.scribe-memory-v2-modal .scribe-memory-v2') !== null, true, '必须打开 V2 不可用界面');
	assert.equal(document.body.textContent?.includes('Preferences') ?? false, false, '不得回退旧管理器页签');
});