import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import type { TimelineItem } from '../chatTimeline';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

configure({ getElementError: message => new Error(message ?? 'element not found') });

void test('对话中的长期记忆反馈只显示操作、链接详情并可撤销，不携带记忆正文', async (t) => {
	mockModalHost(t);
	const { MemoryFeedbackRow, memoryFeedbackFromTimeline, memoryFeedbackFromRecallTrace, memoryFeedbackFromRetroEvents } = await import('../components/MemoryFeedbackRow');
	const items = [
		{
			kind: 'tool', id: 'saved', call: { id: 'saved', name: 'WriteMemory', input: { action: 'remember' } },
			result: { callId: 'saved', isError: false, content: JSON.stringify({ action: 'remember', status: 'active', id: 'entry-1', operationId: 'op-saved', versions: { 'entry-1': 1 }, entry: { id: 'entry-1', version: 1, status: 'active', title: '隐藏的标题不应出现', summary: '隐藏摘要' } }) },
		},
		{
			kind: 'tool', id: 'forgot', call: { id: 'forgot', name: 'WriteMemory', input: { action: 'forget' } },
			result: { callId: 'forgot', isError: false, content: JSON.stringify({ action: 'forget', status: 'deleted', id: 'entry-2', operationId: 'op-forgot', versions: { 'entry-2': 3 }, entry: { id: 'entry-2', version: 3, status: 'deleted' } }) },
		},
		{
			kind: 'tool', id: 'failed', call: { id: 'failed', name: 'WriteMemory', input: { action: 'remember' } },
			result: { callId: 'failed', isError: true, content: JSON.stringify({ action: 'remember', entry: { id: 'entry-3' } }) },
		},
		{
			kind: 'tool', id: 'skipped', call: { id: 'skipped', name: 'WriteMemory', input: { action: 'remember' } }, skipped: true,
			result: { callId: 'skipped', isError: false, content: JSON.stringify({ action: 'remember', id: 'entry-4' }) },
		},
		{
			kind: 'tool', id: 'search', call: { id: 'search', name: 'SearchMemory', input: { query: 'x' } },
			result: { callId: 'search', isError: false, content: JSON.stringify({ memories: [] }) },
		},
	] as unknown as TimelineItem[];
	const entries = memoryFeedbackFromTimeline(items);
	assert.deepEqual(entries.map(entry => ({ action: entry.action, entryId: entry.entryId, removed: entry.removed, operationId: entry.operationId, versions: entry.versions })), [
		{ action: 'remember', entryId: 'entry-1', removed: false, operationId: 'op-saved', versions: { 'entry-1': 1 } },
		{ action: 'forget', entryId: 'entry-2', removed: true, operationId: 'op-forgot', versions: { 'entry-2': 3 } },
	]);
	// 真实召回只算被采用的条目；复盘反馈区分已更新与待确认，且不复制任何正文。
	const recall = memoryFeedbackFromRecallTrace('task-1', [
		{ origin: 'experience', id: 'entry-9', version: 2, fileHash: 'h', category: 'experience', scope: { kind: 'global' }, selected: true, score: 0.9 },
		{ origin: 'experience', id: 'entry-unused', version: 1, fileHash: 'h', category: 'experience', scope: { kind: 'global' }, selected: false, reason: 'budget' },
	]);
	assert.deepEqual(recall.map(entry => [entry.action, entry.entryId, entry.used]), [['recall', 'entry-9', true]]);
	const review = memoryFeedbackFromRetroEvents([{
		id: 'retro-1', at: 1, conversationId: 'c', taskId: 't', workspacePath: '/工作区/甲', saved: 1, duplicates: 1,
		entries: [
			{ id: 'entry-a', version: 2, status: 'active', pending: false, operationId: 'op-review-a', versions: { 'entry-a': 2 } },
			{ id: 'entry-b', version: 1, status: 'pending', pending: true, operationId: 'op-review-b', versions: { 'entry-b': 1 } },
		],
	}]);
	assert.deepEqual(review.map(entry => [entry.action, entry.entryId, entry.pending, entry.operationId]), [
		['review-updated', 'entry-a', false, 'op-review-a'], ['review-pending', 'entry-b', true, 'op-review-b'],
	]);
	const opened: [string | undefined, string][] = [];
	const undone: [{ entryId?: string; operationId?: string; versions?: Record<string, number | null> }, string][] = [];
	let undoResult: { ok: boolean; message?: string } = { ok: true };
	const actions = {
		open: (entryId: string | undefined, workspacePath: string) => { opened.push([entryId, workspacePath]); },
		undo: async (binding: { entryId?: string; operationId?: string; versions?: Record<string, number | null> }, workspacePath: string) => {
			undone.push([binding, workspacePath]);
			return undoResult;
		},
	};
	const view = renderInDom(t, <MemoryFeedbackRow entries={entries} workspacePath="/工作区/甲" actions={actions} />);
	const collapsedText = view.container.textContent ?? '';
	assert.doesNotMatch(collapsedText, /隐藏的标题|隐藏摘要|entry-1|entry-2|Saved to long-term memory/u, '折叠摘要不展开逐条正文');
	// 多条反馈默认折叠为计数，展开后才显示逐条详情与撤销。
	assert.equal(within(view.container).queryAllByRole('button', { name: 'View details' }).length, 0);
	const summary = within(view.container).getByRole('button', { name: /2 memory updates · used 0 · updated 2 · pending 0/u });
	assert.equal(summary.getAttribute('aria-expanded'), 'false');
	dispatchInDom(() => fireEvent.click(summary));
	assert.equal(summary.getAttribute('aria-expanded'), 'true');
	const details = within(view.container).getAllByRole('button', { name: 'View details' });
	assert.equal(details.length, 2);
	const text = view.container.textContent ?? '';
	assert.match(text, /Saved to long-term memory/u);
	assert.match(text, /Removed from long-term memory/u);
	assert.doesNotMatch(text, /隐藏的标题|隐藏摘要|entry-1|entry-2/u, '反馈不把隐藏正文写进正常消息区');
	dispatchInDom(() => fireEvent.click(details[0]!));
	assert.deepEqual(opened, [['entry-1', '/工作区/甲']]);
	const undos = within(view.container).getAllByRole('button', { name: 'Undo' });
	dispatchInDom(() => fireEvent.click(undos[0]!));
	await waitFor(() => assert.deepEqual(undone, [[{ entryId: 'entry-1', operationId: 'op-saved', versions: { 'entry-1': 1 } }, '/工作区/甲']]));
	await waitFor(() => assert.match(document.body.textContent ?? '', /The last long-term memory change was undone\./u));
	// 撤销失败给出原因，不静默吞掉。
	undoResult = { ok: false, message: '已有更新的记忆更改，没有撤销。' };
	dispatchInDom(() => fireEvent.click(undos[1]!));
	await waitFor(() => assert.deepEqual(undone[1], [{ entryId: 'entry-2', operationId: 'op-forgot', versions: { 'entry-2': 3 } }, '/工作区/甲']));
	await waitFor(() => assert.match(document.body.textContent ?? '', /已有更新的记忆更改，没有撤销。/u));
	// 只读历史视图不显示撤销按钮。
	const readOnly = renderInDom(t, <MemoryFeedbackRow entries={entries} workspacePath="/工作区/甲" actions={actions} canUndo={false} />);
	assert.equal(within(readOnly.container).queryAllByRole('button', { name: 'View details' }).length, 0);
	dispatchInDom(() => fireEvent.click(within(readOnly.container).getByRole('button', { name: /2 memory updates/u })));
	assert.equal(within(readOnly.container).queryAllByRole('button', { name: 'Undo' }).length, 0);
	assert.equal(within(readOnly.container).getAllByRole('button', { name: 'View details' }).length, 2);
	// 召回与复盘反馈可显示、可打开详情；没有操作编号的召回不显示撤销。
	const extra = renderInDom(t, <MemoryFeedbackRow entries={[...recall, ...review]} workspacePath="/工作区/甲" actions={actions} />);
	const extraText = extra.container.textContent ?? '';
	assert.match(extraText, /3 memory updates · used 1 · updated 1 · pending 1/u);
	assert.doesNotMatch(extraText, /Used long-term memory|Updated long-term memory|Update needs confirmation/u);
	assert.equal(within(extra.container).queryAllByRole('button', { name: 'Undo' }).length, 0);
	assert.equal(within(extra.container).queryAllByRole('button', { name: 'View details' }).length, 0);
	dispatchInDom(() => fireEvent.click(within(extra.container).getByRole('button', { name: /3 memory updates/u })));
	const expandedText = extra.container.textContent ?? '';
	assert.match(expandedText, /Used long-term memory/u);
	assert.match(expandedText, /Updated long-term memory/u);
	assert.match(expandedText, /Update needs confirmation/u);
	assert.doesNotMatch(expandedText, /entry-a|entry-b|entry-9|entry-unused/u);
	assert.equal(within(extra.container).getAllByRole('button', { name: 'Undo' }).length, 2);
	assert.equal(within(extra.container).getAllByRole('button', { name: 'View details' }).length, 3);
});
void test('轻量反馈只读内存召回索引与复盘事件，不打开聊天重读轨迹正文，未启用记忆时不读取', async (t) => {
	const { loadConversationMemoryFeedback } = await import('../components/MemoryFeedbackRow');
	const { createConversationStore } = await import('../../orchestration/storage/conversationStore');
	const { normalizeSettings } = await import('../../orchestration/settings/defaults');
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'scribe-feedback-trace-')));
	t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => undefined));
	const conversations = createConversationStore(join(directory, '.scribe-ai', 'conversations'));
	await conversations.append('conv-trace', [
		{ type: 'start', task: { id: 'task-trace', status: 'pending', createdAt: 1, updatedAt: 1,
			request: { conversationId: 'conv-trace', instruction: '查询长期记忆', refs: [] } }, model: { providerId: 'p', model: 'm' } },
		{ type: 'request', taskId: 'task-trace', snapshot: {
			taskId: 'task-trace', requestId: 'req-1', attempt: 0, send: 0, at: 2, providerId: 'p', model: 'm',
			api: 'openai-completions', baseUrl: 'https://model.example/v1', address: 'https://model.example/v1/chat', method: 'POST',
			headers: {}, source: 'wire', body: {}, bodyBytes: 2,
			memoryTrace: [{ origin: 'experience', id: 'entry-from-trace-should-not-read', version: 1, fileHash: 'h', category: 'experience', scope: { kind: 'global' }, selected: true }],
		} },
		{ type: 'finish', taskId: 'task-trace', status: 'done', turn: 1, finishedAt: 3 },
	]);
	// 读取完整轨迹详情会试图打开请求正文与附件；新实现绝不能在聊天渲染时调用它。
	let fullTraceReads = 0;
	const traces = conversations.modelTraces!;
	conversations.modelTraces = {
		list: traces.list.bind(traces),
		read: async () => { fullTraceReads += 1; throw new Error('不应读取完整轨迹'); },
	};
	const settings = normalizeSettings(null);
	settings.memory = { enabled: true };
	let retroReads = 0;
	const services = {
		settings,
		orchestration: { conversations },
		longTermMemory: {
			recallFeedback: (conversationId: string) => conversationId === 'conv-trace' ? [{
				taskId: 'task-trace', entries: [{ id: 'entry-used', version: 2 }],
			}] : [],
		},
		memoryRetrospective: {
			feedback: async (conversationId?: string) => {
				retroReads += 1;
				return conversationId === 'conv-trace' ? [{
					id: 'retro-fb', at: 4, conversationId: 'conv-trace', taskId: 'task-trace', workspacePath: '/vault', saved: 1, duplicates: 1,
					entries: [
						{ id: 'entry-review', version: 1, status: 'active', pending: false, operationId: 'op-r', versions: { 'entry-review': 1 } },
						{ id: 'entry-pending', version: 1, status: 'pending', pending: true, operationId: 'op-p', versions: { 'entry-pending': 1 } },
					],
				}] : [];
			},
		},
	};
	const feedback = await loadConversationMemoryFeedback(services as never, 'conv-trace');
	const entries = feedback.get('task-trace') ?? [];
	assert.deepEqual(entries.map(entry => [entry.action, entry.entryId, entry.pending ?? false]), [
		['recall', 'entry-used', false],
		['review-updated', 'entry-review', false],
		['review-pending', 'entry-pending', true],
	]);
	assert.equal(entries.some(entry => entry.entryId === 'entry-from-trace-should-not-read'), false, '未采用/未缓存条目不显示为已使用');
	assert.equal(fullTraceReads, 0, '聊天反馈不得打开完整请求轨迹');
	assert.equal(retroReads, 1, '仅在记忆启用时读取一次当前会话的复盘反馈');
	assert.doesNotMatch(JSON.stringify(feedback), /隐藏摘要|隐藏标题|原话正文/u, '反馈元数据不包含任何记忆或历史正文');
	// 关闭记忆后既不读复盘反馈，也不读完整轨迹。
	settings.memory = { enabled: false };
	const disabled = await loadConversationMemoryFeedback(services as never, 'conv-trace');
	assert.equal(disabled.size, 0);
	assert.equal(retroReads, 1);
	assert.equal(fullTraceReads, 0);
});
