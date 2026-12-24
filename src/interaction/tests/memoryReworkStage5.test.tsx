import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { createStage5Harness } from './memoryStage5Fixture';
import { PortalProvider } from '../../ui/host/PortalProvider';
import { Button } from '../../ui/Button';
import type { MemoryFilter, MemoryRow } from '../../orchestration/semantic/messageLedger';
import type { MemoryRetrospectiveStatus, RetrospectiveHistoryPreview } from '../../orchestration/memory/retrospective';

configure({ getElementError: message => new Error(message ?? 'element not found') });

async function until(check: () => void, timeout = 2000): Promise<void> {
	const deadline = Date.now() + timeout;
	let last: unknown;
	for (;;) {
		try { check(); return; }
		catch (error) { last = error; }
		if (Date.now() >= deadline) throw last;
		await new Promise<void>(resolve => window.setTimeout(resolve, 20));
	}
}

async function untilAsync(check: () => Promise<void>, timeout = 2000): Promise<void> {
	const deadline = Date.now() + timeout;
	let last: unknown;
	for (;;) {
		try { await check(); return; }
		catch (error) { last = error; }
		if (Date.now() >= deadline) throw last;
		await new Promise<void>(resolve => window.setTimeout(resolve, 20));
	}
}

const settle = (ms = 80) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

async function selectWorkspace(container: HTMLElement, label: string) {
	const trigger = within(container).getByRole<HTMLButtonElement>('combobox', { name: 'Workspace' });
	trigger.focus();
	dispatchInDom(() => { fireEvent.mouseDown(trigger, { button: 0 }); fireEvent.click(trigger); });
	await until(() => assert.equal(Boolean(document.querySelector('[role="option"]')), true));
	const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(item => item.textContent?.trim() === label);
	assert.ok(option, '工作区选项存在: ' + label);
	dispatchInDom(() => { fireEvent.pointerDown(option, { pointerType: 'mouse' }); fireEvent.click(option); });
}

void test('记忆中心切换工作区清空旧列表与权限，迟到的旧请求不会覆盖新上下文', async (t) => {
	mockModalHost(t);
	const { MemoryCenterContent } = await import('../memory/MemoryCenter');
	const harness = await createStage5Harness(t);
	const other = '/其他工作区';
	const extra = { id: 'conv-other', title: '乙区会话', workspacePath: other, updatedAt: Date.now() };
	const conversations = harness.services.orchestration.conversations;
	(harness.services.orchestration as unknown as { conversations: unknown }).conversations = {
		...conversations,
		list: async (...args: Parameters<typeof conversations.list>) => [...await conversations.list(...args), extra],
	};
	const rootStore = await harness.memory.storeFor(harness.root);
	await rootStore.save({ category: 'preference', title: '甲区偏好', summary: '甲区内容' });
	const otherStore = await harness.memory.storeFor(other);
	await otherStore.save({ category: 'decision', title: '乙区决定', summary: '乙区内容' });
	const originalStoreFor = harness.memory.storeFor.bind(harness.memory);
	let failOther = false;
	let gate: Promise<void> | undefined;
	let release: (() => void) | undefined;
	harness.memory.storeFor = async (workspacePath: string) => {
		if (workspacePath === other) {
			if (gate) await gate;
			if (failOther) throw new Error('乙区读取被拒绝');
		}
		return originalStoreFor(workspacePath);
	};
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const view = renderInDom(t, <PortalProvider root={portal}><MemoryCenterContent host={harness.host} /></PortalProvider>);
	const container = view.container;
	await until(() => assert.match(container.textContent ?? '', /甲区偏好/u));
	assert.ok(within(container).queryByRole('button', { name: 'Edit' }));
	// 切到读取失败的乙区：旧列表、选择和编辑按钮必须立即消失，不能残留甲的权限。
	failOther = true;
	await selectWorkspace(container, other);
	await until(() => assert.match(container.textContent ?? '', /乙区读取被拒绝/u));
	assert.doesNotMatch(container.textContent ?? '', /甲区偏好|乙区决定/u);
	assert.equal(within(container).queryByRole('button', { name: 'Edit' }), null);
	// 先切到乙区（延迟响应），再切回甲区；乙区迟到结果不得覆盖甲区或恢复乙区权限。
	failOther = false;
	await selectWorkspace(container, `Current vault · ${harness.root}`);
	await until(() => assert.match(container.textContent ?? '', /甲区偏好/u));
	gate = new Promise<void>(resolve => { release = resolve; });
	await selectWorkspace(container, other);
	await settle(40);
	await selectWorkspace(container, `Current vault · ${harness.root}`);
	await until(() => assert.match(container.textContent ?? '', /甲区偏好/u));
	release?.();
	await settle(180);
	assert.match(container.textContent ?? '', /甲区偏好/u);
	assert.doesNotMatch(container.textContent ?? '', /乙区决定/u);
	assert.ok(within(container).queryByRole('button', { name: 'Edit' }));
});

void test('记忆中心跨区只读覆盖所有页签：仅显示明确选定区域且隐藏写入、审核与提炼入口', async (t) => {
	mockModalHost(t);
	const { MemoryCenterContent } = await import('../memory/MemoryCenter');
	const harness = await createStage5Harness(t);
	const other = '/其他工作区';
	const extra = { id: 'conv-other', title: '乙区会话', workspacePath: other, updatedAt: Date.now() };
	const conversations = harness.services.orchestration.conversations;
	(harness.services.orchestration as unknown as { conversations: unknown }).conversations = {
		...conversations,
		list: async (...args: Parameters<typeof conversations.list>) => [...await conversations.list(...args), extra],
	};
	const rootStore = await harness.memory.storeFor(harness.root);
	await rootStore.save({ category: 'preference', title: '甲区偏好', summary: '甲区内容' });
	const otherStore = await harness.memory.storeFor(other);
	await otherStore.save({ category: 'decision', title: '乙区决定', summary: '乙区内容' });
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const view = renderInDom(t, <PortalProvider root={portal}><MemoryCenterContent host={harness.host} /></PortalProvider>);
	const container = view.container;
	await until(() => assert.match(container.textContent ?? '', /甲区偏好/u));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Read across workspaces' })));
	await until(() => assert.equal(Boolean(document.querySelector(`input[aria-label="${other}"]`)), true));
	const otherBox = document.querySelector<HTMLInputElement>(`input[aria-label="${other}"]`)!;
	const rootBox = document.querySelector<HTMLInputElement>(`input[aria-label="${harness.root}"]`)!;
	dispatchInDom(() => fireEvent.click(otherBox));
	if (rootBox.checked) dispatchInDom(() => fireEvent.click(rootBox));
	const picker = document.querySelector<HTMLElement>('.modal-container')!;
	dispatchInDom(() => fireEvent.click(within(picker).getByRole('button', { name: 'Confirm selection' })));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('tab', { name: 'Project' })));
	await until(() => assert.match(container.textContent ?? '', /乙区决定/u));
	assert.equal(within(container).queryByRole('tab', { name: 'Needs confirmation' }), null, '跨区只读只含有效条目时不显示待确认页签');
	assert.equal(within(container).queryByRole('combobox', { name: 'Status filter' }), null, '跨区只读隐藏不适用的状态筛选');
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: '乙区决定' })));
	await until(() => assert.match(container.textContent ?? '', /Read-only/u));
	assert.doesNotMatch(container.textContent ?? '', /甲区偏好/u, '跨区只读只显示选定的乙区');
	assert.equal(within(container).queryByRole('button', { name: 'Edit' }), null);
	assert.equal(within(container).queryByRole('button', { name: 'Delete memory' }), null);
	assert.equal(within(container).queryByRole('button', { name: /Pin as resident|Unpin resident/u }), null);
	assert.equal(within(container).queryByRole('button', { name: 'Undo last change' }), null);
	// 整理页签只读：无运行、重算、确认、忽略或撤销合并入口。
	dispatchInDom(() => fireEvent.click(within(container).getByRole('tab', { name: 'Cleanup & skills' })));
	await settle(80);
	assert.equal(within(container).queryByRole('button', { name: /Organize now|Recheck sources|Confirm and apply|Ignore|Undo merge/u }), null);
	assert.match(container.textContent ?? '', /Cross-workspace reading is read-only/u);
	// 历史原话页签只读：无历史提炼、排除或删除入口。
	dispatchInDom(() => fireEvent.click(within(container).getByRole('tab', { name: 'Chat originals' })));
	await until(() => assert.match(container.textContent ?? '', /Read-only across: \/其他工作区/u));
	assert.equal(within(container).queryByRole('button', { name: /Distill from old chats/u }), null);
	assert.equal(within(container).queryByRole('button', { name: /Exclude|Delete memory/u }), null);
});

void test('历史原话默认仅当前工作区，按需展开其他工作区或跨区时只读并守住写入回调', async (t) => {
	mockModalHost(t);
	const { MemoryHistoryTab } = await import('../memory/MemoryHistoryTab');
	const harness = await createStage5Harness(t);
	const other = '/其他工作区';
	const seen: MemoryFilter[] = [];
	let manageCalls = 0;
	harness.services.retrieval.manage = async () => { manageCalls += 1; return undefined; };
	const makeRows = async function* (options: MemoryFilter): AsyncGenerator<{ id: string; title: string; rows: MemoryRow[] }> {
		seen.push(options);
		const paths = options.workspacePaths ?? ['<default>'];
		const row = (workspacePath: string, text: string, id: string): MemoryRow => ({
			id, conversationId: 'conv-' + id, title: '会话 ' + id, task: 'task-' + id, message: 0, role: 'user', time: 1,
			text, archived: false, excluded: false, conversationExcluded: false, workspacePath, status: 'pending', count: 1, vectors: 0,
		});
		const rows: MemoryRow[] = [];
		if (paths.includes(harness.root) || paths.includes('<default>')) rows.push(row(harness.root, '库根原话内容', 'root'));
		if (paths.includes(other)) rows.push(row(other, '乙区原话内容', 'other'));
		yield { id: 'conv-rows', title: '会话列表', rows };
	};
	(harness.services.memory as unknown as { memories: typeof makeRows }).memories = makeRows;
	const host = { ...harness.host, workspacePath: harness.root };
	const view = renderInDom(t, <MemoryHistoryTab host={host} workspacePath={harness.root}
		workspaces={[{ path: harness.root, root: true }, { path: other, root: false }]}
		workspacesSlot={<Button size="sm">Distill from old chats…</Button>} />);
	const container = view.container;
	await until(() => assert.match(container.textContent ?? '', /库根原话内容/u));
	assert.deepEqual(seen.at(-1)?.workspacePaths, [harness.root], '默认只查询当前管理工作区');
	assert.doesNotMatch(container.textContent ?? '', /乙区原话内容/u);
	assert.ok(within(container).getByRole('button', { name: 'Exclude' }));
	assert.ok(within(container).getByRole('button', { name: 'Distill from old chats…' }));
	// 按需展开其他工作区后，整个视图变为只读，回调也不能触发写入。
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Other workspaces…' })));
	await until(() => assert.equal(Boolean(document.querySelector(`input[aria-label="${other}"]`)), true));
	const otherBox = document.querySelector<HTMLInputElement>(`input[aria-label="${other}"]`)!;
	dispatchInDom(() => fireEvent.click(otherBox));
	const picker = document.querySelector<HTMLElement>('.modal-container')!;
	dispatchInDom(() => fireEvent.click(within(picker).getByRole('button', { name: 'Confirm selection' })));
	await until(() => assert.match(container.textContent ?? '', /乙区原话内容/u));
	assert.deepEqual(new Set(seen.at(-1)?.workspacePaths), new Set([harness.root, other]));
	assert.match(container.textContent ?? '', /Reading selected workspaces is read-only/u);
	assert.equal(within(container).queryByRole('button', { name: 'Exclude' }), null);
	assert.equal(within(container).queryByRole('button', { name: 'Delete memory' }), null);
	assert.equal(within(container).queryByRole('button', { name: 'Distill from old chats…' }), null, '局部展开只读时必须同时移除历史提炼入口');
	assert.equal(manageCalls, 0);
	// 跨区只读只传入明确选定工作区，同样不显示写入按钮。
	const crossSeen: MemoryFilter[] = [];
	(harness.services.memory as unknown as { memories: typeof makeRows }).memories = async function* (options: MemoryFilter) {
		crossSeen.push(options);
		yield { id: 'conv-cross', title: '乙区会话', rows: [{
			id: 'cross-1', conversationId: 'conv-cross', title: '乙区会话', task: 'task-cross', message: 0, role: 'user', time: 1,
			text: '跨区只读原话', archived: false, excluded: false, conversationExcluded: false, workspacePath: other,
			status: 'pending', count: 1, vectors: 0,
		}] };
	};
	const cross = renderInDom(t, <MemoryHistoryTab host={host} workspacePath={harness.root} workspacePaths={[other]} readOnly />);
	await until(() => assert.match(cross.container.textContent ?? '', /跨区只读原话/u));
	assert.deepEqual(crossSeen.at(-1)?.workspacePaths, [other]);
	assert.equal(within(cross.container).queryByRole('button', { name: 'Exclude' }), null);
	assert.equal(within(cross.container).queryByRole('button', { name: 'Delete memory' }), null);
});

void test('待确认更正批准前展示旧内容与差异，明确确认后整组取代，单次撤销还原', async (t) => {
	mockModalHost(t);
	const { MemoryCenterContent } = await import('../memory/MemoryCenter');
	const harness = await createStage5Harness(t);
	const store = await harness.memory.storeFor(harness.root);
	const oldEntry = await store.save({ category: 'preference', title: '旧偏好', summary: '使用 MySQL', conditions: ['旧条件'] });
	const candidate = await store.save({
		category: 'preference', status: 'pending', title: '新偏好', summary: '使用 SQLite', conditions: ['新条件'],
		supersedes: [oldEntry.id], notes: '待确认：与现有有效记忆存在冲突。',
	});
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const view = renderInDom(t, <PortalProvider root={portal}><MemoryCenterContent host={harness.host} initialTab="pending" /></PortalProvider>);
	const container = view.container;
	await until(() => assert.match(container.textContent ?? '', /新偏好/u));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: '新偏好' })));
	await until(() => assert.match(container.textContent ?? '', /This approval replaces existing memories/u));
	await until(() => assert.match(container.textContent ?? '', /旧偏好/u));
	assert.match(container.textContent ?? '', /使用 MySQL → 使用 SQLite/u, '批准前必须显示旧内容与差异');
	assert.match(container.textContent ?? '', /The content changed elsewhere or conflicts with another memory/u, '真实冲突常为 pending 也要提示');
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Confirm' })));
	await until(() => assert.equal(Boolean(document.querySelector('.scribe-confirm-modal')), true));
	assert.match(document.querySelector('.scribe-confirm-modal')?.textContent ?? '', /旧偏好/u);
	dispatchInDom(() => fireEvent.click(document.querySelector<HTMLButtonElement>('.scribe-confirm-modal button.mod-warning')!));
	await untilAsync(async () => {
		assert.equal((await store.get(oldEntry.id))?.status, 'superseded');
		assert.equal((await store.get(candidate.id))?.status, 'active');
	});
	// 单次撤销同时恢复旧条目并撤回更正的生效状态。
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Undo last change' })));
	await until(() => assert.equal(Boolean(document.querySelector('.scribe-confirm-modal')), true));
	dispatchInDom(() => fireEvent.click(document.querySelector<HTMLButtonElement>('.scribe-confirm-modal button.mod-warning')!));
	await untilAsync(async () => {
		assert.equal((await store.get(oldEntry.id))?.status, 'active');
		assert.notEqual((await store.get(candidate.id))?.status, 'active');
	});
});

void test('聊天入口按活动聊天工作区定位，无活动聊天时回退库根', async (t) => {
	const { activeMemoryWorkspace } = await import('../MemoryManager');
	const { normalizeWorkspacePath } = await import('../../orchestration/memory/paths');
	const root = await import('node:fs/promises').then(fs => fs.realpath('/tmp'));
	const plugin = {
		app: { vault: { adapter: { getBasePath: () => root } } },
		activeChatWorkspacePath: '/工作区/乙',
	} as never;
	assert.equal(activeMemoryWorkspace(plugin), normalizeWorkspacePath('/工作区/乙'));
	(plugin as { activeChatWorkspacePath?: string }).activeChatWorkspacePath = undefined;
	assert.equal(activeMemoryWorkspace(plugin), normalizeWorkspacePath(root));
	void t;
});

void test('历史复盘预览暂停时不可确认，恢复后可用；缺后端费用时用可获费率估算并展示脱敏接收方', async (t) => {
	mockModalHost(t);
	const { HistoryRetrospectiveContent } = await import('../memory/MemoryHistoryPreview');
	const { normalizeMemoryRetrospectiveSettings, normalizeMemorySettings } = await import('../../orchestration/memory/settings');
	const { normalizeSettings } = await import('../../orchestration/settings/defaults');
	const settings = normalizeSettings(null);
	settings.memory = normalizeMemorySettings({
		enabled: true,
		retrospective: normalizeMemoryRetrospectiveSettings({ enabled: true, authorized: true, paused: true, maxInputBytes: 2000, dailyLimit: 10, monthlyLimit: 100 }),
	});
	const listeners = new Set<() => void>();
	let paused = true;
	const preview: RetrospectiveHistoryPreview = {
		items: [{
			conversationId: 'conv-1', taskId: 'task-1', workspacePath: '/vault', eligible: true, qualified: true, queueable: true, verificationFacts: 1,
			receiver: { providerId: 'p', model: 'm', address: 'https://p.example/v1', inherited: false },
		}],
		truncated: false, token: 'tok', previewToken: 'tok', expiresAt: Date.now() + 60_000, maxAttempts: 3,
		estimate: { calls: 1, inputTokensPerCall: 2000, outputTokensPerCall: 1500, attempts: 3, totalTokens: 10500, costKnown: false },
	};
	const status = (): MemoryRetrospectiveStatus => ({
		enabled: true, authorized: true, active: !paused, paused, processing: false, maxAttempts: 3,
		queue: { pending: 0, retrying: 0, failed: 0 }, usage: { day: '2026-01-01', dayCalls: 2, month: '2026-01', monthCalls: 5 }, diagnostics: [],
	});
	let enqueued = 0;
	const service = {
		status,
		previewHistory: async () => preview,
		enqueueHistory: async () => { enqueued += 1; return { enqueued: 1, skipped: 0, items: [] }; },
		pause: async () => { paused = true; for (const listener of listeners) listener(); },
		resume: async () => { paused = false; for (const listener of listeners) listener(); },
		retryFailed: async () => {}, refresh: async () => {}, flush: async () => {}, dispose: () => {},
		feedback: async () => [],
		subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
	};
	const host = {
		app: { vault: { adapter: { getBasePath: () => '/vault' }, getFiles: () => [] } },
		services: {
			settings,
			memoryRetrospective: service,
			communication: { models: {
				modelType: () => 'text',
				modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://p.example/v1', source: 'configured' }),
				modelPrice: () => ({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, endpoint: 'x' }),
			} },
		},
	} as never;
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const view = renderInDom(t, <PortalProvider root={portal}><HistoryRetrospectiveContent host={host} close={() => undefined}
		defaultWorkspace="/vault" workspaces={[{ path: '/vault', root: true }]} /></PortalProvider>);
	const container = view.container;
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Preview' })));
	await until(() => assert.match(container.textContent ?? '', /Preview · 1 task\(s\)/u));
	assert.match(container.textContent ?? '', /Receiver: p \/ m · https:\/\/p\.example\/v1/u);
	assert.match(container.textContent ?? '', /Estimated review cost: up to \$0\.015/u, '后端未给费用时用可获费率估算');
	assert.match(container.textContent ?? '', /Review is paused\. Resume it before previewing or confirming tasks\./u);
	const confirm = () => within(container).getByRole<HTMLButtonElement>('button', { name: 'Confirm and distill 1' });
	assert.equal(confirm().disabled, true, '暂停后确认按钮不可点');
	// 暂停清空服务端预览；恢复后必须重新预览才可确认入队。
	paused = false;
	settings.memory = normalizeMemorySettings({ ...settings.memory, retrospective: normalizeMemoryRetrospectiveSettings({ ...settings.memory?.retrospective, paused: false }) });
	for (const listener of listeners) listener();
	await until(() => assert.equal(Boolean(within(container).queryByText(/Review is paused/)), false));
	assert.equal(confirm().disabled, true);
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Preview again' })));
	await until(() => assert.equal(confirm().disabled, false));
	dispatchInDom(() => fireEvent.click(confirm()));
	await until(() => assert.equal(enqueued, 1));
});

void test('从聊天带编号打开记忆中心时保留指定目标，不被同一类别的默认首项覆盖；目标缺失明确提示', async (t) => {
	mockModalHost(t);
	const { MemoryCenterContent } = await import('../memory/MemoryCenter');
	const harness = await createStage5Harness(t);
	const store = await harness.memory.storeFor(harness.root);
	const first = await store.save({ category: 'decision', title: '甲项目决定', summary: '甲决定内容', createdAt: 1, updatedAt: 1 });
	await store.save({ category: 'decision', title: '乙项目决定', summary: '乙决定内容', createdAt: 2, updatedAt: 2 });
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const view = renderInDom(t, <PortalProvider root={portal}>
		<MemoryCenterContent host={harness.host} initialTab="preferences" initialEntryId={first.id} />
	</PortalProvider>);
	const container = view.container;
	await until(() => assert.equal(container.querySelector('.scribe-memory-detail h3')?.textContent, '甲项目决定'));
	assert.match(container.textContent ?? '', /乙项目决定/u, '同类别其他条目仍显示在列表');
	assert.match(container.querySelector('.scribe-memory-detail')?.textContent ?? '', /甲决定内容/u, '详情与编辑/删除操作必须指向指定条目');
	assert.doesNotMatch(container.querySelector('.scribe-memory-detail')?.textContent ?? '', /乙决定内容/u);
	// 找不到指定目标时明确提示，不能默认选中列表第一项。
	const missingPortal = document.body.createDiv();
	t.after(() => missingPortal.remove());
	const missing = renderInDom(t, <PortalProvider root={missingPortal}>
		<MemoryCenterContent host={harness.host} initialTab="preferences" initialEntryId="missing-entry-id" />
	</PortalProvider>);
	await until(() => assert.match(missing.container.textContent ?? '', /The requested memory could not be found in this workspace/u));
	assert.equal(missing.container.querySelector('.scribe-memory-detail'), null, '目标缺失不得默认选中其他记忆');
});

void test('更正批准期间旧条目被改动：整组批准被拦截，不取代未见过的内容且刷新后保留错误', async (t) => {
	mockModalHost(t);
	const { MemoryCenterContent } = await import('../memory/MemoryCenter');
	const harness = await createStage5Harness(t);
	const store = await harness.memory.storeFor(harness.root);
	const oldEntry = await store.save({ category: 'preference', title: '旧偏好', summary: '使用 MySQL' });
	const candidate = await store.save({
		category: 'preference', status: 'pending', title: '新偏好', summary: '使用 SQLite', supersedes: [oldEntry.id],
	});
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const view = renderInDom(t, <PortalProvider root={portal}><MemoryCenterContent host={harness.host} initialTab="pending" /></PortalProvider>);
	const container = view.container;
	await until(() => assert.match(container.textContent ?? '', /新偏好/u));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: '新偏好' })));
	await until(() => assert.match(container.textContent ?? '', /使用 MySQL → 使用 SQLite/u));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Confirm' })));
	await until(() => assert.equal(Boolean(document.querySelector('.scribe-confirm-modal')), true));
	// 确认框停留期间，另一个入口把旧条目手工改成新内容。
	const changed = await store.update(oldEntry.id, { summary: '使用 PostgreSQL' }, { expectedVersion: oldEntry.version, expectedHash: oldEntry.fileHash });
	assert.equal(changed.summary, '使用 PostgreSQL');
	dispatchInDom(() => fireEvent.click(document.querySelector<HTMLButtonElement>('.scribe-confirm-modal button.mod-warning')!));
	await until(() => assert.match(container.querySelector('.scribe-memory-detail [role="alert"]')?.textContent ?? '', /changed elsewhere|别处变化/u));
	await settle(160);
	assert.match(container.querySelector('.scribe-memory-detail [role="alert"]')?.textContent ?? '', /changed elsewhere|别处变化/u, '刷新后仍保留拦截错误说明');
	const afterOld = await store.get(oldEntry.id);
	const afterCandidate = await store.get(candidate.id);
	assert.equal(afterOld?.status, 'active');
	assert.equal(afterOld?.summary, '使用 PostgreSQL');
	assert.equal(afterCandidate?.status, 'pending', '旧条目变化后更正候选不得被批准');
});

void test('撤销确认期间条目被编辑：冲突被拦截，刷新后错误说明保留且手工版本不被误撤', async (t) => {
	mockModalHost(t);
	const { MemoryCenterContent } = await import('../memory/MemoryCenter');
	const harness = await createStage5Harness(t);
	const store = await harness.memory.storeFor(harness.root);
	const entry = await store.save({ category: 'preference', title: '撤销目标偏好', summary: '原始摘要' });
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const view = renderInDom(t, <PortalProvider root={portal}><MemoryCenterContent host={harness.host} /></PortalProvider>);
	const container = view.container;
	await until(() => assert.match(container.textContent ?? '', /撤销目标偏好/u));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Undo last change' })));
	await until(() => assert.equal(Boolean(document.querySelector('.scribe-confirm-modal')), true));
	const current = await store.get(entry.id);
	await store.update(entry.id, { summary: '手工更新摘要' }, { expectedVersion: current!.version, expectedHash: current!.fileHash });
	dispatchInDom(() => fireEvent.click(document.querySelector<HTMLButtonElement>('.scribe-confirm-modal button.mod-warning')!));
	await until(() => assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /changed elsewhere|别处变化/u));
	await settle(160);
	assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /changed elsewhere|别处变化/u, '撤销失败说明不能因刷新消失');
	const final= await store.get(entry.id);
	assert.equal(final?.summary, '手工更新摘要');
});

void test('记忆根目录切换读取文件失败时拒绝切换并保留原设置（真实入口）', async (t) => {
	mockModalHost(t);
	const { default: ScribeAiPlugin } = await import('../../main');
	const { normalizeMemorySettings } = await import('../../orchestration/memory/settings');
	const settings = { memory: normalizeMemorySettings({ enabled: true, root: 'Scribe 记忆' }) } as Record<string, unknown> & { memory: { root?: string; historicalRoots?: string[] } };
	const writes: unknown[] = [];
	const makePlugin = (vault: Record<string, unknown>) => {
		const plugin = Object.create(ScribeAiPlugin.prototype) as Record<string, unknown>;
		Object.assign(plugin, {
			app: { vault },
			services: { settings, longTermMemory: { clearTemporary() {} }, knowledge: { async reconcile() {} }, memoryRetrospective: { async refresh() {} } },
			settingsSave: Promise.resolve(), settingsListeners: new Set(),
			writeSettings: async (next: unknown) => { writes.push(next); },
		});
		return plugin;
	};
	// 真实读取抛错：不能当作没有正文而放行普通文件。
	const failing = makePlugin({
		adapter: { getBasePath: () => '/vault' },
		getFiles: () => [{ path: '资料/偏好/ordinary.md' }, { path: '资料/Notes.md' }],
		read: async () => { throw new Error('EIO read failed'); },
	});
	await assert.rejects(ScribeAiPlugin.prototype.saveMemoryRoot.call(failing as never, '资料'), /Could not read files|无法读取|读取失败/u);
	assert.equal(writes.length, 0);
	assert.equal(settings.memory.root, 'Scribe 记忆');
	// 返回非文本内容也视为读取失败。
	const emptyRead = makePlugin({
		adapter: { getBasePath: () => '/vault' },
		getFiles: () => [{ path: '资料/偏好/ordinary.md' }],
		read: async () => undefined,
	});
	await assert.rejects(ScribeAiPlugin.prototype.saveMemoryRoot.call(emptyRead as never, '资料'), /Could not read files|无法读取|读取失败/u);
	assert.equal(writes.length, 0);
	// 合法旧记忆结构可迁移接纳，并记录旧目录排除。
	const validContent = '---\nscribe-memory: 1\nid: existing-memory\n---\n## 摘要\n旧记忆\n';
	const valid = makePlugin({
		adapter: { getBasePath: () => '/vault' },
		getFiles: () => [{ path: '资料/偏好/existing-memory.md' }],
		read: async () => validContent,
	});
	await ScribeAiPlugin.prototype.saveMemoryRoot.call(valid as never, '资料');
	assert.equal(writes.length, 1);
	assert.equal(settings.memory.root, '资料');
	assert.ok(settings.memory.historicalRoots?.includes('Scribe 记忆'));
});
