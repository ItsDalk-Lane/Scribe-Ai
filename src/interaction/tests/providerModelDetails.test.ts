import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { createModelService } from '../../communication/providers';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createModelCatalogStore, rememberModelDetails, type ModelCatalogStore } from '../../orchestration/storage/modelCatalogStore';
import type { ConfiguredModelType, CredentialStore, ModelProviderInfo, ScribeSettings, Transport } from '../../types';
import { chatModelOptions } from '../useChatModel';
import { mockModalHost } from './modalHost';

const base = 'https://opencode.ai/inference';
const chat = 'claude-fable-5-2';
const image = 'gpt-image-2.5-sunburst';
// OpenCode Zen only publishes its model list online; Scribe Ai integrates its image API and nothing else.
const directory = [
	{ id: chat, type: 'chat', supports_image_in: true, reasoning: true, tool_call: true, context_length: 1_000_000,
		capabilities: { pdf_input: true }, api: { messages: { base_url: `${base}/anthropic/v1` } } },
	{ id: image, type: 'image', supports_image_in: true, api: { 'chat-completions': { base_url: `${base}/openai/v1` } } },
	{ id: 'unadapted-image', type: 'image', api: { 'chat-completions': { base_url: `${base}/openai/v1` } } },
	{ id: 'gemini-omni-1.2-flash', type: 'video', api: { 'generate-content': { base_url: `${base}/google/v1beta` } } },
	{ id: 'gpt-transcribe', type: 'transcribe', input: ['text', 'audio'], api: { 'chat-completions': { base_url: `${base}/openai/v1` } } },
	{ id: 'gpt-live-1', type: 'realtime', input: ['text', 'audio'], api: { 'chat-completions': { base_url: `${base}/openai/v1` } } },
];

void test('a provider lists only text models and integrated specialised models, and keeps their directory facts after restarts', async (t) => {
	mockModalHost(t);
	const { ConfigureProviderModal } = await import('../ProviderConfigModal');
	const { renderModelSettings } = await import('../ModelSettings');
	const { uiText } = await import('../uiText');
	const ui = uiText();
	const label = (type: ConfiguredModelType) => ui.modelTypeLabels[type];
	const doc = testWindow.document as unknown as Document;
	const host = doc.body.createDiv();
	const modalHost = host.createDiv();
	const panel = host.createDiv();
	t.after(() => host.remove());
	const fetch: Transport['fetch'] = async (input) => new Request(input).url === `${base}/v1/models`
		? Response.json({ data: directory }) : Response.json({});
	const transport: Transport = { fetch, configure() {}, onStatus: () => () => {}, logs: () => [] };
	const credentials: CredentialStore = {
		read: async () => undefined, readSecret: async () => undefined, list: async () => [], modify: async (_id, change) => change(undefined), delete: async () => {},
	};
	// Every launch rebuilds all services from what the previous one wrote to disk, wired like the plugin's service layer.
	const launch = (settings: ScribeSettings) => {
		let modelCatalog!: ModelCatalogStore;
		const service = createModelService(credentials, transport, {
			baseUrls: () => settings.communication.baseUrls, protocols: () => settings.communication.protocols,
			modelOverrides: () => settings.modelOverrides,
			customProviders: () => Object.entries(settings.customProviders).map(([id, entry]) => ({
				id, label: entry.label, baseUrl: entry.baseUrl, protocol: entry.protocol, models: settings.providerModels[id] ?? [],
			})),
			catalogProtocol: (id, model) => modelCatalog.protocol(id, model),
			catalogDetails: (id, model, baseUrl) => modelCatalog.details(id, model, baseUrl),
		});
		modelCatalog = createModelCatalogStore(settings, service);
		t.after(() => modelCatalog.dispose());
		let stored = structuredClone(settings);
		const plugin = {
			services: { settings, communication: { models: service, modelCatalog, transport } },
			saveSettings: async () => { stored = JSON.parse(JSON.stringify(settings)) as ScribeSettings; },
		} as unknown as ScribeAiPlugin;
		return { plugin, provider: service.providers().find((entry) => entry.id === 'opencode')!, stored: () => stored };
	};
	const app = { modalHost, keymap: { pushScope() {}, popScope() {} }, secretStorage: { getSecret: () => '' } } as unknown as App;
	const lifetime = new AbortController();
	t.after(() => lifetime.abort());
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const settle = (assertion: () => void, message: string) => waitFor(assertion, { onTimeout: (error) => error, timeout: 5000 }).catch((error) => {
		throw new Error(`${message}: ${error instanceof Error ? error.message : String(error)}`);
	});
	const open = (plugin: ScribeAiPlugin, provider: ModelProviderInfo, mode: 'new' | 'edit') => {
		const modal = new ConfigureProviderModal(app, plugin, provider, ui, { mode, onSaved() {}, settingsSignal: lifetime.signal });
		modal.open();
		t.after(() => modal.close());
		return modal.contentEl;
	};
	type Tag = { icons: Array<string | null>; label: string };
	const tags = (root: HTMLElement, row: string, name: string): Record<string, Tag> => Object.fromEntries(
		Array.from(root.querySelectorAll<HTMLElement>(row)).map((element): [string, Tag] => [
			element.querySelector(name)?.textContent ?? '', {
				icons: Array.from(element.querySelectorAll('[data-capability]')).map((icon) => icon.getAttribute('data-capability')),
				label: element.querySelector('.scribe-model-context')?.textContent ?? '',
			},
		]),
	);
	const added = (root: HTMLElement) => tags(root, '.scribe-model-added-row', '.scribe-model-panel-name');
	const configured = (root: HTMLElement) => tags(root, '.scribe-configured-model-row', '.scribe-configured-model-name');

	const first = launch(normalizeSettings(null));
	// A model saved before this rule existed stays in settings until the provider is saved again.
	first.plugin.services.settings.providerModels.opencode = ['gpt-live-1'];
	const dialog = open(first.plugin, first.provider, 'edit');
	const fetchButton = () => dialog.querySelector<HTMLButtonElement>('.scribe-model-fetch:not(:disabled)');
	await settle(() => assert.ok(fetchButton()), 'The provider dialog opened');
	click(fetchButton()!);
	await settle(() => assert.ok(fetchButton()), 'The online directory arrived');
	const picker = () => {
		const trigger = within(dialog).getByRole('button', { name: ui.addModel });
		const id = trigger.getAttribute('aria-controls');
		return id ? doc.getElementById(id) : null;
	};
	if (!picker()?.querySelector('[role="tablist"]')) click(within(dialog).getByRole('button', { name: ui.addModel }));
	await settle(() => assert.ok(picker()?.querySelector('[role="tablist"]')), 'The model picker lists the directory');
	const scope = () => within(picker()!);
	const tabs = () => scope().getAllByRole('tab').map((tab) => tab.textContent);
	const rows = () => scope().queryAllByRole('checkbox').map((row) => row.getAttribute('aria-label'));
	const pick = async (type: ConfiguredModelType, id: string) => {
		click(scope().getByRole('tab', { name: label(type) }));
		await settle(() => scope().getByRole('checkbox', { name: id }), `The ${label(type)} tab lists ${id}`);
		click(scope().getByRole('checkbox', { name: id }));
	};
	// Types without an integration on this provider never become candidates, even when the directory lists them.
	await settle(() => assert.deepEqual(tabs(), [label('text'), label('image')]), 'Only integrated types get a tab');
	await pick('image', image);
	const imageRows = rows();
	await pick('text', chat);
	// The picker also offers OpenCode's other integrated image models, which this directory does not list.
	assert.deepEqual([imageRows, rows()], [['gpt-image-2.5-sunburst', 'grok-imagine-image-2.0', 'gemini-nano-banana-2.1'], [chat]],
		'Unadapted models are absent from every tab');
	const expected = {
		[chat]: { icons: ['eye', 'file-text', 'lightbulb', 'wrench'], label: '1M' },
		[image]: { icons: ['eye'], label: label('image') },
	};
	await settle(() => assert.deepEqual(added(dialog), expected), 'The added list shows the integrated models only');
	click(within(dialog).getByRole('button', { name: ui.save }));
	await settle(() => assert.ok(!dialog.isConnected), 'The provider dialog saved and closed');
	assert.deepEqual(first.plugin.services.settings.providerModels.opencode, [image, chat]);

	const saved = first.plugin.services.settings.providerModelDetails?.opencode;
	assert.ok(saved);
	assert.deepEqual(Object.fromEntries(Object.entries(saved.models).map(([id, facts]) => [id, facts.type])), { [chat]: 'text', [image]: 'image' });
	assert.equal(saved.models[chat]?.evidence, undefined);

	// Leaving the model settings page releases the online directory; a restart rebuilds everything from disk.
	first.plugin.services.communication.modelCatalog.clearSettings();
	const stored = first.stored();
	assert.deepEqual(stored.providerModelDetails, { opencode: saved });
	const restarted = launch(normalizeSettings(JSON.parse(JSON.stringify(stored)) as ScribeSettings));
	assert.deepEqual(restarted.plugin.services.settings.providerModelDetails, { opencode: saved });
	const reopened = open(restarted.plugin, restarted.provider, 'edit');
	await settle(() => assert.deepEqual(added(reopened), expected),
		'The reopened dialog shows the saved facts without the directory');
	const { models, modelCatalog } = restarted.plugin.services.communication;
	assert.deepEqual(chatModelOptions(restarted.plugin.services.settings, () => models.providers(), undefined, undefined, models.modelType)
		.groups.flatMap((group) => group.models.map((model) => model.id)), [chat]);
	assert.equal(modelCatalog.protocol('opencode', image), 'openai-completions');
	assert.equal(models.modelCapabilities?.('opencode', chat).imageInput, true);

	// Facts confirmed on one address and protocol do not follow the provider to another connection.
	restarted.plugin.services.settings.communication.protocols.opencode = 'openai-responses';
	assert.equal(modelCatalog.details('opencode', image), undefined);
	delete restarted.plugin.services.settings.communication.protocols.opencode;
	assert.equal(modelCatalog.details('opencode', image)?.type, 'image');

	// Models whose confirmed type has no integration are hidden; unknown and manually typed models stay listed.
	const legacy = JSON.parse(JSON.stringify(stored)) as ScribeSettings;
	legacy.providerModels.opencode!.push('gemini-omni-1.2-flash', 'manual-model', 'manual-image-model');
	legacy.providerModelDetails!.opencode!.models['gemini-omni-1.2-flash'] = { type: 'video', connectionProtocol: 'google-generative-ai' };
	legacy.modelOverrides.opencode = { 'manual-image-model': { type: 'image' } };
	const hidden = launch(normalizeSettings(legacy));
	renderModelSettings(app, panel, hidden.plugin, ui, new Set(['opencode']), lifetime.signal);
	await settle(() => assert.deepEqual(Object.keys(configured(panel)), [image, chat, 'manual-model', 'manual-image-model']),
		'The page lists integrated, unknown and manually typed models only');
	assert.ok(within(panel).getByText(ui.modelsCount.replace('{count}', '4')));
	// The settings page lists capabilities and the type word; it never shows the context size.
	await settle(() => assert.deepEqual(configured(panel), {
		[image]: expected[image], [chat]: { icons: expected[chat].icons, label: '' },
		'manual-model': { icons: [], label: '' }, 'manual-image-model': { icons: [], label: label('image') },
	}), 'The page shows the saved capabilities and types');
	assert.deepEqual(legacy.providerModels.opencode, [image, chat, 'gemini-omni-1.2-flash', 'manual-model', 'manual-image-model']);
	const hiddenDialog = open(hidden.plugin, hidden.provider, 'edit');
	await settle(() => assert.deepEqual(Object.keys(added(hiddenDialog)), [image, chat, 'manual-model', 'manual-image-model']),
		'The provider dialog lists the same models');
	assert.equal(added(hiddenDialog)['manual-image-model']?.label, label('image'));

	// A custom endpoint has no offline directory at all, so its saved facts stand in for one.
	const local = normalizeSettings(null);
	const endpoint: ModelProviderInfo = { id: 'custom-fixture', label: 'Local', models: [], baseUrl: 'http://127.0.0.1:11434',
		protocol: 'openai-completions', protocols: ['openai-completions'] };
	local.customProviders[endpoint.id] = { label: endpoint.label, baseUrl: endpoint.baseUrl, protocol: endpoint.protocol };
	local.providerModels[endpoint.id] = ['local-embedding', 'local-chat'];
	rememberModelDetails(local, endpoint, ['local-embedding', 'local-chat'], 'provider', new Map([
		['local-embedding', { type: 'embedding', inputModalities: ['text'], evidence: { type: { source: 'provider', conflict: true } } }],
		['local-chat', { type: 'text', tools: true, evidence: { tools: { source: 'provider' } } }],
	]));
	assert.deepEqual(local.providerModelDetails?.[endpoint.id]?.models,
		{ 'local-embedding': { inputModalities: ['text'] }, 'local-chat': { type: 'text', tools: true } });
	// Saving again without a fresh directory keeps what was remembered on the same connection for the models still added.
	rememberModelDetails(local, endpoint, ['local-chat', 'local-manual'], undefined);
	assert.deepEqual(local.providerModelDetails?.[endpoint.id]?.models, { 'local-chat': { type: 'text', tools: true } });
	const localRun = launch(normalizeSettings(JSON.parse(JSON.stringify(local)) as ScribeSettings));
	const localCatalog = localRun.plugin.services.communication.modelCatalog;
	const found = await localCatalog.read(endpoint.id, endpoint.baseUrl, undefined, endpoint.protocol);
	assert.deepEqual({ ...found, details: Object.fromEntries(found?.details ?? []) },
		{ models: [], source: 'provider', stale: true, details: { 'local-chat': { type: 'text', tools: true } } });
	localRun.plugin.services.settings.customProviders[endpoint.id]!.baseUrl = 'http://127.0.0.1:1234';
	assert.equal(await localCatalog.read(endpoint.id, 'http://127.0.0.1:1234', undefined, endpoint.protocol), undefined);

	const malformed = normalizeSettings({ ...JSON.parse(JSON.stringify(stored)), providerModelDetails: { opencode: {
		connection: saved.connection, source: 'provider',
		models: { [image]: { type: 'bogus', contextWindow: '1', tools: true, evidence: { tools: { source: 'provider' } } }, removed: { type: 'video' } },
	} } } as ScribeSettings);
	assert.deepEqual(malformed.providerModelDetails, { opencode: {
		connection: saved.connection, source: 'provider', models: { [image]: { tools: true } },
	} });
});
