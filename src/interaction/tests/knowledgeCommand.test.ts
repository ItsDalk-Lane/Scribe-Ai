import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import {
	getSlashCommand, parseSlashCommand, slashCommandAcceptsArgs, slashCommandAllowed, slashCommandMatches,
} from '../slashCommands';
import { parseKnowledgeQuery } from '../knowledgeCommand';

void test('/knowledge 解析别名、参数与模式；菜单与双模式可用', async (t) => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:knowledge-command-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:knowledge-command-host'
			? { source: "exports.getLanguage = () => process.env.SCRIBE_TEST_UI_LANGUAGE;", format: 'commonjs', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => { mock.deregister(); delete process.env.SCRIBE_TEST_UI_LANGUAGE; });
	const { slashCommandText } = await import('../slashCommandText');

	for (const token of ['knowledge', 'kb', '知识库', '知識庫']) {
		assert.equal(getSlashCommand(token), 'knowledge', token);
		assert.equal(parseSlashCommand(`/${token} 紫杉知识是什么`)?.name, 'knowledge', token);
		assert.deepEqual(parseSlashCommand(`/${token} deep 紫杉知识是什么`), { name: 'knowledge', args: 'deep 紫杉知识是什么', argsStart: token.length + 2 }, token);
	}
	assert.equal(slashCommandAcceptsArgs('knowledge'), true);
	assert.equal(slashCommandAllowed('knowledge', 'main'), true);
	assert.equal(slashCommandAllowed('knowledge', 'dialog'), true, '普通对话模式也支持');
	assert.equal(slashCommandAllowed('knowledge', 'side'), false);
	assert.equal(slashCommandAllowed('knowledge', 'dialog-side'), false);
	assert.ok(slashCommandMatches('kb', 'main').some((choice) => choice.name === 'knowledge' && choice.token === 'kb'));
	assert.ok(slashCommandMatches('知识', 'dialog').some((choice) => choice.name === 'knowledge'));

	assert.deepEqual(parseKnowledgeQuery('  紫杉知识是什么 '), { query: '紫杉知识是什么', start: 2 });
	assert.deepEqual(parseKnowledgeQuery('deep 紫杉知识是什么'), { query: '紫杉知识是什么', mode: 'deep', start: 5 });
	assert.deepEqual(parseKnowledgeQuery('fast  紫杉知识是什么'), { query: '紫杉知识是什么', mode: 'fast', start: 6 });
	assert.equal(parseKnowledgeQuery('   '), undefined);
	assert.equal(parseKnowledgeQuery('deep'), undefined);
	assert.deepEqual(parseKnowledgeQuery('deep learning 是什么'), { query: 'learning 是什么', mode: 'deep', start: 5 });

	// 英/简/繁菜单标签与说明都存在且互不相同。
	const labels: Record<'en' | 'zh' | 'zh-TW', [string, string]> = { en: ['', ''], zh: ['', ''], 'zh-TW': ['', ''] };
	for (const language of ['en', 'zh', 'zh-TW'] as const) {
		process.env.SCRIBE_TEST_UI_LANGUAGE = language;
		const text = slashCommandText();
		labels[language] = [text.commandLabel('knowledge'), text.describe('knowledge')];
		const [label, description] = labels[language];
		assert.ok(label.trim());
		assert.ok(description.trim());
	}
	assert.equal(labels.en[0], 'Knowledge');
	assert.equal(labels.zh[0], '知识库');
	assert.equal(labels['zh-TW'][0], '知識庫');
	assert.equal(new Set(Object.values(labels).map(([label]) => label)).size, 3);
});