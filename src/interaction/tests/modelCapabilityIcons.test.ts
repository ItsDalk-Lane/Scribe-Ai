import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelCatalogResult, ModelProviderInfo, ProviderModelInfo } from '../../types';
import { modelCapabilityIcons, modelCatalogAddress, modelDetailsForConnection, renderModelCapabilityIcons } from '../modelCapabilityIcons';

void test('model picker exposes confirmed input formats and request capabilities', () => {
	assert.deepEqual(modelCapabilityIcons({
		inputModalities: ['text', 'image', 'audio', 'video', 'pdf'],
		reasoning: true, tools: true, structuredOutput: true,
		contextWindow: 128_000, maxTokens: 8_000, thinkingLevels: ['high'],
	}), ['eye', 'ear', 'video', 'file-text', 'lightbulb', 'wrench', 'braces']);
	assert.deepEqual(modelCapabilityIcons({
		outputModalities: ['image', 'audio', 'video'], tools: true,
		contextWindow: 128_000, maxTokens: 8_000, thinkingLevels: ['high'],
	}), ['wrench']);
	assert.deepEqual(modelCapabilityIcons({ tools: true }), ['wrench']);
});

void test('bundled vision and reasoning fill gaps but do not replace explicit catalog values', () => {
	const bundled: Pick<ProviderModelInfo, 'input' | 'reasoning'> = { input: ['text', 'image'], reasoning: true };
	assert.deepEqual(modelCapabilityIcons(undefined, bundled), ['eye', 'lightbulb']);
	assert.deepEqual(modelCapabilityIcons({ inputModalities: [], reasoning: false }, bundled), []);
	assert.deepEqual(modelCapabilityIcons(), []);
});

void test('configured rows render confirmed icons from the saved catalog for their own connection', () => {
	const provider: ModelProviderInfo = {
		id: 'fixture', label: 'Fixture', baseUrl: 'https://fixture.test/v1',
		protocol: 'openai-completions', models: [], protocols: [],
	};
	const connection = { baseUrl: 'https://FIXTURE.test/v1/', protocol: provider.protocol };
	const model = 'not-in-bundled-catalog';
	const catalog: ModelCatalogResult = {
		models: [model], source: 'provider',
		details: new Map([[model, { inputModalities: ['text', 'image'], reasoning: false, tools: true, structuredOutput: true }]]),
	};
	const catalogAddress = modelCatalogAddress(provider, connection.baseUrl, false);
	assert.equal(catalogAddress, undefined);
	assert.equal(modelCatalogAddress(provider, ' https://proxy.test/v1/ ', false), 'https://proxy.test/v1/');
	assert.equal(modelCatalogAddress(provider, connection.baseUrl, true), connection.baseUrl);

	const icons: string[] = [], tooltips: string[] = [];
	const badges: Record<string, string>[] = [];
	const row = {
		createDiv({ cls }: { cls: string }) {
			assert.equal(cls, 'scribe-model-panel-capabilities scribe-ui');
			return {
				createSpan({ cls, attr }: { cls: string; attr: Record<string, string> }) {
					assert.equal(cls, 'scribe-ui-badge');
					badges.push(attr);
					return {
						setAttribute(name: string, value: string) { attr[name] = value; },
						createSpan({ cls, attr }: { cls: string; attr: Record<string, string> }) {
							assert.equal(cls, 'scribe-ui-icon');
							assert.equal(attr['aria-hidden'], 'true');
							return {};
						},
					};
				},
			};
		},
	} as unknown as HTMLElement;
	const labels = { eye: '视觉', ear: '音频', video: '视频', 'file-text': 'PDF', lightbulb: '推理', wrench: '工具', braces: '结构化' };
	renderModelCapabilityIcons(row, modelDetailsForConnection(provider, model, {
		...connection, catalogAddress, catalog,
	}), labels, (_, icon) => icons.push(icon), (_, label) => tooltips.push(label));
	assert.deepEqual(tooltips, ['视觉', '工具', '结构化']);
	assert.deepEqual(icons, ['eye', 'wrench', 'braces']);
	assert.deepEqual(badges, [
		{ 'data-capability': 'eye', role: 'img', 'aria-label': '视觉', 'aria-description': '视觉', 'data-tone': 'neutral' },
		{ 'data-capability': 'wrench', role: 'img', 'aria-label': '工具', 'aria-description': '工具', 'data-tone': 'neutral' },
		{ 'data-capability': 'braces', role: 'img', 'aria-label': '结构化', 'aria-description': '结构化', 'data-tone': 'neutral' },
	]);

	// 更换不同地址时无法确认该连接能力；仅切换协议时剥离协议契约（structuredOutput），保留固有规格（image/tools）。
	const differentHost = modelDetailsForConnection(provider, model, {
		...connection, catalogAddress, catalog, overrides: { [model]: { baseUrl: 'https://different.test/v1' } },
	});
	assert.deepEqual(modelCapabilityIcons(differentHost.details, differentHost.bundled), []);
	const switchedProtocol = modelDetailsForConnection(provider, model, {
		...connection, catalogAddress, catalog, overrides: { [model]: { protocol: 'anthropic-messages' } },
	});
	assert.deepEqual(modelCapabilityIcons(switchedProtocol.details, switchedProtocol.bundled), ['eye', 'wrench']);
});
