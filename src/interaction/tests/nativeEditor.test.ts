import { testWindow } from '../../ui/tests/domWindow';
import { createHostButton } from '../../ui/host/nativeControls';
import { StateEffect, StateField } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { configure, getConfig, waitFor } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App, TFile, Vault, WorkspaceLeaf } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import type { CompletionInput } from '../../orchestration/completion/context';
import type { CompletionService } from '../../orchestration/completion/pipeline';
import { normalizeCompletionSettings } from '../../orchestration/completion/settings';
import { createAnnotations } from '../../orchestration/annotations/service';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { mockModalHost } from './modalHost';

const file = (path: string): TFile => {
	const name = path.split('/').at(-1)!;
	return {
		path, name, basename: name.replace(/\.[^.]*$/u, ''), extension: name.match(/\.([^.]+)$/u)?.[1] ?? '',
		parent: null, vault: {} as Vault, stat: { ctime: 0, mtime: 0, size: 0 },
	};
};
const changeFile = StateEffect.define<TFile | null>();
const info = StateField.define<{ file: TFile | null }>({
	create: () => ({ file: null }),
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(changeFile)) return { file: effect.value };
		return value;
	},
});

function host(t: TestContext) {
	mockModalHost(t);
	const config = getConfig();
	configure({ getElementError: message => new Error(message ?? 'Unexpected editor DOM') });
	t.after(() => configure(config));
	const obsidian = createRequire(__filename)('obsidian') as Record<string, unknown>;
	obsidian.editorInfoField = info;
	const root = document.body.createDiv();
	t.after(() => root.remove());
	return root;
}

void test('第三方原生文本视图按本窗文件显示选区工具栏，评论和备注在重开、跳转后保留原始代码', async t => {
	const root = host(t);
	const { quickActionEditor } = await import('../quickActions/editor');
	const { fileViewEditor, isNativeFileView } = await import('../nativeEditor');
	const { selectionTarget, selectionMatches } = await import('../quickActions/selection');
	const { annotationEditor, saveSelectionAs } = await import('../annotations/editor');
	const { openAnnotation, readAnnotationNote } = await import('../annotations/navigation');
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'scribe-native-editor-')));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const source = file('sample.unlisted');
	const other = file('other.md');
	const code = 'let value = a ** b ** c;\n';
	await writeFile(join(dir, source.path), code);
	const storage = join(dir, 'annotations.json');
	const settings = normalizeSettings(null);
	let scrolled = false;
	const leaf = { view: { file: source, getViewType: () => 'plugin-text', addAction: () => {}, contentEl: root,
		editor: { getValue: () => view.state.doc.toString(), offsetToPos: (n: number) => n,
			setSelection: (a: number, b: number) => view.dispatch({ selection: { anchor: a, head: b } }),
			scrollIntoView: () => { scrolled = true; } } } };
	const app = {
		vault: { configDir: 'custom-config', adapter: { getBasePath: () => dir }, getFileByPath: (path: string) => path === source.path ? source : other },
		workspace: { getActiveFile: () => other, iterateAllLeaves: (visit: (leaf: unknown) => void) => visit(leaf), revealLeaf: () => {} },
	} as unknown as App;
	const annotations = createAnnotations(app, settings, storage);
	await annotations.load();
	t.after(() => annotations.dispose());
	const plugin = { app, services: { settings, annotations }, register: () => {}, subscribeSettings: () => () => {} } as unknown as ScribeAiPlugin;
	const extensions = [info.init(() => ({ file: source })), quickActionEditor(plugin), annotationEditor(plugin)];
	const view: EditorView = new EditorView({ parent: root, doc: code, extensions });
	t.after(() => view.destroy());
	t.mock.method(view, 'coordsAtPos', () => new testWindow.DOMRect(80, 90, 1, 20));
	view.focus();
	view.dispatch({ selection: { anchor: 14, head: 21 } });
	const embedded = { ...leaf.view, editor: undefined } as unknown as WorkspaceLeaf['view'];
	assert.ok(isNativeFileView(embedded));
	assert.equal(fileViewEditor(embedded)?.getValue(), code);
	const target = selectionTarget(plugin, view)!;
	assert.equal(target.path, source.path);
	assert.equal(target.text, '** b **');
	await waitFor(() => assert.ok(document.querySelector('.scribe-quick-toolbar')), { timeout: 1500 });
	for (const kind of ['comment', 'remark'] as const) assert.ok(await saveSelectionAs(view, kind, kind, target));
	await Promise.resolve();
	assert.equal(view.dom.querySelectorAll('.scribe-annotation-icon').length, 2);
	await annotations.flush();
	const reopened = createAnnotations(app, settings, storage);
	t.after(() => reopened.dispose());
	const replayHost = document.body.createDiv();
	t.after(() => replayHost.remove());
	const replay = new EditorView({ parent: replayHost, doc: code, extensions: [
		info.init(() => ({ file: source })),
		annotationEditor({ ...plugin, services: { settings, annotations: reopened } } as unknown as ScribeAiPlugin),
	] });
	t.after(() => replay.destroy());
	assert.ok(await reopened.load());
	assert.deepEqual(reopened.recordsOf(source.path).map(r => [r.kind, r.plain]), [['comment', target.text], ['remark', target.text]]);
	await waitFor(() => assert.equal(replay.dom.querySelectorAll('.scribe-annotation-icon').length, 2));
	view.dispatch({ changes: { from: 0, insert: '// changed\n' } });
	assert.equal(await readAnnotationNote(app, source), '// changed\n' + code);
	assert.ok(await openAnnotation(plugin, annotations.recordsOf(source.path)[0]!));
	assert.equal(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to), target.text);
	assert.ok(scrolled);
	view.dispatch({ effects: changeFile.of(other) });
	assert.equal(selectionMatches(plugin, view, target), false);
	assert.equal(isNativeFileView(embedded), false);
	view.dispatch({ effects: changeFile.of(file('custom-config/test.txt')) });
	assert.equal(selectionTarget(plugin, view), undefined);
	await waitFor(() => assert.equal(Boolean(document.querySelector('.scribe-quick-toolbar')), false));
});

void test('非 Markdown 自动和手动补全按文件格式请求，切到敏感文件时原按键归还编辑器', async t => {
	const root = host(t);
	const { completionExtension } = await import('../completionEditor');
	const config = normalizeCompletionSettings({ enabled: true, autoTrigger: true });
	const calls: CompletionInput[] = [];
	const service = {
		available: () => true,
		request: async (input: CompletionInput) => { calls.push(input); return { ok: true, text: 'value', meta: { elapsedMs: 0 } }; },
	} as unknown as CompletionService;
	const app = { vault: { configDir: 'custom-config' } } as App;
	const view = new EditorView({ parent: root, doc: 'key: ', extensions: [info.init(() => ({ file: file('config.yaml') })), completionExtension(service, () => config, app)] });
	t.after(() => view.destroy());
	const tab = () => view.contentDOM.dispatchEvent(new testWindow.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }) as unknown as Event);
	view.focus();
	view.dispatch({ changes: { from: 5, insert: 'a' }, selection: { anchor: 6 } });
	await waitFor(() => assert.equal(calls.length, 1), { timeout: 1500 });
	assert.deepEqual(calls[0]?.format, { kind: 'code', syntax: 'yaml' });
	view.dispatch({ effects: changeFile.of(file('README')) });
	assert.equal(tab(), false);
	assert.deepEqual(calls[1]?.format, { kind: 'text' });
	for (const path of ['.env.local', 'id_rsa', 'keys/site.pem', 'custom-config/config.json']) {
		view.dispatch({ effects: changeFile.of(file(path)), changes: { from: 0, insert: 'x' } });
		assert.equal(tab(), true);
	}
	await new Promise(resolve => window.setTimeout(resolve, 570));
	assert.equal(calls.length, 2);
	assert.equal(Boolean(root.querySelector('.scribe-completion-ghost')), false);
});

void test('敏感资料每次主动发送都需确认，取消和关闭阻止发送，普通文件不弹窗', async t => {
	const root = host(t);
	const { confirmEditorSend } = await import('../editorSend');
	const app = { modalHost: root } as unknown as App;
	await confirmEditorSend(app, 'public.txt');
	assert.equal(root.childElementCount, 0);
	const pending = confirmEditorSend(app, 'app/.env');
	assert.match(root.textContent, /app\/\.env/u);
	root.querySelector<HTMLButtonElement>('button')!.click();
	await assert.rejects(pending);
	const next = confirmEditorSend(app, 'app/.env');
	root.querySelector<HTMLButtonElement>('.mod-warning')!.click();
	await next;
	const abort = new AbortController();
	const last = confirmEditorSend(app, 'app/.env', abort.signal);
	abort.abort();
	await assert.rejects(last);
	assert.equal(root.childElementCount, 0);
});

void test('第三方原生文件视图和 Markdown 同时提供对话与历史，切换、卸载不重复加按钮，非文本视图不显示', async t => {
	const root = host(t);
	const { NoteDialogs } = await import('../noteDialogs');
	const events = new Map<string, () => void>();
	const on = (name: string, handler: () => void) => events.set(name, handler);
	const cleanup: (() => void)[] = [];
	const leaf = (name: string, type: string, editor: boolean) => {
		const containerEl = root.createDiv({ cls: 'view-header' });
		return { view: { file: file(name), getViewType: () => type, contentEl: containerEl, containerEl,
			editor: editor ? { getValue() {}, setSelection() {}, offsetToPos() {}, scrollIntoView() {} } : undefined,
			addAction(icon: string, title: string, click: () => void) {
				const button = createHostButton(containerEl, 'view-action');
				button.textContent = title;
				button.dataset.icon = icon;
				button.onclick = click;
				return button;
			} } };
	};
	const text = leaf('a/sample', 'custom-view', true);
	const md = leaf('b/sample.md', 'markdown', true);
	const media = leaf('photo.jpg', 'image', false);
	const views = [text, md, media];
	const app = { scope: {}, keymap: { pushScope() {}, popScope() {} },
		vault: { configDir: 'custom-config', on, adapter: { getBasePath: () => '/vault' } }, workspace: {
		on, onLayoutReady: (handler: () => void) => handler(), iterateAllLeaves: (visit: (leaf: WorkspaceLeaf) => void) => views.forEach(l => visit(l as unknown as WorkspaceLeaf)),
	} };
	const noteDialogIds = t.mock.fn((path: string) => path === 'a/sample' ? ['linked'] : []);
	const release = t.mock.fn();
	const sessions = {
		activity: { subscribeIndex: () => release },
		listConversations: async () => [{ id: 'linked', kind: 'dialog', title: 'Linked chat', updatedAt: 1 }],
	};
	const plugin = { app, services: { localState: { noteDialogIds }, orchestration: { sessions } },
		register: (fn: () => void) => cleanup.push(fn), registerEvent: () => {} } as unknown as ScribeAiPlugin;
	const dialogs = new NoteDialogs(plugin);
	const open = t.mock.method(dialogs, 'open', () => {});
	dialogs.register();
	events.get('layout-change')!();
	assert.equal(root.querySelectorAll('button').length, 4);
	assert.equal(media.view.containerEl.childElementCount, 0);
	const history = text.view.containerEl.querySelector<HTMLButtonElement>('[data-icon="history"]')!;
	const chat = text.view.containerEl.querySelector<HTMLButtonElement>('[data-icon="message-circle"]')!;
	chat.click();
	assert.equal(open.mock.calls[0]?.arguments[0], text.view.file);
	history.click();
	const panel = () => document.getElementById(history.getAttribute('aria-controls') ?? '');
	await waitFor(() => assert.match(panel()?.textContent ?? '', /Linked chat/u));
	assert.equal(noteDialogIds.mock.calls.at(-1)?.arguments[0], 'a/sample');
	text.view.file = file('b/sample.py');
	events.get('file-open')!();
	assert.equal(release.mock.callCount(), 1);
	history.click();
	await waitFor(() => assert.equal(noteDialogIds.mock.calls.at(-1)?.arguments[0], 'b/sample.py'));
	chat.click();
	assert.equal(open.mock.calls[1]?.arguments[0]?.path, 'b/sample.py');
	text.view.file = file('.scribe-ai/hidden');
	events.get('file-open')!();
	assert.ok(chat.hidden);
	for (const dispose of cleanup) dispose();
	assert.equal(root.querySelectorAll('button').length, 0);
});
