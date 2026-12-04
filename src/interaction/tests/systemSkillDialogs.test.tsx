import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type ScribeAiPlugin from '../../main';
import type { BuiltinStatus, ImportPreview, ManagedSkillLibrary, SystemCandidate } from '../../skills/library/contracts';
import { mockModalHost } from './modalHost';

const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
const button = (view: HTMLElement, name: string) => within(view).getByRole<HTMLButtonElement>('button', { name });
const checkbox = (view: HTMLElement, name: string) => within(view).getByRole<HTMLInputElement>('checkbox', { name });
const escape = (element: HTMLElement) => dispatchInDom(() => fireEvent.keyDown(element, { key: 'Escape' }));

function row(view: HTMLElement, name: string) {
	const card = within(view).getByText(name, { selector: 'strong' }).closest<HTMLElement>('.scribe-skill-card');
	assert.ok(card);
	return card;
}

async function settingsWithLibrary(t: TestContext, library: Partial<ManagedSkillLibrary>) {
	mockModalHost(t);
	const { renderSkillSettings } = await import('../skills/skillUi');
	const shell = (testWindow.document as unknown as Document).body.createDiv();
	const settings = shell.createDiv();
	const modalHost = shell.createDiv();
	const notify = t.mock.fn();
	const skills = {
		library: { list: async () => [], builtinStatus: async () => [], ...library },
		budgetStatus: () => ({ omitted: [], shortened: false }),
		options: () => ({ sharedDirectories: [], catalogBudgetPercent: 2, catalogBudgetMaxTokens: 10000 }),
		subscribe: () => () => {}, notify,
	};
	const plugin = { app: { modalHost, keymap: {} }, services: { settings: {}, orchestration: { skills } } } as unknown as ScribeAiPlugin;
	const page = renderSkillSettings(plugin, settings, () => {});
	let disposed = false;
	const dispose = () => { if (!disposed) { page.dispose(); disposed = true; } };
	t.after(async () => {
		try { dispose(); await Promise.resolve(); }
		finally { shell.remove(); }
	});
	const dialogs = within(modalHost);
	async function dialog(title: string) {
		const heading = await dialogs.findByText(title, { selector: '.modal-title' });
		const modal = heading.closest<HTMLElement>('[role="dialog"]');
		assert.ok(modal);
		return modal;
	}
	async function search() {
		click(await within(settings).findByRole('button', { name: 'Add skill' }));
		click(await within(settings.ownerDocument.body).findByRole('menuitem', { name: 'System search' }));
		return dialog('System search');
	}
		async function restore() {
			click(await within(settings).findByRole('button', { name: 'Add skill' }));
			click(await within(settings.ownerDocument.body).findByRole('menuitem', { name: 'Add built-in skills' }));
			return dialog('Add built-in skills');
		}
		return { dialog, dialogs, dispose, notify, search, restore, settings };
}

void test('system skill search preserves selection, batch review, and late package cleanup', async t => {
	const candidate = (name: string, extra?: Partial<SystemCandidate>): SystemCandidate => ({
		id: name, name, path: '/fixture/' + name, sources: ['Fixture source'], description: name + ' description', status: 'available', ...extra,
	});
	const review = candidate('reviewed', { repair: [{ before: 'before', after: 'after' }], renamedFrom: 'old-name' });
	const failed = candidate('failed');
	const valid = candidate('valid');
	const candidates = [review, failed, valid, candidate('conflict', { status: 'conflict' }), candidate('unreadable', { error: 'Fixture read failed' })];
	const searchSystem = t.mock.fn<ManagedSkillLibrary['searchSystem']>(async () => ({ candidates, warnings: [] }));
	let finishInitial!: (result: Awaited<ReturnType<typeof searchSystem>>) => void;
	searchSystem.mock.mockImplementationOnce(() => new Promise(resolve => { finishInitial = resolve; }));
	const previewLocal = t.mock.fn<ManagedSkillLibrary['previewLocal']>(async path => {
		const item = candidates.find(candidate => candidate.path === path);
		assert.ok(item);
		return { name: item.name, description: item.description, files: ['SKILL.md'], source: { kind: 'system' }, repairs: item.repair ?? [], status: 'new', token: item.id };
	});
	const install = t.mock.fn<ManagedSkillLibrary['install']>(async ({ name }) => { if (name === failed.name) throw new Error('Fixture install failed'); });
	const discard = t.mock.fn<ManagedSkillLibrary['discard']>();
	const { dialog, dialogs, dispose, notify, search } = await settingsWithLibrary(t, { searchSystem, previewLocal, install, discard });
	const system = await search();
	const view = within(system);
	assert.equal((await view.findByRole('status')).textContent, 'Searching for skills…');
	const refresh = button(system, 'Refresh');
	const batch = button(system, 'Import selected');
	assert.ok(refresh.disabled && batch.disabled);
	finishInitial({ candidates: [], warnings: [] });
	const empty = await view.findByText('No skills found in the supported locations.');
	assert.ok(empty.closest('.scribe-ui-dialog-layout > .scribe-ui-dialog-body'), 'System search uses the shared dialog body');
	assert.ok(empty.classList.contains('scribe-ui-empty-state') && refresh.classList.contains('scribe-ui-button') && !refresh.disabled);

	searchSystem.mock.mockImplementationOnce(async () => { throw new Error('Fixture search failed'); });
	click(refresh);
	assert.match((await view.findByRole('alert')).textContent ?? '', /Fixture search failed/u);
	assert.ok(!view.queryByText('No skills found in the supported locations.'));
	click(refresh);
	await view.findByRole('checkbox', { name: valid.name });
	assert.ok(!view.queryByText('Fixture search failed'));
	const reviewRow = row(system, review.name);
	const summary = within(reviewRow).getByText('View formatting repairs');
	assert.ok(summary.tagName === 'SUMMARY' && summary.closest('details')?.open === false);
	assert.match(reviewRow.textContent ?? '', /old-name → reviewed/u);
	for (const name of ['conflict', 'unreadable']) {
		assert.ok(checkbox(system, name).disabled && button(row(system, name), 'Import').disabled);
	}
	assert.equal(within(row(system, 'unreadable')).getByRole('alert').textContent, 'Fixture read failed');
	assert.ok(checkbox(system, review.name).classList.contains('scribe-ui-checkbox'));
	for (const item of [valid, failed, review]) click(checkbox(system, item.name));
	assert.ok(checkbox(system, review.name).checked && !batch.disabled);

	click(batch);
	const confirmation = await dialog('Import skill');
	assert.ok(refresh.disabled && batch.disabled && checkbox(system, valid.name).disabled);
	assert.deepEqual(previewLocal.mock.calls.map(call => call.arguments.slice(0, 2)), [[review.path, 'system']]);
	click(await within(confirmation).findByRole('button', { name: 'Cancel' }));
	await waitFor(() => assert.equal(within(row(system, valid.name)).getByRole('status').textContent, 'Imported'));
	assert.equal(within(reviewRow).getByRole('status').textContent, 'Cancelled');
	assert.equal(within(row(system, failed.name)).getByRole('status').textContent, 'Fixture install failed');
	assert.deepEqual(previewLocal.mock.calls.map(call => call.arguments.slice(0, 2)), [review, failed, valid].map(item => [item.path, 'system']));
	assert.deepEqual(install.mock.calls.map(call => call.arguments[0].name), [failed.name, valid.name]);
	assert.deepEqual(discard.mock.calls.map(call => call.arguments[0].name), [review.name, failed.name, valid.name]);
	assert.equal(notify.mock.callCount(), 1);
	assert.ok(!checkbox(system, valid.name).checked && checkbox(system, review.name).checked);
	const reimport = button(row(system, valid.name), 'Reimport');
	assert.equal(reimport.dataset.variant, 'primary');
	await waitFor(() => assert.ok(!reimport.disabled));

	let finishLate!: (entry: ImportPreview) => void;
	previewLocal.mock.mockImplementationOnce(() => new Promise(resolve => { finishLate = resolve; }));
	click(reimport);
	const signal = previewLocal.mock.calls.at(-1)?.arguments[2];
	assert.ok(signal && !signal.aborted);
	dispose();
	assert.ok(signal.aborted && !dialogs.queryByRole('dialog'));
	const packagePreview: ImportPreview = { name: valid.name, description: '', files: [], source: { kind: 'system' }, repairs: [], status: 'replace', token: 'late' };
	finishLate(packagePreview);
	await waitFor(() => assert.ok(discard.mock.calls.at(-1)?.arguments[0] === packagePreview));
	assert.equal(install.mock.callCount(), 2);
	assert.ok(!dialogs.queryByRole('dialog'));
});

void test('built-in skill restore rechecks each row and keeps nested reset cancellation and revision', async t => {
	let states: BuiltinStatus[] = [{ name: 'present', status: 'installed' }];
	const builtinStatus = t.mock.fn<ManagedSkillLibrary['builtinStatus']>(async () => states);
	const revision = t.mock.fn<ManagedSkillLibrary['revision']>(async () => 'fixture-revision');
	const restore = t.mock.fn<ManagedSkillLibrary['restore']>(async name => {
		if (name === 'removed') throw new Error('Fixture restore failed');
		states = states.map(item => item.name === name ? { ...item, status: 'installed' } : item);
	});
		const settings = await settingsWithLibrary(t, { builtinStatus, revision, restore });
		// 内置技能全部已安装时，下拉菜单里不展示“添加内置技能”。
		click(await within(settings.settings).findByRole('button', { name: 'Add skill' }));
		await within(settings.settings.ownerDocument.body).findByRole('menuitem', { name: 'System search' });
		assert.equal(within(settings.settings.ownerDocument.body).queryByRole('menuitem', { name: 'Add built-in skills' }), null);
		escape(settings.settings.ownerDocument.body);

		states = [{ name: 'edited', status: 'modified' }, { name: 'stale', status: 'missing' },
			{ name: 'removed', status: 'removed' }, { name: 'conflict', status: 'conflict' }];
		testWindow.dispatchEvent(new testWindow.Event('focus'));
		const recovery = await settings.restore();
	await within(recovery).findByRole('button', { name: 'Reset' });
	const restoreAll = button(recovery, 'Restore all');
	assert.ok(restoreAll.classList.contains('scribe-ui-button') && !restoreAll.disabled);
	assert.ok(button(row(recovery, 'conflict'), 'Restore').disabled);
	assert.ok(!button(row(recovery, 'stale'), 'Restore').disabled);

	states = states.map(item => item.name === 'stale' ? { ...item, status: 'installed' } : item);
	click(restoreAll);
	const confirmation = await settings.dialog('Reset built-in skill');
	assert.ok(restoreAll.disabled && button(row(recovery, 'removed'), 'Restore').disabled);
	assert.equal(restore.mock.callCount(), 0);
	assert.deepEqual(revision.mock.calls.map(call => call.arguments), [['edited']]);
	click(await within(confirmation).findByRole('button', { name: 'Cancel' }));
	assert.equal((await within(row(recovery, 'removed')).findByRole('status')).textContent, 'Fixture restore failed');
	await waitFor(() => assert.ok(!restoreAll.disabled && within(row(recovery, 'stale')).queryByRole('button') === null));
	assert.deepEqual(restore.mock.calls.map(call => call.arguments), [['removed', 'removed', undefined]]);
	assert.equal(settings.notify.mock.callCount(), 1);

	click(button(row(recovery, 'edited'), 'Reset'));
	const confirmed = await settings.dialog('Reset built-in skill');
	click(await within(confirmed).findByRole('button', { name: 'Reset' }));
	assert.equal((await within(row(recovery, 'edited')).findByRole('status')).textContent, 'Restored');
	assert.deepEqual(restore.mock.calls.map(call => call.arguments), [
		['removed', 'removed', undefined], ['edited', 'modified', 'fixture-revision'],
	]);
	await waitFor(() => assert.ok(within(row(recovery, 'edited')).queryByRole('button') === null));
	escape(recovery);

		states = [{ name: 'edited', status: 'modified' }];
		testWindow.dispatchEvent(new testWindow.Event('focus'));
		const leaving = await settings.restore();
	click(await within(leaving).findByRole('button', { name: 'Reset' }));
	await settings.dialog('Reset built-in skill');
	settings.dispose();
	await waitFor(() => assert.ok(!settings.dialogs.queryAllByRole('dialog').length));
	assert.equal(restore.mock.callCount(), 2);
});
