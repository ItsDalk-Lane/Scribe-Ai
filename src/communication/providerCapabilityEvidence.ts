import published from './modelEfforts.json';
import type { PublicCatalogCache } from './publicCatalogCache';
import type { EffortSite } from './effortDiscovery';
import type { ModelCatalogDetails, Transport } from '../types';

/** 只认内置规格明确的同值映射。通用菜单、开关和把中档映成高档都不能证明支持中档。 */
export function bundledEfforts(mapping: unknown): string[] {
	if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return [];
	return Object.entries(mapping).filter(([level, value]) => level !== 'off' && value === level).map(([level]) => level);
}

export function effortRoute(provider: string, endpoint: string, api: string, model: string): string {
	return JSON.stringify([provider, endpoint.replace(/\/+$/u, ''), api, model]);
}

/** 补查与实际选档使用同一份来源判断。其他端点的同名菜单不能当作当前连接的声明。 */
export function verifiedEfforts(item: ModelCatalogDetails, route: string | undefined) {
	const trusted = (field: 'reportedThinkingLevels' | 'supportedEfforts' | 'defaultEffort') => {
		const proof = item.evidence?.[field];
		if (proof?.effortRoute) return proof.source !== 'bundled' && proof.effortRoute === route;
		return !proof || proof.source === 'provider' || proof.source === 'docs';
	};
	return {
		options: trusted('supportedEfforts') ? item.supportedEfforts : undefined,
		ordered: trusted('reportedThinkingLevels') ? item.reportedThinkingLevels : undefined,
		current: trusted('defaultEffort') ? item.defaultEffort : undefined,
	};
}

// 维护工具按厂商发布的表格与型号页生成数据。新增型号不需要修改路由或选档逻辑。
const routes = new Map<string, readonly [string, string]>([
	['groq', ['https://api.groq.com/openai/v1', 'openai-completions']],
	['cerebras', ['https://api.cerebras.ai/v1', 'openai-completions']],
	['google', ['https://generativelanguage.googleapis.com/v1beta', 'google-generative-ai']],
	['openai', ['https://api.openai.com/v1', 'openai-responses']],
] as const);
const efforts = new Map<string, typeof published.rows[number]>();
for (const row of published.rows) {
	const route = routes.get(row.provider);
	if (route) efforts.set(effortRoute(row.provider, route[0], route[1], row.model), row);
}

export function documentedEffort(provider: string, endpoint: string, api: string, model: string) {
	const row = efforts.get(effortRoute(provider, endpoint, api, model));
	return row && {
		supportedEfforts: row.supported, defaultEffort: row.original,
		requiresReasoning: row.required === true, checkedAt: published.checkedAt,
	};
}

/** 只允许手动刷新给当前官方连接返回的文本型号补缺。不能把目录中的其他型号变成可选项。 */
export async function fillDocumentEfforts(provider: string, endpoint: string, api: string,
	models: readonly string[], details: Map<string, ModelCatalogDetails>, cache: PublicCatalogCache,
	fetch: Transport['fetch'], signal?: AbortSignal, site?: EffortSite) {
	const route = routes.get(provider);
	if (!cache.efforts) return;
	if (route) {
		if (route[0] !== endpoint.replace(/\/+$/u, '') || route[1] !== api) return;
	} else if (!site || site.provider !== provider || site.endpoint !== endpoint || site.protocol !== api) return;
	const missing = new Map<string, ReturnType<typeof verifiedEfforts>>();
	for (const id of models) {
		const item = details.get(id) ?? {};
		const { evidence } = item;
		const facts = verifiedEfforts(item, effortRoute(provider, endpoint, api, id));
		if (item.reasoning === false || (item.type && item.type !== 'text') || (item.connectionProtocol && item.connectionProtocol !== api)
			|| evidence?.reasoning?.conflict || evidence?.type?.conflict || evidence?.thinkingOff?.conflict
			|| evidence?.defaultEffort?.conflict || evidence?.supportedEfforts?.conflict || evidence?.reportedThinkingLevels?.conflict
			|| facts.options?.length === 0 || facts.ordered?.length === 0 || facts.current === 'off' || facts.ordered?.[0] === 'off') continue;
		if (facts.current === undefined || (!facts.options && !facts.ordered)) missing.set(id, facts);
	}
	if (!missing.size) return;
	const records = await cache.efforts.lookup(provider, new Set(missing.keys()), fetch, signal, route ? undefined : site);
	for (const [id, record] of records) {
		const facts = missing.get(id);
		if (!facts) continue;
		const item = details.get(id) ?? {};
		const proof = { source: 'docs' as const, checkedAt: record.checkedAt, effortRoute: effortRoute(provider, endpoint, api, id) };
		const next = { ...item, evidence: { ...item.evidence } };
		// 服务端只给默认值时，不套用默认值与之矛盾的选项表。显式关闭与空列表均不可反推开启。
		const choices = facts.options ?? facts.ordered;
		if (facts.current !== undefined && facts.current !== record.original) continue;
		if (choices && !choices.includes(record.original) && !['none', 'default'].includes(record.original)) continue;
		// 保留服务商自己给的列表。第三方菜单只能收窄官方支持的档位，不能增加它未列出的选项。
		const origin = item.evidence?.[facts.options ? 'supportedEfforts' : 'reportedThinkingLevels']?.source;
		if (choices && origin === 'provider' && choices.some(level =>
			!['off', 'none', 'default'].includes(level) && !record.supported.includes(level))) continue;
		if (!choices || origin === 'pi' || origin === 'models.dev') {
			next.supportedEfforts = choices ? record.supported.filter(level => choices.includes(level)) : record.supported;
			next.evidence.supportedEfforts = proof;
		}
		if (facts.current === undefined) {
			next.defaultEffort = record.original;
			next.evidence.defaultEffort = proof;
		}
		details.set(id, next);
	}
}

const azureSchema = [
	'gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20', 'gpt-4o-mini',
	'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5.1', 'gpt-5.1-codex', 'gpt-5.4',
];
const vertexGemini = [
	'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite',
	'gemini-3.1-pro-preview', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.7-flash',
	'gemini-3.8-flash', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-robotics-er-2-preview',
];
const tokenPlanIds = [
	'bailian-token-plan', 'qwen-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn',
];
const bedrockClaudeSchema = {
	'fable-5-2': ['', 'us', 'global'],
	'haiku-4-5-20251001-v1:0': ['', 'us', 'eu', 'au', 'jp', 'in', 'global'],
	'haiku-5-5': ['', 'us', 'ca', 'eu', 'au', 'jp', 'global'],
	'opus-4-5-20251101-v1:0': ['', 'us', 'eu', 'global'],
	'opus-4-6-v1': ['', 'us', 'eu', 'au', 'global'],
	'opus-4-7': ['', 'us', 'eu', 'jp', 'au', 'global'],
	'opus-4-8': ['', 'us', 'eu', 'jp', 'au', 'global'],
	'opus-5-5': ['', 'us', 'eu', 'jp', 'au', 'global'],
	'sonnet-4-5-20250929-v1:0': ['', 'us', 'eu', 'au', 'jp', 'global'],
	'sonnet-4-6': ['', 'us', 'eu', 'au', 'jp', 'global'],
	'sonnet-5-5': ['', 'us', 'ca', 'eu', 'au', 'global'],
};
export const bedrockVideoModels = [
	...['', 'us.', 'eu.', 'apac.', 'ca.'].map((p) => p + 'amazon.nova-lite-v1:0'),
	...['', 'us.', 'eu.', 'apac.'].map((p) => p + 'amazon.nova-pro-v1:0'),
];

/** Product and model claims checked against the linked vendor API, not inferred from compatible names. */
export function addProviderCapabilityEvidence(providerId: string, details: Map<string, ModelCatalogDetails>): void {
	const flag = (field: 'structuredOutput' | 'videoInput', models: readonly string[]) => {
		for (const model of models) details.set(model, { ...details.get(model), [field]: true });
	};
	switch (providerId) {
		case 'cerebras':
			// https://api.cerebras.ai/public/v1/models
			flag('structuredOutput', ['gpt-oss-120b', 'qwen-3.8-27b']);
			break;
		case 'bailian-token-plan':
			// The plan publishes availability; the Chat Completions docs specify these model capabilities.
			// https://help.aliyun.com/zh/model-studio/token-plan-faq
			// https://help.aliyun.com/zh/model-studio/qwen-structured-output
			// https://help.aliyun.com/zh/model-studio/deepseek-api
			for (const id of ['qwen4-max', 'qwen4-max-preview']) {
				details.set(id, { type: 'text', reasoning: true, tools: true, structuredOutput: true,
					inputModalities: ['text', 'image'], videoInput: true, thinkingOff: 'none' });
			}
			for (const id of ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017']) {
				details.set(id, { type: 'text', reasoning: true, tools: true, structuredOutput: true,
					inputModalities: ['text', 'image'], thinkingOff: true });
			}
			break;
		case 'deepseek':
			// https://api-docs.deepseek.com/quick_start/pricing/
			for (const id of ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro']) {
				details.set(id, { type: 'text', tools: true, jsonOutput: true, reasoning: true, thinkingOff: true,
					contextWindow: 1_000_000, maxTokens: 384_000,
					inputModalities: id === 'deepseek-v4-pro' ? ['text'] : ['text', 'image'] });
			}
			break;
		case 'azure':
			// https://learn.microsoft.com/azure/foundry/openai/how-to/structured-outputs
			flag('structuredOutput', azureSchema);
			break;
		case 'amazon-bedrock':
			// https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards-anthropic.html
			flag('structuredOutput', Object.entries(bedrockClaudeSchema).flatMap(([model, regions]) => regions.map((region) =>
				`${region ? `${region}.` : ''}anthropic.claude-${model}`)));
			// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-lite.html
			// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-pro.html
			flag('videoInput', bedrockVideoModels);
			break;
		case 'google-vertex':
			// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/capabilities/control-generated-output
			flag('structuredOutput', vertexGemini);
			break;
		case 'groq':
			// https://console.groq.com/docs/structured-outputs#models-with-strict-mode-strict-true
			flag('structuredOutput', ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'meta-models/muse-spark-open']);
			break;
		case 'meta':
			// https://dev.meta.ai/docs/media-understanding
			flag('videoInput', ['muse-spark-1.3']);
			break;
		case 'mistral':
			// https://docs.mistral.ai/inference/conversations/structured-output/custom
			// https://docs.mistral.ai/getting-started/models/compare?models=mistral-small-4-0-26-03
			flag('structuredOutput', ['ministral-3b-latest', 'ministral-8b-latest', 'ministral-3b-2512', 'ministral-8b-2512',
				'ministral-14b-2512', 'ministral-14b-latest', 'mistral-small-2603', 'mistral-small-2506', 'mistral-small-2501',
				'mistral-large-4', 'mistral-large-4-0', 'mistral-large-latest', 'mistral-medium-3.5', 'mistral-medium-2604']);
			break;
		case 'moonshotai':
		case 'moonshotai-cn':
			// https://platform.kimi.com/docs/guide/response_format
			// https://platform.kimi.ai/docs/guide/use-kimi-vision-model
			flag('structuredOutput', ['kimi-k3.1-pro', 'kimi-k3']);
			flag('videoInput', ['kimi-k3.1-pro', 'kimi-k3']);
			break;
		case 'opencode':
			// Live Zen Generate Content probe; Go and other API families have separate catalogs.
			flag('structuredOutput', ['gemini-4-argon']);
			flag('videoInput', ['gemini-4-argon']);
			break;
		case 'nvidia':
			// https://docs.api.nvidia.com/nim/reference/moonshotai-kimi-k3_1-pro
			// https://docs.api.nvidia.com/nim/reference/moonshotai-kimi-k2-6-infer
			flag('videoInput', ['moonshotai/kimi-k3.1-pro', 'moonshotai/kimi-k2.6']);
			break;
		case 'xiaomi':
			// https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/video-understanding
			flag('videoInput', ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed']);
			break;
		case 'volcengine-doubao':
			// https://docs.volcengine.com/docs/ark/video-understanding
			flag('videoInput', ['doubao-seed-2-1-pro-260915']);
			break;
		case 'vercel-ai-gateway':
			// https://vercel.com/docs/ai-gateway/sdks-and-apis/anthropic-messages-api/structured-outputs
			flag('structuredOutput', ['anthropic/claude-sonnet-5']);
			break;
	}
	if (tokenPlanIds.includes(providerId)) {
		// https://help.aliyun.com/en/model-studio/token-plan-playbook-video-digest
		flag('videoInput', ['qwen3.8-flash']);
	}
	if (['bailian-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual-cn'].includes(providerId)) {
		// https://help.aliyun.com/zh/model-studio/qwen4-max-preview (Beijing Token Plan)
		flag('structuredOutput', ['qwen4-max-preview']);
		flag('videoInput', ['qwen4-max-preview']);
	}
}
