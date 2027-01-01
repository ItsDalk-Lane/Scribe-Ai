import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

void test('Obsidian language selects command titles, skill UI, goals and named parameters', async t => {
	const hooks = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:ui-localization-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:ui-localization-host'
			? { source: 'exports.getLanguage = () => process.env.SCRIBE_TEST_UI_LANGUAGE;', format: 'commonjs', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => { hooks.deregister(); delete process.env.SCRIBE_TEST_UI_LANGUAGE; });
	const { uiLanguage, existingContentText, selectUiText } = await import('../uiLanguage');
	const { tr } = await import('../locales/translate');
	const { uiText } = await import('../uiText');
	const { slashCommandText } = await import('../slashCommandText');
	const { slashCommandLabels } = await import('../slashCommandMeta');
	const { goalText } = await import('../useChatGoal');
	const { previewMcpImport } = await import('../../tools/external/mcpConfig');
	const { skillDiagnostic } = await import('../skills/skillDiagnostics');
	const { MAX_GOAL_LENGTH } = await import('../../orchestration/chatGoal');

	const seen = new Map<string, ReturnType<typeof uiText>>();
	for (const example of [
		{ obsidian: 'en', locale: 'en', command: 'Open agent chat', menu: 'Goal', status: 'Paused', skill: 'Review skill draft',
			goalLimit: `Enter an objective of up to ${MAX_GOAL_LENGTH} characters.`, import: '2 servers ready to import: {raw} $&', mcpError: 'Could not read the JSON configuration.', skillIssue: 'Could not read the skill.' },
		{ obsidian: 'zh', locale: 'zh-CN', command: '打开 Agent 对话', menu: '目标', status: '已暂停', skill: '确认技能草稿',
			goalLimit: `请输入不超过 ${MAX_GOAL_LENGTH} 个字符的目标。`, import: '可导入 2 个服务器：{raw} $&', mcpError: '无法读取 JSON 配置。', skillIssue: '无法读取技能。' },
		{ obsidian: 'zh-TW', locale: 'zh-TW', command: '開啟 Agent 對話', menu: '目標', status: '已暫停', skill: '確認技能草稿',
			goalLimit: `請輸入不超過 ${MAX_GOAL_LENGTH} 個字元的目標。`, import: '可匯入 2 台伺服器：{raw} $&', mcpError: '無法讀取 JSON 設定。', skillIssue: '無法讀取技能。' },
	]) {
		process.env.SCRIBE_TEST_UI_LANGUAGE = example.obsidian;
		assert.equal(uiLanguage(), example.locale);
		assert.equal(uiText().openChatCommand, example.command);
		const labels = uiText();
		assert.equal(labels.chatMcpWaiting, { en: 'Waiting for external tool services to reconnect', 'zh-CN': '正在等待外部工具服务重新连接', 'zh-TW': '正在等待外部工具服務重新連線' }[example.locale]);
		assert.equal(labels.chatMcpRecovered, { en: 'External tool services reconnected', 'zh-CN': '外部工具服务已恢复连接', 'zh-TW': '外部工具服務已恢復連線' }[example.locale]);
		assert.ok(labels.chatMcpTimedOut && labels.chatMcpUnavailable);
		const reasons = [labels.chatMcpReasonDisabled, labels.chatMcpReasonRevoked, labels.chatMcpReasonAuth,
			labels.chatMcpReasonFailed, labels.chatMcpReasonChanged, labels.chatMcpReasonTimedOut, labels.chatMcpReasonRecovered];
		assert.ok(reasons.every(Boolean));
		assert.equal(new Set(reasons).size, 7, '七种 MCP 恢复原因在三语下都有不同文案');
		assert.ok(labels.chatMcpReasonSeparator.trim());
		assert.equal(uiText(), labels);
		if (seen.has(example.locale)) assert.equal(labels, seen.get(example.locale));
		seen.set(example.locale, labels);
		const menu = slashCommandText();
		assert.equal(menu.commandLabel('goal'), example.menu);
		for (const name of Object.keys(slashCommandLabels) as (keyof typeof slashCommandLabels)[]) {
			assert.ok(menu.commandLabel(name).trim());
			assert.notEqual(menu.commandLabel(name), name);
			assert.ok(menu.describe(name).trim());
		}
		assert.deepEqual(previewMcpImport('{ invalid', [], selectUiText).issues, [example.mcpError]);
		assert.equal(skillDiagnostic('无法读取技能。'), example.skillIssue);
		assert.equal(goalText().paused, example.status);
		assert.equal(goalText().invalidObjective, example.goalLimit);
		assert.equal(tr('review-skill-draft'), example.skill);
		assert.equal(tr('mcp-servers-ready-to-import', { count: 2, names: '{raw} $&' }), example.import);
	}
	for (const obsidian of ['zh-Hant-HK', 'zh-HK', 'zh_MO']) {
		process.env.SCRIBE_TEST_UI_LANGUAGE = obsidian;
		assert.equal(uiLanguage(), 'zh-TW');
		assert.equal(existingContentText('你', 'You'), '你');
	}
	process.env.SCRIBE_TEST_UI_LANGUAGE = 'fr';
	assert.equal(uiLanguage(), 'en');
	assert.equal(new Set(seen.values()).size, 3);
	for (const [language, labels] of seen) {
		process.env.SCRIBE_TEST_UI_LANGUAGE = language;
		assert.equal(uiText(), labels);
	}
});
