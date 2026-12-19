import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import type { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type ScribeAiPlugin from '../../main';
import { mockModalHost } from './modalHost';

type HostButton = HTMLButtonElement & { clickResult?: Promise<void> };

void test('saved memory dialogs refresh the shared body and keep edit and deletion results', async t => {
	mockModalHost(t);
	const root = resolve('memory-fixture-vault');
	const data = join(root, '.scribe-ai');
	const memory = join(data, 'memory');
	const current = join(memory, 'current');
	const previous = join(memory, 'previous');
	const entryPath = join(current, 'editor.txt');
	const oldPath = join(previous, 'editor.txt');
	const directories = new Set([root, data, memory, current, previous]);
	const files = new Map<string, string>();
	const missing = () => Object.assign(new Error('Missing fixture file'), { code: 'ENOENT' });
	let waitForList: Promise<void> | undefined;
	let writeError: Error | undefined;
	let waitForRemoval: Promise<void> | undefined;
	t.mock.method(fs, 'realpath', async (path: PathLike) => {
		const name = String(path);
		assert.ok(directories.has(name));
		return name;
	});
	t.mock.method(fs, 'lstat', async (path: PathLike) => {
		const value = files.get(String(path));
		if (value !== undefined) return { size: Buffer.byteLength(value), nlink: 1, isFile: () => true } as Awaited<ReturnType<typeof fs.lstat>>;
		if (!directories.has(String(path))) throw missing();
		return { isDirectory: () => true } as Awaited<ReturnType<typeof fs.lstat>>;
	});
	t.mock.method(fs, 'mkdir', async (path: PathLike) => {
		assert.ok(directories.has(String(path)));
		throw Object.assign(new Error('Fixture directory already exists'), { code: 'EEXIST' });
	});
	const readdir = t.mock.method(fs, 'readdir', (async (path: PathLike) => {
		const folder = String(path);
		assert.ok(directories.has(folder));
		if (folder === current) await waitForList;
		return [...files.keys()].filter(name => dirname(name) === folder).map(name => basename(name));
	}) as typeof fs.readdir);
	t.mock.method(fs, 'open', async (path: PathLike, flags?: string | number) => {
		const name = String(path);
		assert.ok(directories.has(dirname(name)));
		const close = async () => {};
		if (flags === 'wx') return {
			writeFile: async (value: string) => { files.set(name, value); }, sync: async () => {}, close,
		} as unknown as FileHandle;
		const value = files.get(name);
		if (value === undefined) throw missing();
		const buffer = Buffer.from(value);
		return {
			stat: async () => ({ size: buffer.length, nlink: 1, isFile: () => true }),
			read: async (target: Buffer, offset: number, length: number, position: number) => ({
				bytesRead: buffer.copy(target, offset, position, position + length),
			}),
			close,
		} as unknown as FileHandle;
	});
	t.mock.method(fs, 'rename', async (from: PathLike, to: PathLike) => {
		if (writeError) throw writeError;
		const value = files.get(String(from));
		assert.ok(value !== undefined && String(to) === entryPath);
		files.set(String(to), value);
		files.delete(String(from));
	});
	const unlink = t.mock.method(fs, 'unlink', async (path: PathLike) => {
		if (String(path) === entryPath) await waitForRemoval;
		if (!files.delete(String(path))) throw missing();
	});
	const { renderContextPreferences } = await import('../ContextPreferences');
	const { container: modalHost } = renderInDom(t, null);
	const { container: settings } = renderInDom(t, null);
	const dialogs = within(modalHost);
	let legacy: string | undefined;
	const clearLegacy = t.mock.fn(async () => { legacy = undefined; });
	const savePreference = t.mock.fn(async () => {});
	const localState = {
		directoryRulesTrusted: () => false, memoryEnabled: () => false, vaultHistoryEnabled: () => false,
		saveDirectoryRulesTrust: savePreference, saveMemoryEnabled: savePreference, saveVaultHistoryEnabled: savePreference,
		memoryScope: 'current', legacyMemoryScope: () => legacy, clearLegacyMemoryScope: clearLegacy,
	};
	const plugin = { services: { localState }, app: { modalHost, vault: { adapter: { getBasePath: () => root } } } } as unknown as ScribeAiPlugin;
	renderContextPreferences(settings, plugin);
	const manage = within(settings).getByRole('button', { name: 'Manage' });
	const byTitle = (title: string) => {
		const dialog = dialogs.getAllByRole('dialog').find(element => element.querySelector('.modal-title')?.textContent === title);
		assert.ok(dialog);
		return dialog;
	};
	const button = (host: HTMLElement, name: string) => within(host).getByRole<HostButton>('button', { name });
	const openManager = () => { manage.click(); return byTitle('Manage long-term memory'); };
	const openEditor = async (manager: HTMLElement) => {
		const open = button(manager, 'Open');
		open.click();
		await open.clickResult;
		return byTitle('editor');
	};
	const confirmDelete = (editor: HTMLElement) => {
		button(editor, 'Delete').click();
		return byTitle('Delete this memory?');
	};

	let releaseList = () => {};
	waitForList = new Promise<void>(resolveList => { releaseList = resolveList; });
	const closing = openManager();
	await setImmediate();
	assert.equal(readdir.mock.callCount(), 1);
	dispatchInDom(() => fireEvent.keyDown(closing, { key: 'Escape' }));
	releaseList();
	await setImmediate();
	waitForList = undefined;
	assert.ok(!closing.isConnected);
	assert.ok(!within(closing).queryByText('No memories saved yet.'));

	legacy = 'previous';
	const savedFile = JSON.stringify({ topic: 'editor', summary: 'Original summary', updatedAt: '2026-01-10T00:00:00.000Z' }) + '\nOriginal notes';
	files.set(oldPath, savedFile);
	const manager = openManager();
	const body = manager.querySelector<HTMLElement>('.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body');
	assert.ok(body, 'The memory manager uses a persistent shared dialog body');
	assert.ok(!manager.querySelector('.scribe-ui-dialog-actions'));
	const empty = await within(body).findByText('No memories saved yet.');
	assert.ok(empty.classList.contains('scribe-ui-empty-state'));
	const importButton = button(body, 'Import');
	importButton.click();
	assert.equal(importButton.disabled, true);
	await importButton.clickResult;
	await within(body).findByRole('button', { name: 'Open' });
	assert.ok(body.isConnected && !empty.isConnected);
	assert.equal(clearLegacy.mock.callCount(), 1);
	assert.equal(files.get(oldPath), savedFile);
	assert.equal(files.get(entryPath), savedFile);

	const editor = await openEditor(body);
	const fields = editor.querySelector('.scribe-ui-dialog-body');
	const actions = editor.querySelector<HTMLElement>('.scribe-ui-dialog-actions');
	assert.ok(fields && actions);
	const summary = fields.querySelector('input');
	const notes = fields.querySelector('textarea');
	assert.ok(summary && notes);
	assert.equal(summary.value, 'Original summary');
	assert.equal(notes.value, 'Original notes');
	summary.value = 'New summary';
	notes.value = 'New notes';
	dispatchInDom(() => { fireEvent.input(summary); fireEvent.input(notes); });
	const save = button(actions, 'Save');
	writeError = new Error('Memory write failed');
	save.click();
	assert.equal(save.disabled, true);
	await save.clickResult;
	assert.ok(editor.isConnected && !save.disabled);
	assert.equal(within(editor).getByRole('alert').textContent, 'Memory write failed');
	assert.equal(files.get(entryPath), savedFile);
	writeError = undefined;
	save.click();
	await save.clickResult;
	assert.ok(!editor.isConnected && body.isConnected);
	await within(body).findByText(/^New summary · /u);
	assert.match(files.get(entryPath) ?? '', /\nNew notes$/u);

	const edited = await openEditor(body);
	const cancel = confirmDelete(edited);
	const deleteActions = cancel.querySelector<HTMLElement>('.scribe-ui-dialog-actions');
	assert.ok(deleteActions && !cancel.querySelector('.scribe-ui-dialog-body'));
	button(deleteActions, 'Cancel').click();
	assert.ok(!cancel.isConnected && edited.isConnected);
	const attemptedRemovals = () => unlink.mock.calls.filter(call => call.arguments[0] === entryPath).length;
	assert.equal(attemptedRemovals(), 0);

	let failRemoval = (_error: Error) => {};
	waitForRemoval = new Promise<void>((_resolve, reject) => { failRemoval = reject; });
	const failed = confirmDelete(edited);
	const remove = button(failed, 'Delete');
	remove.click();
	assert.equal(remove.disabled, true);
	await setImmediate();
	assert.equal(attemptedRemovals(), 1);
	assert.ok(failed.isConnected && edited.isConnected && body.isConnected);
	failRemoval(new Error('Memory deletion failed'));
	await remove.clickResult;
	assert.ok(!failed.isConnected && edited.isConnected);
	assert.equal(within(edited).getByRole('alert').textContent, 'Memory deletion failed');
	assert.ok(files.has(entryPath));

	waitForRemoval = undefined;
	const successful = confirmDelete(edited);
	const final = button(successful, 'Delete');
	final.click();
	await final.clickResult;
	assert.ok(!successful.isConnected && !edited.isConnected && body.isConnected);
	assert.equal(attemptedRemovals(), 2);
	assert.ok(!files.has(entryPath));
	assert.equal(files.get(oldPath), savedFile);
	const emptyAgain = await within(body).findByText('No memories saved yet.');
	assert.ok(emptyAgain.classList.contains('scribe-ui-empty-state') && manager.contains(body));
	assert.equal(savePreference.mock.callCount(), 0);
});
