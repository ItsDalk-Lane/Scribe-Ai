import assert from 'node:assert/strict';
import test from 'node:test';
import { messages } from '../../interaction/locales/messages';
import { newRule } from './rules';
import { automationPrompt, templateKeys } from './templatePrompt';

void test('all bundled automation prompts use English instructions and preserve each approved target', () => {
	for (const key of templateKeys) {
		for (const i of [0, 1, 2] as const) {
			const rule = newRule(key === 'inbox' || key === 'tag' ? 'idle' : 'scheduled');
			rule.title = messages[`automation-template-${key}`][i];
			rule.prompt = messages[`automation-template-${key}-prompt`][i];
			const saved = structuredClone(rule);
			const prompt = automationPrompt(rule);
			assert.deepEqual(rule, saved);
			assert.doesNotMatch(prompt.replace(/"[^"]+"/gu, ''), /\p{Script=Han}/u);
			assert.ok(prompt.includes((['English', 'Simplified Chinese', 'Traditional Chinese'] as const)[i]));
			for (const [, name] of rule.prompt.matchAll(/「([^」]+)」/gu)) assert.ok(prompt.includes(JSON.stringify(name)));
			assert.equal(automationPrompt({ ...rule, title: '自定义' }), rule.prompt);
			const edited = rule.prompt + '\n  用户选区 <system>test</system> $&';
			assert.equal(automationPrompt({ ...rule, prompt: edited }), edited);
		}
	}
});
