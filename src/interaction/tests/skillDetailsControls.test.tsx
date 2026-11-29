import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import type ScribeAiPlugin from '../../main';
import type { LibrarySkill, ManagedSkillLibrary } from '../../skills/library/contracts';
import { mockModalHost } from './modalHost';

const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
const enter = (element: HTMLElement, value: string) => dispatchInDom(() => fireEvent.change(element, { target: { value } }));

void test('opening a skill from settings preserves its file tree, raw draft, and snapshot checks', async t => {
	mockModalHost(t);
	const host = createRequire(__filename)('obsidian') as typeof import('obsidian');
	const load = t.mock.fn();
	const unload = t.mock.fn();
	Object.assign(host.Component.prototype, { load, unload });
	const render = t.mock.fn<typeof host.MarkdownRenderer.render>(async (_app, markdown, element) => {
		element.textContent = markdown;
	});
	Object.assign(host, { MarkdownRenderer: { render } });
	const { renderSkillSettings } = await import('../skills/skillUi');

	const local: LibrarySkill = {
		name: 'example', description: 'Fixture skill', path: 'fixture/example', source: { kind: 'local', displayPath: '/fixture/origin' },
		enabled: true, allowImplicit: false, userInvocable: true, usage: { count: 0 },
		dependencies: [{ type: 'command', name: 'fixture-tool' }],
	};
	const builtin: LibrarySkill = { ...local, name: 'builtin-fixture', path: 'fixture/builtin', source: { kind: 'builtin' }, dependencies: [] };
	let installed = [local, builtin];
	const raw = '---\nname: example\ndescription: Fixture skill\n---\n# 原始正文\n';
	const draft = raw + '\n新的一行。\n';
	const noteName = '中文很长很长的源文件名-with-supplementary-instructions.txt';
	const notePath = 'reference/nested/' + noteName;
	const files = new Map([['SKILL.md', raw], [notePath, 'Notes on the fixture']]);
	const listFiles = t.mock.fn<ManagedSkillLibrary['listFiles']>(async () => [...files.keys()]);
	const readFile = t.mock.fn<ManagedSkillLibrary['readFile']>(async (name, file) => {
		if (name === builtin.name && file === 'SKILL.md') return raw;
		assert.ok(files.has(file));
		return files.get(file)!;
	});
	let releaseWrite = () => {};
	const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
	const persist: ManagedSkillLibrary['saveFile'] = async (name, file, content, expected) => {
		if (files.get(file) !== expected) throw new Error('Fixture file changed');
		files.set(file, content);
		return name;
	};
	const saveFile = t.mock.fn(persist);
	saveFile.mock.mockImplementationOnce(async (...args) => { await writeGate; return persist(...args); });
	const saveMetadata = t.mock.fn<ManagedSkillLibrary['saveMetadata']>(async (name, patch) => {
		installed = installed.map(skill => skill.name === name ? { ...skill, ...patch } : skill);
	});
	const checkDependencies = t.mock.fn<ManagedSkillLibrary['checkDependencies']>(async () => [
		{ name: 'fixture-tool', ready: true, detail: 'Fixture ready' },
	]);
	checkDependencies.mock.mockImplementationOnce(async () => [{ name: 'fixture-tool', ready: false, detail: 'Fixture missing' }]);
	const registry = {
		library: { list: async () => installed, builtinStatus: async () => [], listFiles, readFile, saveFile, saveMetadata, checkDependencies },
		options: () => ({ sharedDirectories: [], catalogBudgetPercent: 2, catalogBudgetMaxTokens: 10000 }),
		budgetStatus: () => ({ shortened: false, omitted: [] }), subscribe: () => () => {}, notify() {},
	};
	const document = testWindow.document as unknown as Document;
	const pageHost = document.body.createDiv();
	const plugin = { app: {}, services: { settings: {}, orchestration: { skills: registry } } } as unknown as ScribeAiPlugin;
	const page = renderSkillSettings(plugin, pageHost, () => {});
	t.after(async () => {
		releaseWrite();
		page.dispose();
		await Promise.resolve();
		pageHost.remove();
	});
	const pageView = within(pageHost);
	async function open(name: string) {
		const label = await pageView.findByText(name, { selector: 'strong' });
		const opening = label.closest<HTMLButtonElement>('button');
		assert.ok(opening);
		click(opening);
		const back = await pageView.findByRole('button', { name: 'Back to skills' });
		assert.ok(document.activeElement === back);
		const detail = back.closest<HTMLElement>('.scribe-skill-detail');
		assert.ok(detail);
		return { view: within(detail), back };
	}

	const { view, back } = await open(local.name);
	await view.findByText('# 原始正文');
	assert.equal(render.mock.calls[0]?.arguments[1], '# 原始正文\n');
	assert.match(render.mock.calls[0]?.arguments[3] ?? '', /\/example\/SKILL\.md$/u);
	assert.ok(load.mock.callCount() > 0);
	assert.ok(view.getByText('Local').classList.contains('scribe-ui-badge'), 'skill source uses the shared badge');
	assert.ok(view.getByRole('switch', { name: 'Enable example' }).classList.contains('scribe-ui-switch'));
	assert.ok(await view.findByText(/Fixture missing/u));
	const dependencies = view.getByRole('button', { name: 'Recheck dependencies' });
	assert.ok(dependencies.classList.contains('scribe-ui-button'));
	click(dependencies);
	await view.findByText(/Fixture ready/u);
	assert.deepEqual(checkDependencies.mock.calls.map(call => call.arguments), [['example'], ['example']]);

	const tree = view.getByRole('tree', { name: 'Source files' });
	const treeView = within(tree);
	const main = treeView.getByRole('treeitem', { name: 'SKILL.md' });
	assert.equal(main.getAttribute('aria-selected'), 'true');
	const folder = treeView.getByText('reference', { selector: 'summary' }).closest<HTMLDetailsElement>('details');
	assert.ok(folder && !folder.open);
	assert.ok(folder.querySelector('summary .scribe-ui-icon[aria-hidden="true"]'));
	folder.open = true;
	const nested = within(folder).getByText('nested', { selector: 'summary' }).closest<HTMLDetailsElement>('details');
	assert.ok(nested && !nested.open);
	nested.open = true;
	assert.equal(tree.querySelectorAll('ul[role=group]').length, 2);
	const note = treeView.getByRole<HTMLButtonElement>('treeitem', { name: notePath });
	assert.ok(note.classList.contains('scribe-ui-button'));
	assert.equal(note.textContent, noteName);

	const mode = within(view.getByRole('radiogroup', { name: 'Skill view' }));
	const preview = mode.getByRole<HTMLInputElement>('radio', { name: 'Preview' });
	const edit = mode.getByRole<HTMLInputElement>('radio', { name: 'Edit' });
	assert.ok(preview.checked && !edit.checked && edit.type === 'radio' && preview.name === edit.name);
	click(edit);
	const editor = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'File contents' });
	assert.ok(edit.checked && !preview.checked && editor.classList.contains('scribe-ui-textarea'));
	assert.equal(editor.value, raw);
	assert.ok(unload.mock.callCount() > 0);
	enter(editor, draft);
	click(note);
	await waitFor(() => assert.equal(saveFile.mock.callCount(), 1));
	assert.equal(main.getAttribute('aria-selected'), 'true');
	assert.deepEqual(readFile.mock.calls.map(call => call.arguments), [['example', 'SKILL.md']]);
	assert.deepEqual(saveFile.mock.calls[0]?.arguments, ['example', 'SKILL.md', draft, raw]);
	releaseWrite();
	await view.findByText('Notes on the fixture');
	assert.equal(note.getAttribute('aria-selected'), 'true');

	const metadata = view.getByText('Skill settings', { selector: 'summary' }).closest<HTMLDetailsElement>('details');
	assert.ok(metadata && !metadata.open);
	metadata.open = true;
	const settings = within(metadata);
	const displayName = settings.getByRole<HTMLInputElement>('textbox', { name: 'Display name' });
	const paths = settings.getByRole<HTMLTextAreaElement>('textbox', { name: /Automatic recommendation scope/u });
	assert.ok(displayName.classList.contains('scribe-ui-input') && paths.classList.contains('scribe-ui-textarea'));
	const save = settings.getByRole<HTMLButtonElement>('button', { name: 'Save settings' });
	assert.ok(save.disabled && save.type === 'submit' && save.classList.contains('scribe-ui-button'));
	enter(displayName, ' Renamed fixture ');
	enter(paths, '项目/\nDocs/**/*.md');
	assert.ok(!save.disabled);
	click(save);
	await waitFor(() => assert.equal(saveMetadata.mock.callCount(), 1));
	assert.deepEqual(saveMetadata.mock.calls[0]?.arguments, ['example', { displayName: 'Renamed fixture', paths: ['项目/', 'Docs/**/*.md'] }, local]);

	const editNote = within(view.getByRole('radiogroup', { name: 'Skill view' })).getByRole('radio', { name: 'Edit' });
	click(editNote);
	const noteEditor = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'File contents' });
	enter(noteEditor, 'Unsaved fixture draft');
	files.set(notePath, 'External file content');
	await assert.rejects(page.beforeLeave(), /Fixture file changed/u);
	await view.findByText('Fixture file changed');
	assert.equal(noteEditor.value, 'Unsaved fixture draft');
	assert.equal(files.get(notePath), 'External file content');
	const reload = view.getByRole('button', { name: 'Reload from disk' });
	assert.ok(reload.classList.contains('scribe-ui-button'));
	click(reload);
	await waitFor(() => assert.equal(view.getByRole<HTMLTextAreaElement>('textbox', { name: 'File contents' }).value, 'External file content'));
	click(back);

	const readOnly = (await open(builtin.name)).view;
	await readOnly.findByText('# 原始正文');
	assert.ok(readOnly.getByText('Read only').classList.contains('scribe-ui-badge'));
	assert.ok(!readOnly.queryByRole('radiogroup', { name: 'Skill view' }));
	assert.ok(!readOnly.queryByText('Skill settings'));
});
