import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import type { App } from 'obsidian';
import type { ConversationSnapshot, ConversationStore, NoteRef, SkillRegistry } from '../../types';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useRef, useState } from 'react';
import { composerShortcut } from '../composerKeyboard';
import type { SkillDraft } from '../components/skillMentionText';

void test('reference suggestions keep the active editor and discard a read after focus leaves', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:references-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:references-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const child = this.appendChild(this.ownerDocument.createElement('div'));
					child.className = cls;
					return child;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, text) => element.setAttribute('aria-label', text);
				exports.Platform = { isMacOS: true };
				exports.Scope = class {};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: SkillTextArea } = await import('../components/SkillTextArea');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const note = { path: 'Projects/Beta.md', name: 'Beta.md' };
	const app = {
		vault: { configDir: 'fixture-settings', getRoot: () => ({ children: [note] }), getAbstractFileByPath: () => note },
		workspace: { getLastOpenFiles: () => [note.path] },
	} as unknown as App;
	const registry = { scope: () => [], inspect: async () => ({ items: [], issues: [] }), subscribe: () => () => {} } as unknown as SkillRegistry;
	const history = [{ id: 'history', title: 'Fixture history', updatedAt: 1 }];
	let deliverHistory: (snapshot: ConversationSnapshot) => void;
	const load = t.mock.fn<ConversationStore['load']>(() => new Promise(resolve => { deliverHistory = resolve; }));
	const conversationStore = { list: async () => history, load };
	const attach = t.mock.fn<(ref: NoteRef) => void>();
	const quote = t.mock.fn<(value: string) => void>();
	const submit = t.mock.fn();
	let activeNote: string | null = null;

	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [manualOpen, setManualOpen] = useState(false);
		const [draft, setDraft] = useState<SkillDraft>({ instruction: '' });
		const input = useRef<HTMLTextAreaElement>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<form className="scribe-app" onSubmit={event => { event.preventDefault(); submit(); }}>
				<SkillTextArea inputRef={input} aria-label="Draft" registry={registry} refs={[]} draft={draft} onDraftChange={setDraft}
					references={{
						app, conversationStore, conversationId: 'self', onAdd: attach, onAddQuote: quote, disabled: false,
						activeNote: host => { assert.ok(host === input.current); return activeNote; },
					}}
					referenceLauncher={{ id: 'reference-fixture', open: manualOpen, close: () => setManualOpen(false) }}
					onKeyDown={event => {
						if (composerShortcut(event.nativeEvent) !== 'send') return;
						event.preventDefault();
						event.currentTarget.form?.requestSubmit();
					}} />
				<Button onMouseDown={event => event.preventDefault()} onClick={() => setManualOpen(!manualOpen)}>Add context</Button>
				<Button type="submit">Send</Button>
			</form>
			<Button>Outside</Button>
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const draft = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
	const launcher = view.getByRole('button', { name: 'Add context' });
	const outer = within(doc.body);
	const listbox = () => outer.queryByRole('listbox');
	const key = (element: HTMLElement, key: string) => dispatchInDom(() => fireEvent.keyDown(element, { key }));
	const change = (element: HTMLElement, value: string) => dispatchInDom(() => fireEvent.change(element, {
		target: { value, selectionStart: value.length, selectionEnd: value.length },
	}));
	const active = (element: HTMLElement) => doc.getElementById(element.getAttribute('aria-activedescendant') ?? '');

	draft.focus();
	dispatchInDom(() => fireEvent.click(launcher));
	const search = await outer.findByRole('combobox', { name: 'Search files, folders or chats' });
	await waitFor(() => assert(doc.activeElement === search, 'Manual search receives focus through its portal'));
	const options = await outer.findByRole('listbox', { name: 'Search files, folders or chats' });
	assert(!view.container.contains(options) && !options.hasAttribute('aria-label'));
	assert.equal(search.getAttribute('aria-expanded'), 'true');
	assert.equal(search.getAttribute('aria-autocomplete'), 'list');
	assert.equal(search.getAttribute('aria-controls'), options.id);
	assert.equal(active(search)?.textContent, 'Note or folder');
	assert(options.contains(active(search)));
	assert.equal(outer.queryByRole('option', { name: /^Add active note/u }), null);
	key(search, 'Enter');
	assert(doc.activeElement === search);
	assert(outer.getByRole('listbox', { name: 'Select a vault file or folder' }) === options);
	assert(outer.getByRole('combobox', { name: 'Select a vault file or folder' }) === search);
	assert(active(search)?.textContent?.startsWith('Beta.md'));
	key(search, 'Enter');
	assert(!listbox() && doc.activeElement === draft);
	assert.deepEqual(attach.mock.calls.map(call => call.arguments[0]), [{ path: note.path, kind: 'file' }]);

	change(draft, 'Prompt @Beta');
	const inline = await outer.findByRole('option', { name: /^Beta\.md/u });
	assert(doc.activeElement === draft);
	assert(active(draft) === inline);
	const inlineList = inline.closest('[role="listbox"]');
	assert(inlineList && draft.getAttribute('aria-controls') === inlineList.id);
	assert.equal(inline.getAttribute('aria-selected'), 'true');
	key(draft, 'Tab');
	assert(!listbox() && doc.activeElement === draft);
	assert.equal(draft.value, 'Prompt ');
	assert.equal(attach.mock.callCount(), 2);

	dispatchInDom(() => fireEvent.click(launcher));
	const historySearch = await outer.findByRole('combobox');
	await waitFor(() => assert(doc.activeElement === historySearch));
	change(historySearch, 'Fixture history');
	await outer.findByRole('option', { name: /^Fixture history/u });
	key(historySearch, 'Enter');
	assert.equal(load.mock.callCount(), 1);
	assert(historySearch.hasAttribute('readonly'));
	const outside = view.getByRole('button', { name: 'Outside' });
	outside.focus();
	await waitFor(() => assert(!listbox()));
	deliverHistory!({ id: 'history', runs: [{
		request: { conversationId: 'history', instruction: 'Fixture prompt', refs: [] },
		model: { providerId: 'fixture', model: 'fixture' },
		state: { taskId: 'history-run', status: 'done', turn: 1, pendingCalls: [], messages: [{ role: 'assistant', content: 'Fixture reply' }] },
	}] });
	await Promise.resolve();
	assert(doc.activeElement === outside);
	assert.equal(quote.mock.callCount(), 0);
	assert.equal(submit.mock.callCount(), 0);

	activeNote = note.path;
	dispatchInDom(() => fireEvent.click(launcher));
	const activeNoteOption = await outer.findByRole('option', { name: /^Add active note/u });
	const [vaultOption, quickOption, externalOption] = outer.getAllByRole('option');
	assert.equal(vaultOption?.textContent, 'Note or folder');
	assert.ok(quickOption === activeNoteOption);
	assert.equal(externalOption?.textContent, 'Path outside the vault');
	assert.ok(activeNoteOption.textContent?.includes(note.path));
	dispatchInDom(() => fireEvent.click(activeNoteOption));
	assert.deepEqual(attach.mock.calls.at(-1)?.arguments, [{ path: note.path, kind: 'file' }]);
	assert.equal(attach.mock.callCount(), 3);
	assert(!listbox() && doc.activeElement === draft);
	assert.equal(draft.value, 'Prompt ');
});

void test('opening @ shows the preloaded 10 most recent chats immediately and loads older chats only when searching', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:references-instant-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:references-instant-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const child = this.appendChild(this.ownerDocument.createElement('div'));
					child.className = cls;
					return child;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, text) => element.setAttribute('aria-label', text);
				exports.Platform = { isMacOS: true };
				exports.Scope = class {};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: SkillTextArea } = await import('../components/SkillTextArea');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const app = {
		vault: { configDir: 'fixture-settings', getRoot: () => ({ children: [] }), getAbstractFileByPath: () => null },
		workspace: { getLastOpenFiles: () => [] },
	} as unknown as App;
	const registry = { scope: () => [], inspect: async () => ({ items: [], issues: [] }), subscribe: () => () => {} } as unknown as SkillRegistry;
	const allChats = [
		{ id: 'self', title: 'Current chat', updatedAt: 100 },
		...Array.from({ length: 14 }, (_, index) => ({
			id: `chat-${index + 1}`,
			title: `Recent Chat ${index + 1}`,
			updatedAt: 99 - index,
		})),
	];
	let listCalls = 0;
	let pageCalls = 0;
	const conversationStore = {
		list: async () => {
			listCalls++;
			return allChats;
		},
		historyPage: async ({ scopes }: { scopes: readonly { limit: number }[] }) => {
			pageCalls++;
			const limit = scopes[0]?.limit ?? 11;
			return {
				rows: allChats.slice(0, limit),
				more: allChats.length > limit ? [''] : [],
				folders: [],
			};
		},
		load: async (id: string) => ({ id, runs: [] }),
	};
	const listeners = new Set<() => void>();
	const subscribeHistory = (listener: () => void) => {
		listeners.add(listener);
		return () => { listeners.delete(listener); };
	};

	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [draft, setDraft] = useState<SkillDraft>({ instruction: '' });
		const input = useRef<HTMLTextAreaElement>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<SkillTextArea inputRef={input} aria-label="Draft" registry={registry} refs={[]} draft={draft} onDraftChange={setDraft}
				references={{
					app, conversationStore, subscribeHistory, conversationId: 'self',
					onAdd() {}, onAddQuote() {}, disabled: false,
				}} />
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const draft = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
	const outer = within(doc.body);
	const change = (value: string) => dispatchInDom(() => fireEvent.change(draft, {
		target: { value, selectionStart: value.length, selectionEnd: value.length },
	}));

	// 挂载阶段即通过 historyPage 预加载，不触发全量 list() 扫描。
	await waitFor(() => assert.equal(pageCalls, 1));
	await new Promise((resolve) => testWindow.setTimeout(resolve, 0));
	assert.equal(listCalls, 0);

	// 同步打开 @：无需等待，同帧即渲染最近 10 条（跳过当前对话 self），且不显示加载提示。
	change('@');
	assert.equal(outer.queryByText('Loading history…'), null);
	const labelOf = (option: HTMLElement) => option.querySelector('span:not(.scribe-ui-icon)')?.textContent ?? '';
	const chatTitles = outer.getAllByRole('option')
		.map(labelOf)
		.filter(label => label.startsWith('Recent Chat '));
	assert.deepEqual(chatTitles, Array.from({ length: 10 }, (_, index) => `Recent Chat ${index + 1}`));
	assert.equal(listCalls, 0);

	// 再次关闭并重新打开 @：已有缓存不清空、不闪烁。
	change('');
	change('@');
	assert.equal(outer.queryByText('Loading history…'), null);
	const reopenedTitles = outer.getAllByRole('option')
		.map(labelOf)
		.filter(label => label.startsWith('Recent Chat '));
	assert.equal(reopenedTitles.length, 10);

	// 输入关键词搜索更早的对话时，按需触发完整列表读取。
	change('@Recent Chat 13');
	await waitFor(() => assert.ok(outer.getByRole('option', { name: /^Recent Chat 13/u })));
	assert.equal(listCalls, 1);

	// 收到历史变更通知后静默刷新。
	const beforeNotify = pageCalls;
	for (const listener of listeners) listener();
	await waitFor(() => assert.ok(pageCalls > beforeNotify));
});

void test('typing [[ opens Obsidian-style note suggestions and inserts the full vault path', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:wikilink-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:wikilink-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const child = this.appendChild(this.ownerDocument.createElement('div'));
					child.className = cls;
					return child;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, text) => element.setAttribute('aria-label', text);
				exports.Platform = { isMacOS: true };
				exports.Scope = class {};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: SkillTextArea } = await import('../components/SkillTextArea');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const noteA = { path: 'Projects/Alpha.md', name: 'Alpha.md', extension: 'md' };
	const noteB = { path: 'Archive/Beta.md', name: 'Beta.md', extension: 'md' };
	const asset = { path: 'Assets/photo.png', name: 'photo.png', extension: 'png' };
	const folder = { path: 'Projects', name: 'Projects', children: [noteA] };
	const archive = { path: 'Archive', name: 'Archive', children: [noteB] };
	const assets = { path: 'Assets', name: 'Assets', children: [asset] };
	const app = {
		vault: {
			configDir: 'fixture-settings',
			getRoot: () => ({ children: [folder, archive, assets] }),
			getMarkdownFiles: () => [noteA, noteB],
			getAbstractFileByPath: (path: string) => [noteA, noteB, folder, archive].find((item) => item.path === path) ?? null,
		},
		workspace: { getLastOpenFiles: () => [noteA.path] },
	} as unknown as App;
	const registry = { scope: () => [], inspect: async () => ({ items: [], issues: [] }), subscribe: () => () => {} } as unknown as SkillRegistry;
	const conversationStore = { list: async () => [], load: async (id: string) => ({ id, runs: [] }) };

	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [draft, setDraft] = useState<SkillDraft>({ instruction: '' });
		const input = useRef<HTMLTextAreaElement>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<SkillTextArea inputRef={input} aria-label="Draft" registry={registry} refs={[]} draft={draft} onDraftChange={setDraft}
				references={{ app, conversationStore, conversationId: 'self', onAdd() {}, onAddQuote() {}, disabled: false }} />
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const draft = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
	const outer = within(doc.body);
	const change = (value: string, caret = value.length) => dispatchInDom(() => fireEvent.change(draft, {
		target: { value, selectionStart: caret, selectionEnd: caret },
	}));
	const key = (name: string) => dispatchInDom(() => fireEvent.keyDown(draft, { key: name }));

	draft.focus();
	change('总结 [[');
	const listbox = await outer.findByRole('listbox', { name: 'Link a note' });
	assert.equal(draft.getAttribute('aria-controls'), listbox.id);
	const options = outer.getAllByRole('option');
	assert.deepEqual(options.map((el) => el.querySelector('span:not(.scribe-ui-icon)')?.textContent), ['Alpha', 'Beta']);
	assert.deepEqual(options.map((el) => el.querySelector('small')?.textContent), ['Projects/Alpha.md', 'Archive/Beta.md']);

	// Escape 关闭候选菜单而不改动草稿。
	key('Escape');
	assert.ok(!outer.queryByRole('listbox', { name: 'Link a note' }));
	assert.equal(draft.value, '总结 [[');

	// 键入搜索词并按 Enter 选中，插入完整路径双链。
	change('总结 [[Beta');
	const betaOption = await outer.findByRole('option', { name: /Beta/u });
	assert.equal(betaOption.getAttribute('aria-selected'), 'true');
	key('Enter');
	assert.equal(draft.value, '总结 [[Archive/Beta.md]]');
	assert.ok(!outer.queryByRole('listbox', { name: 'Link a note' }));
});
