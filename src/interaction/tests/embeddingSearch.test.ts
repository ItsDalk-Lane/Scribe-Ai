import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createModelCatalogStore } from '../../orchestration/storage/modelCatalogStore';
import { createModelService } from '../../communication/providers';
import type { CredentialStore, Transport } from '../../types';
import { groupProviders } from '../providerGroups';
import { mockModalHost } from './modalHost';

function fixture() {
	const settings = normalizeSettings(null);
	const credentials: CredentialStore = {
		read: async () => assert.fail('Search must not access credentials'), readSecret: async () => undefined,
		list: async () => [], modify: async (_id, change) => change(undefined), delete: async () => {},
	};
	const transport: Transport = { fetch: async () => assert.fail('Search must not send a request'), configure() {}, logs: () => [] };
	const models = createModelService(credentials, transport);
	const modelCatalog = createModelCatalogStore(settings, models);
	return { settings, communication: { models, modelCatalog, transport } };
}

void test('所有预置服务商的本地目录和选择面板按同一套嵌入能力、型号及可用性搜索', async t => {
	mockModalHost(t);
	const { providerSearch, searchModelChoices, modelChoices } = await import('../modelSearch');
	const { settings, communication: { models, modelCatalog } } = fixture();
	t.after(() => modelCatalog.dispose());
	const lookup = providerSearch(settings, modelCatalog);
	const groups = groupProviders(models.providers());
	const tested = new Set<string>();
	for (const group of groups) {
		for (const provider of group.providers) {
			const catalog = await modelCatalog.read(provider.id);
			const ids = catalog?.specializedModels?.filter(id => catalog.details?.get(id)?.type === 'embedding') ?? [];
			if (!ids.length) continue;
			tested.add(provider.id);
			const items = modelChoices(provider, { catalog, baseUrl: provider.baseUrl, protocol: provider.protocol }, []);
			for (const term of ['向量', '嵌入模型', 'Embedding', '向量化模型']) {
				const result = searchModelChoices(items, term, 'text');
				assert.equal(result.activeType, 'embedding', provider.id);
				assert.deepEqual(result.visible.map(item => item.model), ids, provider.id);
			}
			for (const id of ids) {
				const result = searchModelChoices(items, id, 'text');
				assert.ok(result.visible.some(item => item.model === id && item.type === 'embedding'), id);
				const picked = lookup.find(group, id.toLowerCase());
				assert.ok(picked?.initialModelQuery, id);
				assert.equal(modelCatalog.snapshot(picked.provider)?.details?.get(id)?.type, 'embedding', id);
			}
		}
	}
	assert.ok(tested.size >= 18);
	for (const [label, term, endpoint] of [
		['千问', '千问 嵌入', 'qwen-payg-cn'], ['千问', 'qwencloud 嵌入', 'qwen-payg'], ['千问', 'qwencloud', 'qwen-payg'],
		['阿里云百炼', '百炼 向量', 'bailian-payg'], ['阿里云百炼', 'text-embedding-v4', 'bailian-payg'],
		['Z.AI', '向量', 'zai-payg-cn'], ['Google', 'text-embedding-005', 'google-vertex'],
	] as const) assert.equal(lookup.find(groups.find(group => group.label === label)!, term)?.provider.id, endpoint);
	const openrouter = groups.find(group => group.id === 'openrouter')!;
	assert.equal(lookup.find(openrouter, 'embedding')?.provider.id, 'openrouter');
	assert.equal(lookup.find(openrouter, 'private-bge'), undefined);
	const provider = openrouter.providers[0]!;
	await modelCatalog.fetchConnection(provider, {}, {
		listCustomModels: async () => assert.fail(),
		listProviderModels: async () => ({
			source: 'provider', models: ['chat'], specializedModels: ['private-bge', 'withdrawn'],
			details: new Map([['private-bge', { type: 'embedding' }], ['withdrawn', { type: 'embedding' }]]),
			unavailable: ['withdrawn'],
		}),
	}, new AbortController().signal);
	lookup.clear();
	assert.equal(lookup.find(openrouter, 'private-bge')?.initialModelQuery, 'private-bge');
	assert.equal(lookup.find(openrouter, 'withdrawn'), undefined);
	settings.communication.credentialIds['openrouter'] = 'other-account';
	lookup.clear();
	assert.equal(lookup.find(openrouter, 'private-bge'), undefined);
	const qwen = groups.find(group => group.label === '千问')!.providers[0]!;
	const hk = 'https://dashscope.cn-hongkong.aliyuncs.com/compatible-mode/v1';
	settings.communication.baseUrls[qwen.id] = hk;
	assert.deepEqual(modelCatalog.snapshot(qwen)?.specializedModels, ['text-embedding-v4']);
	assert.equal((await modelCatalog.read(qwen.id, hk))?.details?.get('text-embedding-v4')?.type, 'embedding');
	assert.equal(await modelCatalog.read(qwen.id, 'https://unrelated.example/v1'), undefined);
});

void test('从服务商搜索千问、百炼的嵌入型号，进入对应按量连接并保存，无需联网或预选聊天模型', async t => {
	mockModalHost(t);
	const { renderModelSettings } = await import('../ModelSettings');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const doc = testWindow.document as unknown as Document;
	const host = doc.body.createDiv();
	const modalHost = host.createDiv();
	const panel = host.createDiv();
	const services = fixture();
	const controller = new AbortController();
	t.after(() => { controller.abort(); services.communication.modelCatalog.dispose(); host.remove(); });
	const app = { modalHost, keymap: { pushScope() {}, popScope() {} }, secretStorage: { getSecret: () => '' } } as unknown as App;
	const plugin = { services, saveSettings: async () => {} } as unknown as ScribeAiPlugin;
	renderModelSettings(app, panel, plugin, text, undefined, controller.signal);
	const click = (el: HTMLElement) => dispatchInDom(() => fireEvent.click(el));
	click(within(panel).getByRole('button', { name: text.addProvider }));
	const search = within(modalHost).getByRole('searchbox', { name: text.searchProviders });
	for (const [label, endpoint] of [['千问', 'qwen-payg-cn'], ['阿里云百炼', 'bailian-payg']] as const) {
		const id = 'text-embedding-v4';
		dispatchInDom(() => fireEvent.input(search, { target: { value: id } }));
		const card = Array.from(modalHost.querySelectorAll<HTMLElement>('.scribe-add-provider-grid button'))
			.find(button => button.getAttribute('aria-label') === text.addProvider + ': ' + label);
		assert.ok(card, label);
		click(card);
		const editor = modalHost.querySelector<HTMLElement>('.scribe-configure-modal')!;
		assert.equal(editor.querySelector('select')?.value, endpoint);
		const trigger = await waitFor(() => within(editor).getByRole('button', { name: text.addModel }));
		click(trigger);
		const option = await waitFor(() => within(doc.body).getByRole('checkbox', { name: id }));
		click(option);
		const save = Array.from(editor.querySelectorAll('button')).find(button => button.textContent === text.save);
		assert.ok(save);
		click(save);
		await waitFor(() => assert.equal(editor.isConnected, false));
		assert.deepEqual(services.settings.providerModels[endpoint], [id]);
		assert.equal(services.settings.modelOverrides[endpoint]?.[id]?.type, 'embedding');
		assert.notEqual(services.settings.model, id);
	}
});
