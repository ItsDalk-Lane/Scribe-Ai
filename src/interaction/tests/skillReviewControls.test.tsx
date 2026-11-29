import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import { mockModalHost } from './modalHost';

void test('skill reviews keep draft and directory handoff, host close protection, and parent abort cleanup', async t => {
	mockModalHost(t);
	const { confirmSkill } = await import('../skills/dialog');
	const { openSkillDraftReview, openGithubSkillReview } = await import('../skills/skillUi');
	const parent = new AbortController();
	const controller = new AbortController();
	t.after(async () => { parent.abort(); controller.abort(); await Promise.resolve(); });
	const { container: modalHost } = renderInDom(t, null);
	const doc = modalHost.ownerDocument;
	const dialogs = within(modalHost);
	const floating = within(doc.body);
	type Scope = { parent: Scope | undefined };
	const scopes = new Set<Scope>();
	const appScope = {};
	const keymap = {
		pushScope(scope: Scope) { scopes.add(scope); },
		popScope(scope: Scope) { scopes.delete(scope); },
	};
	const app = { modalHost, keymap, scope: appScope } as unknown as App;
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const selectOption = (element: HTMLElement) => dispatchInDom(() => {
		fireEvent.pointerDown(element, { pointerType: 'mouse' });
		fireEvent.click(element);
	});
	const button = (view: HTMLElement, name: string) => within(view).getByRole<HTMLButtonElement>('button', { name });
	const anchor = (view: HTMLElement) => within(view).getByRole<HTMLButtonElement>('combobox', { name: 'Save in' });
	const listbox = () => floating.findByRole('listbox', { name: 'Save in' });
	const portals = () => Array.from(doc.body.children).filter(child => child.classList.contains('scribe-ui'));
	const hostEscape = (target: HTMLElement) => dispatchInDom(() => fireEvent.keyDown(target, { key: 'Escape' }));

	const confirmation = confirmSkill(app, 'Confirm fixture', <p>Fixture review body</p>, 'Confirm', parent.signal);
	const confirm = await dialogs.findByRole('dialog');
	const cancelConfirmation = await within(confirm).findByRole('button', { name: 'Cancel' });
	assert.ok(confirm.querySelector('.modal-content > .scribe-ui-dialog-layout > .scribe-ui-dialog-body'),
		'The skill dialog uses the shared scoped layout');
	await waitFor(() => assert.ok(confirm.querySelector('.modal-content.scribe-ui')));
	assert.ok(confirm.querySelector('.scribe-ui-dialog-actions > .scribe-ui-button[data-variant="primary"]'));
	click(cancelConfirmation);
	assert.equal(await confirmation, false);
	await waitFor(() => assert.equal(portals().length, 0));

	let completeSave: (() => void) | undefined;
	let failFirst = true;
	const commit = t.mock.fn<(draft: string, target?: string) => Promise<void>>(async () => {
		if (failFirst) { failFirst = false; throw new Error('Fixture write failed'); }
		await new Promise<void>(resolve => { completeSave = resolve; });
	});
	const path = 'Shared/fixture directory';
	const directories = ['Shared/withdrawn', path];
	const draftReview = openSkillDraftReview(app, 'Initial skill draft', commit, parent.signal, directories);
	const modal = await dialogs.findByRole('dialog');
	const review = within(modal);
	const editor = await review.findByRole<HTMLTextAreaElement>('textbox', { name: 'Complete skill draft' });
	assert.ok(editor.classList.contains('scribe-ui-textarea'));
	assert.equal(editor.value, 'Initial skill draft');
	const destination = anchor(modal);
	const targetText = () => destination.querySelector('.scribe-ui-select-value')?.textContent;
	assert.equal(targetText(), 'Current vault');
	const name = doc.getElementById(destination.getAttribute('aria-labelledby') ?? '');
	assert.equal(name?.textContent, 'Save in');
	assert.equal(name?.getAttribute('for'), destination.id);
	const change = (value: string) => dispatchInDom(() => fireEvent.change(editor, { target: { value } }));
	change('  ');
	assert.equal(button(modal, 'Save').disabled, true);
	change('Updated skill draft');
	click(button(modal, 'Save'));
	assert.equal((await review.findByRole('alert')).textContent, 'Fixture write failed');
	assert.deepEqual(commit.mock.calls.map(call => call.arguments), [['Updated skill draft', undefined]]);
	assert.equal(editor.value, 'Updated skill draft');

	destination.focus();
	click(destination);
	const options = await listbox();
	assert.ok(!modal.contains(options) && options.ownerDocument === doc);
	const activeScope = Array.from(scopes).at(-1);
	assert.ok(activeScope?.parent?.parent === appScope);
	const stale = within(options).getByRole('option', { name: 'Shared/withdrawn' });
	directories.shift();
	selectOption(stale);
	assert.equal(targetText(), 'Current vault');
	if (destination.getAttribute('aria-expanded') === 'false') click(destination);
	selectOption(within(await listbox()).getByRole('option', { name: path }));
	assert.equal(targetText(), path);
	await waitFor(() => assert.equal(scopes.size, 0));

	const save = button(modal, 'Save');
	click(save);
	click(save);
	assert.ok(editor.disabled && destination.disabled && button(modal, 'Cancel').disabled && button(modal, 'Saving…').disabled);
	hostEscape(modal);
	assert.ok(modal.isConnected);
	assert.deepEqual(commit.mock.calls.map(call => call.arguments), [['Updated skill draft', undefined], ['Updated skill draft', path]]);
	assert.ok(completeSave);
	completeSave();
	assert.equal(await draftReview, true);
	await waitFor(() => assert.equal(portals().length, 0));

	const install = t.mock.fn<(target?: string, signal?: AbortSignal) => Promise<void>>(() =>
		new Promise<void>(resolve => { completeSave = resolve; }));
	const skillReview = openGithubSkillReview(app, {
		name: 'fixture', description: 'Fixture package', files: [], source: { kind: 'local', origin: 'Fixture' },
		repairs: [], status: 'conflict', token: 'fixture-token',
	}, install, controller.signal, [path]);
	const packageModal = await dialogs.findByRole('dialog');
	const choice = await within(packageModal).findByRole<HTMLButtonElement>('combobox', { name: 'Save in' });
	assert.equal(button(packageModal, 'Import').disabled, true);
	click(choice);
	selectOption(within(await listbox()).getByRole('option', { name: path }));
	assert.equal(button(packageModal, 'Import').disabled, false);
	click(button(packageModal, 'Import'));
	const args = install.mock.calls[0]?.arguments;
	assert.equal(args?.[0], path);
	assert.equal(args?.[1]?.aborted, false);
	controller.abort();
	assert.equal(await skillReview, false);
	assert.equal(args?.[1]?.aborted, true);
	completeSave();
	await waitFor(() => assert.equal(portals().length, 0));
	assert.ok(!dialogs.queryByRole('dialog'));
	assert.equal(scopes.size, 0);
	assert.equal(install.mock.callCount(), 1);
	assert.equal(await confirmSkill(app, 'Already closed', null, 'Confirm', controller.signal), false);
	assert.ok(!dialogs.queryByRole('dialog'));
});
