import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { Button } from '../../ui/Button';
import type { MemoryFilter, MemoryRow } from '../../orchestration/semantic/messageLedger';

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

void test('历史原话默认仅当前工作区，按需展开其他工作区或跨区时只读并守住写入回调', async (t) => {
	mockModalHost(t);
	const { MemoryHistoryTab } = await import('../memoryV2/MemoryHistoryTab');
	const root = '/库根';
	const other = '/其他工作区';
	const seen: MemoryFilter[] = [];
	let manageCalls = 0;
	const manage = async () => { manageCalls += 1; };
	const makeRows = async function* (options: MemoryFilter): AsyncGenerator<{ id: string; title: string; rows: MemoryRow[] }> {
		seen.push(options);
		const paths = options.workspacePaths ?? ['<default>'];
		const row = (workspacePath: string, text: string, id: string): MemoryRow => ({
			id, conversationId: 'conv-' + id, title: '会话 ' + id, task: 'task-' + id, message: 0, role: 'user', time: 1,
			text, archived: false, excluded: false, conversationExcluded: false, workspacePath, status: 'pending', count: 1, vectors: 0,
		});
		const rows: MemoryRow[] = [];
		if (paths.includes(root) || paths.includes('<default>')) rows.push(row(root, '库根原话内容', 'root'));
		if (paths.includes(other)) rows.push(row(other, '乙区原话内容', 'other'));
		yield { id: 'conv-rows', title: '会话列表', rows };
	};
	const memory = { memories: makeRows, status: { busy: false } };
	const host = {
		app: { modalHost: document.body.createDiv(), keymap: { pushScope() {}, popScope() {} }, scope: { register() {} } },
		workspacePath: root, services: { memory, retrieval: { manage, subscribe: () => () => {} } },
	} as unknown as import('../memoryV2/memoryCommon').MemoryHost;
	const view = renderInDom(t, <MemoryHistoryTab host={host} workspacePath={root}
		workspaces={[{ path: root, root: true }, { path: other, root: false }]}
		workspacesSlot={<Button size="sm">Distill from old chats…</Button>} />);
	const container = view.container;
	await until(() => assert.match(container.textContent ?? '', /库根原话内容/u));
	assert.deepEqual(seen.at(-1)?.workspacePaths, [root], '默认只查询当前管理工作区');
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
	assert.deepEqual(new Set(seen.at(-1)?.workspacePaths), new Set([root, other]));
	assert.match(container.textContent ?? '', /Reading selected workspaces is read-only/u);
	assert.equal(within(container).queryByRole('button', { name: 'Exclude' }), null);
	assert.equal(within(container).queryByRole('button', { name: 'Delete memory' }), null);
	assert.equal(within(container).queryByRole('button', { name: 'Distill from old chats…' }), null, '局部展开只读时必须同时移除历史提炼入口');
	assert.equal(manageCalls, 0);
	// 跨区只读只传入明确选定工作区，同样不显示写入按钮。
	const crossSeen: MemoryFilter[] = [];
	memory.memories = async function* (options: MemoryFilter) {
		crossSeen.push(options);
		yield { id: 'conv-cross', title: '乙区会话', rows: [{
			id: 'cross-1', conversationId: 'conv-cross', title: '乙区会话', task: 'task-cross', message: 0, role: 'user', time: 1,
			text: '跨区只读原话', archived: false, excluded: false, conversationExcluded: false, workspacePath: other,
			status: 'pending', count: 1, vectors: 0,
		}] };
	};
	const cross = renderInDom(t, <MemoryHistoryTab host={host} workspacePath={root} workspacePaths={[other]} readOnly />);
	await until(() => assert.match(cross.container.textContent ?? '', /跨区只读原话/u));
	assert.deepEqual(crossSeen.at(-1)?.workspacePaths, [other]);
	assert.equal(within(cross.container).queryByRole('button', { name: 'Exclude' }), null);
	assert.equal(within(cross.container).queryByRole('button', { name: 'Delete memory' }), null);
});

void test('聊天入口按活动聊天工作区定位，无活动聊天时回退库根', async (t) => {
	const { activeMemoryWorkspace } = await import('../MemoryManager');
	const { normalizeWorkspacePath } = await import('../../orchestration/settings/memoryPaths');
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

void test('旧目录写入入口已退出', async (t) => {
	mockModalHost(t);
	const { default: ScribeAiPlugin } = await import('../../main');
	assert.equal('saveMemoryRoot' in ScribeAiPlugin.prototype, false);
});
