import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { flushSync } from 'react-dom';
import { waitFor } from '@testing-library/react/pure';
import type { App, Menu as HostMenu } from 'obsidian';
import { nodeRequire } from '../../communication/nodeRequire';
import type { ConversationSummary } from '../../types';

void test('conversation rows offer a host menu to copy the id and folder path and open the folder', async t => {
	const vault = await realpath(await mkdtemp(join(tmpdir(), 'scribe-list-menu-')));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const copied: string[] = [];
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian' ? { url: 'test:conversation-menu-host', format: 'commonjs', shortCircuit: true }
			: id === 'electron' ? { url: 'test:conversation-menu-electron', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:conversation-menu-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				exports.getLanguage = () => 'en'; exports.setIcon = () => {};
				exports.setTooltip = (element, label) => element.setAttribute('aria-label', label);
				exports.Notice = class { static all = []; constructor(message) { this.constructor.all.push(message); } };
				exports.Menu = class {
					items = new Map();
					addItem(build) {
						let title;
						const item = { setTitle(value) { title = value; return item; }, setIcon() { return item; },
							onClick: (handler) => this.items.set(title, handler) };
						build(item);
						return this;
					}
					onHide(handler) { this.hidden = handler; return this; }
					hide() { this.hidden?.(); }
					showAtPosition(position, doc) { this.position = position; this.document = doc; this.constructor.last = this; }
				};`,
		} : url === 'test:conversation-menu-electron' ? {
			format: 'commonjs', shortCircuit: true,
			source: 'const calls = []; exports.shell = { calls, openPath: async (path) => { calls.push(path); return ""; } };',
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { testWindow } = await import('../../ui/tests/domWindow');
	Object.defineProperty(testWindow.navigator, 'clipboard', { configurable: true,
		value: { writeText: async (value: string) => { copied.push(value); } } });
	const NativeMenu = (await import('obsidian')).Menu as typeof HostMenu & {
		last: { items: Map<string, () => void>; position: { x: number; y: number }; document: Document; hide: () => void };
	};
	const notices = ((await import('obsidian')).Notice as unknown as { all: string[] }).all;
	const { shell } = nodeRequire('electron') as { shell: { calls: string[] } };
	const { ConversationList } = await import('../components/ChatNavigation');
	const folder = join(vault, '.scribe-ai', 'conversations', 'menu-chat');
	await mkdir(folder, { recursive: true });
	const app = { vault: { adapter: { getBasePath: () => vault } } } as unknown as App;
	const saved: ConversationSummary = { id: 'menu-chat', title: 'Menu chat', updatedAt: 0 };
	const missing: ConversationSummary = { id: 'missing-chat', title: 'Missing chat', updatedAt: 0 };
	const view = renderInDom(t, <ConversationList app={app} conversations={[saved, missing]} conversationId="" disabled={false}
		onSelect={() => {}} onRename={async () => true} onArchive={() => {}} onDelete={() => {}} />);
	const row = view.getByRole<HTMLButtonElement>('button', { name: /^Menu chat/u });
	const titles = ['Copy conversation ID', 'Copy conversation path', 'Open conversation folder'];
	dispatchInDom(() => fireEvent.contextMenu(row, { clientX: 12, clientY: 34 }));
	assert.deepEqual([...NativeMenu.last.items.keys()], titles);
	assert.equal(NativeMenu.last.document, row.ownerDocument);
	assert.deepEqual(NativeMenu.last.position, { x: 12, y: 34 });
	const pick = (title: string) => flushSync(() => { NativeMenu.last.items.get(title)!(); NativeMenu.last.hide(); });
	pick('Copy conversation ID');
	await waitFor(() => assert.deepEqual(copied, ['menu-chat']));
	assert.equal(notices.at(-1), 'Copied');
	pick('Copy conversation path');
	await waitFor(() => assert.deepEqual(copied, ['menu-chat', folder]));
	pick('Open conversation folder');
	await waitFor(() => assert.deepEqual(shell.calls, [folder]));
	// 文件夹不存在时只提示，不打开系统目录。
	const other = view.getByRole<HTMLButtonElement>('button', { name: /^Missing chat/u });
	dispatchInDom(() => fireEvent.contextMenu(other));
	pick('Open conversation folder');
	await waitFor(() => assert.equal(notices.at(-1), 'Could not open the conversation folder.'));
	assert.deepEqual(shell.calls, [folder]);
	// 键盘打开同一菜单，位置落在行上。
	dispatchInDom(() => fireEvent.keyDown(row, { key: 'F10', shiftKey: true }));
	assert.deepEqual([...NativeMenu.last.items.keys()], titles);
	assert.equal(NativeMenu.last.document, row.ownerDocument);
});
