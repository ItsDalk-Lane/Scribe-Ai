import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { App } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { BAILIAN_TOKEN_PLAN_BASE_URL } from '../../communication/extraProviders';
import { createModelService } from '../../communication/providers';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { readStoredJson, writeStoredJson } from '../../orchestration/storage/jsonFile';
import { createModelCatalogStore, rememberModelDetails, type ModelCatalogStore } from '../../orchestration/storage/modelCatalogStore';
import { scribeDataPaths } from '../../orchestration/storage/paths';
import type { ConfiguredModelType, CredentialStore, ModelProviderInfo, ScribeSettings, Transport } from '../../types';
import { chatModelOptions } from '../useChatModel';
import { mockModalHost } from './modalHost';

const base = 'https://opencode.ai/inference';
const chat = 'claude-fable-5-2';
const image = 'gpt-image-2.5-sunburst';
// OpenCode Zen only publishes its model list online; Scribe Ai integrates its image API and nothing else.
const directory = [
	{ id: chat, type: 'chat', supports_image_in: true, reasoning: true, tool_call: true, context_length: 1_000_000,
		capabilities: { pdf_input: true }, reasoning_options: [{ type: 'effort', values: ['none', 'high'] }],
		api: { messages: { base_url: `${base}/anthropic/v1` } } },
	{ id: image, type: 'image', supports_image_in: true, api: { 'chat-completions': { base_url: `${base}/openai/v1` } } },
	{ id: 'unadapted-image', type: 'image', api: { 'chat-completions': { base_url: `${base}/openai/v1` } } },
	{ id: 'gemini-omni-1.2-flash', type: 'video', api: { 'generate-content': { base_url: `${base}/google/v1beta` } } },
	{ id: 'gpt-transcribe', type: 'transcribe', input: ['text', 'audio'], api: { 'chat-completions': { base_url: `${base}/openai/v1` } } },
	{ id: 'gpt-live-1', type: 'realtime', input: ['text', 'audio'], api: { 'chat-completions': { base_url: `${base}/openai/v1` } } },
];

void test('Bailian account IDs receive capabilities from the matching plan and keep them after reopening', async (t) => {
	mockModalHost(t);
	const { ConfigureProviderModal } = await import('../ProviderConfigModal');
	const { uiText } = await import('../uiText');
	const ui = uiText();
	const ids = ['qwen4-max', 'deepseek-v4.1-flash-1017', 'future-vision', 'deepseek-v4.1-flash-1214', 'opaque-account-model'];
	const doc = testWindow.document as unknown as Document;
	const modalHost = doc.body.createDiv();
	t.after(() => modalHost.remove());
	const vault = await mkdtemp(join(tmpdir(), 'scribe-bailian-catalog-'));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const paths = scribeDataPaths(vault);
	await mkdir(paths.root);
	const app = { modalHost, keymap: { pushScope() {}, popScope() {} }, secretStorage: { getSecret: () => 'fixture-key' } } as unknown as App;
	const credentials: CredentialStore = {
		read: async () => ({ type: 'api_key', key: 'fixture-key' }), readSecret: async () => undefined, list: async () => [],
		modify: async (_id, change) => change(undefined), delete: async () => {},
	};
	let docsAvailable = true;
	let accountModels: string[] | undefined = ids;
	const fetch: Transport['fetch'] = async (input, init) => {
		const url = new URL(new Request(input).url);
		if (url.href === `${BAILIAN_TOKEN_PLAN_BASE_URL}/models`) {
			assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-key');
			return accountModels ? Response.json({ data: accountModels.map((id) => ({ id, object: 'model' })) }) : new Response(null, { status: 503 });
		}
		assert.equal(new Headers(init?.headers).get('authorization'), null);
		if (url.hostname === 'pi.dev') return new Response(null, { status: 404 });
		if (url.hostname === 'models.dev') return Response.json({ 'alibaba-token-plan-cn': {
			api: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', npm: '@ai-sdk/openai-compatible',
			models: {
				'deepseek-v4.1-flash-1214': { tool_call: true, reasoning: true, limit: { context: 1_000_000, output: 384_000 }, modalities: { input: ['text', 'image'], output: ['text'] } },
			},
		} });
		assert.equal(url.hostname, 'help.aliyun.com');
		if (!docsAvailable) return new Response(null, { status: 503 });
		const documented = [...ids.slice(0, 3), 'docs-only', ...(url.pathname.includes('personal') ? ['personal-only'] : [])];
		const rows = documented.map((id) =>
			`<tr><td><p>${id}</p></td><td><p>推理模型、视觉理解、文本生成</p></td></tr>`);
		return new Response(`## 支持的模型 <span id="models" />\n<Tab title="模型"><table>`
			+ `<thead><tr><th>模型 ID（Model ID）</th><th>模型能力</th></tr></thead><tbody>${rows.join('')}</tbody></table></Tab>\n## 其他信息`,
		{ headers: { 'content-type': 'text/markdown;charset=UTF-8' } });
	};
	const transport: Transport = { fetch, configure() {}, logs: () => [] };
	const launch = (settings: ScribeSettings) => {
		let modelCatalog!: ModelCatalogStore;
		const models = createModelService(credentials, transport, { catalogDetails: (id, model, base) => modelCatalog.details(id, model, base) });
		modelCatalog = createModelCatalogStore(settings, models);
		t.after(() => modelCatalog.dispose());
		const provider = models.providers().find(({ id }) => id === 'bailian-token-plan')!;
		const plugin = { services: { settings, communication: { models, modelCatalog, transport } },
			saveSettings: () => writeStoredJson(paths.settings, settings) } as unknown as ScribeAiPlugin;
		const modal = new ConfigureProviderModal(app, plugin, provider, ui, { mode: 'edit', onSaved() {} });
		modal.open();
		t.after(() => modal.close());
		return { modal, models, provider, modelCatalog };
	};
	const settings = normalizeSettings(null);
	settings.providerModels['bailian-token-plan'] = ids.slice(0, 3);
	settings.communication.credentialIds['bailian-token-plan'] = 'fixture-slot';
	const first = launch(settings);
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const wait = <T>(check: () => T) => waitFor(check, { onTimeout: (error) => error });
	const badges = (row: Element) => Array.from(row.querySelectorAll('[data-capability]'), (icon) => icon.getAttribute('data-capability'));
	const root = first.modal.contentEl;
	click(root.querySelector<HTMLButtonElement>('.scribe-model-fetch')!);
	const panel = await wait(() => {
		const id = within(root).getByRole('button', { name: ui.addModel }).getAttribute('aria-controls');
		const panel = id ? doc.getElementById(id) : null;
		assert.ok(panel && panel.querySelector('[role="tablist"]'));
		return panel;
	});
	const rows = Array.from(panel.querySelectorAll('.scribe-model-candidate'));
	const expected = [
		['qwen4-max', ['eye', 'video', 'lightbulb', 'wrench', 'braces']],
		['deepseek-v4.1-flash-1017', ['eye', 'lightbulb', 'wrench', 'braces']],
		['future-vision', ['eye', 'lightbulb']],
		['deepseek-v4.1-flash-1214', ['eye', 'lightbulb', 'wrench']],
		['opaque-account-model', []],
	];
	assert.deepEqual(rows.map((row) => [row.querySelector('.scribe-model-panel-name')?.textContent, badges(row)]), expected);
	assert.match(panel.textContent ?? '', new RegExp(ui.modelsMissingCapabilities, 'u'));
	const closePicker = within(root).getByRole('button', { name: ui.addModel });
	if (closePicker.getAttribute('aria-expanded') === 'true') click(closePicker);
	const added = Array.from(root.querySelectorAll<HTMLElement>('.scribe-model-added-row'));
	for (const [index, maximum] of [262_144, 384_000].entries()) {
		click(within(added[index]!).getByRole('button', { name: ui.configureModel }));
		const editor = await wait(() => {
			const dialogs = within(modalHost).getAllByRole('dialog');
			assert.equal(dialogs.length, 2);
			return within(dialogs[1]!);
		});
		assert.equal(editor.getByRole<HTMLInputElement>('textbox', { name: ui.contextWindow }).value, '1000000');
		assert.equal(editor.getByRole<HTMLInputElement>('textbox', { name: ui.maxOutputTokens }).value, String(maximum));
		assert.equal(editor.getByRole('button', { name: ui.capabilityStructuredOutput }).getAttribute('aria-pressed'), 'true');
		click(editor.getByRole('button', { name: ui.save }));
		await wait(() => assert.equal(within(modalHost).getAllByRole('dialog').length, 1));
	}
	click(within(root).getByRole('button', { name: ui.save }));
	await wait(() => assert.ok(!root.isConnected));
	accountModels = [];
	assert.deepEqual((await first.models.listProviderModels(first.provider.id)).models, []);
	accountModels = undefined;
	const fallback = await first.models.listProviderModels(first.provider.id);
	assert.equal(fallback.source, 'docs');
	assert.deepEqual(fallback.models, [...ids.slice(0, 3), 'docs-only']);

	docsAvailable = false;
	accountModels = ids;
	const stored = normalizeSettings(await readStoredJson(paths.settings) as ScribeSettings);
	const reopened = launch(stored);
	await wait(() => assert.deepEqual(Array.from(reopened.modal.contentEl.querySelectorAll('.scribe-model-added-row'), badges),
		expected.slice(0, 3).map(([, icons]) => icons)));
	const refreshed = await reopened.modelCatalog.fetchConnection(reopened.provider, { credentialId: 'fixture-slot' }, reopened.models,
		new AbortController().signal);
	assert.deepEqual(refreshed?.details?.get('future-vision')?.inputModalities, ['text', 'image']);
	assert.equal(reopened.models.modelCapabilities?.(reopened.provider.id, ids[1]!).imageInput, true);
});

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
	const transport: Transport = { fetch, configure() {}, logs: () => [] };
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
	assert.equal(saved.models[chat]?.evidence?.type?.source, 'provider');
	// 目录里排在首位的关闭档位记成「可以关闭」及它的关闭值，并在原位换成标准的「关」。
	assert.equal(saved.models[chat]?.thinkingOff, 'none');
	assert.deepEqual(saved.models[chat]?.reportedThinkingLevels, ['off', 'high']);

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
	// 这个型号在内置目录里标成不能关闭推理，服务商官方目录说能关闭：解锁，「关」排在首位，也仍是默认档位。
	assert.deepEqual(models.thinkingOptions({ providerId: 'opencode', model: chat }), { levels: ['off', 'high'], level: 'off' });

	// Switching protocol drops protocol-bound fields (connectionProtocol) while keeping intrinsic facts (type/contextWindow).
	restarted.plugin.services.settings.communication.protocols.opencode = 'openai-responses';
	assert.equal(modelCatalog.protocol('opencode', image), undefined);
	assert.equal(modelCatalog.details('opencode', image)?.type, 'image');
	assert.equal(modelCatalog.details('opencode', image)?.connectionProtocol, undefined);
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
		['local-chat', { type: 'text', tools: true, thinkingOff: false, evidence: { tools: { source: 'provider' } } }],
	]));
	// 冲突字段不再被删除，按确定值保留并记录来源标记。
	assert.deepEqual(local.providerModelDetails?.[endpoint.id]?.models, {
		'local-embedding': { type: 'embedding', inputModalities: ['text'], evidence: { type: { source: 'provider' } } },
		'local-chat': { type: 'text', tools: true, thinkingOff: false, evidence: { tools: { source: 'provider' } } },
	});
	// Saving again without a fresh directory keeps what was remembered on the same connection for the models still added.
	rememberModelDetails(local, endpoint, ['local-chat', 'local-manual'], undefined);
	assert.deepEqual(local.providerModelDetails?.[endpoint.id]?.models, {
		'local-chat': { type: 'text', tools: true, thinkingOff: false, evidence: { tools: { source: 'provider' } } },
	});
	const localRun = launch(normalizeSettings(JSON.parse(JSON.stringify(local)) as ScribeSettings));
	const localCatalog = localRun.plugin.services.communication.modelCatalog;
	const found = await localCatalog.read(endpoint.id, endpoint.baseUrl, undefined, endpoint.protocol);
	assert.deepEqual({ ...found, details: Object.fromEntries(found?.details ?? []) }, {
		models: [], source: 'provider', stale: true,
		details: { 'local-chat': { type: 'text', tools: true, thinkingOff: false, evidence: { tools: { source: 'provider' } } } },
	});
	localRun.plugin.services.settings.customProviders[endpoint.id]!.baseUrl = 'http://127.0.0.1:1234';
	assert.equal(await localCatalog.read(endpoint.id, 'http://127.0.0.1:1234', undefined, endpoint.protocol), undefined);

	const malformed = normalizeSettings({ ...JSON.parse(JSON.stringify(stored)), providerModelDetails: { opencode: {
		connection: saved.connection, source: 'provider',
		models: { [image]: { type: 'bogus', contextWindow: '1', tools: true, thinkingOff: 'not a level',
			evidence: { tools: { source: 'provider' }, bogusField: { source: 'provider' }, type: { source: 'invalid-source' } } },
		removed: { type: 'video' } },
	} } } as ScribeSettings);
	assert.deepEqual(malformed.providerModelDetails, { opencode: {
		connection: saved.connection, source: 'provider',
		models: { [image]: { tools: true, evidence: { tools: { source: 'provider' } } } },
	} });
});

void test('replacing a provider retires only the login slots the plugin created', async (t) => {
	mockModalHost(t);
	const { ConfigureProviderModal } = await import('../ProviderConfigModal');
	const { uiText } = await import('../uiText');
	const ui = uiText();
	const doc = testWindow.document as unknown as Document;
	const host = doc.body.createDiv();
	const modalHost = host.createDiv();
	t.after(() => host.remove());
	const slot = (digit: string) => `scribe-ai-opencode-oauth-${digit.repeat(8)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(12)}`;
	const previous = slot('1'), next = slot('2'), userKey = 'my-own-key';
	const secrets = new Map([[previous, 'old-token'], [next, 'new-token'], [userKey, 'user-token']]);
	const settings = normalizeSettings(null);
	settings.providerModels.opencode = [chat];
	settings.communication.credentialIds.opencode = previous;
	const transport: Transport = { fetch: async () => Response.json({}), configure() {}, logs: () => [] };
	const credentials: CredentialStore = { read: async () => undefined, readSecret: async () => undefined, list: async () => [],
		modify: async (_id, change) => change(undefined), delete: async () => {} };
	const service = createModelService(credentials, transport, {
		baseUrls: () => settings.communication.baseUrls, protocols: () => settings.communication.protocols,
	});
	const modelCatalog = createModelCatalogStore(settings, service);
	t.after(() => modelCatalog.dispose());
	const plugin = { services: { settings, communication: { models: service, modelCatalog, transport } },
		saveSettings: async () => {} } as unknown as ScribeAiPlugin;
	const app = { modalHost, keymap: { pushScope() {}, popScope() {} },
		secretStorage: { getSecret: (id: string) => secrets.get(id) ?? null,
			setSecret: (id: string, value: string) => { secrets.set(id, value); } } } as unknown as App;
	const lifetime = new AbortController();
	t.after(() => lifetime.abort());
	const provider = service.providers().find((entry) => entry.id === 'opencode')!;
	const save = async (credentialId: string) => {
		const modal = new ConfigureProviderModal(app, plugin, provider, ui, { mode: 'edit', onSaved() {}, settingsSignal: lifetime.signal });
		modal.open();
		t.after(() => modal.close());
		const draft = modal as unknown as { draftCredentialId: string; save(): Promise<void> };
		draft.draftCredentialId = credentialId;
		await draft.save();
	};
	await save(next);
	assert.equal(settings.communication.credentialIds.opencode, next);
	assert.equal(secrets.get(previous), '');
	assert.equal(secrets.get(next), 'new-token');
	// 用户自己命名的条目不是插件的槽位，换关联也不能清掉它。
	settings.communication.credentialIds.opencode = userKey;
	await save(next);
	assert.equal(secrets.get(userKey), 'user-token');
});
