import { testWindow } from '../../ui/tests/domWindow';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { App, Setting } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { DEFAULT_SETTINGS } from '../../orchestration/settings/defaults';
import type { ModelCatalogStore } from '../../orchestration/storage/modelCatalogStore';
import type { ModelCatalogResult, ModelProviderInfo } from '../../types';
import { mockModalHost } from './modalHost';

void test('model settings keep the disclosure and native actions independent across settings renders', async t => {
	mockModalHost(t);
	const { ScribeAiSettingTab } = await import('../SettingsTab');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const doc = testWindow.document as unknown as Document;
	const shell = doc.body.createDiv();
	const settingsHost = shell.createDiv();
	const modalHost = shell.createDiv();
	const app = { modalHost, keymap: { pushScope() {}, popScope() {} },
		secretStorage: { getSecret: (id: string) => id === 'fixture-linked' ? 'fixture-value' : null } } as unknown as App;
	const settings = structuredClone(DEFAULT_SETTINGS);
	const alphaModels = ['second-fixture-model', 'first-fixture-model'];
	const baseUrl = 'https://models.fixture.invalid/v1';
	const protocol = 'openai-completions';
	const providers: ModelProviderInfo[] = [
		{ id: 'alpha', label: 'Alpha fixture', models: [], baseUrl, protocol, protocols: [protocol] },
		{ id: 'beta', label: 'Beta fixture', models: [], baseUrl, protocol, protocols: [protocol] },
		{ id: 'empty', label: 'Empty fixture', models: [], baseUrl, protocol, protocols: [protocol] },
	];
	const catalogue: ModelCatalogResult = {
		models: alphaModels, source: 'provider',
		details: new Map([[alphaModels[0]!, { inputModalities: ['image'] }]]),
	};
	let nextRead: Promise<ModelCatalogResult> | undefined;
	const read = t.mock.fn<ModelCatalogStore['read']>(async id => {
		const deferred = nextRead;
		nextRead = undefined;
		return deferred ?? (id === 'alpha' ? catalogue : undefined);
	});
	const clearSettings = t.mock.fn(() => {});
	const saveSettings = t.mock.fn(async () => {});
	const fetchConnection = t.mock.fn(async () => assert.fail('The fixture does not request a provider'));
	const saveProviderAvailability = t.mock.fn(async (id: string, enabled: boolean) => {
		settings.disabledProviderIds = enabled ? [] : [id];
	});
	const plugin = {
		register() {}, manifest: { name: 'Fixture' }, saveSettings, saveProviderAvailability,
		async savePanelSettings(update: { annotationLocation: typeof settings.annotationLocation }) { Object.assign(settings, update); },
		services: {
			settings, orchestration: { skills: { library: { list: async () => [] } } },
			communication: {
				models: { providers: () => providers, modelType: (id: string) => id === 'beta' ? 'image' : 'text' },
				modelCatalog: { read, clearSettings, fetchConnection },
			},
		},
	} as unknown as ScribeAiPlugin;
	const tab = new ScribeAiSettingTab(app, plugin);
	tab.app = app;
	const [group] = tab.getSettingDefinitions();
	assert.ok(group && 'type' in group && group.type === 'group');
	const [definition] = group.items ?? [];
	assert.ok(definition && 'render' in definition && definition.render);
	const render = definition.render;
	const mount = () => {
		const settingEl = settingsHost.createDiv();
		const controlEl = settingEl.createDiv();
		const setting = { settingEl, controlEl } as unknown as Setting;
		const dispose = render(setting, {} as Parameters<typeof render>[1]);
		assert.ok(dispose);
		return () => { dispose(); settingEl.remove(); };
	};
	let unmount = mount();
	t.after(() => { unmount(); shell.remove(); });

	const navigate = (name: string) => within(settingsHost).getByRole('tab', { name }).click();
	const panel = () => doc.getElementById('scribe-ai-settings-models')!;
	const modals = within(modalHost);
	const button = (parent: HTMLElement, name: string | RegExp) => within(parent).getByRole<HTMLButtonElement>('button', { name });
	const locationRow = within(settingsHost).getByText('Comments and remarks location').closest('.setting-item');
	const annotationLocation = locationRow?.querySelector('select');
	assert.ok(annotationLocation);
	assert.equal(locationRow?.previousElementSibling?.querySelector('.setting-item-name')?.textContent, text.chatLocation);
	assert.deepEqual(Array.from(annotationLocation.options).map(option => option.value), ['right-sidebar', 'left-sidebar', 'editor-tab', 'modal']);
	annotationLocation.value = 'modal';
	annotationLocation.dispatchEvent(new testWindow.Event('change') as unknown as Event);
	assert.equal(settings.annotationLocation, 'modal');
	navigate(text.modelsTab);
	const add = button(panel(), text.addProvider);
	const emptyList = within(panel()).getByText(text.noProvidersYet);
	assert.ok(emptyList.classList.contains('scribe-ui-empty-state') && !emptyList.hidden);
	assert.ok(add.type === 'button' && add.classList.contains('scribe-ui-button') && add.querySelector('.scribe-ui-icon'));
	add.click();
	assert.equal(modals.getByRole('dialog').querySelector('.modal-title')?.textContent, text.addProvider);

	settings.providerModels = { alpha: alphaModels, beta: ['image-output'], empty: [] };
	settings.communication.providerNames.alpha = 'Renamed alpha';
	settings.communication.credentialIds = { alpha: 'fixture-linked', beta: 'fixture-missing' };
	navigate(text.generalTab);
	assert.ok(!modals.queryByRole('dialog'), 'Leaving models closes its add dialog');
	navigate(text.modelsTab);
	assert.ok(within(panel()).getByText(text.noProvidersYet).hidden);
	const cards = () => Array.from(panel().querySelectorAll<HTMLLIElement>('.scribe-provider-list > li'));
	assert.deepEqual(cards().map(card => card.querySelector('.scribe-provider-title')?.textContent),
		['Renamed alpha', 'Beta fixture', 'Empty fixture']);
	const alphaName = ['Renamed alpha', text.modelsCount.replace('{count}', '2'), text.credentialReady].join(' ');
	const disclosure = (card: HTMLElement, name: string | RegExp) => {
		const expand = button(card, name);
		const content = doc.getElementById(expand.getAttribute('aria-controls') ?? '');
		assert.ok(expand.tagName === 'BUTTON' && expand.type === 'button' && expand.classList.contains('scribe-ui-button') && content);
		assert.ok(!expand.querySelector('button, input, [tabindex]'), 'Native actions are separate from the disclosure');
		return { expand, content };
	};
	const [alpha, beta, empty] = cards();
	assert.ok(alpha && beta && empty);
	const first = disclosure(alpha, alphaName);
	const mediaOnly = disclosure(beta, /Beta fixture/);
	const noModels = disclosure(empty, /Empty fixture/);
	assert.ok(new Set([first.content.id, mediaOnly.content.id, noModels.content.id]).size === 3);
	assert.ok(within(beta).getByText(text.credentialMissing));
	const toggle = (card: HTMLElement) => within(card).getByRole<HTMLInputElement>('checkbox', { name: text.includeProviderModels });
	assert.ok(toggle(beta).disabled && toggle(empty).disabled);
	toggle(empty).click();
	assert.equal(saveProviderAvailability.mock.callCount(), 0);
	assert.ok(noModels.content.hidden);
	noModels.expand.click();
	assert.ok(!noModels.content.hidden && noModels.expand.getAttribute('aria-expanded') === 'true');
	assert.ok(within(noModels.content).getByText(text.noModelsAdded).classList.contains('scribe-ui-empty-state'));

	first.expand.focus();
	first.expand.click();
	assert.ok(doc.activeElement === first.expand && !first.content.hidden && first.expand.getAttribute('aria-expanded') === 'true');
	const repeated = new doc.defaultView!.KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
	assert.equal(first.expand.dispatchEvent(repeated), false);
	await setImmediate();
	const rows = within(first.content).getAllByRole('listitem');
	assert.deepEqual(rows.map(row => row.querySelector('.scribe-configured-model-name')?.textContent), alphaModels);
	assert.ok(rows.every(row => row.tagName === 'LI' && row.classList.contains('scribe-ui-list-item')));
	assert.ok(rows[0]?.querySelector('[data-capability="eye"]'));
	const cancel = (opener: HTMLButtonElement, title: string) => {
		assert.ok(!opener.classList.contains('scribe-ui-button'));
		opener.click();
		const dialog = modals.getByRole('dialog');
		assert.ok(dialog.textContent?.includes(title));
		button(dialog, text.cancel).click();
		assert.ok(!modals.queryByRole('dialog'));
		assert.ok(!first.content.hidden && first.expand.getAttribute('aria-expanded') === 'true');
	};
	cancel(button(alpha, text.editCredential), text.configureProvider);
	cancel(button(alpha, text.remove), text.removeProvider);
	cancel(button(rows[0]!, text.removeModel), text.removeModelConfirm.replace('{model}', alphaModels[0]!));
	assert.equal(saveSettings.mock.callCount(), 0);

	toggle(alpha).click();
	await setImmediate();
	assert.deepEqual(saveProviderAvailability.mock.calls.map(call => call.arguments), [['alpha', false]]);
	assert.ok(!disclosure(cards()[0]!, alphaName).content.hidden && !toggle(cards()[0]!).checked);
	navigate(text.generalTab);
	navigate(text.modelsTab);
	assert.ok(!disclosure(cards()[0]!, alphaName).content.hidden);
	assert.ok(!disclosure(cards()[2]!, /Empty fixture/).content.hidden);

	unmount();
	unmount = mount();
	const oldPanel = panel();
	const oldCard = cards()[0]!;
	const reopened = disclosure(oldCard, alphaName);
	assert.ok(reopened.content.hidden, 'A fresh settings render starts closed');
	let finishRead!: (catalogue: ModelCatalogResult) => void;
	nextRead = new Promise(resolve => { finishRead = resolve; });
	reopened.expand.click();
	tab.hide();
	assert.ok(!oldPanel.isConnected && oldPanel.contains(oldCard), 'Hide removes the panel while the pending catalogue still refers to its card');
	finishRead(catalogue);
	await setImmediate();
	assert.ok(!reopened.content.querySelector('[data-capability]'), 'A late catalogue result cannot update a hidden settings lifetime');
	unmount();
	unmount = mount();
	assert.ok(disclosure(cards()[0]!, alphaName).content.hidden && !reopened.content.isConnected);
	assert.equal(clearSettings.mock.callCount(), 4);
	assert.equal(fetchConnection.mock.callCount(), 0);
});
