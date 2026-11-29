import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { App } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { DEFAULT_SETTINGS } from '../../orchestration/settings/defaults';
import type { ModelCatalogStore } from '../../orchestration/storage/modelCatalogStore';
import type { ModelCatalogResult, ModelProviderInfo } from '../../types';
import { mockModalHost } from './modalHost';

function provider(id: string, label: string, model?: string): ModelProviderInfo {
	const baseUrl = 'https://provider.fixture.invalid/v1';
	const protocol = 'openai-completions';
	return {
		id, label, baseUrl, protocol, protocols: [protocol],
		models: model ? [{
			id: model, contextWindow: 16_384, maxTokens: 4096, input: ['text'], reasoning: false,
			baseUrl, api: protocol, thinkingLevels: [],
		}] : [],
	};
}

void test('Add provider preserves catalogue filters, native selection, and the configuration modal handoff', async t => {
	mockModalHost(t);
	const { renderModelSettings } = await import('../ModelSettings');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const doc = testWindow.document as unknown as Document;
	const shell = doc.body.createDiv();
	const panel = shell.createDiv();
	const modalHost = shell.createDiv();
	const controller = new AbortController();
	t.after(() => { controller.abort(); shell.remove(); });
	const settings = structuredClone(DEFAULT_SETTINGS);
	const openCode = provider('opencode', 'Fixture primary', 'primary-model');
	const variant = provider('opencode-go', 'Fixture secondary', 'variant-only-model');
	const other = provider('fixture-other', 'Other fixture');
	const global = provider('typesafe', 'A long global provider label');
	const domestic = provider('ant-ling', 'Domestic fixture');
	const custom = provider('custom-hidden', 'Unavailable stored endpoint');
	settings.customProviders[custom.id] = { label: custom.label, baseUrl: custom.baseUrl, protocol: custom.protocol };
	const providers = t.mock.fn(() => [variant, other, global, domestic, openCode, custom]);
	const lateAddress = 'https://late.fixture.invalid/v1';
	let finishCatalog!: (catalog: ModelCatalogResult) => void;
	const lateCatalog = new Promise<ModelCatalogResult>(resolve => { finishCatalog = resolve; });
	const read = t.mock.fn<ModelCatalogStore['read']>(async (_id, address) => address === lateAddress ? lateCatalog : undefined);
	const fetchConnection = t.mock.fn(async () => { assert.fail('The fixture does not fetch provider models'); });
	const saveSettings = t.mock.fn(async () => {});
	const getSecret = t.mock.fn(() => { assert.fail('The fixture has no credentials'); });
	const app = { modalHost, secretStorage: { getSecret } } as unknown as App;
	const policy = {
		settings, communication: { models: { providers, modelType: () => 'text' }, modelCatalog: { read, fetchConnection } },
	};
	const plugin = { services: policy, saveSettings } as unknown as ScribeAiPlugin;
	renderModelSettings(app, panel, plugin, text, undefined, controller.signal);
	const open = within(panel).getByRole('button', { name: text.addProvider });
	open.click();
	const modals = within(modalHost);
	const modal = modals.getByRole('dialog');
	const view = within(modal);
	assert.ok(modal.querySelector('.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body'),
		'Adding providers uses the shared dialog body');
	const search = view.getByRole<HTMLInputElement>('searchbox', { name: text.searchProviders });
	assert.ok(search.classList.contains('scribe-ui-input') && search.placeholder === text.searchProviders);
	const group = view.getByRole('radiogroup', { name: text.pickProvider });
	const radios = within(group).getAllByRole<HTMLInputElement>('radio');
	const [all, china, worldwide, aggregators, rest] = radios;
	assert.ok(all && china && worldwide && aggregators && rest);
	assert.equal(group.tagName, 'FIELDSET');
	assert.ok(all.name && radios.every(radio => radio.name === all.name && radio.type === 'radio' && radio.classList.contains('scribe-ui-radio')));
	assert.deepEqual(radios.map(radio => [radio.value, radio.checked]),
		[['all', true], ['domestic', false], ['global', false], ['aggregator', false], ['other', false]]);
	const counts = () => Array.from(group.querySelectorAll('.scribe-ui-badge'), badge => badge.textContent);
	const categoryLabels = [text.allProviders, text.categoryDomestic, text.categoryGlobal, text.categoryAggregator, text.categoryOther];
	const readCategoryNames = (expectedCounts: string[]) => {
		for (const [index, radio] of radios.entries()) {
			const caption = doc.getElementById(radio.getAttribute('aria-labelledby') ?? '');
			assert.ok(caption && caption === radio.nextElementSibling && caption.querySelector('.scribe-ui-badge'),
				'The radio name points to the visible label and count');
			assert.ok(within(group).getByRole('radio', { name: categoryLabels[index] + ' ' + expectedCounts[index] }) === radio);
		}
	};
	const cards = () => view.queryAllByRole<HTMLButtonElement>('button');
	const labels = () => cards().map(button => button.getAttribute('aria-label'));
	const cardName = (label: string) => text.addProvider + ': ' + label;
	assert.deepEqual(counts(), ['6', '1', '1', '1', '1']);
	readCategoryNames(['6', '1', '1', '1', '1']);
	assert.deepEqual(labels(), [text.customEndpoint, text.localModel, cardName('OpenCode'),
		cardName(other.label), cardName(global.label), cardName(domestic.label)]);
	assert.ok(cards().every(card => card.tagName === 'BUTTON' && card.type === 'button'
		&& card.classList.contains('scribe-ui-button') && card.querySelector('.scribe-provider-plus.scribe-ui-icon')));
	assert.ok(cards()[0]?.querySelector('.scribe-provider-icon-tile .scribe-ui-icon'));
	const brandCard = view.getByRole('button', { name: cardName(global.label) });
	assert.match(brandCard.querySelector('img')?.getAttribute('src') ?? '', /^data:image\//u);
	const overflow = within(brandCard).getByText(global.label);
	Object.defineProperties(overflow, { clientWidth: { value: 60 }, scrollWidth: { value: 120, configurable: true } });
	dispatchInDom(() => fireEvent.pointerEnter(overflow));
	assert.equal(overflow.dataset.testTooltip, global.label);
	assert.equal(overflow.title, '');
	Object.defineProperty(overflow, 'scrollWidth', { value: 60 });
	dispatchInDom(() => fireEvent.pointerEnter(overflow));
	assert.equal(overflow.dataset.testTooltip, undefined);

	const choose = (radio: HTMLInputElement) => {
		radio.focus();
		const reads = providers.mock.callCount();
		radio.click();
		assert.equal(providers.mock.callCount(), reads + 1);
		assert.ok(doc.activeElement === radio && radio.checked && radios.filter(choice => choice.checked).length === 1);
	};
	choose(china);
	assert.deepEqual(labels(), [cardName(domestic.label)]);
	choose(china);
	assert.deepEqual(counts(), ['6', '1', '1', '1', '1']);
	const readsBeforeSpace = providers.mock.callCount();
	dispatchInDom(() => assert.equal(fireEvent.keyDown(china, { key: ' ' }), false));
	dispatchInDom(() => assert.equal(fireEvent.keyDown(china, { key: ' ', repeat: true }), false));
	dispatchInDom(() => fireEvent.keyUp(china, { key: ' ' }));
	assert.equal(providers.mock.callCount(), readsBeforeSpace + 1);
	assert.ok(doc.activeElement === china && china.checked);
	worldwide.focus();
	dispatchInDom(() => assert.equal(fireEvent.keyDown(worldwide, { key: ' ' }), true));
	dispatchInDom(() => assert.equal(fireEvent.keyDown(worldwide, { key: 'ArrowRight' }), true));
	assert.equal(providers.mock.callCount(), readsBeforeSpace + 1);
	assert.ok(!worldwide.checked && china.checked);
	const query = (value: string) => {
		search.focus();
		dispatchInDom(() => fireEvent.input(search, { target: { value } }));
		assert.ok(doc.activeElement === search);
	};
	query('no-provider-or-model');
	assert.deepEqual(counts(), ['0', '0', '0', '0', '0']);
	readCategoryNames(['0', '0', '0', '0', '0']);
	query(' VARIANT-ONLY-MODEL ');
	assert.deepEqual(counts(), ['1', '0', '0', '1', '0']);
	readCategoryNames(['1', '0', '0', '1', '0']);
	const empty = view.getByText(text.noProvidersMatch);
	assert.ok(empty.classList.contains('scribe-ui-empty-state') && !empty.hidden && !cards().length);
	choose(aggregators);
	assert.equal(search.value, ' VARIANT-ONLY-MODEL ');
	assert.ok(empty.hidden);
	assert.deepEqual(labels(), [cardName('OpenCode')]);
	assert.ok(within(cards()[0]!).getByText('2 endpoints'));

	const child = () => {
		const dialogs = modals.getAllByRole('dialog');
		assert.equal(dialogs.length, 2);
		const editor = dialogs.find(dialog => dialog !== modal);
		assert.ok(editor);
		return editor;
	};
	const openByKey = (card: HTMLButtonElement, key: 'Enter' | ' ') => {
		card.focus();
		dispatchInDom(() => assert.equal(fireEvent.keyDown(card, { key }), false));
		const editor = child();
		dispatchInDom(() => assert.equal(fireEvent.keyDown(card, { key, repeat: true }), false));
		dispatchInDom(() => fireEvent.keyUp(card, { key }));
		assert.ok(child() === editor);
		return editor;
	};
	const groupedEditor = openByKey(cards()[0]!, 'Enter');
	const layout = groupedEditor.querySelector('.modal-content.scribe-ui > .scribe-ui-dialog-layout');
	assert.ok(layout && layout.querySelector('.scribe-ui-dialog-body'), 'Provider configuration uses the shared dialog body');
	assert.ok(layout.querySelector('.scribe-ui-dialog-heading')?.textContent === text.configureProvider + ' ' + openCode.label);
	assert.ok(layout.querySelector('.scribe-ui-dialog-actions > button:not(.scribe-ui-button)'));
	await waitFor(() => assert.ok(layout.querySelector('.scribe-model-bar .scribe-model-picker > .scribe-model-trigger')));
	assert.ok(!layout.querySelector('.scribe-ui-dialog-body .scribe-model-picker'));
	const editFields = (editor: HTMLElement) => ({
		name: within(editor).getByRole<HTMLInputElement>('textbox', { name: text.providerName }),
		address: within(editor).getByRole<HTMLInputElement>('textbox', { name: text.baseUrl }),
	});
	const editInput = (element: HTMLInputElement, value: string) =>
		dispatchInDom(() => fireEvent.input(element, { target: { value } }));
	const changeValue = (element: HTMLInputElement | HTMLSelectElement, value: string) =>
		dispatchInDom(() => fireEvent.change(element, { target: { value } }));
	const first = editFields(groupedEditor);
	for (const [input, label] of [[first.name, text.providerName], [first.address, text.baseUrl]] as const) {
		assert.ok(input.classList.contains('scribe-ui-input') && input.labels?.item(0)?.textContent === label);
	}
	const primaryName = 'Edited primary fixture';
	const primaryAddress = 'https://primary.fixture.invalid/v1';
	first.name.focus();
	editInput(first.name, primaryName);
	assert.ok(doc.activeElement === first.name);
	assert.ok(within(groupedEditor).getByRole('heading', { name: text.configureProvider + ' ' + primaryName }));
	editInput(first.address, primaryAddress);
	changeValue(first.address, primaryAddress);
	const variants = groupedEditor.querySelector('select');
	assert.ok(variants && variants.value === openCode.id);
	assert.deepEqual(Array.from(variants.options, option => option.value), [openCode.id, variant.id]);
	const selectVariant = (id: string) => {
		const select = groupedEditor.querySelector('select');
		assert.ok(select);
		changeValue(select, id);
	};
	selectVariant(variant.id);
	const second = editFields(groupedEditor);
	assert.ok(!first.name.isConnected && second.name.value === variant.label);
	editInput(second.name, 'Edited secondary fixture');
	editInput(second.address, 'https://secondary.fixture.invalid/v1');
	selectVariant(openCode.id);
	const restored = editFields(groupedEditor);
	assert.deepEqual([restored.name.value, restored.address.value], [primaryName, primaryAddress]);
	assert.ok(read.mock.calls.some(call => call.arguments[0] === openCode.id && call.arguments[1] === primaryAddress));
	within(groupedEditor).getByRole('button', { name: text.save }).click();
	await waitFor(() => assert.ok(!groupedEditor.isConnected));
	assert.equal(saveSettings.mock.callCount(), 1);
	assert.deepEqual(settings.providerModels[openCode.id], ['primary-model']);
	assert.equal(settings.communication.providerNames[openCode.id], primaryName);
	assert.equal(settings.communication.baseUrls[openCode.id], primaryAddress);
	assert.equal(settings.communication.providerNames[variant.id], undefined);
	assert.equal(settings.providerModels[variant.id], undefined);
	assert.ok(!open.isConnected && modal.isConnected && aggregators.checked);
	assert.equal(search.value, ' VARIANT-ONLY-MODEL ');
	assert.deepEqual(labels(), [cardName('OpenCode')]);

	choose(all);
	query('ollama');
	assert.deepEqual(labels(), [text.localModel]);
	const localEditor = openByKey(cards()[0]!, ' ');
	assert.ok(within(localEditor).getByText(text.configureProvider + ' ' + text.localModel));
	const localAddress = editFields(localEditor).address;
	assert.equal(localAddress.value, 'http://127.0.0.1:11434/v1');
	const localService = localEditor.querySelector('select');
	assert.ok(localService && localService.value === localAddress.value);
	const studio = 'http://127.0.0.1:1234/v1';
	changeValue(localService, studio);
	assert.equal(localAddress.value, studio);
	assert.equal(read.mock.calls.at(-1)?.arguments[1], studio);
	editInput(localAddress, 'http://127.0.0.1:9000/v1');
	assert.equal(localService.value, '');
	within(localEditor).getByRole('button', { name: text.cancel }).click();
	assert.ok(!localEditor.isConnected && modal.isConnected);
	query('');
	view.getByRole('button', { name: text.customEndpoint }).click();
	const customEditor = child();
	assert.ok(within(customEditor).getByText(text.configureProvider + ' ' + text.customEndpoint));
	const address = editFields(customEditor).address;
	editInput(address, lateAddress);
	changeValue(address, lateAddress);
	assert.equal(read.mock.calls.at(-1)?.arguments[1], lateAddress);
	controller.abort();
	assert.ok(!modal.isConnected && !customEditor.isConnected);
	finishCatalog({ source: 'provider', models: ['late-from-closed-editor'] });
	await setImmediate();
	assert.ok(!modals.queryAllByRole('dialog').length && !customEditor.querySelector('.scribe-model-panel'));

	const editController = new AbortController();
	t.after(() => editController.abort());
	renderModelSettings(app, panel, plugin, text, undefined, editController.signal);
	within(panel).getByRole('button', { name: text.editCredential }).click();
	const edit = modals.getByRole('dialog');
	const actual = editFields(edit);
	assert.deepEqual([actual.name.value, actual.address.value], [primaryName, primaryAddress]);
	const actions = edit.querySelector<HTMLElement>('.scribe-ui-dialog-actions.is-between');
	assert.ok(actions);
	assert.deepEqual(within(actions).getAllByRole('button').map(button => button.textContent),
		[text.removeProvider, text.cancel, text.save]);
	editInput(actual.name, 'Cancelled name');
	within(actions).getByRole('button', { name: text.cancel }).click();
	assert.ok(!edit.isConnected);
	assert.equal(settings.communication.providerNames[openCode.id], primaryName);
	assert.equal(saveSettings.mock.callCount(), 1);
	assert.equal(fetchConnection.mock.callCount(), 0);
	assert.equal(getSecret.mock.callCount(), 0);
});
