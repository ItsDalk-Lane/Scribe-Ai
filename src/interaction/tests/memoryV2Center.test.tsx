import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import type { MemoryHost } from '../memory/memoryCommon';
import { makeService, ownerContext, tempVault, workspaceObject } from '../../orchestration/memoryV2/tests/fixtures';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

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

void test('有旧版资料时，设置只管理 V2，旧版记忆仍可从整理与历史导入', async t => {
	mockModalHost(t);
	const { MemoryV2Content } = await import('../memoryV2/MemoryV2Center');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const { normalizeSettings } = await import('../../orchestration/settings/defaults');
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const context = ownerContext({ workspace: workspaceObject(vault) });
	const settings = normalizeSettings({ memory: { enabled: true, root: '旧版资料' } });
	const host = {
		services: { memoryV2: service, settings, communication: { models: {} } },
		saveMemoryV2Options: async () => assert.fail('切换总开关不应重写无附加授权的模型设置'),
	} as unknown as MemoryHost;
	await service.updateLibrarySettings(context, { masterEnabled: true, residentBudgetTokens: 2_100, recallBudgetTokens: 900, recallLimit: 5 });
	const { record } = await service.createRecord(context, { scopeType: 'workspace', summary: '保留已有记忆' });
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const { container } = renderInDom(t, <PortalProvider root={portal}>
		<MemoryV2Content service={service} context={context} host={host} options={{ tab: 'settings' }} />
	</PortalProvider>);
	const screen = within(container);
	const click = async (name: string) => {
		await until(() => assert.equal(screen.queryByRole<HTMLButtonElement>('button', { name })?.disabled, false, name));
		dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name })));
	};
	await until(() => assert.ok(screen.queryByRole('button', { name: 'Disable & revoke' })));
	assert.equal(screen.queryAllByText(/Previous settings & rollback|Apply selected settings|Switch back/u).length, 0);
	for (const [label, enabled] of [['Disable & revoke', false], ['Enable V2', true]] as const) {
		await click(label);
		await click('Confirm · ' + label);
		await until(async () => {
			const { library } = await service.getSettings(context);
			assert.equal(library.masterEnabled, enabled);
			assert.deepEqual([library.residentBudgetTokens, library.recallBudgetTokens, library.recallLimit], [2_100, 900, 5]);
		});
	}
	assert.equal((await service.getRecord(context, record.id))?.summary, record.summary);
	dispatchInDom(() => fireEvent.click(screen.getByRole('tab', { name: 'Organize & history' })));
	await click('Import legacy');
	await until(() => assert.ok(screen.getByRole('heading', { name: 'Import legacy memories' })));
	assert.ok(screen.getByText(/旧版资料/u));
	await click('Preview');
	await until(() => assert.ok(screen.queryByRole('button', { name: 'Refresh preview' })));
});

void test('记忆 V2 最小管理表单：无模型新建常驻、预览确认、调序、编辑冲突、停用恢复、忘记撤销、二次确认清除与跨区只读', async t => {
	mockModalHost(t);
	const { MemoryV2Content } = await import('../memoryV2/MemoryV2Center');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const vault = await tempVault(t);
	const alphaDir = join(vault, 'alpha');
	const betaDir = join(vault, 'beta');
	await mkdir(alphaDir, { recursive: true });
	await mkdir(betaDir, { recursive: true });
	const service = makeService(t, vault);
	const alphaCtx = ownerContext({ workspace: workspaceObject(alphaDir), conversationId: 'conv-ui' });
	const betaCtx = ownerContext({ workspace: workspaceObject(betaDir) });
	await service.updateLibrarySettings(alphaCtx, { masterEnabled: true });
	await service.createRecord(betaCtx, { summary: 'Beta 工作区专属规则', scopeType: 'workspace' });
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const { container } = renderInDom(t, <PortalProvider root={portal}><MemoryV2Content service={service} context={alphaCtx} /></PortalProvider>);
	const screen = within(container);
	// 数据库提交早于 React 完成刷新。下一轮输入前必须看到上一次操作的界面结果。
	const awaitRefresh = async (verify: () => void) => until(() => {
		verify();
		assert.equal(Boolean(screen.queryByText('Loading memories')), false);
		assert.equal(screen.getByRole<HTMLButtonElement>('tab', { name: 'Settings' }).disabled, false);
	});
	await waitFor(() => assert.match(container.textContent ?? '', /No memories yet/u));

	// 键盘切页必须同步焦点、选中状态和实际页面。
	const tabs=screen.getAllByRole('tab');
	for(const [from,key,to,page] of [[0,'ArrowRight',1,'sent'],[1,'End',3,'settings'],[3,'Home',0,'list'],
		[0,'ArrowLeft',3,'settings'],[3,'ArrowRight',0,'list']] as const){
		dispatchInDom(()=>{tabs[from]!.focus();fireEvent.keyDown(tabs[from]!,{key});});
		await until(()=>{
			assert.equal(document.activeElement===tabs[to],true);
			assert.equal(tabs[to]!.getAttribute('aria-selected'),'true');
			assert.equal(container.querySelector('[data-page]')?.getAttribute('data-page'),page);
		});
	}

	// 新增常驻：预览可见范围、短文和预算，确认后保存。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'New resident' })));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Title'), { target: { value: '引用保留出处' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '引用资料时保留来源链接。' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Full content'), { target: { value: '引用外部资料时，在对应段落保留来源链接，区分原文与推断。' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Conditions'), { target: { value: '整理素材时' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	assert.match(container.textContent ?? '', /Only this verified workspace/u);
	assert.match(container.textContent ?? '', /Estimated resident budget/u);
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm making this memory resident')));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save memory' })));
	await until(() => assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'New resident' }).disabled, false));
	await until(async () => assert.equal((await service.listRecords(alphaCtx)).length, 1));
	const firstList = await service.listRecords(alphaCtx);
	const first = firstList[0]!;
	assert.equal(first.pinned, true);
	assert.equal(first.version, 1);

	// 第二条常驻，然后调序（不改变正文版本）与取消常驻。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'New resident' })));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '发布前先运行测试。' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm making this memory resident')));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save memory' })));
	await until(async () => assert.equal((await service.listRecords(alphaCtx)).length, 2));
	const second = (await service.listRecords(alphaCtx)).find(item => item.summary === '发布前先运行测试。')!;
	await waitFor(() => assert.ok(screen.getByRole('button', { name: /发布前先运行测试/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /发布前先运行测试/u })));
	await waitFor(() => assert.ok(within(screen.getByRole('group', { name: /发布前先运行测试/u })).getByRole('button', { name: 'Move up' })));
	dispatchInDom(() => fireEvent.click(within(screen.getByRole('group', { name: /发布前先运行测试/u })).getByRole('button', { name: 'Move up' })));
	await until(async () => {
		const pinned = await service.listRecords(alphaCtx, { pinned: true });
		assert.equal(pinned[0]!.id, second.id);
	});
	assert.equal((await service.getRecord(alphaCtx, second.id))?.version, 1);
	await until(() => assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Unpin' }).disabled, false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Unpin' })));
	await until(async () => assert.equal((await service.getRecord(alphaCtx, second.id))?.pinned, false));

	await awaitRefresh(() => {
		assert.equal(Boolean(screen.queryByRole('button', { name: 'Unpin' })), false);
		assert.equal(screen.getByRole('button', { name: /发布前先运行测试/u }).getAttribute('aria-pressed'), 'true');
	});

	// 编辑与并发版本冲突：外部先写入时展示差异，不静默覆盖。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /引用保留出处/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	await service.correctRecord(alphaCtx, { id: first.id, expectedVersion: 1, summary: '外部连接先完成的新短文。' });
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '界面草稿短文。' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await waitFor(() => assert.match(container.textContent ?? '', /changed elsewhere/u));
	assert.match(container.textContent ?? '', /外部连接先完成的新短文/u);
	assert.equal((await service.getRecord(alphaCtx, first.id))?.summary, '外部连接先完成的新短文。');

	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Discard draft and reload' })));
	// 停用与恢复。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /引用保留出处/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Disable' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Disable' })));
	await until(async () => assert.equal((await service.getRecord(alphaCtx, first.id))?.status, 'disabled'));
	await until(() => assert.ok(screen.getByRole('button', { name: 'Restore' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Restore' })));
	await until(async () => assert.equal((await service.getRecord(alphaCtx, first.id))?.status, 'active'));
	await until(() => assert.ok(screen.getByRole('button', { name: 'Disable' })));

	// 忘记并撤销。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Forget' })));
	assert.ok(screen.getByText(/Stop loading this memory/u));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Forget' })));
	await until(async () => assert.equal((await service.getRecord(alphaCtx, first.id, { includeForgotten: true }))?.status, 'forgotten'));
	await until(() => assert.ok(screen.getByRole('button', { name: 'Undo last change' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Undo last change' })));
	await until(async () => assert.equal((await service.getRecord(alphaCtx, first.id))?.status, 'active'));
	await until(() => assert.ok(screen.getByRole('button', { name: 'Purge permanently' })));

	// 彻底清除：先列影响，再二次确认。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Purge permanently' })));
	await waitFor(() => assert.match(container.textContent ?? '', /This will clear/u));
	assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm permanent purge' }).disabled);
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I understand this cannot be undone')));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Confirm permanent purge' })));
	await until(async () => assert.equal((await service.getVersions(alphaCtx, first.id)).length, 0));

	await awaitRefresh(() => assert.equal(Boolean(screen.queryByRole('button', { name: /引用保留出处/u })), false));

	// 设置：非法值提示并保留上次有效值；工作区覆盖与恢复继承。
	dispatchInDom(() => fireEvent.click(screen.getByRole('tab', { name: 'Settings' })));
	await waitFor(() => assert.ok(screen.getByRole('combobox', { name: 'Budget scope' })));
	dispatchInDom(() => fireEvent.click(screen.getByText('Chat originals')));
	const originalToggle = await waitFor(() => screen.getByLabelText('Search chat originals'));
	assert.equal(originalToggle.getAttribute('aria-checked'), 'false');
	assert.ok(!screen.queryByLabelText('Include archived chats'));
	dispatchInDom(() => fireEvent.click(originalToggle));
	await until(async () => {
		assert.equal((await service.getSettings(alphaCtx)).library.historyEnabled, true);
		assert.equal(screen.getByLabelText<HTMLButtonElement>('Include archived chats').disabled, false);
	});
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Include archived chats')));
	await until(async () => {
		assert.equal((await service.getSettings(alphaCtx)).library.historyArchived, true);
		assert.equal(screen.getByLabelText<HTMLButtonElement>('Search chat originals').disabled, false);
	});
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Search chat originals')));
	await until(async () => {
		assert.equal((await service.getSettings(alphaCtx)).library.historyArchived, false);
		assert.ok(!screen.queryByLabelText('Include archived chats'));
	});
	await chooseOption('Budget scope', 'Vault defaults');
	const residentInput = await waitFor(() => screen.getByLabelText<HTMLInputElement>('Pinned budget'));
	dispatchInDom(() => fireEvent.change(residentInput, { target: { value: '199' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save vault defaults' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Enter an integer in this range/u));
	assert.equal((await service.getSettings(alphaCtx)).library.residentBudgetTokens, 1_200);
	dispatchInDom(() => fireEvent.change(residentInput, { target: { value: '2000' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save vault defaults' })));
	await until(async () => assert.equal((await service.getSettings(alphaCtx)).library.residentBudgetTokens, 2_000));
	await awaitRefresh(() => {
		assert.equal(screen.getByLabelText<HTMLInputElement>('Pinned budget').value, '2000');
		assert.equal(screen.getByRole<HTMLButtonElement>('combobox',{name:'Budget scope'}).disabled,false);
		assert.match(container.textContent ?? '',/Settings saved/u);
	});
	await chooseOption('Budget scope', 'This workspace');
	const limitInput = await waitFor(() => screen.getByLabelText<HTMLInputElement>('Items per task · inherited'));
	dispatchInDom(() => fireEvent.change(limitInput, { target: { value: '5' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save for this workspace' })));
	await until(async () => assert.equal((await service.getSettings(alphaCtx)).effective.recallLimit, 5));
	await until(() => assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Restore inheritance' }).disabled, false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Restore inheritance' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Confirm · Restore inheritance' })));
	await until(async () => assert.equal((await service.getSettings(alphaCtx)).effective.recallLimit, 3));

	dispatchInDom(() => fireEvent.click(screen.getByRole('tab', { name: 'Memories' })));
	// 跨区管理只读：切换工作区后隐藏新增，旧工作区条目不可见。
	await chooseOption('Workspace', /beta/iu);
	await until(() => assert.match(container.textContent ?? '', /read-only/u));
	assert.equal(screen.queryByRole('button', { name: 'New resident' }), null);
	assert.equal(screen.queryByRole('button', { name: 'New memory' }), null);
	await waitFor(() => assert.match(container.textContent ?? '', /Beta 工作区专属规则/u));
	assert.doesNotMatch(container.textContent ?? '', /发布前先运行测试/u, '跨区视图不显示其他工作区条目');
});
