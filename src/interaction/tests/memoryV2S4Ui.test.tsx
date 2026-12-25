import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor, within } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import type { MemoryV2WritePreview, MemoryV2WriteResult } from '../../orchestration/memoryV2/toolTypes';
import type { TimelineItem } from '../chatTimeline';

void test('S4-FIX1-UI1：写入预览展示范围、容量与超额，明确勾选共享和常驻，关闭弹窗即取消待办', async t => {
	mockModalHost(t);
	const { MemoryV2WritePreviewContent, openMemoryV2WritePreview } = await import('../memory/MemoryV2WritePreview');
	const preview: MemoryV2WritePreview = {
		id: 'pw_fix1_1', action: 'remember', quote: '记住并共享：发布前先跑测试。', scope: 'personal',
		scopeDescription: '本库全部工作区共享', text: '发布前先跑测试。', pin: true, targetId: null, expectedVersion: null,
		status: 'preview', expiresAt: Date.now() + 60_000, reason: '需要确认共享与常驻',
		estimatedTokens: 120, residentBudgetTokens: 100, residentUsedTokens: 50, wouldExceedBudget: true,
	};
	let confirmCalls = 0;
	const actions = {
		confirm: async (): Promise<MemoryV2WriteResult> => {
			confirmCalls += 1;
			return { status: 'applied', id: 'M-1', v: 1, undo: 'u_1', reason: '' };
		},
		cancel: async (): Promise<MemoryV2WriteResult> => ({ status: 'cancelled', id: null, v: null, undo: null, reason: 'cancelled' }),
	};
	const view = renderInDom(t, <MemoryV2WritePreviewContent preview={preview} actions={actions} />);
	const text = view.container.textContent ?? '';
	assert.match(text, /可见范围：本库全部工作区共享/u);
	assert.match(text, /预计占用：120 Token/u);
	assert.match(text, /常驻预算 100 Token/u);
	assert.match(text, /超出当前常驻预算/u);
	const shared = within(view.container).getByRole('checkbox', { name: /我明确选择共享到本库全部工作区/u });
	const pin = within(view.container).getByRole('checkbox', { name: /我明确选择设为常驻/u });
	const confirm = within(view.container).getByRole<HTMLButtonElement>('button', { name: /确认保存/u });
	assert.equal(confirm.disabled, true, '未明确选择共享与常驻前不能确认');
	dispatchInDom(() => fireEvent.click(shared));
	assert.equal(confirm.disabled, true);
	dispatchInDom(() => fireEvent.click(pin));
	assert.equal(confirm.disabled, false);
	dispatchInDom(() => fireEvent.click(confirm));
	await waitFor(() => assert.equal(confirmCalls, 1));
	let cancelCalls = 0;
	const plugin = {
		app: {
			modalHost: document.body,
			scope: { register: () => ({}) },
			keymap: { register: () => ({}) },
		},
	} as never;
	const modal = openMemoryV2WritePreview(plugin, preview, {
		confirm: async () => ({ status: 'applied', id: 'M-2', v: 1, undo: 'u_2', reason: '' }),
		cancel: async () => { cancelCalls += 1; return { status: 'cancelled', id: null, v: null, undo: null, reason: 'cancelled' }; },
	});
	modal.close();
	await waitFor(() => assert.equal(cancelCalls, 1, '关闭弹窗必须取消尚未确认的待办'));
});

void test('S4-FIX1-UI2：聊天反馈解析新写入回执字段，仅 applied 显示，撤销绑定本地凭据；旧格式反馈只读', async t => {
	mockModalHost(t);
	const { MemoryFeedbackRow, memoryFeedbackFromTimeline } = await import('../components/MemoryFeedbackRow');
	const items = [
		{
			kind: 'tool', id: 'v2-remember',
			call: { id: 'v2-remember', name: 'WriteMemory', input: { action: 'remember', quote: '记住：海外周报只列风险。', text: '海外周报只列风险。' } },
			result: { callId: 'v2-remember', isError: false, content: JSON.stringify({ status: 'applied', id: 'M-10', v: 1, undo: 'u_abc123', reason: '' }) },
		},
		{
			kind: 'tool', id: 'v2-preview',
			call: { id: 'v2-preview', name: 'WriteMemory', input: { action: 'remember', quote: '记住并设为常驻', text: '常驻规则' } },
			result: { callId: 'v2-preview', isError: false, content: JSON.stringify({ status: 'preview', id: null, v: null, undo: null, reason: '需要确认常驻' }) },
		},
		{
			kind: 'tool', id: 'v2-forget',
			call: { id: 'v2-forget', name: 'WriteMemory', input: { action: 'forget', quote: '忘记这条风险规则', id: 'M-11', expectedVersion: 2 } },
			result: { callId: 'v2-forget', isError: false, content: JSON.stringify({ status: 'applied', id: 'M-11', v: 3, undo: 'u_def456', reason: '' }) },
		},
		{
			kind: 'tool', id: 'old-write',
			call: { id: 'old-write', name: 'WriteMemory', input: { action: 'remember' } },
			result: { callId: 'old-write', isError: false, content: JSON.stringify({ action: 'remember', status: 'active', entry: { id: 'entry-old', version: 2, status: 'active' }, operationId: 'op-old', versions: { 'entry-old': 2 } }) },
		},
	] as unknown as TimelineItem[];
	const entries = memoryFeedbackFromTimeline(items);
	assert.deepEqual(entries.map(entry => ({
		action: entry.action, entryId: entry.entryId, version: entry.version, undoToken: entry.undoToken,
		operationId: entry.operationId, removed: entry.removed, legacy: entry.legacy,
	})), [
		{ action: 'remember', entryId: 'M-10', version: 1, undoToken: 'u_abc123', operationId: undefined, removed: false, legacy: undefined },
		{ action: 'forget', entryId: 'M-11', version: 3, undoToken: 'u_def456', operationId: undefined, removed: true, legacy: undefined },
		{ action: 'remember', entryId: 'entry-old', version: 2, undoToken: undefined, operationId: 'op-old', removed: false, legacy: true },
	]);
	assert.equal(entries.some(entry => entry.action === 'preview' || entry.pending), false, '非 applied 不产生完成进度');
	const undone: { entryId?: string; undoToken?: string; operationId?: string; versions?: Record<string, number | null> }[] = [];
	const actions = {
		open: () => {},
		undo: async (binding: { entryId?: string; undoToken?: string; operationId?: string; versions?: Record<string, number | null> }) => {
			undone.push(binding);
			return { ok: true };
		},
	};
	const view = renderInDom(t, <MemoryFeedbackRow entries={entries} workspacePath="/工作区/甲" actions={actions} legacyReadOnly />);
	const summary = within(view.container).getByRole('button', { name: /3 memory updates/u });
	dispatchInDom(() => fireEvent.click(summary));
	const undos = within(view.container).getAllByRole('button', { name: 'Undo' });
	assert.equal(undos.length, 2, '旧格式反馈只读，仅新格式 V2 反馈显示撤销');
	dispatchInDom(() => fireEvent.click(undos[0]!));
	await waitFor(() => assert.deepEqual(undone[0], { entryId: 'M-10', undoToken: 'u_abc123' }));
	const text = view.container.textContent ?? '';
	assert.match(text, /Saved to long-term memory/u);
	assert.match(text, /Removed from long-term memory/u);
	assert.equal(text.includes('u_abc123'), false, '反馈不展示撤销凭据');
});
