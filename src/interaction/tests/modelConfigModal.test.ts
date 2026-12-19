import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { center, layoutGrid, pointer } from '../../ui/tests/sortableDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { AGENT_PLAN_PROVIDER_ID, IMAGE_MODELS, MEDIA_MODELS, VIDEO_MODELS } from '../../orchestration/settings/mediaSettings';
import type { ModelCatalogDetails, ModelCatalogResult, ModelProviderInfo, ModelOverride, Transport } from '../../types';
import { mockModalHost } from './modalHost';

function named<T extends HTMLElement = HTMLElement>(root: HTMLElement, role: string, name?: string): T {
	const matches = within(root).queryAllByRole<T>(role, { name });
	const element = matches[0];
	assert.ok(element && matches.length === 1, `Expected one ${role} ${name ?? ''}, found ${matches.length}`);
	return element;
}

const labels = (root: HTMLElement) => Array.from(root.querySelectorAll('.scribe-form-field > label'), label => label.textContent);
const textbox = (root: HTMLElement, name: string) => named<HTMLInputElement>(root, 'textbox', name);
const number = (root: HTMLElement, name: string) => named<HTMLInputElement>(root, 'spinbutton', name);
const dropdown = (root: HTMLElement, name: string) => named<HTMLSelectElement>(root, 'combobox', name);
const button = (root: HTMLElement, name: string) => named<HTMLButtonElement>(root, 'button', name);
const checkbox = (root: HTMLElement, name: string) => named<HTMLInputElement>(root, 'checkbox', name);
const typeGroup = (root: HTMLElement, name: string) => named(root, 'radiogroup', name);
const types = (root: HTMLElement, name: string) => within(typeGroup(root, name)).queryAllByRole<HTMLInputElement>('radio');
const typeNames = (root: HTMLElement, name: string) => types(root, name).map(radio => radio.labels?.item(0)?.textContent);
const chooseType = (root: HTMLElement, group: string, name: string) => named(typeGroup(root, group), 'radio', name).click();
const input = (field: HTMLInputElement, value: string) => dispatchInDom(() => fireEvent.input(field, { target: { value } }));
const change = (field: HTMLInputElement | HTMLSelectElement, value: string) => dispatchInDom(() => fireEvent.change(field, { target: { value } }));
const wait = <T>(check: () => T) => waitFor(check, { onTimeout: error => error });
const keydown = (field: HTMLElement, key: string) => dispatchInDom(() => fireEvent.keyDown(field, { key }));

async function save(root: HTMLElement, name: string) {
	button(root, name).click();
	await wait(() => assert.ok(!root.isConnected));
}

void test('the model editor shows only applicable controls and locks confirmed types to the current connection', async t => {
	mockModalHost(t);
	const { ScribeModelConfigModal } = await import('../ModelConfigModal');
	const { uiText } = await import('../uiText');
	const { app, plugin, settings, refreshCatalog, modalHost, controller } = fixture(t);
	const text = uiText();
	const dialogs = within(modalHost);
	const open = async (model: string, connection = provider) => {
		for (const dialog of dialogs.queryAllByRole('dialog')) keydown(dialog, 'Escape');
		await ScribeModelConfigModal.openFor(app, plugin, connection, model, text, { onSaved() {}, settingsSignal: controller.signal });
		return named(modalHost, 'dialog');
	};

	const manualId = 'manual-text-model';
	const textEditor = await open(manualId);
	assert.ok(textEditor.querySelector('.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body'),
		'Model configuration uses the shared dialog body');
	assert.deepEqual(labels(textEditor).slice(2, 5), [text.protocol, text.modelType, text.contextWindow]);
	input(textbox(textEditor, text.contextWindow), '200000');
	chooseType(textEditor, text.modelType, 'Image');
	assert.ok(!labels(textEditor).includes(text.contextWindow));
	assert.ok(button(textEditor, text.testConnection).classList.contains('scribe-hidden'));
	const manualModelId = textbox(textEditor, text.modelId);
	input(manualModelId, 'another-manual-id');
	assert.ok(labels(textEditor).includes(text.contextWindow));
	input(manualModelId, 'glm-5.3-flash');
	assert.deepEqual(typeNames(textEditor, text.modelType), ['Text']);
	assert.equal(types(textEditor, text.modelType)[0]?.disabled, true);
	assert.ok(labels(textEditor).includes(text.contextWindow));
	input(manualModelId, manualId);
	assert.ok(!labels(textEditor).includes(text.contextWindow));
	chooseType(textEditor, text.modelType, 'Text');
	assert.equal(textbox(textEditor, text.contextWindow).value, '200000');

	const imageEditor = await open(IMAGE_MODELS[0]);
	assert.deepEqual(typeNames(imageEditor, text.modelType), ['Image']);
	assert.ok(labels(imageEditor).includes('Image size'));
	assert.ok(!labels(imageEditor).includes(text.contextWindow));
	assert.ok(!labels(imageEditor).includes('Video resolution'));
	assert.ok(button(imageEditor, text.testConnection).classList.contains('scribe-hidden'));
	const format = dropdown(imageEditor, 'Image format');
	assert.equal(format.value, 'png');
	change(format, 'jpeg');
	await save(imageEditor, text.save);
	assert.deepEqual(settings.modelOverrides[AGENT_PLAN_PROVIDER_ID]?.[IMAGE_MODELS[0]], { imageDefaults: { size: '1K', format: 'jpeg' } });
	assert.deepEqual(settings.providerModels[AGENT_PLAN_PROVIDER_ID], ['glm-5.3-flash', IMAGE_MODELS[0], VIDEO_MODELS[0],
		MEDIA_MODELS['speech-synthesis'][0], MEDIA_MODELS['speech-recognition'][0]]);

	const videoEditor = await open(VIDEO_MODELS[0]);
	assert.ok(labels(videoEditor).includes('Video resolution'));
	assert.ok(!labels(videoEditor).includes('Image size'));
	assert.ok(!labels(videoEditor).includes(text.contextWindow));

	const synthesisModel = MEDIA_MODELS['speech-synthesis'][0];
	const synthesis = await open(synthesisModel);
	const voice = textbox(synthesis, 'Synthesis voice');
	assert.equal(voice.value, 'custom_voice');
	assert.ok(voice.classList.contains('scribe-ui-input'));
	const outputFormat = dropdown(synthesis, 'Output format');
	const sampleRate = dropdown(synthesis, 'Sample rate');
	assert.equal(outputFormat.value, 'mp3');
	assert.equal(sampleRate.value, '24000');
	change(outputFormat, 'ogg_opus');
	assert.deepEqual(Array.from(sampleRate.options, entry => entry.value), ['48000']);
	assert.equal(sampleRate.value, '48000');
	assert.equal(sampleRate.disabled, true);
	change(outputFormat, 'wav');
	assert.ok(Array.from(sampleRate.options).some(entry => entry.value === '16000'));
	assert.equal(sampleRate.disabled, false);
	change(sampleRate, '16000');
	const speechRate = number(synthesis, 'Speech rate adjustment (%)');
	const volume = number(synthesis, 'Volume adjustment (%)');
	assert.deepEqual([speechRate.value, volume.value, speechRate.min, speechRate.max, speechRate.step], ['0', '0', '-50', '100', '1']);
	assert.ok(speechRate.classList.contains('scribe-ui-input') && volume.classList.contains('scribe-ui-input'));
	input(speechRate, '-20');
	input(volume, '30');
	await save(synthesis, text.save);
	assert.deepEqual(settings.modelOverrides[AGENT_PLAN_PROVIDER_ID]?.[synthesisModel], {
		voice: 'custom_voice', speechSynthesis: { format: 'wav', sampleRate: 16_000, speechRate: -20, loudnessRate: 30 },
	});
	const reopenedSynthesis = await open(synthesisModel);
	assert.equal(dropdown(reopenedSynthesis, 'Output format').value, 'wav');
	assert.equal(dropdown(reopenedSynthesis, 'Sample rate').value, '16000');

	const recognitionModel = MEDIA_MODELS['speech-recognition'][0];
	const recognition = await open(recognitionModel);
	assert.ok(!labels(recognition).includes('Output format'));
	const recognitionOptions = ['Automatic punctuation', 'Text normalization', 'Sentence segments'];
	assert.deepEqual(recognitionOptions.map(label => checkbox(recognition, label).checked), [true, true, false]);
	for (const label of recognitionOptions) checkbox(recognition, label).click();
	await save(recognition, text.save);
	assert.deepEqual(settings.modelOverrides[AGENT_PLAN_PROVIDER_ID]?.[recognitionModel], {
		speechRecognition: { enablePunctuation: false, normalizeText: false, showUtterances: true },
	});
	const reopenedRecognition = await open(recognitionModel);
	assert.deepEqual(recognitionOptions.map(label => checkbox(reopenedRecognition, label).checked), [false, false, true]);

	const known = await open('catalog-text');
	const [textType] = types(known, text.modelType);
	assert.deepEqual(typeNames(known, text.modelType), ['Text']);
	assert.ok(textType?.checked && textType.disabled);
	assert.ok(labels(known).includes(text.contextWindow));
	const modelId = textbox(known, text.modelId);
	input(modelId, 'catalog-rerank');
	assert.deepEqual(typeNames(known, text.modelType), ['Reranking']);
	assert.ok(!labels(known).includes(text.contextWindow));
	assert.ok(button(known, text.testConnection).classList.contains('scribe-hidden'));

	const baseUrl = textbox(known, text.baseUrl);
	input(baseUrl, 'https://alternate.example/v1');
	assert.equal(types(known, text.modelType).length, 7);
	assert.ok(labels(known).includes(text.contextWindow));
	input(baseUrl, '');
	const protocol = dropdown(known, text.protocol);
	change(protocol, 'anthropic-messages');
	assert.equal(types(known, text.modelType).length, 7);
	change(protocol, '');
	assert.deepEqual(typeNames(known, text.modelType), ['Reranking']);

	input(modelId, 'catalog-conflicted');
	assert.equal(types(known, text.modelType).length, 7);
	assert.ok(labels(known).includes(text.contextWindow));
	input(modelId, 'catalog-text');
	await save(known, text.save);
	assert.equal(settings.modelOverrides[AGENT_PLAN_PROVIDER_ID]?.['catalog-text']?.type, undefined);

	const audio = await open('catalog-audio');
	assert.deepEqual(typeNames(audio, text.modelType), ['Audio']);
	assert.ok(!labels(audio).includes(text.contextWindow));
	await refreshCatalog('catalog-audio', { type: 'speech-recognition' });
	assert.deepEqual(typeNames(audio, text.modelType), ['Speech recognition']);

	const openai = { ...provider, id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' };
	const image = await open('gpt-image-1.5', openai);
	assert.ok(labels(image).includes('Source fidelity'));
	assert.ok(!labels(image).includes('Width × height (pixels)'));
	assert.ok(!labels(image).includes(text.contextWindow));
	change(dropdown(named(image, 'group', 'Image generation'), 'Render quality'), 'high');
	change(dropdown(named(image, 'group', 'Image editing'), 'Source fidelity'), '');
	await save(image, text.save);
	assert.deepEqual(settings.modelOverrides.openai?.['gpt-image-1.5']?.mediaOptions, { image: { quality: 'high' } });
	const xai = { ...provider, id: 'xai', label: 'xAI', baseUrl: 'https://api.x.ai/v1' };
	const speech = await open('grok-voice-tts', xai);
	assert.ok(labels(speech).includes('Audio codec'));
	assert.ok(labels(speech).includes('Sample rate (Hz)'));
	assert.ok(!labels(speech).includes('Voice instructions'));
});

void test('the model settings entry preserves keyboard edits, offline failures, and save and cancel handoff', async t => {
	mockModalHost(t);
	const { renderModelSettings } = await import('../ModelSettings');
	const { ScribeModelConfigModal } = await import('../ModelConfigModal');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const model = 'fixture-manual-model';
	const baseUrl = 'https://models.fixture.invalid/v1';
	const connection: ModelProviderInfo = {
		id: 'custom-test-models', label: 'Fixture model provider', baseUrl, protocol: 'openai-completions', protocols: ['openai-completions'],
		models: [{
			id: model, contextWindow: 4096, maxTokens: 1024, input: ['text'], reasoning: false,
			baseUrl, api: 'openai-completions', thinkingLevels: ['low'],
		}],
	};
	const { app, plugin, settings, panel, modalHost, controller, listeners, saveSettings, fetch } = fixture(t, [connection]);
	settings.customProviders[connection.id] = { label: connection.label, protocol: connection.protocol, baseUrl };
	settings.providerModels[connection.id] = [model];
	settings.modelOverrides[connection.id] = { [model]: { thinkingLevels: ['low'] } };
	settings.communication.credentialIds[connection.id] = 'fixture-credential';
	const show = async () => {
		const row = Array.from(panel.querySelectorAll<HTMLElement>('.scribe-configured-model-row'))
			.find(item => item.querySelector('.scribe-configured-model-name')?.textContent === model);
		assert.ok(row);
		button(row, text.configureModel).click();
		return wait(() => named(modalHost, 'dialog'));
	};

	renderModelSettings(app, panel, plugin, text, new Set([connection.id]), controller.signal);
	const modal = await show();
	assert.ok(modal.querySelector('.scribe-ui-dialog-actions > button:not(.scribe-ui-button)'));
	const group = typeGroup(modal, text.modelType);
	const selected = named<HTMLInputElement>(group, 'radio', 'Text');
	assert.ok(selected.checked && selected.classList.contains('scribe-ui-radio') && selected.name);
	assert.equal(group.ownerDocument.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent, text.modelType);
	const editableId = textbox(modal, text.modelId);
	editableId.focus();
	input(editableId, model);
	assert.ok(modal.ownerDocument.activeElement === editableId && selected.isConnected);
	selected.focus();
	dispatchInDom(() => assert.equal(fireEvent.keyDown(selected, { key: ' ' }), false));
	dispatchInDom(() => assert.equal(fireEvent.keyDown(selected, { key: ' ', repeat: true }), false));
	assert.ok(modal.ownerDocument.activeElement === selected && selected.checked);

	const address = textbox(modal, text.baseUrl);
	assert.equal(address.getAttribute('aria-description'), baseUrl);
	assert.equal(address.dataset.testTooltip, baseUrl);
	assert.equal(address.title, '');
	const context = textbox(modal, text.contextWindow);
	assert.ok(context.classList.contains('scribe-ui-input') && context.inputMode === 'numeric');
	button(context.parentElement!, '128K').click();
	assert.equal(context.value, '128000');
	input(context, '32123.8');
	change(context, '0');
	assert.equal(context.value, '32123');
	const max = textbox(modal, text.maxOutputTokens);
	button(max.parentElement!, '32K').click();
	assert.equal(max.value, '32000');

	const modalities = named(modal, 'group', text.inputModality);
	assert.equal(Array.from(modalities.querySelectorAll('button')).some(item => item.textContent === text.modelCapabilityLabels.ear), false);
	const firstModality = button(modalities, text.modelCapabilityLabels.eye);
	const secondModality = button(modalities, text.modelCapabilityLabels['file-text']);
	firstModality.click();
	secondModality.click();
	assert.deepEqual([firstModality, secondModality].map(item => item.getAttribute('aria-pressed')), ['true', 'true']);
	const capabilities = named(modal, 'group', text.capabilities);
	const reasoning = button(capabilities, text.capabilityReasoning);
	const structured = button(capabilities, text.capabilityStructuredOutput);
	reasoning.click();
	structured.click();
	assert.deepEqual([reasoning, structured].map(item => item.getAttribute('aria-pressed')), ['true', 'true']);
	assert.equal(structured.getAttribute('aria-description'), structured.dataset.testTooltip);
	assert.equal(structured.title, '');

	const trigger = button(modal, text.addThinkingLevel);
	assert.ok(trigger.classList.contains('scribe-ui-icon-button'));
	const entry = textbox(modal, text.customThinkingLevel);
	const editor = entry.closest<HTMLElement>('.scribe-thinking-editor');
	assert.ok(editor);
	trigger.click();
	assert.equal(trigger.getAttribute('aria-expanded'), 'true');
	entry.focus();
	input(entry, '#invalid');
	keydown(entry, 'Enter');
	assert.equal(entry.validationMessage, text.invalidThinkingLevel);
	input(entry, 'fixture-level');
	keydown(entry, 'Enter');
	assert.equal(trigger.getAttribute('aria-expanded'), 'false');
	assert.ok(modal.ownerDocument.activeElement === trigger);
	const custom = button(modal, text.removeThinkingLevel.replace('{level}', 'fixture-level'));
	assert.ok(custom.closest('.scribe-ui-badge') && custom.classList.contains('scribe-ui-icon-button'));
	trigger.click();
	entry.focus();
	keydown(entry, 'Escape');
	assert.ok(modal.isConnected && editor.classList.contains('scribe-hidden') && modal.ownerDocument.activeElement === trigger);
	trigger.click();
	button(editor, 'xhigh').click();
	button(modal, text.removeThinkingLevel.replace('{level}', 'xhigh')).click();
	assert.ok(modal.ownerDocument.activeElement === trigger);

	button(modal, text.testConnection).click();
	await wait(() => assert.match(modal.querySelector('.scribe-connection-status.is-error')?.textContent ?? '', /Offline connection fixture/u));
	assert.equal(fetch.mock.callCount(), 1);
	assert.equal(button(modal, text.testConnection).disabled, false);
	await save(modal, text.save);
	const override = settings.modelOverrides[connection.id]?.[model];
	assert.deepEqual(override, {
		type: 'text', contextWindow: 32123, maxTokens: 32000, input: ['text', 'image', 'pdf'],
		capabilities: { reasoning: true, structuredOutput: true }, thinkingLevels: ['low', 'fixture-level'], literalThinkingLevels: true,
	});
	assert.equal(saveSettings.mock.callCount(), 1);
	assert.equal(listeners.size, 0);

	const reopened = await show();
	input(textbox(reopened, text.contextWindow), '77777');
	button(reopened, text.cancel).click();
	assert.ok(!reopened.isConnected);
	assert.equal(settings.modelOverrides[connection.id]?.[model]?.contextWindow, 32123);

	const receipts: unknown[] = [];
	await ScribeModelConfigModal.openFor(app, plugin, connection, model, text, {
		draft: { models: [model], overrides: {}, save: change => receipts.push(change) },
		onSaved: () => receipts.push('updated'),
		settingsSignal: controller.signal,
	});
	const draft = named(modalHost, 'dialog');
	input(textbox(draft, text.contextWindow), '65536');
	await save(draft, text.save);
	assert.deepEqual(receipts, [{ model, previousModel: model, override: { contextWindow: 65536 } }, 'updated']);
	assert.equal(settings.modelOverrides[connection.id]?.[model]?.contextWindow, 32123);
	assert.equal(saveSettings.mock.callCount(), 1);
	assert.equal(listeners.size, 0);
});

void test('the model editor leads with off only when official support says reasoning can be turned off', async t => {
	mockModalHost(t);
	const { ScribeModelConfigModal } = await import('../ModelConfigModal');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const { app, plugin, modalHost, controller, refreshCatalog } = fixture(t);
	const levels = (dialog: HTMLElement) => Array.from(dialog.querySelectorAll('.scribe-thinking-chip > span'), span => span.textContent);
	const open = async (model: string) => {
		for (const dialog of within(modalHost).queryAllByRole('dialog')) keydown(dialog, 'Escape');
		await ScribeModelConfigModal.openFor(app, plugin, provider, model, text, { onSaved() {}, settingsSignal: controller.signal });
		return named(modalHost, 'dialog');
	};
	await refreshCatalog('catalog-off', { type: 'text', reasoning: true, thinkingOff: 'none', reportedThinkingLevels: ['high'] });
	await refreshCatalog('catalog-toggle', { type: 'text', reasoning: true, thinkingOff: true });
	await refreshCatalog('catalog-silent', { type: 'text', reasoning: true, reportedThinkingLevels: ['low', 'high'] });
	await refreshCatalog('catalog-conflicted-off', { type: 'text', reasoning: true, thinkingOff: 'none',
		evidence: { thinkingOff: { source: 'pi', conflict: true } } });
	await refreshCatalog('catalog-mandatory', { type: 'text', reasoning: true, thinkingOff: false });
	assert.deepEqual(levels(await open('catalog-off')), ['off', 'high']);
	assert.deepEqual(levels(await open('catalog-toggle')), ['off', 'minimal', 'low', 'medium', 'high']);
	// 目录没有说明或说明互相冲突时，不自动添加「关」。
	assert.deepEqual(levels(await open('catalog-silent')), ['low', 'high']);
	assert.deepEqual(levels(await open('catalog-conflicted-off')), ['minimal', 'low', 'medium', 'high']);
	// 服务商官方目录明确说不能关闭：不提供「关」，推理能力也不能取消。
	const refused = await open('catalog-mandatory');
	assert.deepEqual(levels(refused), ['minimal', 'low', 'medium', 'high']);
	assert.equal(button(named(refused, 'group', text.capabilities), text.capabilityReasoning).disabled, true);
	// 自建、另填地址或手动添加的型号按型号查官方结论，与实际发送共用同一判断。
	plugin.services.communication.models.thinkingOffSupport = (_providerId, model) => ({ 'catalog-hosted': 'none', 'catalog-refused': false })[model];
	await refreshCatalog('catalog-hosted', { type: 'text' });
	await refreshCatalog('catalog-refused', { type: 'text' });
	assert.deepEqual(levels(await open('catalog-hosted')), ['off', 'minimal', 'low', 'medium', 'high']);
	assert.deepEqual(levels(await open('catalog-refused')), ['minimal', 'low', 'medium', 'high']);
});

void test('matching manual edits survive a directory refresh and reopening until individually restored to automatic', async t => {
	mockModalHost(t);
	const { ScribeModelConfigModal } = await import('../ModelConfigModal');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const { app, plugin, settings, modalHost, controller, refreshCatalog } = fixture(t);
	const model = 'explicit-model-settings';
	settings.modelOverrides[provider.id]![model] = { output: ['text'] };
	const open = async () => {
		await ScribeModelConfigModal.openFor(app, plugin, provider, model, text, { onSaved() {}, settingsSignal: controller.signal });
		return named(modalHost, 'dialog');
	};
	const reset = (dialog: HTMLElement, label: string) => button(dialog, text.modelRestoreFieldAutomatic.replace('{field}', label));
	const levels = (dialog: HTMLElement) => Array.from(dialog.querySelectorAll('.scribe-thinking-chip > span'), span => span.textContent);
	const selected = (dialog: HTMLElement, label: string) => button(dialog, label).getAttribute('aria-pressed') === 'true';
	const first: ModelCatalogDetails = { type: 'text', contextWindow: 128_000, maxTokens: 16_000,
		inputModalities: ['text', 'image'], tools: false, reasoning: true, structuredOutput: false, reportedThinkingLevels: ['low', 'high'] };
	await refreshCatalog(model, first);
	const untouched = await open();
	await save(untouched, text.save);
	assert.deepEqual(settings.modelOverrides[provider.id]?.[model], { output: ['text'] });

	const edited = await open();
	input(textbox(edited, text.contextWindow), '128000');
	button(textbox(edited, text.maxOutputTokens).parentElement!, '16K').click();
	const vision = text.modelCapabilityLabels.eye;
	for (const label of [vision, text.capabilityReasoning, text.capabilityTools, text.capabilityStructuredOutput]) {
		button(edited, label).click();
		button(edited, label).click();
	}
	button(edited, text.removeThinkingLevel.replace('{level}', 'high')).click();
	button(edited, text.addThinkingLevel).click();
	button(edited, 'high').click();
	await save(edited, text.save);
	const expected: ModelOverride = { output: ['text'], contextWindow: 128_000, maxTokens: 16_000, input: ['text', 'image'],
		capabilities: { reasoning: true, tools: false, structuredOutput: false }, thinkingLevels: ['low', 'high'], literalThinkingLevels: true };
	assert.deepEqual(settings.modelOverrides[provider.id]?.[model], expected);

	const refreshed = { ...first, contextWindow: 200_000, maxTokens: 32_000, inputModalities: ['text'], tools: true,
		reasoning: false, structuredOutput: true, reportedThinkingLevels: ['medium'] };
	await refreshCatalog(model, refreshed);
	const reopened = await open();
	assert.deepEqual([textbox(reopened, text.contextWindow).value, textbox(reopened, text.maxOutputTokens).value], ['128000', '16000']);
	assert.deepEqual([vision, text.capabilityReasoning, text.capabilityTools, text.capabilityStructuredOutput].map(label => selected(reopened, label)),
		[true, true, false, false]);
	assert.deepEqual(levels(reopened), ['low', 'high']);
	for (const label of [text.contextWindow, text.maxOutputTokens, text.inputModality, text.capabilityTools, text.capabilityStructuredOutput, text.thinkingLevel]) {
		reset(reopened, label).click();
	}
	assert.deepEqual([textbox(reopened, text.contextWindow).value, textbox(reopened, text.maxOutputTokens).value], ['200000', '32000']);
	assert.deepEqual([vision, text.capabilityTools, text.capabilityStructuredOutput].map(label => selected(reopened, label)), [false, true, true]);
	assert.deepEqual(levels(reopened), ['medium']);
	await refreshCatalog(model, { ...refreshed, contextWindow: 256_000 });
	await wait(() => assert.equal(textbox(reopened, text.contextWindow).value, '256000'));
	assert.equal(selected(reopened, text.capabilityReasoning), true);
	reset(reopened, text.capabilityReasoning).click();
	await save(reopened, text.save);
	assert.deepEqual(settings.modelOverrides[provider.id]?.[model], { output: ['text'] });
});

void test('missing context window and max output tokens render as unknown instead of synthetic 128000/8000 values', async t => {
	mockModalHost(t);
	const { ScribeModelConfigModal } = await import('../ModelConfigModal');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const model = 'unreported-model';
	const baseUrl = 'https://unknown.fixture.invalid/v1';
	const connection: ModelProviderInfo = {
		id: 'unknown-fixture', label: 'Unknown fixture', baseUrl, protocol: 'openai-completions', protocols: ['openai-completions'], models: [],
	};
	const { app, plugin, settings, modalHost, controller } = fixture(t, [connection]);
	settings.customProviders[connection.id] = { label: connection.label, protocol: connection.protocol, baseUrl };
	settings.providerModels[connection.id] = [model];
	await ScribeModelConfigModal.openFor(app, plugin, connection, model, text, { onSaved() {}, settingsSignal: controller.signal });
	const dialog = named(modalHost, 'dialog');
	const contextInput = textbox(dialog, text.contextWindow);
	const maxInput = textbox(dialog, text.maxOutputTokens);
	assert.equal(contextInput.value, '');
	assert.equal(maxInput.value, '');
	assert.equal(contextInput.placeholder, text.modelLimitUnknownPlaceholder);
	assert.equal(maxInput.placeholder, text.modelLimitUnknownPlaceholder);
	assert.ok(contextInput.parentElement?.textContent?.includes(text.modelLimitUnknown));
	assert.ok(maxInput.parentElement?.textContent?.includes(text.modelLimitUnknown));
});

void test('thinking levels can be reordered by dragging or from the grip menu, and the saved order replaces the old one', async t => {
	mockModalHost(t);
	const { ScribeModelConfigModal } = await import('../ModelConfigModal');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const model = 'reorder-model';
	const baseUrl = 'https://models.fixture.invalid/v1';
	const connection: ModelProviderInfo = {
		id: 'reorder-models', label: 'Reorder fixture', baseUrl, protocol: 'openai-completions', protocols: ['openai-completions'],
		models: [{ id: model, contextWindow: 4096, maxTokens: 1024, input: ['text'], reasoning: true, baseUrl, api: 'openai-completions', thinkingLevels: [] }],
	};
	const { app, plugin, settings, modalHost, controller } = fixture(t, [connection]);
	settings.customProviders[connection.id] = { label: connection.label, protocol: connection.protocol, baseUrl };
	settings.providerModels[connection.id] = [model];
	plugin.services.communication.models.thinkingOffSupport = () => true;
	const open = async () => {
		for (const dialog of within(modalHost).queryAllByRole('dialog')) keydown(dialog, 'Escape');
		await ScribeModelConfigModal.openFor(app, plugin, connection, model, text, { onSaved() {}, settingsSignal: controller.signal });
		return named(modalHost, 'dialog');
	};
	let dialog = await open();
	// 拖动进行中被拖的档位里挂着浮起的副本，读取顺序时把它排除。
	const levels = (root: HTMLElement) => Array.from(root.querySelectorAll('.scribe-thinking-chip'))
		.filter((chip) => !chip.closest('.scribe-sort-overlay'))
		.map((chip) => chip.querySelector(':scope > span')?.textContent);
	const grip = (level: string) => dialog.querySelector<HTMLButtonElement>(`.scribe-thinking-reorder[data-thinking-level="${level}"]`);
	const chip = (level: string) => grip(level)!.closest<HTMLElement>('.scribe-thinking-chip')!;
	const menu = within(modalHost.ownerDocument.body);
	const menuItems = () => menu.getAllByRole('menuitem').map((item) => [item.textContent, (item as HTMLButtonElement).disabled]);
	assert.deepEqual(levels(dialog), ['off', 'minimal', 'low', 'medium', 'high']);
	assert.equal(grip('low')!.getAttribute('aria-haspopup'), 'menu');
	assert.ok(!grip('low')!.draggable);
	assert.equal(chip('low').parentElement?.dataset.sortHole, 'hidden');

	// 手柄菜单：左右移动各一项，首尾对应的项禁用；移动后焦点回到这一档的手柄。
	grip('low')!.click();
	assert.deepEqual(menuItems(), [[text.thinkingMoveEarlier, false], [text.thinkingMoveLater, false]]);
	menu.getByRole('menuitem', { name: text.thinkingMoveEarlier }).click();
	assert.deepEqual(levels(dialog), ['off', 'low', 'minimal', 'medium', 'high']);
	assert.ok(dialog.ownerDocument.activeElement === grip('low'), 'focus returns to the moved level after moving left');
	grip('off')!.click();
	assert.deepEqual(menuItems(), [[text.thinkingMoveEarlier, true], [text.thinkingMoveLater, false]]);
	menu.getByRole('menuitem', { name: text.thinkingMoveLater }).click();
	assert.deepEqual(levels(dialog), ['low', 'off', 'minimal', 'medium', 'high']);
	assert.ok(dialog.ownerDocument.activeElement === grip('off'), 'focus returns to the moved level after moving right');

	// 拖动：按住 high 的手柄拖到 off 与 minimal 之间，落在 minimal 的位置；落位后不留浮层，焦点跟着这一档。
	const strip = chip('low').parentElement!;
	const from = (level: string) => Array.from(strip.children).indexOf(chip(level));
	t.after(layoutGrid('x'));
	pointer.down(grip('high')!, center(from('high')), 10);
	pointer.move(center(from('off')) + 20, 10);
	assert.deepEqual(levels(dialog), ['low', 'off', 'high', 'minimal', 'medium']);
	assert(strip.hasAttribute('data-sorting'));
	pointer.up(center(from('off')) + 20, 10);
	assert.deepEqual(levels(dialog), ['low', 'off', 'high', 'minimal', 'medium']);
	await wait(() => assert.ok(!strip.hasAttribute('data-sorting')));
	assert.ok(strip.querySelector('.scribe-sort-overlay') === null);
	assert.ok(dialog.ownerDocument.activeElement === grip('high'), 'focus follows the dragged level after the drop');
	// 不是从手柄开始的拖动不改变顺序。
	pointer.down(chip('medium').querySelector(':scope > span')!, center(from('medium')), 10);
	pointer.move(center(0) - 5, 10);
	pointer.up(center(0) - 5, 10);
	assert.deepEqual(levels(dialog), ['low', 'off', 'high', 'minimal', 'medium']);

	await save(dialog, text.save);
	assert.deepEqual(settings.modelOverrides[connection.id]?.[model],
		{ thinkingLevels: ['low', 'off', 'high', 'minimal', 'medium'], literalThinkingLevels: true });

	// 只有一档时手柄禁用。
	settings.modelOverrides[connection.id] = { [model]: { thinkingLevels: ['low'] } };
	dialog = await open();
	assert.deepEqual(levels(dialog), ['low']);
	assert.equal(grip('low')!.disabled, true);
});

const provider: ModelProviderInfo = {
	id: AGENT_PLAN_PROVIDER_ID, label: 'Agent Plan', models: [],
	baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', protocol: 'openai-completions', protocols: ['openai-completions', 'anthropic-messages'],
};

function fixture(t: TestContext, providers: ModelProviderInfo[] = [provider]) {
	const doc = testWindow.document as unknown as Document;
	const shell = doc.body.createDiv();
	const panel = shell.createDiv();
	const modalHost = shell.createDiv();
	const controller = new AbortController();
	t.after(() => { controller.abort(); shell.remove(); });
	const details = new Map<string, ModelCatalogDetails>([
		['catalog-text', { type: 'text' }],
		['catalog-rerank', { type: 'rerank' }],
		['catalog-conflicted', { type: 'image', evidence: { type: { source: 'provider', conflict: true } } }],
		['catalog-audio', { type: 'audio' }],
	]);
	const listeners = new Set<() => void>();
	const refreshCatalog = async (model: string, detail: ModelCatalogDetails) => {
		details.set(model, detail);
		for (const listener of listeners) listener();
		await Promise.resolve();
	};
	const settings = {
		communication: { baseUrls: {}, protocols: {}, credentialIds: {} as Record<string, string>, providerNames: {} },
		modelOverrides: { [AGENT_PLAN_PROVIDER_ID]: {
			[IMAGE_MODELS[0]]: { imageDefaults: { size: '1K', format: 'png' } },
			[MEDIA_MODELS['speech-synthesis'][0]]: { voice: 'custom_voice' },
			'catalog-text': { type: 'image' },
		} } as Record<string, Record<string, ModelOverride>>,
		providerModels: { [AGENT_PLAN_PROVIDER_ID]: ['glm-5.3-flash', IMAGE_MODELS[0], VIDEO_MODELS[0],
			MEDIA_MODELS['speech-synthesis'][0], MEDIA_MODELS['speech-recognition'][0]] } as Record<string, string[]>,
		disabledProviderIds: [],
		customProviders: {} as Record<string, { label: string; baseUrl: string; protocol: string }>,
		providerId: AGENT_PLAN_PROVIDER_ID,
		model: 'glm-5.3-flash',
	};
	const app = { modalHost, secretStorage: { getSecret: (key: string) => key === 'fixture-credential' ? 'fixture-only' : '' } } as unknown as App;
	const saveSettings = t.mock.fn(async () => {});
	const fetch = t.mock.fn<Transport['fetch']>(async () =>
		Response.json({ error: { message: 'Offline connection fixture' } }, { status: 400 }));
	const plugin = {
		services: { settings, communication: {
			transport: { fetch },
			models: { providers: () => providers },
			modelCatalog: {
				read: () => Promise.resolve({ models: ['catalog-text'], source: 'provider', details: new Map(details) } satisfies ModelCatalogResult),
				protocol: () => undefined,
				subscribeProtocols: (listener: () => void) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			},
		} },
		saveSettings,
	} as unknown as ScribeAiPlugin;
	return { app, plugin, settings, refreshCatalog, modalHost, panel, controller, listeners, saveSettings, fetch };
}
