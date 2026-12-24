import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { App } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { DEFAULT_SETTINGS } from '../../orchestration/settings/defaults';
import { AGENT_PLAN_PROVIDER_ID, confirmedCatalogModelType, IMAGE_MODELS, VIDEO_MODELS } from '../../orchestration/settings/mediaSettings';
import type { ModelCatalogStore } from '../../orchestration/storage/modelCatalogStore';
import type { ModelCatalogResult, ModelProviderInfo, Transport } from '../../types';
import { mockModalHost } from './modalHost';

void test('the provider picker preserves candidate selection, drafts and catalogue lifetimes', async (t) => {
	mockModalHost(t);
	const { ConfigureProviderModal } = await import('../ProviderConfigModal');
	const { renderModelSettings } = await import('../ModelSettings');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const doc = testWindow.document as unknown as Document;
	const host = doc.body.createDiv();
	const settingsPanel = host.createDiv();
	const modalHost = host.createDiv();
	const lifetime = new AbortController();
	const foregroundLifetime = new AbortController();
	t.after(() => {
		lifetime.abort();
		foregroundLifetime.abort();
		host.remove();
	});
	const scopes = new Set<{ handle?: (event: KeyboardEvent) => boolean | undefined }>();
	const keymap = {
		pushScope: (scope: { handle?: (event: KeyboardEvent) => boolean | undefined }) => scopes.add(scope),
		popScope: (scope: { handle?: (event: KeyboardEvent) => boolean | undefined }) => scopes.delete(scope),
	};
	const settings = structuredClone(DEFAULT_SETTINGS);
	const catalog: ModelCatalogResult = {
		source: 'provider', models: ['verified-chat', 'untyped-chat'],
		specializedModels: ['verified-video', 'verified-embedding', 'conflicted-image', 'different-protocol'],
		details: new Map([
			['verified-chat', { type: 'text', inputModalities: ['text', 'image'] }],
			['verified-video', { type: 'video' }],
			['verified-embedding', { type: 'embedding' }],
			['conflicted-image', { type: 'image', evidence: { type: { source: 'provider', conflict: true } } }],
			['different-protocol', { type: 'image', connectionProtocol: 'anthropic-messages' }],
			['retired-reranker', { type: 'rerank', tools: false }],
		]),
	};
	const provider: ModelProviderInfo = {
		id: 'fixture', label: 'Fixture', models: [], baseUrl: 'https://fixture.test/v1',
		protocol: 'openai-completions', protocols: ['openai-completions'],
	};
	const app = { modalHost, keymap, secretStorage: { getSecret: (id: string) => id === 'draft-secret' ? 'draft-fixture-key' : '' } } as unknown as App;
	const custom = { ...provider, id: 'custom-draft', baseUrl: 'https://before.test' };
	const alternate = { ...provider, id: 'custom-alternate', label: 'Alternate fixture' };
	const requests: Array<{ url: string; auth: string | null }> = [];
	const fetch: Transport['fetch'] = async (input, init) => {
		const req = new Request(input, init);
		requests.push({ url: req.url, auth: req.headers.get('authorization') });
		return new URL(req.url).pathname === '/models' ? new Response(null, { status: 404 })
			: Response.json({ data: [{ id: 'fresh-chat', type: 'chat' }, { id: 'fresh-image', type: 'image' }] });
	};
	let resolveLate = (_catalog: ModelCatalogResult) => {};
	const pending = new Promise<ModelCatalogResult>((resolve) => { resolveLate = resolve; });
	let resolveAfterExit = (_catalog: ModelCatalogResult) => {};
	const pendingOnExit = new Promise<ModelCatalogResult>((resolve) => { resolveAfterExit = resolve; });
	let resolveAfterVariant = (_catalog: ModelCatalogResult) => {};
	const pendingOnVariant = new Promise<ModelCatalogResult>((resolve) => { resolveAfterVariant = resolve; });
	let finishForegroundFetch: (catalogue: ModelCatalogResult) => void =
		() => assert.fail('The test has not started its foreground catalogue request');
	const manualSignals: AbortSignal[] = [];
	const remembered: Array<Parameters<ModelCatalogStore['rememberConnection']>> = [];
	const fetchConnection: ModelCatalogStore['fetchConnection'] = async (target, connection, modelService, signal) => {
		assert.equal(target.id, custom.id);
		manualSignals.push(signal);
		if (manualSignals.length === 1) return pending;
		if (manualSignals.length === 3) throw Error('The service is temporarily unavailable');
		if (manualSignals.length === 4) return pendingOnExit;
		if (manualSignals.length === 5) return pendingOnVariant;
		if (manualSignals.length >= 6) return new Promise(resolve => { finishForegroundFetch = resolve; });
		assert.equal(connection.credentialId, 'draft-secret');
		assert.equal(connection.protocol, 'openai-completions');
		assert.ok(connection.baseUrl);
		return { ...await modelService.listCustomModels(target.id, connection.baseUrl, signal), source: 'provider', partial: true };
	};
	const plugin = {
		services: { settings, communication: {
			modelCatalog: {
				read: (id: string) => id !== custom.id ? Promise.resolve(id === provider.id ? catalog : undefined)
					: remembered.length ? Promise.resolve(remembered[0]?.[2]) : new Promise<ModelCatalogResult>(() => {}),
				fetchConnection,
				subscribeProtocols: () => () => {},
				rememberConnection: (...args: Parameters<ModelCatalogStore['rememberConnection']>) => { remembered.push(args); return Promise.resolve(); },
			},
			transport: { fetch },
			models: { providers: () => [provider],
				modelType: (id: string, model: string) => id === provider.id ? confirmedCatalogModelType(catalog.details?.get(model)) : undefined },
		} },
		saveSettings: () => Promise.resolve(),
	} as unknown as ScribeAiPlugin;
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const input = (element: HTMLInputElement, value: string) =>
		dispatchInDom(() => fireEvent.input(element, { target: { value } }));
	const change = (element: HTMLElement, value?: string) =>
		dispatchInDom(() => fireEvent.change(element, value === undefined ? undefined : { target: { value } }));
	const keyDown = (element: HTMLElement, key: string, isComposing = false) =>
		dispatchInDom(() => fireEvent.keyDown(element, { key, isComposing }));
	const trigger = (root: HTMLElement) => within(root).getByRole<HTMLButtonElement>('button', { name: text.addModel });
	const popup = (root: HTMLElement) => {
		const id = trigger(root).getAttribute('aria-controls');
		return id ? doc.getElementById(id) : null;
	};
	const waitForPopup = async (root: HTMLElement) => {
		await waitFor(() => assert.ok(popup(root)?.querySelector('input[type="search"]'), 'Model candidates mounted in the same document'),
			{ onTimeout: error => error });
		return popup(root)!;
	};
	const openPicker = async (root: HTMLElement) => {
		const button = await waitFor(() => trigger(root));
		button.focus();
		click(button);
		return waitForPopup(root);
	};
	const openDraft = (mode: 'new' | 'edit', variants?: ModelProviderInfo[]) => {
		const modal = new ConfigureProviderModal(app, plugin, custom, text, {
			mode, custom: true, settingsSignal: lifetime.signal, variants, onSaved() {},
		});
		modal.open();
		return modal;
	};
	const save = async (root: HTMLElement) => {
		click(within(root).getByRole('button', { name: text.save }));
		await waitFor(() => assert.ok(!root.isConnected, 'The offline save completed and closed its modal'));
	};
	const typeTab = (panel: HTMLElement, kind: keyof typeof text.modelTypeLabels) =>
		within(panel).getByRole('tab', { name: text.modelTypeLabels[kind] });
	const rows = (panel: HTMLElement) => within(panel).queryAllByRole('checkbox').map(row => row.getAttribute('aria-label'));

	renderModelSettings(app, settingsPanel, plugin, text, undefined, lifetime.signal);
	click(within(settingsPanel).getByRole('button', { name: text.addProvider }));
	const chooser = within(modalHost).getByRole('dialog');
	click(within(chooser).getByRole('button', { name: text.addProvider + ': ' + provider.label }));
	const editor = modalHost.querySelector<HTMLElement>('.scribe-configure-modal .modal-content');
	assert.ok(editor);
	let panel = await openPicker(editor);
	assert.ok(panel.classList.contains('scribe-ui-popover') && panel.ownerDocument === editor.ownerDocument && !editor.contains(panel));
	assert.equal(panel.parentElement?.hasAttribute('data-raised'), false);
	assert.ok(trigger(editor).classList.contains('scribe-ui-button'));
	const manualRow = panel.querySelector('.scribe-manual-model-row');
	const tabList = within(panel).getByRole('tablist', { name: text.modelType });
	assert.ok(manualRow && (manualRow.compareDocumentPosition(tabList) & Node.DOCUMENT_POSITION_FOLLOWING));
	// Types without an integration on this provider never become candidates, so their tabs do not exist.
	assert.deepEqual(within(tabList).getAllByRole('tab').map(tab => tab.textContent), [text.modelTypeLabels.text, text.modelTypeLabels.embedding]);
	click(typeTab(panel, 'embedding'));
	assert.deepEqual(rows(panel), ['verified-embedding']);
	click(typeTab(panel, 'text'));
	assert.deepEqual(rows(panel), ['verified-chat', 'untyped-chat']);
	assert.ok(within(panel).getByRole('checkbox', { name: 'verified-chat' }).classList.contains('scribe-ui-checkbox'));
	assert.ok(within(panel).getAllByRole('listitem').every(row => row.classList.contains('scribe-ui-list-item')));
	const getSearch = () => within(panel).getByRole<HTMLInputElement>('searchbox', { name: text.searchAvailableModels });
	const getManual = () => within(panel).getByPlaceholderText<HTMLInputElement>(text.enterModelId);
	const search = getSearch();
	const manual = getManual();
	assert.ok(search.classList.contains('scribe-ui-input') && manual.classList.contains('scribe-ui-input'));
	// The default tab is Text. Users can search by ID or by capability without first choosing a tab.
	for (const query of ['verified-embedding', ' EMBEDDING ', '嵌入', '向量模型', '嵌入模型', '向量化', 'embeddings']) {
		input(search, query);
		await waitFor(() => assert.deepEqual(rows(panel), ['verified-embedding'], query));
		assert.equal(typeTab(panel, 'embedding').getAttribute('aria-selected'), 'true');
	}
	input(search, '');
	await waitFor(() => assert.deepEqual(rows(panel), ['verified-chat', 'untyped-chat']));
	assert.equal(typeTab(panel, 'text').getAttribute('aria-selected'), 'true');
	input(search, 'missing');
	assert.ok(within(panel).getByText(text.noModelsMatch).classList.contains('scribe-ui-empty-state'));
	input(manual, 'manual-fixture-model');
	manual.focus();
	keyDown(manual, 'Enter', true);
	assert.equal(manual.value, 'manual-fixture-model');
	const escape = new testWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as KeyboardEvent;
	const top = [...scopes].at(-1);
	assert.equal(top?.handle?.(escape), false);
	await waitFor(() => assert.ok(!popup(editor) && !top?.handle && editor.isConnected, 'Escape releases only the model picker scope'));
	assert.ok(doc.activeElement === trigger(editor));
	panel = await openPicker(editor);
	assert.equal(getSearch().value, 'missing');
	assert.equal(getManual().value, 'manual-fixture-model');
	assert.equal(typeTab(panel, 'text').getAttribute('aria-selected'), 'true');
	const add = within(panel).getByRole<HTMLButtonElement>('button', { name: text.add });
	assert.ok(!add.classList.contains('scribe-ui-button') && !add.disabled);
	click(add);
	await save(editor);
	assert.deepEqual(settings.providerModels[provider.id], ['manual-fixture-model']);
	assert.equal(settings.modelOverrides[provider.id], undefined);
	assert.equal(settings.model, 'manual-fixture-model');

	const ark = new ConfigureProviderModal(app, plugin, { ...provider, id: AGENT_PLAN_PROVIDER_ID, label: 'Ark' }, text, {
		mode: 'new', onSaved() {},
	});
	ark.open();
	t.after(() => ark.close());
	panel = await openPicker(ark.contentEl);
	// Integrated types stay selectable: tabs, panels and keyboard navigation follow the shared tabs.
	assert.deepEqual(within(within(panel).getByRole('tablist', { name: text.modelType })).getAllByRole('tab').map(tab => tab.textContent),
		[text.modelTypeLabels.image, text.modelTypeLabels.video, text.modelTypeLabels['speech-synthesis'], text.modelTypeLabels['speech-recognition']]);
	const arkImageTab = typeTab(panel, 'image');
	arkImageTab.focus();
	keyDown(arkImageTab, 'ArrowRight');
	await waitFor(() => assert.equal(typeTab(panel, 'video').getAttribute('aria-selected'), 'true'));
	const arkVideoTab = typeTab(panel, 'video');
	assert.ok(doc.activeElement === arkVideoTab);
	const arkVideoPanel = within(panel).getByRole('tabpanel', { name: text.modelTypeLabels.video });
	assert.equal(arkVideoTab.getAttribute('aria-controls'), arkVideoPanel.id);
	assert.equal(arkVideoPanel.tabIndex, -1);
	await waitFor(() => assert.deepEqual(rows(panel), [...VIDEO_MODELS]));
	click(typeTab(panel, 'image'));
	await waitFor(() => assert.deepEqual(rows(panel), [...IMAGE_MODELS]));
	click(within(panel).getByRole('checkbox', { name: IMAGE_MODELS[0] }));
	await save(ark.contentEl);
	assert.deepEqual(settings.providerModels[AGENT_PLAN_PROVIDER_ID], [IMAGE_MODELS[0]]);
	assert.equal(settings.model, 'manual-fixture-model', 'Adding a specialised model leaves the default chat model alone');

	const modal = openDraft('new');
	const draft = modal.contentEl;
	await waitFor(() => trigger(draft));
	const secret = draft.querySelector<HTMLButtonElement>('.scribe-secret-host button');
	assert.ok(secret);
	change(secret, 'draft-secret');
	const fetchButton = draft.querySelector<HTMLButtonElement>('.scribe-model-fetch');
	assert.ok(fetchButton);
	const clickFetch = () => click(fetchButton);
	const spinner = () => fetchButton.querySelector('.scribe-ui-spinner');
	clickFetch();
	assert.equal(manualSignals.length, 1);
	assert.ok(!popup(draft) && trigger(draft).disabled && fetchButton.disabled);
	assert.equal(fetchButton.getAttribute('aria-label'), text.loadingModels);
	assert.ok(spinner());
	click(trigger(draft));
	assert.ok(!popup(draft));
	const address = within(draft).getByRole<HTMLInputElement>('textbox', { name: text.baseUrl });
	input(address, 'https://after.test');
	change(address);
	assert.equal(manualSignals[0]?.aborted, true);
	clickFetch();
	panel = await waitForPopup(draft);
	await waitFor(() => assert.ok(doc.activeElement === getSearch(), 'Manual fetch focuses the mounted search field'));
	resolveLate({ source: 'provider', models: ['late-model'] });
	await setImmediate();
	assert.deepEqual(requests, [
		{ url: 'https://after.test/models', auth: 'Bearer draft-fixture-key' },
		{ url: 'https://after.test/v1/models', auth: 'Bearer draft-fixture-key' },
		{ url: 'https://models.dev/api.json', auth: null },
	]);
	assert.equal(address.value, 'https://after.test/v1');
	assert.ok(!trigger(draft).disabled && !fetchButton.disabled && !spinner());
	assert.equal(fetchButton.textContent, text.fetchModels);
	assert.deepEqual(rows(panel), ['fresh-chat']);
	assert.ok(within(panel).getByRole('status').textContent?.includes(text.modelsPartial));
	assert.equal(remembered.length, 0);
	assert.equal(settings.providerModels[custom.id], undefined);
	clickFetch();
	assert.ok(!popup(draft) && spinner());
	await waitFor(() => assert.ok(!spinner() && doc.querySelector('.notice')?.textContent === text.modelCatalogFetchFailed));
	assert.ok(!popup(draft));
	panel = await openPicker(draft);
	assert.ok(within(panel).getByRole('status').textContent?.includes(text.modelsFromProvider));
	assert.ok(within(panel).getByRole('status').textContent?.includes(text.modelCatalogFetchFailed));
	// A custom endpoint has no media integration either, so its image model is not a candidate.
	assert.ok(!within(panel).queryByRole('tab', { name: text.modelTypeLabels.image }));
	click(typeTab(panel, 'text'));
	await waitFor(() => assert.deepEqual(rows(panel), ['fresh-chat']));
	click(within(panel).getByRole('checkbox', { name: 'fresh-chat' }));
	await save(draft);
	assert.deepEqual(settings.providerModels[custom.id], ['fresh-chat']);
	assert.equal(settings.model, 'manual-fixture-model');
	assert.equal(settings.customProviders[custom.id]?.baseUrl, 'https://after.test/v1');
	assert.equal(remembered.length, 1);
	assert.equal(remembered[0]?.[1].baseUrl, 'https://after.test');
	assert.equal(remembered[0]?.[2].baseUrl, 'https://after.test/v1');

	const reopened = openDraft('edit').contentEl;
	panel = await openPicker(reopened);
	click(typeTab(panel, 'text'));
	await waitFor(() => assert.deepEqual(rows(panel), ['fresh-chat']));
	assert.ok(within(panel).getByRole<HTMLInputElement>('checkbox', { name: 'fresh-chat' }).checked);
	click(within(reopened).getByRole('button', { name: text.fetchModels }));
	assert.equal(manualSignals.length, 4);
	// A second configuration in the same window owns a separate trigger, popup and request.
	const swapping = openDraft('edit', [custom, alternate]).contentEl;
	const swappingPanel = await openPicker(swapping);
	assert.ok(!popup(reopened) && swappingPanel.isConnected);
	click(within(swapping).getByRole('button', { name: text.fetchModels }));
	const variants = swapping.querySelector('select');
	assert.ok(variants);
	change(variants, alternate.id);
	assert.equal(manualSignals[4]?.aborted, true);
	resolveAfterVariant({ source: 'provider', models: ['late-after-switch'] });
	await waitFor(() => assert.ok(!swappingPanel.isConnected && !popup(swapping)));
	const alternatePanel = await openPicker(swapping);
	assert.ok(!alternatePanel.textContent?.includes('late-after-switch'));
	lifetime.abort();
	assert.equal(manualSignals[3]?.aborted, true);
	resolveAfterExit({ source: 'provider', models: ['late-after-close'] });
	await setImmediate();
	assert.ok(!reopened.isConnected && !swapping.isConnected && !doc.querySelector('.scribe-model-panel') && !scopes.size);
	assert.deepEqual(reopened.childNodes.length, 0);
	doc.querySelectorAll('.notice').forEach(notice => notice.remove());

	const parentModal = new ConfigureProviderModal(app, plugin, custom, text, {
		mode: 'edit', custom: true, settingsSignal: foregroundLifetime.signal, onSaved() {},
	});
	parentModal.open();
	const parent = parentModal.contentEl;
	await waitFor(() => trigger(parent));
	const requestButton = within(parent).getByRole<HTMLButtonElement>('button', { name: text.fetchModels });
	const waitForBackgroundReply = async (focus: Element | null) => {
		await waitFor(() => assert.ok(!requestButton.disabled, 'The offline catalogue request finished'));
		await new Promise<void>(resolve => { testWindow.requestAnimationFrame(() => resolve()); });
		assert.equal(trigger(parent).getAttribute('aria-expanded'), 'false');
		assert.ok(!scopes.size && doc.activeElement === focus, 'No popup scope or focus change after the reply');
	};
	const verifyBackgroundReply = async (model: string, focus: Element | null) => {
		finishForegroundFetch({ source: 'provider', models: [model] });
		await waitForBackgroundReply(focus);
	};
	const assertCandidateKept = async (model: string) => {
		const catalogue = await openPicker(parent);
		assert.ok(rows(catalogue).includes(model));
		click(trigger(parent));
		await waitFor(() => assert.ok(!popup(parent)));
	};

	click(requestButton);
	const configureAdded = parent.querySelector<HTMLElement>('.scribe-model-added-rows button');
	assert.ok(configureAdded);
	click(configureAdded);
	const child = await waitFor(() => {
		const modal = modalHost.querySelector<HTMLElement>('.scribe-model-config-modal');
		assert.ok(modal);
		return modal;
	});
	const childField = within(child).getByRole<HTMLInputElement>('textbox', { name: text.modelId });
	childField.focus();
	await verifyBackgroundReply('fetched-behind-child', childField);
	keyDown(childField, 'Escape');
	assert.ok(!child.isConnected && parent.isConnected);
	await assertCandidateKept('fetched-behind-child');

	let documentFocused = false;
	let afterCheck: (() => void) | undefined;
	t.mock.method(doc, 'hasFocus', () => {
		if (afterCheck) {
			queueMicrotask(afterCheck);
			afterCheck = undefined;
		}
		return documentFocused;
	});
	click(requestButton);
	await verifyBackgroundReply('fetched-while-unfocused', doc.activeElement);
	documentFocused = true;
	await assertCandidateKept('fetched-while-unfocused');

	const outside = settingsPanel.createDiv({ attr: { tabindex: '-1' } });
	click(requestButton);
	afterCheck = () => { outside.focus(); };
	finishForegroundFetch({ source: 'provider', models: ['fetched-between-reply-and-mount'] });
	await waitFor(() => assert.ok(doc.activeElement === outside, 'The user left before the popup committed'));
	await waitForBackgroundReply(outside);
	await assertCandidateKept('fetched-between-reply-and-mount');
});

void test('the added model list keeps native configuration, draft order and removal focus', async (t) => {
	mockModalHost(t);
	const { renderModelSettings } = await import('../ModelSettings');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const doc = testWindow.document as unknown as Document;
	const host = doc.body.createDiv();
	const settingsPanel = host.createDiv();
	const modalHost = host.createDiv();
	const lifetime = new AbortController();
	t.after(() => { lifetime.abort(); host.remove(); });

	const settings = structuredClone(DEFAULT_SETTINGS);
	const provider: ModelProviderInfo = {
		id: 'added-fixture', label: 'Fixture model list', models: [], baseUrl: 'https://added.fixture.invalid/v1',
		protocol: 'openai-completions', protocols: ['openai-completions'],
	};
	const first = 'fixture-first';
	const long = 'model/"label"/' + 'very-long-id-'.repeat(14);
	const third = 'fixture-third';
	const renamed = 'renamed-first-model';
	const original = [first, long, third];
	settings.customProviders[provider.id] = { label: provider.label, baseUrl: provider.baseUrl, protocol: provider.protocol };
	settings.providerModels[provider.id] = [...original];
	settings.modelOverrides[provider.id] = { [long]: { contextWindow: 200_000 } };
	const catalog: ModelCatalogResult = {
		source: 'provider', models: [first, long, third],
		details: new Map([
			[first, { type: 'text' as const }],
			[long, { type: 'text' as const, contextWindow: 128_000, inputModalities: ['text', 'image'] }],
			[third, { type: 'text' as const }],
		]),
	};
	const saveSettings = t.mock.fn(async () => { assert.fail('Only the model draft is saved in this fixture'); });
	const noRequest = t.mock.fn(async () => { assert.fail('The fixture does not use a provider connection'); });
	const app = { modalHost, secretStorage: { getSecret: () => '' } } as unknown as App;
	const plugin = {
		services: { settings, communication: {
			modelCatalog: {
				read: () => Promise.resolve(catalog),
				subscribeProtocols: () => () => {},
				fetchConnection: noRequest,
			},
			models: { providers: () => [provider], modelType: () => 'text' },
			transport: { fetch: noRequest },
		} },
		saveSettings,
	} as unknown as ScribeAiPlugin;
	renderModelSettings(app, settingsPanel, plugin, text, undefined, lifetime.signal);
	const launch = () => within(settingsPanel).getByRole('button', { name: text.editCredential }).click();
	launch();
	const editor = modalHost.querySelector<HTMLElement>('.scribe-configure-modal');
	assert.ok(editor);
	const list = editor.querySelector<HTMLElement>('.scribe-model-added-list');
	assert.ok(list);
	const rows = () => within(list).queryAllByRole('listitem');
	const nameOf = (row: HTMLElement) => row.querySelector<HTMLElement>('.scribe-model-panel-name');
	const names = () => rows().map(row => nameOf(row)?.textContent);
	const rowFor = (model: string) => {
		const row = rows().find(item => nameOf(item)?.textContent === model);
		assert.ok(row, 'Expected the row for ' + model);
		return row;
	};
	const remove = (model: string) => {
		const button = within(rowFor(model)).queryByRole<HTMLButtonElement>('button', { name: text.removeModel });
		assert.ok(button && button.type === 'button' && button.classList.contains('scribe-ui-icon-button'),
			'Each model can be removed by a keyboard-operable button');
		return button;
	};
	const configure = (model: string) => within(rowFor(model)).getByRole<HTMLButtonElement>('button', { name: text.configureModel });
	const trigger = await waitFor(() => within(editor).getByRole<HTMLButtonElement>('button', { name: text.addModel }));
	assert.deepEqual(names(), original);
	const longRemove = remove(long);
	assert.ok(rows().every(item => item.classList.contains('scribe-ui-list-item')));
	assert.equal(list.querySelector('.scribe-model-added-title .scribe-ui-badge')?.textContent, '3');
	assert.equal(rowFor(long).querySelector('.scribe-ui-badge.scribe-model-context')?.textContent, '200K');
	assert.ok(within(rowFor(long)).getByRole('img', { name: text.modelCapabilityLabels.eye }));
	for (const action of [longRemove, configure(long)]) {
		const description = doc.getElementById(action.getAttribute('aria-describedby') ?? '');
		assert.ok(description === nameOf(rowFor(long)) && description?.textContent === long);
	}
	assert.ok(!configure(long).classList.contains('scribe-ui-button'));
	const longName = nameOf(rowFor(long));
	assert.ok(longName);
	Object.defineProperties(longName, { clientWidth: { value: 80 }, scrollWidth: { value: 160, configurable: true } });
	dispatchInDom(() => fireEvent.pointerEnter(longName));
	assert.equal(longName.dataset.testTooltip, long);
	assert.equal(longName.title, '');
	Object.defineProperty(longName, 'scrollWidth', { value: 80 });
	dispatchInDom(() => fireEvent.pointerEnter(longName));
	assert.equal(longName.dataset.testTooltip, undefined);

	const openModel = async (model: string) => {
		configure(model).click();
		return waitFor(() => {
			const child = modalHost.querySelector<HTMLElement>('.scribe-model-config-modal');
			assert.ok(child, 'The host opened the model configuration');
			return child;
		}, { onTimeout: error => error });
	};
	const child = await openModel(first);
	const field = within(child).getByRole<HTMLInputElement>('textbox', { name: text.modelId });
	assert.equal(field.value, first);
	dispatchInDom(() => fireEvent.input(field, { target: { value: renamed } }));
	within(child).getByRole('button', { name: text.save }).click();
	await waitFor(() => {
		assert.ok(!child.isConnected && nameOf(rows()[0]!)?.textContent === renamed,
			doc.querySelector('.notice')?.textContent ?? 'The child saved its draft and refreshed the first model');
	}, { onTimeout: error => error });
	assert.deepEqual(names(), [renamed, long, third]);
	assert.deepEqual(settings.providerModels[provider.id], original);
	const cancelled = await openModel(third);
	const cancelledId = within(cancelled).getByRole<HTMLInputElement>('textbox', { name: text.modelId });
	dispatchInDom(() => fireEvent.input(cancelledId, { target: { value: 'discarded-model-id' } }));
	within(cancelled).getByRole('button', { name: text.cancel }).click();
	assert.ok(!cancelled.isConnected);
	assert.deepEqual(names(), [renamed, long, third]);

	const old = remove(long);
	old.focus();
	old.click();
	assert.deepEqual(names(), [renamed, third]);
	assert.ok(doc.activeElement === remove(third), 'Removing the middle row focuses the next model');
	dispatchInDom(() => fireEvent.click(old));
	assert.deepEqual(names(), [renamed, third], 'A detached action cannot add its old model back');
	dispatchInDom(() => assert.equal(fireEvent.keyDown(remove(third), { key: 'Enter', repeat: true }), false));
	remove(third).click();
	assert.deepEqual(names(), [renamed]);
	assert.ok(doc.activeElement === remove(renamed), 'Removing the last of several rows focuses the previous model');
	remove(renamed).click();
	assert.deepEqual(names(), []);
	assert.ok(within(list).getByText(text.noModelsAdded).classList.contains('scribe-ui-empty-state'));
	assert.ok(doc.activeElement === trigger && trigger.isConnected);
	dispatchInDom(() => assert.equal(fireEvent.keyDown(trigger, { key: 'Enter', repeat: true }), false));
	assert.equal(trigger.getAttribute('aria-expanded'), 'false');

	within(editor).getByRole('button', { name: text.cancel }).click();
	assert.ok(!editor.isConnected);
	assert.deepEqual(settings.providerModels[provider.id], original);
	assert.equal(settings.modelOverrides[provider.id]?.[long]?.contextWindow, 200_000);

	launch();
	const reopened = modalHost.querySelector<HTMLElement>('.scribe-configure-modal');
	assert.ok(reopened);
	within(reopened).getAllByRole('button', { name: text.configureModel })[0]?.click();
	await waitFor(() => assert.ok(modalHost.querySelector('.scribe-model-config-modal')));
	lifetime.abort();
	assert.ok(!reopened.isConnected && !modalHost.querySelector('.scribe-model-config-modal'));
	assert.equal(saveSettings.mock.callCount(), 0);
	assert.equal(noRequest.mock.callCount(), 0);
});
