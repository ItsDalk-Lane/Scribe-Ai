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

void test('the skills settings list retains search focus and checks consent before use or removal', async t => {
	mockModalHost(t);
	const host = createRequire(__filename)('obsidian') as typeof import('obsidian');
	const tooltip = t.mock.method(host, 'setTooltip', () => {});
	const { renderSkillSettings } = await import('../skills/skillUi');
	const healthy: LibrarySkill = {
		name: 'sample', displayName: 'Example with a long title', path: 'fixture/sample',
		description: 'Only the directory matching phrase', defaultPrompt: 'Open the test draft.',
		icon: 'fixture.gif', source: { kind: 'local' }, enabled: true,
		allowImplicit: false, userInvocable: true, usage: { count: 1, lastUsedAt: 1 }, dependencies: [],
	};
	const broken: LibrarySkill = {
		...healthy, name: 'broken', displayName: 'Broken example', path: 'fixture/broken', icon: undefined,
		source: { kind: 'builtin' }, description: 'Failed sample', error: 'Unreadable skill header', usage: { count: 0 },
	};
	let installed: LibrarySkill[] = [];
	let loaded!: (skills: LibrarySkill[]) => void;
	const list = t.mock.fn<ManagedSkillLibrary['list']>(async () => installed);
	list.mock.mockImplementationOnce(() => new Promise(resolve => { loaded = resolve; }));
	let finishToggle: (() => void) | undefined;
	const setEnabled = t.mock.fn<ManagedSkillLibrary['setEnabled']>(async (name, enabled) => {
		if (!enabled) await new Promise<void>(resolve => { finishToggle = () => resolve(); });
		installed = installed.map(item => item.name === name ? { ...item, enabled } : item);
	});
	const revision = t.mock.fn<ManagedSkillLibrary['revision']>(async () => 'fixture-revision');
	const remove = t.mock.fn<ManagedSkillLibrary['remove']>(async name => {
		installed = installed.filter(item => item.name !== name);
	});
	const readIcon = t.mock.fn<ManagedSkillLibrary['readIcon']>(async () => 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
	const openSkillChat = t.mock.fn<ScribeAiPlugin['openSkillChat']>(async () => {});
	const closeSettings = t.mock.fn();
	const warning = t.mock.fn<(count: number) => void>();
	const notify = t.mock.fn();
	const unsubscribe = t.mock.fn();
	const budget = { shortened: false, omitted: [] };
		let builtinStates: { name: string; status: 'installed' | 'removed' | 'missing' | 'modified' | 'conflict' }[] = [
			{ name: 'visualize', status: 'installed' },
		];
		const skills = {
			library: { list, setEnabled, readIcon, revision, remove, builtinStatus: async () => builtinStates },
			options: () => ({ sharedDirectories: [], catalogBudgetPercent: 2, catalogBudgetMaxTokens: 10000 }),
			subscribe: () => unsubscribe, budgetStatus: () => budget, notify,
		};
	const document = testWindow.document as unknown as Document;
	const shell = document.body.createDiv();
	const settings = shell.createDiv();
	const modalHost = shell.createDiv();
	const plugin = {
		app: { modalHost, setting: { close: closeSettings } },
		services: { settings: {}, orchestration: { skills } }, openSkillChat,
	} as unknown as ScribeAiPlugin;
	const page = renderSkillSettings(plugin, settings, warning);
	t.after(async () => { page.dispose(); await Promise.resolve(); shell.remove(); });
	const view = within(settings);
	const dialogs = within(modalHost);
	assert.equal((await view.findByRole('status')).textContent, 'Loading…');
	assert.ok(!view.queryByText('No skills yet'));
	loaded([]);
		const empty = await view.findByText('No skills yet');
		assert.ok(empty.classList.contains('scribe-ui-empty-state') && empty.querySelector('.scribe-ui-icon[aria-hidden="true"]'));
		// 外层工具栏不再单独展示“恢复内置技能”，添加技能为胶囊触发按钮；内置技能齐全时菜单里不出现“添加内置技能”。
		assert.equal(view.queryByRole('button', { name: 'Restore built-in skills' }), null);
		const addButton = view.getByRole('button', { name: 'Add skill' });
		assert.ok(addButton.classList.contains('scribe-skill-add-trigger'));
		click(addButton);
		await within(document.body).findByRole('menuitem', { name: 'Local import' });
		assert.equal(within(document.body).queryByRole('menuitem', { name: 'Add built-in skills' }), null);
		click(addButton);
		// 当有内置技能被删除后，“添加内置技能”才出现在添加技能菜单中。
		builtinStates = [{ name: 'visualize', status: 'removed' }];
		testWindow.dispatchEvent(new testWindow.Event('focus'));
		await waitFor(() => {
			click(addButton);
			assert.ok(within(document.body).queryByRole('menuitem', { name: 'Add built-in skills' }));
			click(addButton);
		});

	installed = [broken, healthy];
	testWindow.dispatchEvent(new testWindow.Event('focus'));
	const all = await view.findByRole('region', { name: 'Your skills' });
	await within(all).findByText(healthy.displayName!);
	assert.deepEqual(Array.from(all.querySelectorAll('.scribe-skill-summary strong'), name => name.textContent), [healthy.displayName, broken.displayName]);
	assert.equal(warning.mock.calls.at(-1)?.arguments[0], 1);
	assert.ok(view.getByText('Not used in over 90 days · sample'));
	const card = (name: string) => {
		const row = within(all).getByText(name, { selector: 'strong' }).closest<HTMLElement>('.scribe-skill-card');
		assert.ok(row);
		return row;
	};
	const primary = card(healthy.displayName!);
	assert.ok(primary.querySelector('button.scribe-skill-summary.scribe-ui-button'));
	assert.ok(within(primary).getByText('Local').classList.contains('scribe-ui-badge'));
	await waitFor(() => assert.ok(primary.querySelector('img.scribe-skill-icon[alt=""]')));
	assert.deepEqual(readIcon.mock.calls.map(call => call.arguments), [['sample']]);
	const title = within(primary).getByText(healthy.displayName!);
	Object.defineProperties(title, { clientWidth: { value: 100 }, scrollWidth: { value: 160, configurable: true } });
	dispatchInDom(() => fireEvent.pointerEnter(title));
	assert.ok(tooltip.mock.calls.some(call => call.arguments[0] === title && call.arguments[1] === healthy.displayName));
	assert.equal(title.getAttribute('title'), null);
	Object.defineProperty(title, 'scrollWidth', { value: 100 });
	dispatchInDom(() => fireEvent.pointerEnter(title));
	assert.ok(tooltip.mock.calls.some(call => call.arguments[0] === title && call.arguments[1] === ''));

	const search = view.getByRole<HTMLInputElement>('textbox', { name: 'Search skills' });
	assert.ok(search.classList.contains('scribe-ui-input'));
	assert.equal(search.type, 'text');
	const filter = (value: string) => dispatchInDom(() => fireEvent.change(search, { target: { value } }));
	filter(' unreadable SKILL ');
	assert.equal(all.querySelectorAll('.scribe-skill-card').length, 1);
	const invalid = card(broken.displayName!);
	assert.ok(within(invalid).getByRole<HTMLButtonElement>('switch', { name: 'Enable broken' }).disabled);
	assert.ok(within(invalid).getByRole<HTMLButtonElement>('button', { name: 'Use now: broken' }).disabled);
	filter('no matching entry');
	assert.ok(within(all).getByText('No skills match your search.').classList.contains('scribe-ui-empty-state'));
	const clear = view.getByRole<HTMLButtonElement>('button', { name: 'Clear search' });
	assert.ok(clear.classList.contains('scribe-ui-icon-button'));
	clear.focus();
	click(clear);
	assert.ok(document.activeElement === search);
	assert.equal(search.value, '');
	assert.equal(all.querySelectorAll('.scribe-skill-card').length, 2);

	const active = card(healthy.displayName!);
	const toggle = within(active).getByRole<HTMLButtonElement>('switch', { name: 'Enable sample' });
	assert.equal(toggle.getAttribute('aria-checked'), 'true');
	click(toggle);
	click(toggle);
	assert.ok(toggle.disabled && view.getByText('Updating skills…'));
	assert.deepEqual(setEnabled.mock.calls.map(call => call.arguments), [['sample', false]]);
	finishToggle?.();
	await waitFor(() => assert.equal(toggle.getAttribute('aria-checked'), 'false'));
	assert.ok(!toggle.disabled);
	assert.equal(notify.mock.callCount(), 1);

	const getConfirm = async (title: string) => {
		const heading = await dialogs.findByText(title, { selector: '.modal-title' });
		const modal = heading.closest<HTMLElement>('[role="dialog"]');
		assert.ok(modal);
		return within(modal);
	};
	click(within(active).getByRole('button', { name: 'Use now: sample' }));
	const use = await getConfirm('Enable and use skill');
	click(use.getByRole('button', { name: 'Cancel' }));
	await waitFor(() => assert.ok(!view.queryByText('Updating skills…')));
	assert.equal(setEnabled.mock.callCount(), 1);
	assert.equal(openSkillChat.mock.callCount(), 0);
	assert.equal(closeSettings.mock.callCount(), 0);
	click(within(active).getByRole('button', { name: 'Use now: sample' }));
	const approved = await getConfirm('Enable and use skill');
	click(approved.getByRole('button', { name: 'Enable and use' }));
	await waitFor(() => {
		assert.equal(closeSettings.mock.callCount(), 1);
		assert.ok(!view.queryByText('Updating skills…'));
	});
	assert.deepEqual(setEnabled.mock.calls.map(call => call.arguments), [['sample', false], ['sample', true]]);
	assert.deepEqual(openSkillChat.mock.calls.map(call => call.arguments), [[{
		kind: 'use', skillId: healthy.path, draft: healthy.defaultPrompt,
	}]]);

	const uninstall = within(active).getByRole('button', { name: 'Uninstall sample' });
	click(uninstall);
	const first = await getConfirm('Uninstall sample？');
	click(first.getByRole('button', { name: 'Cancel' }));
	await waitFor(() => assert.ok(!view.queryByText('Updating skills…')));
	assert.equal(remove.mock.callCount(), 0);
	click(uninstall);
	const second = await getConfirm('Uninstall sample？');
	click(second.getByRole('button', { name: 'Uninstall' }));
	await waitFor(() => assert.equal(all.querySelectorAll('.scribe-skill-card').length, 1));
	assert.deepEqual(revision.mock.calls.map(call => call.arguments), [['sample'], ['sample']]);
	assert.deepEqual(remove.mock.calls.map(call => call.arguments), [['sample', 'fixture-revision']]);
});
