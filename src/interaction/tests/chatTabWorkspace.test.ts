import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ViewState, Workspace, WorkspaceLeaf } from 'obsidian';
import { initializeLocalState, executionModeKey } from '../../orchestration/storage/localState';
import type { CommandScope, ConversationSnapshot, ConversationSummary } from '../../types';
import type { ChatGoal } from '../../orchestration/chatGoal';
import { replaceActiveTabPane, restoreChat } from '../chatTabWorkspace';
import { readSubagentTabState, ConversationViews } from '../conversationViews';
import { testSecretStorage } from '../../orchestration/tests/testSecretStorage';

void test('同一子聊天重复打开时复用右栏标签，不同会话独立，删除仅关闭对应会话', async () => {
	const right = {};
	const leaves: { getViewState(): ViewState }[] = [];
	const createLeaf = (split: boolean) => {
		assert.equal(split, false);
		let state: ViewState = { type: 'empty' };
		const leaf = {
			getRoot: () => right,
			getViewState: () => state,
			async setViewState(next: ViewState) { await Promise.resolve(); state = next; },
			detach() { leaves.splice(leaves.indexOf(leaf), 1); },
		};
		leaves.push(leaf);
		return leaf;
	};
	const tabs = new ConversationViews({ rightSplit: right, getRightLeaf: createLeaf,
		getLeavesOfType: () => [...leaves], revealLeaf: async () => {} } as unknown as Workspace);
	const target = { conversationId: 'first', agentId: 'agent', name: '签到' };
	await Promise.all([tabs.openSubagent(target, ''), tabs.openSubagent(target, '')]);
	await tabs.openSubagent(target, '');
	await tabs.openSubagent({ ...target, agentId: 'another-agent' }, '');
	await tabs.openSubagent({ ...target, conversationId: 'second' }, '');
	assert.equal(leaves.length, 3);
	assert.deepEqual(readSubagentTabState(leaves[0]?.getViewState().state), target);
	const firstSide = createLeaf(false);
	const secondSide = createLeaf(false);
	tabs.sideChatParents.set(firstSide as unknown as WorkspaceLeaf, 'first');
	tabs.sideChatParents.set(secondSide as unknown as WorkspaceLeaf, 'second');
	tabs.closeConversation('first');
	assert.ok(!leaves.includes(firstSide));
	assert.deepEqual([...tabs.sideChatParents.values()], ['second']);
	assert.deepEqual(leaves.filter((leaf) => leaf !== secondSide).map((leaf) => leaf.getViewState().state?.conversationId), ['second']);
});

void test('子代理详情可投放到左栏、编辑区和弹窗，并按落点复用', async () => {
	const splits = { left: {}, right: {}, root: {} };
	const leaves: { root: object; getViewState(): ViewState; detach(): void }[] = [];
	const createLeaf = (root: object = splits.right) => {
		let state: ViewState = { type: 'empty' };
		const leaf = {
			root,
			getRoot: () => root,
			getViewState: () => state,
			async setViewState(next: ViewState) { await Promise.resolve(); state = next; },
			detach() { leaves.splice(leaves.indexOf(leaf), 1); },
		};
		leaves.push(leaf);
		return leaf;
	};
	const tabs = new ConversationViews({
		leftSplit: splits.left, rightSplit: splits.right, rootSplit: splits.root,
		getLeftLeaf: () => createLeaf(splits.left),
		getRightLeaf: () => createLeaf(splits.right),
		getLeaf: () => createLeaf(splits.root),
		getLeavesOfType: () => [...leaves],
		revealLeaf: async () => {},
	} as unknown as Workspace);
	const target = { conversationId: 'conversation', agentId: 'agent', name: 'Agent' };
	await tabs.openSubagent(target, '', 'left-sidebar');
	assert.equal(leaves.length, 1);
	assert.equal(leaves[0]?.root, splits.left);
	await tabs.openSubagent(target, '', 'editor-tab');
	assert.equal(leaves.length, 2);
	assert.equal(leaves[1]?.root, splits.root);
	let opened = 0;
	let closed = 0;
	const openModal = (_target: typeof target, onClose: () => void) => {
		opened++;
		return {
			conversationId: target.conversationId,
			key: JSON.stringify([target.conversationId, target.agentId]),
			reveal() {},
			close() { closed++; onClose(); },
		};
	};
	await tabs.openSubagent(target, '', 'modal', openModal);
	assert.equal(opened, 1);
	await tabs.openSubagent(target, '', 'modal', openModal);
	assert.equal(opened, 1, '同一子代理重复查看时复用已打开的弹窗');
	await tabs.openSubagent({ ...target, agentId: 'another', name: 'Another' }, '', 'modal', openModal);
	assert.equal(opened, 2);
	tabs.closeConversation('conversation');
	assert.equal(closed, 2);
	assert.equal(leaves.length, 0);
});

interface TestPane {
	conversation: { id: string; runs: unknown[]; queue?: unknown[] };
	open: boolean;
	unread?: boolean;
	hasDraft: boolean;
	status?: string;
	title?: string;
	customTitle?: string;
}

function pane(id: string, extra: Partial<TestPane> = {}): TestPane {
	return { conversation: { id, runs: [] }, open: true, hasDraft: false, ...extra };
}

void test('new conversation replaces the active tab position and preserves a dirty previous pane hidden', () => {
	const next = replaceActiveTabPane({ activeId: 'a', panes: [pane('a', { hasDraft: true }), pane('b')] }, pane('c'), new Map());
	assert.equal(next.activeId, 'c');
	assert.deepEqual(next.panes.map(({ conversation, open }) => [conversation.id, open]), [
		['c', true], ['b', true], ['a', false],
	]);
});

void test('new conversation discards an empty previous pane instead of stacking hidden tabs', () => {
	const next = replaceActiveTabPane({ activeId: 'a', panes: [pane('a'), pane('b')] }, pane('c'), new Map());
	assert.equal(next.activeId, 'c');
	assert.deepEqual(next.panes.map(({ conversation, open }) => [conversation.id, open]), [
		['c', true], ['b', true],
	]);
});

void test('a queued message keeps the previous conversation recoverable', () => {
	const previous = pane('a', { conversation: { id: 'a', runs: [], queue: [{ id: 'q' }] } });
	const next = replaceActiveTabPane({ activeId: 'a', panes: [previous] }, pane('c'), new Map());
	assert.deepEqual(next.panes.map(({ conversation, open }) => [conversation.id, open]), [
		['c', true], ['a', false],
	]);
});

void test('本机状态和旧目标迁移后可重开，验证之前保留旧副本', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-state-test-'));
	t.after(() => rm(directory, { force: true, recursive: true }));
	const path = join(directory, 'state.json');
	const goal: ChatGoal = { objective: '保存旧目标', status: 'active', usedRounds: 0, totalRounds: 0 };
	const entries = new Map<string, unknown>([
		[executionModeKey(), 'full-access'],
		[executionModeKey('older'), 'auto-review'],
		[executionModeKey('invalid'), { mode: 'full-access' }],
		['scribe-ai:timeline-expanded', ['tool:1']],
		['oauth-device-id', 'previous-device'],
		['scribe-ai:chat-goal:older', goal],
		['scribe-ai:chat-goal:unavailable', goal],
	]);
	const app = { secretStorage: testSecretStorage(), loadLocalStorage: (key: string) => entries.get(key), saveLocalStorage: (key: string) => { entries.delete(key); } };
	const goals = new Map<string, ChatGoal | null>();
	const store = {
		loadGoal: (id: string) => Promise.resolve(goals.get(id)),
		saveGoal: (id: string, value: ChatGoal | null) => { goals.set(id, value); return Promise.resolve(); },
	};
	const ids = ['older', 'invalid'];
	const state = await initializeLocalState(path, app, ids);
	await state.migrateLegacyGoals(store);
	assert.equal(state.loadExecutionMode(), 'full-access');
	assert.equal(state.loadExecutionMode('older'), 'auto-review');
	assert.equal(state.loadExecutionMode('invalid'), 'ask');
	assert.equal(state.loadExecutionMode('missing'), 'ask');
	assert.equal(await state.getOAuthDeviceId(), 'previous-device');
	assert.deepEqual([...state.timelineExpanded()], ['tool:1']);
	assert.deepEqual(goals.get('older'), { ...goal, status: 'paused', reason: 'closed' });
	assert.equal(entries.size, 7);

	await state.saveExecutionMode('ask', 'older');
	const reopened = await initializeLocalState(path, app, ids);
	assert.equal(reopened.loadExecutionMode('older'), 'ask');
	const raw = await readFile(path, 'utf8');
	await writeFile(path, JSON.stringify({ device: 'incomplete' }));
	await assert.rejects(reopened.clearLegacy(store), /无法确认/u);
	assert.equal(entries.size, 7);
	await writeFile(path, raw);
	await reopened.clearLegacy(store);
	assert.deepEqual([...entries.keys()], ['scribe-ai:chat-goal:unavailable']);
	const saved: unknown = JSON.parse(raw);
	await writeFile(path, JSON.stringify({ ...saved as object, device: 'another-device', lastExecutionMode: 'full-access' }));
	const otherDevice = await initializeLocalState(path, app, ids);
	assert.equal(otherDevice.loadExecutionMode(), 'ask');
	assert.notEqual(await otherDevice.getOAuthDeviceId(), 'previous-device');
});

void test('权限写入失败后，排队的界面更新不会重新保存失败的权限', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-state-test-'));
	t.after(() => rm(directory, { force: true, recursive: true }));
	const path = join(directory, 'state.json');
	const app = { secretStorage: testSecretStorage(), loadLocalStorage: () => undefined, saveLocalStorage: () => {} };
	const state = await initializeLocalState(path, app, []);
	t.mock.method(fs, 'rename', () => { throw new Error('磁盘写入失败'); }, { times: 1 });
	const mode = state.saveExecutionMode('full-access', 'test-chat');
	const timeline = state.saveTimelineExpanded(new Set(['tool:1']));
	await assert.rejects(mode, /磁盘写入失败/u);
	assert.equal(state.loadExecutionMode('test-chat'), 'ask');
	await timeline;
	const reopened = await initializeLocalState(path, app, []);
	assert.equal(reopened.loadExecutionMode(), 'ask');
	assert.equal(reopened.loadExecutionMode('test-chat'), 'ask');
	assert.deepEqual([...reopened.timelineExpanded()], ['tool:1']);
});

void test('已允许的命令重开后仍按工作区、实际目录、解释器、沙箱与运行方式精确授权和撤销', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-state-test-'));
	t.after(() => rm(directory, { force: true, recursive: true }));
	const path = join(directory, 'state.json');
	const app = { secretStorage: testSecretStorage(), loadLocalStorage: () => undefined, saveLocalStorage: () => {} };
	const state = await initializeLocalState(path, app, []);
	const cwd = '/work/project';
	const command = 'npm test';
	const commandScope = { shell: 'Bash', binary: '/bin/bash', sandbox: 'unrestricted', directoryId: '[1,2]', background: false, timeout: 120000 } as const;
	const sandboxed: CommandScope = { ...commandScope, sandbox: 'vault-write' };
	await state.approveCommand(cwd, command); // 旧版存储的记录
	assert.equal(state.isCommandApproved(cwd, command), false);
	assert.equal(state.isCommandApproved(cwd, command, undefined, commandScope), false);
	await state.approveCommand(cwd, command, undefined, commandScope);
	await state.approveCommand(cwd, command, cwd, sandboxed);
	await state.approveCommand(cwd, command, cwd, sandboxed);
	await state.approveCommand(cwd, 'npm run build', cwd, commandScope);
	sandboxed.timeout = 1;
	const reopened = await initializeLocalState(path, app, []);
	const list = reopened.approvedCommands();
	assert.equal(list.length, 4);
	assert.deepEqual(list[0], { cwd, command });
	assert.equal(list[2]?.scope?.timeout, commandScope.timeout);
	const scope = { ...commandScope, sandbox: 'vault-write' as const };
	assert.equal(reopened.isCommandApproved(cwd, command, undefined, commandScope), true);
	assert.equal(reopened.isCommandApproved(cwd, command, cwd, scope), true);
	assert.equal(reopened.isCommandApproved(cwd, command, cwd, commandScope), false);
	assert.equal(reopened.isCommandApproved(cwd, command, undefined, scope), false);
	for (const change of [
		{ shell: 'PowerShell' }, { binary: '/usr/local/bin/bash' }, { directoryId: '[1,3]' },
		{ background: true }, { timeout: commandScope.timeout + 1 },
	] as const) {
		assert.equal(reopened.isCommandApproved(cwd, command, undefined, { ...commandScope, ...change }), false, JSON.stringify(change));
	}
	assert.equal(reopened.isCommandApproved(cwd, command + ' -- --watch', undefined, commandScope), false);
	assert.equal(reopened.isCommandApproved('/other', command, undefined, commandScope), false);
	list[1]!.scope!.shell = 'PowerShell';
	assert.equal(reopened.isCommandApproved(cwd, command, undefined, commandScope), true);
	await reopened.removeApprovedCommand(cwd, command, cwd, scope);
	assert.equal(reopened.isCommandApproved(cwd, command, cwd, scope), false);
	assert.equal(reopened.isCommandApproved(cwd, command, undefined, commandScope), true);
	await reopened.removeApprovedCommand(cwd, command);
	assert.equal(reopened.approvedCommands().length, 2);
	await reopened.clearApprovedCommands();
	assert.deepEqual(reopened.approvedCommands(), []);
	assert.equal((await initializeLocalState(path, app, [])).approvedCommands().length, 0);
});

void test('笔记对话随文件夹移动和重开保留，对话或笔记删除后清除关联', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-note-dialog-test-'));
	t.after(() => rm(directory, { force: true, recursive: true }));
	const path = join(directory, 'state.json');
	const app = { secretStorage: testSecretStorage(), loadLocalStorage: () => undefined, saveLocalStorage: () => {} };
	const a = 'a2345678-1234-4234-8234-123456789012';
	const b = 'b2345678-1234-4234-8234-123456789012';
	await initializeLocalState(path, app, []);
	// 旧版只保存一个编号，更新后与同一篇笔记的新对话一起保留。
	const old = JSON.parse(await fs.readFile(path, 'utf8')) as Record<string, unknown>;
	await fs.writeFile(path, JSON.stringify({ ...old, noteDialogs: { 'Drafts/Notes.md': a } }));
	const migrated = await initializeLocalState(path, app, []);
	await migrated.linkNoteDialog('Drafts/Notes.md', b);
	await migrated.linkNoteDialog('Drafts/Notes.md', a);
	await migrated.linkNoteDialog('Archive/Notes.md', b);
	await migrated.linkNoteDialog('Drafts/Notes.py', b);
	await migrated.linkNoteDialog('Drafts/Notes', a);
	await migrated.saveNoteDialogSize({ width: 718, composerHeight: 183 });
	await migrated.moveNoteDialogs('Drafts', 'Current');
	const reopened = await initializeLocalState(path, app, []);
	assert.deepEqual(reopened.noteDialogIds('Current/Notes.md'), [a, b]);
	assert.deepEqual(reopened.noteDialogIds('Current/Notes.py'), [b]);
	assert.deepEqual(reopened.noteDialogIds('Current/Notes'), [a]);
	assert.deepEqual(reopened.noteDialogIds('Drafts/Notes.md'), []);
	assert.deepEqual(reopened.noteDialogIds('Archive/Notes.md'), [b]);
	assert.deepEqual(reopened.noteDialogSize(), { width: 718, composerHeight: 183 });
	await reopened.forgetConversation(a);
	assert.deepEqual(reopened.noteDialogIds('Current/Notes.md'), [b]);
	await reopened.moveNoteDialogs('Current/Notes.md');
	assert.deepEqual(reopened.noteDialogIds('Current/Notes.md'), []);
	assert.deepEqual(reopened.noteDialogIds('Archive/Notes.md'), [b]);
});

void test('会话恢复优先单查。归档、空白、无效指针、摘要失败和没有指针时只取一次完整列表', async () => {
	const saved: ConversationSnapshot = { id: 'active', runs: [{
		request: { conversationId: 'active', refs: [], instruction: '问题' }, model: { providerId: 'test', model: 'fixture' },
		state: { taskId: 'run', turn: 1, status: 'done', messages: [], pendingCalls: [] },
	}] };
	for (const mode of ['正常', '无指针', '归档', '空白', '无效指针', '目录损坏', '打开失败', '无目录']) {
		const summaries: ConversationSummary[] = [
			{ id: 'active', title: '已重命名', updatedAt: 2, unreadResult: true, ...(mode === '归档' && { archived: true }) },
			{ id: 'other', title: '另一条', updatedAt: 1, workspacePath: '/fixture' },
		];
		const reads: (string | undefined)[] = [];
		const result = await restoreChat({
			async openConversation(_id, onSelected) {
				if (mode === '打开失败') throw new Error();
				if (mode === '无指针') {
					reads.push(undefined);
					onSelected?.('active', summaries);
					return saved;
				}
				const id = mode === '无效指针' ? 'missing' : 'active';
				onSelected?.(id);
				return mode === '空白' || mode === '无效指针' ? { id, runs: [] } : saved;
			},
			async listConversations(id) {
				reads.push(id);
				if (mode === '无目录' || (mode === '目录损坏' && id)) throw new Error();
				return id ? summaries.filter(row => row.id === id) : summaries;
			},
		});
		assert.equal(result.failed, ['目录损坏', '打开失败', '无目录'].includes(mode), mode);
		assert.equal(result.complete, !['正常', '无目录'].includes(mode), mode);
		assert.equal(result.conversation?.id, ['归档', '打开失败'].includes(mode) ? undefined
			: mode === '无效指针' ? 'missing' : 'active', mode);
		assert.deepEqual(result.rows, mode === '无目录' ? [] : mode === '正常' ? summaries.slice(0, 1) : summaries, mode);
		assert.equal(reads.filter(id => !id).length, mode === '正常' ? 0 : 1);
	}
});

void test('从同一次回放取得摘要时不再读盘，编号不匹配时重新读取，已归档时仍以完整目录为准', async () => {
	const current = { id: 'current', title: '本次会话', updatedAt: 3, unreadResult: true };
	const other = { id: 'other', title: '其他历史', updatedAt: 2 };
	const saved: ConversationSnapshot = { id: current.id, runs: [], queue: [
		{ id: 'queue', request: { conversationId: current.id, refs: [], instruction: '排队中' } },
	] };
	for (const row of [current, other, { ...current, archived: true as const }]) {
		const reads: (string | undefined)[] = [];
		const archived = 'archived' in row;
		const result = await restoreChat({
			async openConversation(_id, onSelected) {
				onSelected?.(current.id, undefined, row);
				return saved;
			},
			async listConversations(id) {
				reads.push(id);
				return id ? [current] : [row, other];
			},
		});
		assert.deepEqual(reads, archived ? [undefined] : row === current ? [] : [current.id]);
		assert.deepEqual(result.rows, archived ? [row, other] : [current]);
		assert.equal(result.complete, archived);
		assert.equal(result.conversation, archived ? undefined : saved);
		assert.equal(result.failed, false);
	}
});

void test('会话恢复在确认有效且未归档后才调用共享准备入口，不提前阻塞打开', async () => {
	for (const archived of [false, true]) {
		const prepared: string[] = [];
		const optionsSeen: unknown[] = [];
		const saved: ConversationSnapshot = { id: 'active', runs: [{
			request: { conversationId: 'active', refs: [], instruction: '问题' }, model: { providerId: 'test', model: 'fixture' },
			state: { taskId: 'run', turn: 1, status: 'done', messages: [], pendingCalls: [] },
		}] };
		const summaries: ConversationSummary[] = [{ id: 'active', title: '标题', updatedAt: 1, ...(archived && { archived: true }) }];
		const result = await restoreChat({
			async openConversation(_id, onSelected, options) {
				optionsSeen.push(options);
				onSelected?.('active', summaries);
				return saved;
			},
			async listConversations() { return summaries; },
			async prepareConversation(snapshot) { prepared.push(snapshot.id); },
		});
		assert.deepEqual(optionsSeen, [{ prepare: false }], '自动恢复延后到确认有效后统一准备');
		assert.deepEqual(prepared, archived ? [] : ['active'], '归档或作废选择不触发准备');
		assert.equal(result.conversation?.id, archived ? undefined : 'active');
	}
});
