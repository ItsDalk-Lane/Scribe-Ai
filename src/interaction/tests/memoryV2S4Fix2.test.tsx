import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor, within } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import type { TimelineItem } from '../chatTimeline';
import type { MemoryV2WritePreview, MemoryV2WriteResult } from '../../orchestration/memoryV2/toolTypes';
import { makeService, ownerContext, tempDirectory, tempVault, workspaceObject, TEST_OWNER } from '../../orchestration/memoryV2/tests/fixtures';
import type { MemoryV2Context, MemoryV2TaskGrant } from '../../orchestration/memoryV2/types';

const RECIPIENT = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

void test('S4-FIX2-UI1：旧格式写入反馈只读，V2 写入反馈保留撤销', async t => {
	mockModalHost(t);
	const { MemoryFeedbackRow, memoryFeedbackFromTimeline } = await import('../components/MemoryFeedbackRow');
	const items = [
		{
			kind: 'tool', id: 'old-write',
			call: { id: 'old-write', name: 'WriteMemory', input: { action: 'remember' } },
			result: { callId: 'old-write', isError: false, content: JSON.stringify({ action: 'remember', status: 'active', entry: { id: 'entry-old', version: 2, status: 'active' }, operationId: 'op-old', versions: { 'entry-old': 2 } }) },
		},
		{
			kind: 'tool', id: 'v2-write',
			call: { id: 'v2-write', name: 'WriteMemory', input: { action: 'remember', quote: '记住：海外周报只列风险。', text: '海外周报只列风险。' } },
			result: { callId: 'v2-write', isError: false, content: JSON.stringify({ status: 'applied', id: 'M-10', v: 1, undo: 'u_abc123', reason: '' }) },
		},
	] as unknown as TimelineItem[];
	const entries = memoryFeedbackFromTimeline(items);
	const oldEntry = entries.find(entry => entry.entryId === 'entry-old');
	assert.ok(oldEntry, '旧格式反馈仍可只读展示');
	assert.equal(oldEntry.legacy, true, '旧格式写入反馈必须标记为旧格式只读');
	const actions = { open: () => {}, undo: async () => ({ ok: true }) };
	const view = renderInDom(t, <MemoryFeedbackRow entries={entries} workspacePath="/工作区/甲" actions={actions} legacyReadOnly />);
	const summary = within(view.container).getByRole('button', { name: /2 memory updates/u });
	dispatchInDom(() => fireEvent.click(summary));
	const rows = within(view.container).getAllByRole('button', { name: 'Undo' });
	assert.equal(rows.length, 1, '仅新格式 V2 反馈保留撤销按钮，旧反馈只读');
	const text = view.container.textContent ?? '';
	assert.match(text, /Saved to long-term memory/u);
	assert.equal(text.includes('u_abc123'), false);
});

void test('S4-FIX2-UI2：预览回执确认后按本地操作记录刷新反馈，撤销后旧凭据失效', async t => {
	mockModalHost(t);
	const { MemoryFeedbackRow, loadConversationMemoryFeedback } = await import('../components/MemoryFeedbackRow');
	const vault = await tempVault(t);
	const dir = await tempDirectory(t);
	const service = makeService(t, vault);
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const ctx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dir), conversationId: 'conv-feedback-fix2',
		taskId: 'task-feedback-fix2', targetVersion: 'tv-feedback-fix2', recipient: RECIPIENT,
	};
	const instruction = '记住并设为常驻：反馈刷新唯一文本 FIX2-FEEDBACK-6Z。';
	const grant: MemoryV2TaskGrant = await service.captureGrant(ownerContext(), {
		request: { conversationId: ctx.conversationId!, instruction, refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctx.workspace!, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
	});
	const previews: MemoryV2WritePreview[] = [];
	await service.write(ctx, { action: 'remember', quote: instruction, text: '反馈刷新唯一文本 FIX2-FEEDBACK-6Z。', pin: true },
		{ grant, instruction, userTexts: [instruction], onWritePreview: item => previews.push(item) });
	const previewId = previews[0]!.id;
	const token = service.allocateReceiptToken('WriteMemory');
	const previewResult: MemoryV2WriteResult = { status: 'preview', id: null, v: null, undo: null, reason: '需要确认常驻' };
	const descriptor = await service.issueWriteReceipt(ctx, token, previewResult, { grant, callId: 'call-feedback-fix2', pendingId: previewId });
	const delivery = {
		kind: 'memory-v2-receipts', after: 1, version: 1, group: 'feedback-group-fix2', part: 0, count: 1, receipts: [descriptor],
	};
	const conversations = {
		load: async () => ({ runs: [{ state: { taskId: ctx.taskId }, deliveries: [delivery] }] }),
	};
	const services = {
		settings: { memoryV2: { runtime: 'v2' }, memory: { enabled: false } },
		orchestration: { conversations },
		localState: { memoryScope: TEST_OWNER },
		memoryV2: service,
	} as never;
	const applied = await service.confirmWrite(ctx, previewId);
	assert.equal(applied.status, 'applied');
	const refreshed = await loadConversationMemoryFeedback(services, ctx.conversationId!);
	const entries = refreshed.get(ctx.taskId!) ?? [];
	const saved = entries.find(entry => entry.entryId === applied.id);
	assert.ok(saved, '确认后预览回执应按本地待办/操作记录刷新为已保存反馈');
	assert.equal(saved.action, 'remember');
	assert.equal(saved.undoable, true);
	assert.equal(saved.undoToken, applied.undo);
	const undone = await service.undoWriteToken(ctx, applied.undo!);
	assert.equal(undone.status, 'applied');
	const afterUndo = await loadConversationMemoryFeedback(services, ctx.conversationId!);
	const entryAfter = (afterUndo.get(ctx.taskId!) ?? []).find(entry => entry.entryId === applied.id);
	if (entryAfter) {
		assert.equal(entryAfter.undoable, false, '撤销后反馈不再可撤销');
		assert.equal(entryAfter.undoToken, undefined, '撤销后旧凭据不再提供给界面');
	}
	const view = renderInDom(t, <MemoryFeedbackRow entries={entryAfter ? [entryAfter] : []} workspacePath="/工作区/甲"
		actions={{ open: () => {}, undo: async () => ({ ok: true }) }} />);
	await waitFor(() => assert.equal(within(view.container).queryAllByRole('button', { name: 'Undo' }).length, 0));
});


void test('S4-FIX2-UI3：原任务面板调用深度结果接口显示状态与最小事实，并订阅深度变更', async t => {
	mockModalHost(t);
	const { DeepMemoryPanel } = await import('../memoryV2/DeepMemoryPanel');
	let listener: ((change: { kind: string; conversationId?: string; taskId?: string }) => void) | undefined;
	let listCalls = 0;
	let resultCalls = 0;
	const contextCalls: { taskId?: string }[] = [];
	const jobs = [{
		id: 'dj_panel_fix2', status: 'done' as const, goal: 'apply' as const, createdAt: 1, updatedAt: 2,
		conversationId: 'conv-panel', taskId: 'task-panel',
	}];
	const result = {
		status: 'ok' as const,
		analysis: { selected: ['M-1'], facts: [{ text: '面板可见事实-FIX2-PANEL-9K', ids: ['M-1'] }], inferences: [], gaps: [], advice: '' },
		cards: [{ id: 'M-1', recordId: 'M-1', version: 1, scope: 'workspace' as const, text: '卡片短文-FIX2-PANEL-CARD', when: '', at: null, refs: ['U1'], title: '卡片', order: 0, sourceFingerprints: [] }],
	};
	const fakeService = {
		listDeepJobs: async (context: { taskId?: string }) => { listCalls += 1; contextCalls.push(context); return jobs; },
		getDeepJobResult: async () => { resultCalls += 1; return result; },
		subscribe: (fn: (change: { kind: string; conversationId?: string; taskId?: string }) => void) => { listener = fn; return () => { listener = undefined; }; },
	};
	const services = {
		app: { vault: { adapter: { getBasePath: () => '/vault' } } },
		localState: { memoryScope: TEST_OWNER },
		memoryV2: fakeService,
	} as never;
	const view = renderInDom(t, <DeepMemoryPanel services={services} conversationId="conv-panel" taskId="task-panel" {...({ chatWorkspace: { mode: 'vault', path: '/vault' } })} />);
	await waitFor(() => assert.match(view.container.textContent ?? '', /面板可见事实-FIX2-PANEL-9K/u));
	assert.ok(listCalls >= 1, '产品面板必须调用 listDeepJobs');
	assert.ok(resultCalls >= 1, '产品面板必须调用 getDeepJobResult');
	assert.equal(contextCalls.at(-1)?.taskId, 'task-panel');
	assert.match(view.container.textContent ?? '', /Deep recall status: Finished/u);
	assert.ok(listener, '面板必须订阅深度变更');
	const before = listCalls;
	listener?.({ kind: 'deep', taskId: 'task-panel' });
	await waitFor(() => assert.ok(listCalls > before));
	assert.match(view.container.textContent ?? '', /卡片短文-FIX2-PANEL-CARD/u);
});
