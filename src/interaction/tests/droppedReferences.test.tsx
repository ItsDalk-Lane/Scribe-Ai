import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRef, useState, type ComponentProps } from 'react';
import { flushSync } from 'react-dom';
import { configure, getConfig, waitFor } from '@testing-library/react/pure';
import type { App, TAbstractFile } from 'obsidian';
import type { NoteRef } from '../../types';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import type TaskInput from '../components/TaskInput';
import { mockModalHost } from './modalHost';

type Props = ComponentProps<typeof TaskInput>;

void test('composer drop handles desktop files, vault files, Obsidian file-explorer drags, and scope restrictions', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'scribe-drop-test-'));
	const vaultRoot = join(root, 'vault');
	const externalRoot = join(root, 'desktop');
	t.after(() => rm(root, { recursive: true, force: true }));

	await mkdir(join(vaultRoot, 'notes'), { recursive: true });
	await mkdir(join(vaultRoot, 'fixture-config'), { recursive: true });
	await mkdir(join(vaultRoot, '.scribe-ai'), { recursive: true });
	await mkdir(join(externalRoot, 'docs'), { recursive: true });
	const vaultNote = join(vaultRoot, 'notes', 'alpha.md');
	const vaultFolder = join(vaultRoot, 'notes');
	const privateFile = join(vaultRoot, '.scribe-ai', 'settings.json');
	const desktopFile = join(externalRoot, 'brief.txt');
	const desktopFolder = join(externalRoot, 'docs');
	await writeFile(vaultNote, '# Alpha');
	await writeFile(join(vaultRoot, 'fixture-config', 'app.json'), '{}');
	await writeFile(privateFile, '{}');
	await writeFile(desktopFile, 'hello');

	// 宿主树无法交给默认的 DOM 打印器，查询失败时只保留文字诊断。
	mockModalHost(t);
	const config = getConfig();
	configure({ getElementError: (message) => new Error(message ?? 'Unexpected composer DOM') });
	t.after(() => configure(config));
	const { default: Composer } = await import('../components/TaskInput');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');

	const filePathMap = new WeakMap<File, string>();
	const win = testWindow as unknown as { electron?: { webUtils?: { getPathForFile(file: File): string } } };
	const previousElectron = win.electron;
	win.electron = { webUtils: { getPathForFile: (file: File) => filePathMap.get(file) ?? '' } };
	t.after(() => { win.electron = previousElectron; });
	const makeNativeFile = (fullPath: string, name: string) => {
		const file = new testWindow.File(['fixture'], name) as unknown as File;
		filePathMap.set(file, fullPath);
		return file;
	};

	const dragManager: { draggable: unknown } = { draggable: null };
	const vaultEntries = new Map<string, TAbstractFile>([
		['notes/alpha.md', { path: 'notes/alpha.md', name: 'alpha.md' } as TAbstractFile],
		['notes', { path: 'notes', name: 'notes', children: [] } as unknown as TAbstractFile],
		['fixture-config/app.json', { path: 'fixture-config/app.json', name: 'app.json' } as TAbstractFile],
		['.scribe-ai/settings.json', { path: '.scribe-ai/settings.json', name: 'settings.json' } as TAbstractFile],
	]);
	const app = {
		dragManager,
		vault: {
			configDir: 'fixture-config',
			adapter: { getBasePath: () => vaultRoot },
			getAbstractFileByPath: (path: string) => vaultEntries.get(path) ?? null,
		},
	} as unknown as App;

	const input = createRef<HTMLTextAreaElement>();
	const added: NoteRef[] = [];
	const ignore = () => {};
	let changeProps: (overrides: Partial<Props>) => void = () => assert.fail('Composer not mounted');
	// 后续的拖拽事件要读到新的属性，所以同步完成这次刷新。
	const updateProps = (next: Partial<Props>) => flushSync(() => changeProps(next));
	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [refs, setRefs] = useState<NoteRef[]>([]);
		const [overrides, setOverrides] = useState<Partial<Props>>({});
		changeProps = (next) => setOverrides((current) => ({ ...current, ...next }));
		return <div ref={setHost} className="scribe-app scribe-ui"><PortalProvider root={host}>
			<Composer
				inputRef={input}
				busy={false}
				disabled={false}
				conversationId="conv-1"
				instruction=""
				placeholder="Question"
				skillMentions={[]}
				thinking={{ levels: [] }}
				error=""
				skills={{ scope: () => [] as string[] } as Props['skills']}
				context={{
					app,
					conversationStore: { list: async () => [], load: async (id) => ({ id, runs: [] }) },
					refs,
					onAdd: (ref) => {
						added.push(ref);
						setRefs((previous) => previous.some((item) => item.path === ref.path) ? previous : [...previous, ref]);
					},
					onAddQuote: ignore,
					onRemove: ignore,
					onRemoveQuotes: ignore,
				}}
				modelGroups={[{ id: 'p', label: 'P', models: [{ id: 'm', value: 'p:m' }] }]}
				modelValue="p:m"
				onChange={ignore}
				onModelChange={async () => true}
				onThinkingChange={ignore}
				onSubmit={ignore}
				onStop={ignore}
				{...overrides}
			/>
		</PortalProvider></div>;
	}

	const view = renderInDom(t, <Fixture />);
	const composer = view.container.querySelector<HTMLElement>('.scribe-task-input');
	assert.ok(composer);
	const doc = testWindow.document as unknown as Document;
	const alertText = () => view.getByRole('alert').textContent ?? '';

	const dataTransfer = (files: File[], types: string[] = ['Files']) => ({
		files, types, dropEffect: 'none', getData: () => '',
	});
	const sendDrag = (type: 'dragover' | 'drop', transfer: ReturnType<typeof dataTransfer>) => {
		const event = new testWindow.Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(event, 'dataTransfer', { value: transfer });
		let notPrevented = true;
		dispatchInDom(() => { notPrevented = fireEvent(composer, event as unknown as Event); });
		return notPrevented;
	};
	const addedEventually = (count: number) => waitFor(() => assert.equal(added.length, count));

	// 1. Plain text is neither highlighted nor intercepted.
	assert.equal(sendDrag('dragover', dataTransfer([], ['text/plain'])), true);
	assert.equal(composer.dataset.dragging, undefined);

	// 2. Desktop files and folders outside the vault are attached as external references.
	const dtExternal = dataTransfer([makeNativeFile(desktopFile, 'brief.txt'), makeNativeFile(desktopFolder, 'docs')]);
	assert.equal(sendDrag('dragover', dtExternal), false);
	await waitFor(() => assert.equal(composer.dataset.dragging, 'true'));
	assert.equal(dtExternal.dropEffect, 'copy');
	assert.equal(sendDrag('drop', dtExternal), false);
	await addedEventually(2);
	await waitFor(() => assert.equal(composer.dataset.dragging, undefined));
	assert.deepEqual(added, [
		{ path: desktopFile, kind: 'file', addedExternal: true },
		{ path: desktopFolder, kind: 'folder', addedExternal: true },
	]);
	assert.equal(doc.activeElement, input.current);

	// 3. Desktop items that live inside the current vault become vault paths.
	added.length = 0;
	sendDrag('drop', dataTransfer([makeNativeFile(vaultNote, 'alpha.md'), makeNativeFile(vaultFolder, 'notes')]));
	await addedEventually(2);
	assert.deepEqual(added, [{ path: 'notes/alpha.md', kind: 'file' }, { path: 'notes', kind: 'folder' }]);

	// 4. A multi-selection dragged from the Obsidian file explorer skips configuration files.
	added.length = 0;
	dragManager.draggable = {
		type: 'files',
		files: [vaultEntries.get('notes/alpha.md'), vaultEntries.get('notes'), vaultEntries.get('fixture-config/app.json')],
	};
	assert.equal(sendDrag('dragover', dataTransfer([], ['text/plain'])), false);
	await waitFor(() => assert.equal(composer.dataset.dragging, 'true'));
	sendDrag('drop', dataTransfer([], ['text/plain']));
	await addedEventually(2);
	assert.deepEqual(added, [{ path: 'notes/alpha.md', kind: 'file' }, { path: 'notes', kind: 'folder' }]);
	await waitFor(() => assert.match(alertText(), /Configuration and plugin data folders/u));
	dragManager.draggable = null;

	// 5. Desktop items inside the plugin's private folder are rejected while valid ones in the same drop are added.
	const vaultOther = join(vaultRoot, 'notes', 'beta.md');
	await writeFile(vaultOther, '# Beta');
	added.length = 0;
	sendDrag('drop', dataTransfer([makeNativeFile(privateFile, 'settings.json'), makeNativeFile(vaultOther, 'beta.md')]));
	await addedEventually(1);
	assert.deepEqual(added, [{ path: 'notes/beta.md', kind: 'file' }]);
	await waitFor(() => assert.match(alertText(), /Configuration and plugin data folders/u));

	// 6. Side chats (vault only) and goal drafts reject items outside the vault but still accept vault items.
	updateProps({ vaultOnly: true });
	added.length = 0;
	sendDrag('drop', dataTransfer([makeNativeFile(desktopFile, 'brief.txt')]));
	await waitFor(() => assert.match(alertText(), /Only files and folders inside the vault/u));
	assert.equal(added.length, 0);

	sendDrag('drop', dataTransfer([makeNativeFile(vaultNote, 'alpha.md')]));
	await addedEventually(1);
	assert.deepEqual(added, [{ path: 'notes/alpha.md', kind: 'file' }]);

	updateProps({ vaultOnly: false, composerMode: { kind: 'goal', onClose: ignore } });
	added.length = 0;
	sendDrag('drop', dataTransfer([makeNativeFile(desktopFolder, 'docs')]));
	await waitFor(() => assert.match(alertText(), /Only files and folders inside the vault/u));
	assert.equal(added.length, 0);
});
