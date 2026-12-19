import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelCatalogDetails, ModelOverride, ProviderModelInfo } from '../../types';
import { prefillModelConfiguration } from '../modelDraft';

const bundled: ProviderModelInfo = {
	id: 'model', contextWindow: 128000, maxTokens: 32768, input: ['text', 'image'],
	reasoning: true, thinkingLevels: ['low', 'medium'], baseUrl: 'https://example.test', api: 'openai-completions',
};

const catalog: ModelCatalogDetails = {
	contextWindow: 1048576, inputModalities: ['text', 'audio', 'video'],
	reasoning: false, tools: false, reportedThinkingLevels: ['medium', 'deep'],
};

void test('model configuration prefills each field, including catalog values that are false', () => {
	const initial = prefillModelConfiguration(undefined, catalog, bundled);
	assert.equal(initial.contextWindow, 1048576);
	assert.equal(initial.maxTokens, 32768);
	assert.deepEqual(initial.input, ['text', 'audio', 'video']);
	assert.equal(initial.reasoning, false);
	assert.equal(initial.tools, false);
	// 内置目录没有把推理标成必开，所以「关」排在首位。
	assert.deepEqual(initial.thinkingLevels, ['off', 'medium', 'deep']);
});

void test('official support leads with off even over a bundled requirement, while saved lists keep their order', () => {
	// 内置记录标成必须推理，官方资料说能关闭：解锁，并确认这个型号支持推理。
	const unlocked = prefillModelConfiguration(undefined, { ...catalog, reasoning: false, thinkingOff: 'none' }, { ...bundled, requiresReasoning: true });
	assert.deepEqual(unlocked.thinkingLevels, ['off', 'medium', 'deep']);
	assert.equal(unlocked.requiresReasoning, false);
	assert.equal(unlocked.reasoning, true);
	assert.deepEqual(prefillModelConfiguration(undefined, { ...catalog, thinkingOff: true }, { ...bundled, requiresReasoning: true }).thinkingLevels,
		['off', 'medium', 'deep']);
	// 服务商官方目录明确说不能关闭：即使内置记录说能也锁定。
	const refused = prefillModelConfiguration(undefined, { ...catalog, thinkingOff: false }, bundled);
	assert.equal(refused.requiresReasoning, true);
	assert.deepEqual(refused.thinkingLevels, ['medium', 'deep']);
	// 没有在线说明时沿用内置记录：能关闭的把「关」排在首位，必须推理的不提供。
	assert.deepEqual(prefillModelConfiguration(undefined, catalog, bundled).thinkingLevels, ['off', 'medium', 'deep']);
	assert.deepEqual(prefillModelConfiguration(undefined, catalog, { ...bundled, requiresReasoning: true }).thinkingLevels, ['medium', 'deep']);
	assert.deepEqual(prefillModelConfiguration(undefined, catalog, undefined).thinkingLevels, ['medium', 'deep']);
	// 按型号查到的官方结论（自建、另填地址、手动添加）由调用方传入。
	assert.deepEqual(prefillModelConfiguration(undefined, catalog, undefined, 'none').thinkingLevels, ['off', 'medium', 'deep']);
	assert.equal(prefillModelConfiguration(undefined, catalog, undefined, 'none').reasoning, true);
	assert.deepEqual(prefillModelConfiguration(undefined, catalog, undefined, false).thinkingLevels, ['medium', 'deep']);
	assert.deepEqual(prefillModelConfiguration(undefined, { ...catalog, thinkingOff: 'none', reportedThinkingLevels: ['high'] }, undefined).thinkingLevels,
		['off', 'high']);
	// 用户保存过的列表是自己的排列；来源冲突的确认不算说明。
	assert.deepEqual(prefillModelConfiguration({ thinkingLevels: ['high'] }, { ...catalog, thinkingOff: 'none' }, bundled).thinkingLevels, ['high']);
	assert.deepEqual(prefillModelConfiguration({ thinkingLevels: ['off', 'low'] }, catalog, { ...bundled, requiresReasoning: true }).thinkingLevels, ['low']);
	assert.deepEqual(prefillModelConfiguration(undefined, { ...catalog, thinkingOff: 'none',
		evidence: { thinkingOff: { source: 'pi', conflict: true } } }, { ...bundled, reasoning: false }).thinkingLevels, ['medium', 'deep']);
});

void test('manual settings take precedence after reopening', () => {
	const saved: ModelOverride = {
		contextWindow: 64000, maxTokens: 8000, input: ['text'], output: ['text', 'image'],
		capabilities: { reasoning: true, tools: true, structuredOutput: true }, thinkingLevels: ['medium'],
	};
	const reopened = prefillModelConfiguration(saved, catalog, bundled);
	assert.equal(reopened.contextWindow, 64000);
	assert.equal(reopened.maxTokens, 8000);
	assert.deepEqual(reopened.input, ['text']);
	assert.deepEqual(reopened.thinkingLevels, ['medium']);
	assert.ok(reopened.reasoning && reopened.tools && reopened.structuredOutput);
});

void test('missing metadata stays unknown instead of inventing limits, and explicit empty lists are preserved', () => {
	const defaults = prefillModelConfiguration(undefined);
	assert.equal(defaults.contextWindow, undefined);
	assert.equal(defaults.maxTokens, undefined);
	assert.deepEqual(defaults.input, ['text']);
	assert.equal(defaults.reasoning, false);
	assert.equal(defaults.tools, true);
	const saved = { input: [], thinkingLevels: [] };
	const initial = prefillModelConfiguration(saved, catalog, bundled);
	assert.deepEqual(initial.input, []);
	assert.deepEqual(initial.thinkingLevels, []);
});

void test('a saved false for structured output takes precedence over catalog support', () => {
	const shared = { structuredOutput: true };
	const initial = prefillModelConfiguration(undefined, shared, bundled);
	assert.equal(initial.structuredOutput, true);
	const saved = { capabilities: { structuredOutput: false } };
	assert.equal(prefillModelConfiguration(saved, shared, bundled).structuredOutput, false);
});

void test('prefill uses explicit video evidence without replacing other inputs', () => {
	const shared = { inputModalities: ['text', 'image'] as ('text' | 'image')[], videoInput: true, structuredOutput: true };
	const saved = { capabilities: { structuredOutput: false } };
	const draft = prefillModelConfiguration(saved, shared, bundled);
	assert.deepEqual(draft.input, ['text', 'image', 'video']);
	assert.equal(draft.structuredOutput, false);
	assert.deepEqual(prefillModelConfiguration(undefined, { ...shared, videoInput: false }, bundled).input, ['text', 'image']);
});
