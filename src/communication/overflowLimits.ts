import type { ContextOverflowLimits } from '../types';

function parsePositiveInt(raw?: string, min = 1): number | undefined {
	if (!raw) return undefined;
	const value = Number.parseInt(raw.replaceAll(',', ''), 10);
	return Number.isSafeInteger(value) && value >= min ? value : undefined;
}

const MIN_CONTEXT_TOKENS = 128;
const MIN_BODY_BYTES = 1_024;

type PairRule = { pattern: RegExp; actualGroup?: number; maxGroup?: number; bytesGroup?: number };

const OVERFLOW_LIMIT_RULES: readonly PairRule[] = [
	// Anthropic: "prompt is too long: 213462 tokens > 200000 maximum"
	{ pattern: /prompt (?:is )?too long:\s*([\d,]+)\s*tokens?\s*>\s*([\d,]+)\s*(?:maximum|max)/iu, actualGroup: 1, maxGroup: 2 },
	// OpenAI / OpenRouter / vLLM / LiteLLM: "maximum context length is 32768 tokens. However, your messages resulted in 35120 tokens"
	{ pattern: /maximum context length (?:is|of)\s*([\d,]+)\s*tokens?[\s\S]{0,120}?(?:resulted in|requested(?: about)?|contains?|received|got)\s*([\d,]+)\s*tokens?/iu, maxGroup: 1, actualGroup: 2 },
	// OpenAI-compatible / Poolside: "Input length (265330) exceeds model's maximum context length (262144)"
	{ pattern: /input length\s*(?:of\s*)?\(?([\d,]+)\)?\s*(?:tokens?\s*)?exceeds (?:the )?(?:model'?s )?(?:maximum context length|maximum allowed input length(?:\s*of)?)\s*\(?([\d,]+)\)?/iu, actualGroup: 1, maxGroup: 2 },
	// Google Gemini: "input token count (1196265) exceeds the maximum number of tokens allowed (1048575)"
	{ pattern: /input token count\s*\(?([\d,]+)\)?\s*exceeds (?:the )?maximum(?: number of tokens allowed)?\s*\(?([\d,]+)\)?/iu, actualGroup: 1, maxGroup: 2 },
	// xAI (Grok): "maximum prompt length is 131072 but the request contains 537812 tokens"
	{ pattern: /maximum prompt length is\s*([\d,]+)(?:\s*tokens?)?[\s\S]{0,80}?contains\s*([\d,]+)\s*tokens?/iu, maxGroup: 1, actualGroup: 2 },
	// Together AI: "The input (X tokens) is longer than the model's context length (Y tokens)"
	{ pattern: /input\s*\(([\d,]+)\s*tokens?\)\s*is longer than (?:the )?model'?s context length\s*\(([\d,]+)\s*tokens?\)/iu, actualGroup: 1, maxGroup: 2 },
	// GitHub Copilot: "prompt token count of X exceeds the limit of Y"
	{ pattern: /prompt token count of\s*([\d,]+)\s*exceeds (?:the )?limit of\s*([\d,]+)/iu, actualGroup: 1, maxGroup: 2 },
	// Mistral: "Prompt contains X tokens ... too large for model with Y maximum context length"
	{ pattern: /prompt contains\s*([\d,]+)\s*tokens?[\s\S]{0,80}?model with\s*([\d,]+)\s*maximum context length/iu, actualGroup: 1, maxGroup: 2 },
	// Kimi For Coding: "exceeded model token limit: X (requested: Y)"
	{ pattern: /exceeded model token limit:\s*([\d,]+)\s*\(requested:\s*([\d,]+)\)/iu, maxGroup: 1, actualGroup: 2 },
	// DS4: "Prompt has X tokens, but the configured context size is Y tokens"
	{ pattern: /prompt has\s*([\d,]+)\s*tokens?,?\s*but (?:the )?configured context size is\s*([\d,]+)\s*tokens?/iu, actualGroup: 1, maxGroup: 2 },
	// llama.cpp: "the request (X tokens) exceeds the available context size (Y tokens)"
	{ pattern: /request\s*\(([\d,]+)\s*tokens?\)\s*exceeds (?:the )?available context size\s*\(([\d,]+)\s*tokens?\)/iu, actualGroup: 1, maxGroup: 2 },
	// LM Studio: "Trying to keep the first X tokens ... loaded with context length of only Y tokens"
	{ pattern: /keep(?:ing)? (?:the )?(?:first|initial)\s*([\d,]+)\s*tokens?[\s\S]{0,120}?context length (?:of )?(?:only )?([\d,]+)/iu, actualGroup: 1, maxGroup: 2 },
	// LM Studio / generic single-limit variants
	{ pattern: /loaded with context length (?:of )?(?:only )?([\d,]+)/iu, maxGroup: 1 },
	{ pattern: /greater than (?:the )?context length\s*(?:of\s*)?\(?([\d,]+)\)?/iu, maxGroup: 1 },
	{ pattern: /exceeds (?:the )?available context size\s*(?:of\s*)?\(?([\d,]+)\)?/iu, maxGroup: 1 },
	{ pattern: /exceeds (?:the )?(?:model'?s )?maximum context length(?:\s*(?:of|is)\s*|\s*\()([\d,]+)/iu, maxGroup: 1 },
	{ pattern: /maximum context length (?:is|of)\s*([\d,]+)\s*tokens?/iu, maxGroup: 1 },
	{ pattern: /maximum prompt length is\s*([\d,]+)/iu, maxGroup: 1 },
	{ pattern: /exceeds (?:the )?limit of\s*([\d,]+)/iu, maxGroup: 1 },
	// DashScope / Qwen: "Range of input length should be [1, X]"
	{ pattern: /range of input length should be\s*\[\s*1\s*,\s*([\d,]+)\s*\]/iu, maxGroup: 1 },
	// Byte-size body limits (e.g. OpenCode Go: "decoded body exceeds 50331648 bytes")
	{ pattern: /decoded body exceeds\s*([\d,]+)\s*bytes/iu, bytesGroup: 1 },
];

/** 从服务端上下文超长报错中提取真实窗口上限、实发 token 数或请求体字节上限。 */
export function parseContextOverflowLimits(errorMessage?: string): ContextOverflowLimits | undefined {
	if (!errorMessage) return undefined;
	for (const rule of OVERFLOW_LIMIT_RULES) {
		const match = rule.pattern.exec(errorMessage);
		if (!match) continue;
		const maxContextTokens = rule.maxGroup ? parsePositiveInt(match[rule.maxGroup], MIN_CONTEXT_TOKENS) : undefined;
		const actualInputTokens = rule.actualGroup ? parsePositiveInt(match[rule.actualGroup], 1) : undefined;
		const maxBodyBytes = rule.bytesGroup ? parsePositiveInt(match[rule.bytesGroup], MIN_BODY_BYTES) : undefined;
		if (maxContextTokens !== undefined || actualInputTokens !== undefined || maxBodyBytes !== undefined) {
			return {
				...(maxContextTokens !== undefined && { maxContextTokens }),
				...(actualInputTokens !== undefined && { actualInputTokens }),
				...(maxBodyBytes !== undefined && { maxBodyBytes }),
			};
		}
	}
	return undefined;
}
