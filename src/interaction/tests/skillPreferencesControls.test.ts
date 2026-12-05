import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Setting, TextComponent } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import type { SkillSettings } from '../../types';
import { mockModalHost } from './modalHost';

type HostButton = HTMLButtonElement & { clickResult?: Promise<void> };

void test('skill preferences preserve the native chooser, manual path validation, and budget rollback', async t => {
	mockModalHost(t);
	const host = createRequire(__filename)('obsidian') as typeof import('obsidian');
	const addText = Reflect.get(host.Setting.prototype, 'addText');
	t.mock.method(host.Setting.prototype, 'addText', function (this: Setting, configure: (input: TextComponent) => void) {
		return addText.call(this, input => {
			input.getValue = () => input.inputEl.value;
			configure(input);
		});
	});
	const { renderSkillPreferences } = await import('../skills/generalSettings');

	const fixture = await mkdtemp(join(tmpdir(), 'scribe-skill-prefs-'));
	t.after(() => rm(fixture, { recursive: true, force: true }));
	const notFolder = join(fixture, 'ordinary-file.txt');
	const previouslySelected = join(fixture, 'saved-selection');
	await writeFile(notFolder, 'Synthetic file');
	const initial: SkillSettings = {
		sharedDirectories: [previouslySelected], disabledIds: ['legacy-disabled'], catalogBudgetPercent: 2.75, catalogBudgetMaxTokens: 14789,
	};
	const settings = { skillSettings: initial };
	const saveSettings = t.mock.fn(async () => {});
	const notify = t.mock.fn();
	const sharedDirectory = t.mock.fn(async (path: string) => path);
	const choose = t.mock.fn<(_owner: unknown, _options: { title: string; properties: string[] }) =>
		Promise<{ canceled: boolean; filePaths: string[] }>>(async () => ({ canceled: true, filePaths: [] }));
	const owner = {};
	Object.assign(testWindow, { electronWindow: owner, electron: { remote: { dialog: { showOpenDialog: choose } } } });
	t.after(() => {
		Reflect.deleteProperty(testWindow, 'electronWindow');
		Reflect.deleteProperty(testWindow, 'electron');
	});

	const document = testWindow.document as unknown as Document;
	const shell = document.body.createDiv();
	const page = shell.createDiv();
	const modalHost = shell.createDiv();
	t.after(() => shell.remove());
	const plugin = {
		app: { modalHost }, saveSettings,
		services: { settings, orchestration: { skills: { options: () => settings.skillSettings, notify, sharedDirectory } } },
	} as unknown as ScribeAiPlugin;
	renderSkillPreferences(plugin, page);
	const view = within(page);
	const dialogs = within(modalHost);
	const click = async (button: HostButton) => { button.click(); await button.clickResult; };
	const enter = (input: HTMLInputElement, value: string) => dispatchInDom(() => fireEvent.input(input, { target: { value } }));
	const row = (name: string) => {
		const result = view.getByText(name, { selector: '.setting-item-name' }).closest<HTMLElement>('.setting-item');
		assert.ok(result);
		return within(result);
	};
	const notice = () => Array.from(document.querySelectorAll('.notice')).at(-1)?.textContent;

	const add = view.getByRole<HostButton>('button', { name: 'Add folder' });
	await click(add);
	assert.deepEqual(choose.mock.calls[0]?.arguments, [owner, {
		title: 'Choose shared skills folder', properties: ['openDirectory', 'dontAddToRecent'],
	}]);
	assert.ok(!dialogs.queryByRole('dialog'));
	assert.equal(saveSettings.mock.callCount(), 0);

	choose.mock.mockImplementationOnce(async () => { throw new Error('Fixture chooser unavailable'); });
	await click(add);
	const manual = dialogs.getByRole('dialog');
	assert.equal(manual.querySelector('.modal-title')?.textContent, 'Add shared skills folder');
	const body = manual.querySelector<HTMLElement>('.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body');
	const actions = manual.querySelector<HTMLElement>('.scribe-ui-dialog-layout > .scribe-ui-dialog-actions');
	assert.ok(body && actions, 'manual path fields and action use the shared dialog layout');
	assert.ok(within(body).getByText('Full folder path', { selector: '.setting-item-name' }));
	const path = within(body).getByRole<HTMLInputElement>('textbox');
	const submit = within(actions).getByRole<HostButton>('button', { name: 'Add' });
	assert.ok(path.closest('.setting-item-control') && submit.closest('.setting-item-control'));
	assert.ok(!path.classList.contains('scribe-ui-input') && !submit.classList.contains('scribe-ui-button'));
	enter(path, notFolder);
	await click(submit);
	assert.equal(within(body).getByRole('alert').textContent, 'The path must point to a file or folder of the selected type.');
	assert.ok(manual.isConnected);
	assert.equal(path.value, notFolder);
	assert.equal(sharedDirectory.mock.callCount(), 0);
	assert.equal(saveSettings.mock.callCount(), 0);

	enter(path, '  ' + fixture + '  ');
	await click(submit);
	assert.ok(!manual.isConnected);
	assert.deepEqual(sharedDirectory.mock.calls[0]?.arguments, [fixture]);
	assert.deepEqual(settings.skillSettings.sharedDirectories, [previouslySelected, fixture]);
	await click(row(fixture).getByTitle<HostButton>('Remove folder'));
	assert.deepEqual(settings.skillSettings.sharedDirectories, [previouslySelected]);
	assert.ok(!view.queryByText(fixture));

	const share = row('Context share (percent)').getByRole<HTMLInputElement>('spinbutton');
	const limit = row('Absolute token maximum').getByRole<HTMLInputElement>('spinbutton');
	assert.deepEqual([share.value, share.min, share.max, share.step], ['2.75', '0.01', '100', '0.5']);
	assert.deepEqual([limit.value, limit.min, limit.step], ['14789', '1', '1']);
	share.focus();
	share.value = '101';
	share.blur();
	limit.focus();
	limit.value = '2.25';
	limit.blur();
	assert.deepEqual([share.value, limit.value], ['2.75', '14789']);
	assert.equal(notice(), 'Enter a number within the allowed range.');
	assert.equal(saveSettings.mock.callCount(), 2);

	share.focus();
	share.value = '6.5';
	dispatchInDom(() => fireEvent.keyDown(share, { key: 'Enter' }));
	await waitFor(() => assert.equal(notify.mock.callCount(), 3));
	assert.equal(settings.skillSettings.catalogBudgetPercent, 6.5);
	assert.ok(document.activeElement !== share);

	saveSettings.mock.mockImplementationOnce(async () => { throw new Error('Fixture write rejected'); });
	limit.focus();
	limit.value = '3000';
	limit.blur();
	await waitFor(() => assert.equal(limit.value, '14789'));
	assert.equal(notice(), 'Fixture write rejected');
	assert.equal(notify.mock.callCount(), 3);
	assert.deepEqual(settings.skillSettings, { ...initial, catalogBudgetPercent: 6.5 });
});
