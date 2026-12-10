import { testWindow } from '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import timers from 'node:timers';
import { EditorView } from '@codemirror/view';
import type { CompletionService, CompletionResult } from '../../orchestration/completion/pipeline';
import { normalizeCompletionSettings } from '../../orchestration/completion/settings';
import { mockModalHost } from './modalHost';

void test('自动补全等最后一次修改满 500ms，忽略迟到响应，接受后重新计时', async (t) => {
	mockModalHost(t);
	const { completionExtension } = await import('../completionEditor');
	t.mock.timers.enable({ apis: ['setTimeout'] });
	t.mock.method(testWindow, 'setTimeout', timers.setTimeout);
	t.mock.method(testWindow, 'clearTimeout', timers.clearTimeout);
	const tick = (ms: number) => t.mock.timers.tick(ms);
	const config = normalizeCompletionSettings({ enabled: true });
	const calls: {
		doc: string;
		signal?: AbortSignal;
		resolve: (result: CompletionResult) => void;
	}[] = [];
	const service: CompletionService = {
		available: () => true,
		canUsePromptModel: () => false,
		metrics: () => ({ total: 0, lengthShare: 0, cacheHitRate: 0, medianMs: 0, p95Ms: 0, discards: [] }),
		subscribe: () => () => {},
		request: ({ doc }, signal) => new Promise((resolve) => calls.push({ doc, signal, resolve })),
	};
	const parent = testWindow.document.body as unknown as HTMLElement;
	const view = new EditorView({ parent, doc: '编辑器正文', extensions: completionExtension(service, () => config) });
	t.after(() => view.destroy());
	view.focus();
	assert.equal(view.hasFocus, true);
	const edit = (text: string) => {
		const from = view.state.doc.length;
		view.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length } });
	};
	const tab = () => view.contentDOM.dispatchEvent(new testWindow.KeyboardEvent('keydown', {
		key: 'Tab', bubbles: true, cancelable: true,
	}) as unknown as Event);
	const ghost = () => view.dom.querySelector('.scribe-completion-ghost')?.textContent;
	const respond = async (index: number, text: string) => {
		calls[index]!.resolve({ ok: true, text, meta: { elapsedMs: 0 } });
		await Promise.resolve();
	};

	edit('一');
	tick(500);
	assert.equal(calls.length, 0);
	tab();
	assert.equal(calls.length, 1);
	config.autoTrigger = true;
	edit('二');
	tick(300);
	edit('三');
	tick(499);
	await respond(0, '旧的手动结果');
	assert.equal(calls[0]!.signal?.aborted, true);
	assert.equal(calls.length, 1);
	assert.equal(ghost(), undefined);
	tick(1);
	assert.equal(calls.length, 2);
	assert.equal(calls[1]!.doc, '编辑器正文一二三');

	edit('四');
	tick(500);
	assert.equal(calls.length, 3);
	await respond(2, '，这是新建议。');
	await respond(1, '迟到的自动结果');
	assert.equal(ghost(), '，这是新建议。');
	tab();
	assert.equal(view.state.doc.toString(), '编辑器正文一二三四，这是新建议。');
	assert.equal(ghost(), undefined);
	tick(499);
	assert.equal(calls.length, 3);
	tick(1);
	assert.equal(calls.length, 4);
	assert.equal(calls[3]!.doc, view.state.doc.toString());
});
