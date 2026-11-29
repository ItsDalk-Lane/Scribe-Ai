import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { App, Vault } from 'obsidian';
import { mockModalHost } from './modalHost';

void test('writing instructions keep a draft across the host confirmation and guard concurrent file edits', async t => {
	mockModalHost(t);
	const { CustomInstructionsEditor, renderWritingRulesSettings } = await import('../WritingRulesSettings');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const settings = renderInDom(t, null);
	const dialogs = renderInDom(t, null);
	const doc = dialogs.container.ownerDocument;

	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-instructions-editor-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, 'AGENTS.md');
	const original = '# 现有规则\n\n继续使用中文。\n';
	const draft = '# 编辑草稿\n\n保留空行和 UTF-8。\n';
	const concurrent = '# 外部编辑\n';
	await writeFile(path, original);
	const process = t.mock.fn(async (_file: { path: string }, update: (current: string) => string) => {
		const next = update(await readFile(path, 'utf8'));
		await writeFile(path, next);
		return next;
	});
	const vault = {
		configDir: 'fixture-config', adapter: { getBasePath: () => root },
		getFileByPath: (name: string) => name === 'AGENTS.md' ? { path: name } : null,
		read: () => readFile(path, 'utf8'),
		process,
	} as unknown as Vault;
	const app = { modalHost: dialogs.container, vault } as unknown as App;
	let active: InstanceType<typeof CustomInstructionsEditor> | undefined;
	renderWritingRulesSettings(settings.container, text, () => {
		if (active) return;
		active = new CustomInstructionsEditor(app, text, () => { active = undefined; });
		active.open();
	});
	const entry = settings.getByRole('button', { name: text.editInstructions });
	assert.equal(entry.closest('.setting-item')?.querySelector('.setting-item-name')?.textContent, 'AGENTS.md');
	const open = async (expected: string) => {
		entry.click();
		const editor = dialogs.getByRole('dialog', { name: text.customInstructions });
		const view = within(editor);
		const input = view.getByRole<HTMLTextAreaElement>('textbox', { name: text.customInstructions });
		assert.equal(input.disabled, true);
		await waitFor(() => assert.equal(input.value, expected), { onTimeout: error => error });
		assert.equal(input.disabled, false);
		assert.ok(doc.activeElement === input, 'the loaded textarea receives focus');
		return { editor, input, view };
	};
	const prompt = () => dialogs.getAllByRole('dialog')[1]!;
	const click = (host: HTMLElement, name: string) => within(host).getByRole<HTMLButtonElement>('button', { name }).click();
	const enterDraft = (input: HTMLTextAreaElement) => dispatchInDom(() => fireEvent.input(input, { target: { value: draft } }));
	const escape = (element: HTMLElement) => dispatchInDom(() => fireEvent.keyDown(element, { key: 'Escape' }));

	const first = await open(original);
	const field = first.editor.querySelector(
		'.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body > textarea.scribe-ui-input.scribe-ui-textarea',
	);
	assert.ok(field === first.input, 'the host editor contains the shared textarea and dialog body');
	assert.ok(first.view.getByRole('button', { name: text.back }).querySelector('.scribe-ui-icon[aria-hidden="true"]'));
	assert.equal(first.input.getAttribute('spellcheck'), 'false');
	assert.equal(first.input.getAttribute('placeholder'), text.instructionsPlaceholder);
	assert.equal(first.view.getByRole<HTMLButtonElement>('button', { name: text.save }).disabled, true);
	click(first.editor, text.viewInstructionsSource);
	assert.equal(first.input.readOnly, true);
	assert.equal(first.input.value, original);
	assert.ok(doc.activeElement === first.input, 'focus returns to the editor textarea');
	click(first.editor, text.continueEditing);
	assert.equal(first.input.readOnly, false);
	enterDraft(first.input);
	escape(first.input);
	const confirm = dialogs.getAllByRole('dialog')[1];
	assert.equal(confirm?.querySelector('.modal-title')?.textContent, text.unsavedInstructions);
	assert.deepEqual(Array.from(confirm?.querySelectorAll(
		'.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-actions > button',
	) ?? [], button => button.textContent), [text.discardInstructions, text.continueEditing, text.save]);
	escape(within(prompt()).getByRole('button', { name: text.continueEditing }));
	assert.equal(dialogs.getAllByRole('dialog').length, 1);
	assert.ok(first.editor.isConnected);
	assert.ok(doc.activeElement === first.input, 'focus returns to the editor textarea');
	click(first.editor, text.cancel);
	click(prompt(), text.continueEditing);
	assert.equal(first.input.value, draft);
	assert.ok(doc.activeElement === first.input, 'focus returns to the editor textarea');
	click(first.editor, text.cancel);
	click(prompt(), text.discardInstructions);
	assert.ok(!dialogs.queryByRole('dialog'), 'all editor dialogs close');
	assert.equal(process.mock.callCount(), 0);
	assert.equal(await readFile(path, 'utf8'), original);

	const second = await open(original);
	enterDraft(second.input);
	await writeFile(path, concurrent);
	click(second.editor, text.save);
	await waitFor(() => assert.equal(second.editor.querySelector('[role="alert"]')?.textContent, text.writingRuleChanged), { onTimeout: error => error });
	assert.equal(second.input.value, draft);
	assert.equal(second.input.readOnly, false);
	assert.equal(await readFile(path, 'utf8'), concurrent);
	click(second.editor, text.cancel);
	click(prompt(), text.discardInstructions);
	const third = await open(concurrent);
	enterDraft(third.input);
	click(third.editor, text.back);
	click(prompt(), text.save);
	await waitFor(() => assert.ok(!dialogs.queryByRole('dialog'), 'all editor dialogs close'), { onTimeout: error => error });
	assert.equal(process.mock.callCount(), 2);
	assert.equal(await readFile(path, 'utf8'), draft);
});
