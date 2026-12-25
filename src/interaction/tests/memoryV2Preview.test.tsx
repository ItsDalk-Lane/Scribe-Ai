import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import type { MemoryV2WritePreview, MemoryV2WriteResult } from '../../orchestration/memoryV2/toolTypes';

configure({ getElementError: message => new Error(message ?? 'element not found') });

const preview: MemoryV2WritePreview = {
	id: 'pw_fixture_1', action: 'remember', quote: '记住并设为常驻：发布前先跑测试。',
	scope: 'workspace', text: '发布前先跑测试。', pin: true, targetId: null, expectedVersion: null,
	status: 'preview', expiresAt: Date.now() + 60_000, reason: '需要确认常驻',
};

void test('记忆 V2 写入预览在确认前明确未保存，确认与取消只提交一次', async t => {
	mockModalHost(t);
	const { MemoryV2WritePreviewContent } = await import('../memory/MemoryV2WritePreview');
	let confirmCalls = 0;
	let cancelCalls = 0;
	const actions = {
		confirm: async (): Promise<MemoryV2WriteResult> => {
			confirmCalls += 1;
			return { status: 'applied', id: 'M-1', v: 1, undo: 'u_1', reason: '' };
		},
		cancel: async (): Promise<MemoryV2WriteResult> => {
			cancelCalls += 1;
			return { status: 'cancelled', id: null, v: null, undo: null, reason: 'cancelled' };
		},
	};
	const view = renderInDom(t, <MemoryV2WritePreviewContent preview={preview} actions={actions} />);
	const initial = view.container.textContent ?? '';
	assert.match(initial, /尚未保存/u);
	assert.doesNotMatch(initial, /已保存并生效/u);
	assert.match(initial, /发布前先跑测试/u);
	assert.match(initial, /设为常驻/u);
	const pinChoice = within(view.container).getByRole('checkbox', { name: /设为常驻/u });
	dispatchInDom(() => fireEvent.click(pinChoice));
	const confirm = within(view.container).getByRole('button', { name: /确认保存/u });
	dispatchInDom(() => fireEvent.click(confirm));
	await waitFor(() => assert.match(view.container.textContent ?? '', /已保存并生效/u));
	assert.equal(confirmCalls, 1);
	assert.equal(cancelCalls, 0);
	dispatchInDom(() => fireEvent.click(within(view.container).getByRole('button', { name: /已保存/u })));
	assert.equal(confirmCalls, 1, '已保存后重复点击不再次提交');
});

void test('记忆 V2 写入预览取消后不保存，不把预览显示为已保存', async t => {
	mockModalHost(t);
	const { MemoryV2WritePreviewContent } = await import('../memory/MemoryV2WritePreview');
	let confirmCalls = 0;
	let cancelCalls = 0;
	const actions = {
		confirm: async (): Promise<MemoryV2WriteResult> => {
			confirmCalls += 1;
			return { status: 'applied', id: 'M-1', v: 1, undo: 'u_1', reason: '' };
		},
		cancel: async (): Promise<MemoryV2WriteResult> => {
			cancelCalls += 1;
			return { status: 'cancelled', id: null, v: null, undo: null, reason: 'cancelled' };
		},
	};
	const view = renderInDom(t, <MemoryV2WritePreviewContent preview={preview} actions={actions} />);
	dispatchInDom(() => fireEvent.click(within(view.container).getByRole('button', { name: /Cancel|取消/u })));
	await waitFor(() => assert.match(view.container.textContent ?? '', /已取消，未保存/u));
	assert.equal(cancelCalls, 1);
	assert.equal(confirmCalls, 0);
	assert.doesNotMatch(view.container.textContent ?? '', /已保存并生效/u);
});
