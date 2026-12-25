import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaVideoJobs } from '../../orchestration/mediaVideoJobs';
import { DEFAULT_SETTINGS } from '../../orchestration/settings/defaults';
import { AGENT_PLAN_PROVIDER_ID } from '../../orchestration/settings/mediaSettings';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { fixture } from '../../runtime/tests/agentFixture';
import { createToolLayer } from '../../tools';
import { automationDraftTool } from '../../tools/automationDraftTool';
import { createMediaTools } from '../../tools/external/mediaTools';
import { normalizeWebSearchSettings } from '../../tools/external/webSearchSettings';
import { createWebSearchService } from '../../tools/external/webTools';
import { dominantSegmentIcon, summarizeProcessSegment } from '../processSegments';
import { categoryPhrase, toolPresentation } from '../toolPresentation';

void test('历史名称、外部服务和未知工具各自使用对应的展示分类', () => {
	assert.deepEqual(toolPresentation('HistorySearch'), ['search', 'search']);
	assert.deepEqual(toolPresentation('mcp__example__lookup'), ['plug', 'mcp']);
	assert.deepEqual(toolPresentation('UnlistedTool'), ['wrench', 'other']);
});

void test('生产注册的每种内置工具都必须有专用图标和带计数的展示分类，包括按需工具', async t => {
	const { app, cwd } = await fixture(t);
	Object.assign(app, {
		internalPlugins: { getEnabledPluginById: () => true },
		cli: { handlers: new Map([['search', { handler: async () => '' }]]) },
	});
	// 只装配工具定义，不发送请求。覆盖依赖浏览器、媒体模型、网络搜索和自动化的可选模块。
	const settings = structuredClone(DEFAULT_SETTINGS);
	app.secretStorage.setSecret('fixture', 'test-only');
	settings.webSearch = normalizeWebSearchSettings({ enabled: true, provider: 'deepseek', credentialIds: { deepseek: 'fixture' } });
	settings.communication.credentialIds[AGENT_PLAN_PROVIDER_ID] = 'fixture';
	settings.providerModels[AGENT_PLAN_PROVIDER_ID] = ['doubao-seedream-5.0-flash', 'doubao-seedance-2.5-flash',
		'doubao-seed-tts-2.0', 'doubao-seed-asr-2.0'];
	const conversations = createConversationStore(cwd);
	const fetcher = () => assert.fail('不应发送请求');
	const videos = createMediaVideoJobs({ history: conversations.mediaVideoHistory!, cwd, configDir: app.vault.configDir,
		connection: () => undefined, fetcher });
	const media = createMediaTools({ settings, secrets: app.secretStorage, conversations, videos, fetcher });
	const web = createWebSearchService(settings, app.secretStorage, cwd, { name: 'fixture', version: '1' }, fetcher);
	const layer = createToolLayer(undefined, undefined, undefined, web.tools, app, media, undefined,
		automationDraftTool(async () => {}, async () => []));
	t.after(() => { videos.dispose(); layer.disposeBrowser?.(); });
	const names = new Set(layer.registry.all().map(tool => tool.name));
	for (const required of ['Read', 'run_code', 'search_tools', 'call_tool', 'BrowserRead', 'BrowserAct', 'BrowserExtract',
		'BrowserMerge', 'ObsidianSearch', 'DraftAutomation', 'GenerateImage', 'GenerateVideo', 'SynthesizeSpeech',
		'TranscribeSpeech', 'web_search', 'web_fetch']) assert.ok(names.has(required), '缺少测试工具 ' + required);
	// 平台只会注册一种可执行终端，另一种仍可出现在历史记录中。
	for (const name of [...names, 'Bash', 'PowerShell']) {
		const [icon, category] = toolPresentation(name);
		assert.notEqual(category, 'other', name + ' 缺少工具分类，请补充工具展示表');
		assert.ok(icon && icon !== 'wrench', name + ' 缺少专用图标');
		const rows = [1, 2].map(i => ({ kind: 'tool' as const, id: String(i), call: { id: String(i), name, input: {} } }));
		assert.equal(dominantSegmentIcon(rows), icon, name);
		for (const language of ['zh-CN', 'zh-TW', 'en'] as const) {
			const title = summarizeProcessSegment(rows, language);
			assert.ok(title.includes('2') && Array.from(title).length <= 20, name + ' ' + title);
			assert.equal(title, categoryPhrase(category, 2, language), name);
		}
	}
});
