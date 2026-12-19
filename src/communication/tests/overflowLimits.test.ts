import assert from 'node:assert/strict';
import test from 'node:test';
import { parseContextOverflowLimits } from '../overflowLimits';

void test('parseContextOverflowLimits extracts exact token and byte limits across provider error formats', () => {
	assert.deepEqual(
		parseContextOverflowLimits('prompt is too long: 213462 tokens > 200000 maximum'),
		{ actualInputTokens: 213_462, maxContextTokens: 200_000 },
	);
	assert.deepEqual(
		parseContextOverflowLimits('This model\'s maximum context length is 32768 tokens. However, your messages resulted in 35120 tokens.'),
		{ maxContextTokens: 32_768, actualInputTokens: 35_120 },
	);
	assert.deepEqual(
		parseContextOverflowLimits('Input length (265330) exceeds model\'s maximum context length (262144).'),
		{ actualInputTokens: 265_330, maxContextTokens: 262_144 },
	);
	assert.deepEqual(
		parseContextOverflowLimits('The input token count (1,196,265) exceeds the maximum number of tokens allowed (1,048,575)'),
		{ actualInputTokens: 1_196_265, maxContextTokens: 1_048_575 },
	);
	assert.deepEqual(
		parseContextOverflowLimits('Trying to keep the first 9000 tokens when context overflows. However, the model is loaded with context length of only 8192 tokens'),
		{ actualInputTokens: 9_000, maxContextTokens: 8_192 },
	);
	assert.deepEqual(
		parseContextOverflowLimits('the request (10240 tokens) exceeds the available context size (8192 tokens)'),
		{ actualInputTokens: 10_240, maxContextTokens: 8_192 },
	);
	assert.deepEqual(
		parseContextOverflowLimits('Prompt has 18,000 tokens, but the configured context size is 16,384 tokens'),
		{ actualInputTokens: 18_000, maxContextTokens: 16_384 },
	);
	assert.deepEqual(
		parseContextOverflowLimits('Range of input length should be [1, 32768]'),
		{ maxContextTokens: 32_768 },
	);
	assert.deepEqual(
		parseContextOverflowLimits('decoded body exceeds 50331648 bytes'),
		{ maxBodyBytes: 50_331_648 },
	);
	assert.equal(parseContextOverflowLimits('Your input exceeds the context window of this model'), undefined);
	assert.equal(parseContextOverflowLimits('HTTP 400 Bad Request'), undefined);
	assert.equal(parseContextOverflowLimits(undefined), undefined);
});
