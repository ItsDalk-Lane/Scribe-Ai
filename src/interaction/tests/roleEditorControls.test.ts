import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import type ScribeAiPlugin from '../../main';
import type { SubagentRole, SubagentSettings } from '../../types';
import { mockModalHost } from './modalHost';

type HostButton = HTMLButtonElement & { clickResult?: Promise<void> };

void test('role editing keeps host field order, model choices, validation, and save results', async t => {
	mockModalHost(t);
	const { renderSubagentSettings } = await import('../SubagentSettings');
	const { uiText } = await import('../uiText');
	const { container: modalHost } = renderInDom(t, null);
	const { container: settingsHost } = renderInDom(t, null);
	const preference = within(settingsHost);
	const dialogs = within(modalHost);
	const retired: SubagentRole = {
		name: 'retired-role', description: 'Previous description', instructions: 'Previous instructions', readOnly: true,
		model: { providerId: 'fixture', model: 'retired-model', reasoning: 'high' },
	};
	const initial: SubagentSettings = { mode: 'explicit', maxConcurrent: 2, maxDepth: 1, roles: [retired] };
	const settings = {
		subagents: initial, providerId: 'fixture', model: 'reasoner', disabledProviderIds: ['disabled'], customProviders: {},
		providerModels: { fixture: ['reasoner', 'plain', 'image-output'], disabled: ['hidden-model'] },
		communication: { providerNames: {} },
	};
	const models = {
		providers: () => [{ id: 'fixture', label: 'Fixture provider', models: [] }],
		modelType: (_provider: string, model: string) => model === 'image-output' ? 'image' : 'text',
		thinkingOptions: ({ model }: { model: string }) => ({ levels: model === 'reasoner' ? ['off', 'low', 'high'] : [] }),
	};
	let persisted: SubagentSettings | undefined;
	let write: Promise<void> | undefined;
	let rejectSave = false;
	const saveSettings = t.mock.fn(async () => {
		await write;
		if (rejectSave) throw new Error('Fixture save rejected');
		persisted = structuredClone(settings.subagents);
	});
	const settingsChanged = t.mock.fn();
	const plugin = { app: { modalHost }, services: { settings, communication: { models },
		orchestration: { sessions: { subagents: { settingsChanged } } } }, saveSettings } as unknown as ScribeAiPlugin;
	renderSubagentSettings(settingsHost, plugin, uiText());
	const button = (host: HTMLElement, name: string) => within(host).getByRole<HostButton>('button', { name });
	const input = (host: HTMLElement, name: string) => within(host).getByRole<HTMLInputElement | HTMLTextAreaElement>('textbox', { name });
	const select = (host: HTMLElement, name: string) => within(host).getByRole<HTMLSelectElement>('combobox', { name });
	const setInput = (host: HTMLElement, name: string, value: string) =>
		dispatchInDom(() => fireEvent.input(input(host, name), { target: { value } }));
	const choose = (host: HTMLSelectElement, value: string) =>
		dispatchInDom(() => fireEvent.change(host, { target: { value } }));
	const lastNotice = () => Array.from(modalHost.ownerDocument.querySelectorAll('.notice')).at(-1)?.textContent;
	const options = (control: HTMLSelectElement) => Array.from(control.options, option => option.textContent);
	const editRetired = () => {
		const row = preference.getByText('retired-role', { selector: '.setting-item-name' }).closest<HTMLElement>('.setting-item');
		assert.ok(row);
		button(row, 'Edit role').click();
		return dialogs.getByRole('dialog');
	};

	preference.getByRole('button', { name: 'Add role' }).click();
	const adding = dialogs.getByRole('dialog');
	const body = adding.querySelector('.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body');
	const actions = adding.querySelector<HTMLElement>('.scribe-ui-dialog-layout > .scribe-ui-dialog-actions');
	assert.ok(body && actions, 'The role editor uses the shared dialog body and actions');
	assert.equal(adding.querySelector('.modal-title')?.textContent, 'Add role');
	assert.deepEqual(Array.from(body.querySelectorAll(':scope > .setting-item > .setting-item-info > .setting-item-name'), row => row.textContent), [
		'Role name', 'When to use this role', 'Instructions for this role', 'Read-only role', 'Models', 'Thinking level',
	]);
	assert.equal(input(adding, 'Instructions for this role').getAttribute('rows'), '4');
	assert.deepEqual(within(actions).getAllByRole('button').map(item => item.textContent), ['Cancel', 'Save']);
	const model = select(adding, 'Models');
	const thinking = select(adding, 'Thinking level');
	assert.deepEqual(options(model), ['Use the main agent’s model', 'Fixture provider · reasoner', 'Fixture provider · plain']);
	assert.equal(model.value, '');
	assert.equal(thinking.disabled, true);
	assert.deepEqual(options(thinking), ['Use the model default']);
	const save = button(actions, 'Save');
	save.click();
	assert.match(lastNotice() ?? '', /Enter a description and instructions/u);

	setInput(adding, 'Role name', 'retired-role');
	setInput(adding, 'When to use this role', '  Review references  ');
	setInput(adding, 'Instructions for this role', '  Use the assigned notes.  ');
	save.click();
	assert.equal(lastNotice(), 'A custom role already uses this name.');
	assert.equal(saveSettings.mock.callCount(), 0);
	setInput(adding, 'Role name', '  reviewer  ');
	within(adding).getByRole('checkbox').click();
	const reasoner = JSON.stringify(['fixture', 'reasoner']);
	choose(model, reasoner);
	assert.equal(thinking.disabled, false);
	assert.deepEqual(Array.from(thinking.options, option => option.value), ['', 'off', 'low', 'high']);
	assert.match(body.textContent ?? '', /This role may send its task and assigned material to Fixture provider\./u);
	choose(thinking, 'low');
	choose(model, JSON.stringify(['fixture', 'plain']));
	assert.equal(thinking.disabled, true);
	assert.equal(thinking.value, '');
	choose(model, reasoner);
	assert.equal(thinking.value, '');
	choose(thinking, 'high');

	let finishWrite = () => {};
	write = new Promise<void>(resolve => { finishWrite = resolve; });
	save.click();
	save.click();
	assert.ok(save.disabled && adding.isConnected);
	assert.equal(saveSettings.mock.callCount(), 1);
	assert.equal(settingsChanged.mock.callCount(), 0);
	assert.equal(persisted, undefined);
	finishWrite();
	await save.clickResult;
	assert.equal(settingsChanged.mock.callCount(), 1);
	write = undefined;
	assert.ok(!adding.isConnected);
	const reviewer: SubagentRole = {
		name: 'reviewer', description: 'Review references', instructions: 'Use the assigned notes.', readOnly: true,
		model: { providerId: 'fixture', model: 'reasoner', reasoning: 'high' },
	};
	assert.deepEqual(persisted, { ...initial, roles: [retired, reviewer] });
	assert.ok(preference.getByText('reviewer', { selector: '.setting-item-name' }));

	const unavailable = editRetired();
	assert.equal(unavailable.querySelector('.modal-title')?.textContent, 'Edit role');
	const rememberedModel = select(unavailable, 'Models');
	assert.equal(rememberedModel.value, JSON.stringify(['fixture', 'retired-model']));
	const unavailableOption = rememberedModel.selectedOptions[0];
	assert.ok(unavailableOption?.disabled);
	assert.equal(unavailableOption.textContent, 'retired-model · Model unavailable');
	button(unavailable, 'Save').click();
	assert.equal(lastNotice(), 'Model unavailable');
	assert.equal(saveSettings.mock.callCount(), 1);
	setInput(unavailable, 'Instructions for this role', 'Discard this draft');
	button(unavailable, 'Cancel').click();
	assert.ok(!unavailable.isConnected);
	assert.equal(settings.subagents.roles[0]?.instructions, 'Previous instructions');

	const editing = editRetired();
	choose(select(editing, 'Models'), '');
	const replace = button(editing, 'Save');
	const before = settings.subagents;
	rejectSave = true;
	replace.click();
	await replace.clickResult;
	assert.ok(editing.isConnected && !replace.disabled && settings.subagents === before);
	assert.equal(lastNotice(), uiText().saveFailed);
	rejectSave = false;
	replace.click();
	await replace.clickResult;
	assert.ok(!editing.isConnected);
	const inherited = { ...retired };
	delete inherited.model;
	assert.deepEqual(persisted, { ...initial, roles: [inherited, reviewer] });
	assert.equal(saveSettings.mock.callCount(), 3);
});
