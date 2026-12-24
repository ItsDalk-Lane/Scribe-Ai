import { isLoopbackHost } from './serviceAddress';

/** Subscription entitlement is independent of model discovery and of consent to send data. */
export const goEmbeddingModels = ['qwen3-embedding-8b', 'text-embedding-3-small', 'gemini-embedding-2'];
export const goEndpoint = 'https://opencode.ai/inference/go/openai/v1/embeddings';

const subscriptions = /^(?:(?:bailian|qwen|xiaomi)-(?:token|coding)-plan|volcengine-(?:agent|coding)-plan|minimax-m-plan|zai-coding-cn|kimi-coding|github-copilot|openai-codex|radius$|meta$)/u;
const apiProviders = new Set(['amazon-bedrock', 'azure', 'baseten', 'cloudflare-ai-gateway', 'cloudflare-workers-ai',
	'fireworks', 'google', 'google-vertex', 'huggingface', 'mistral', 'openai', 'opencode', 'openrouter', 'together',
	'vercel-ai-gateway', 'zai-payg-cn', 'qwen-payg-cn', 'qwen-payg', 'bailian-payg', 'volcengine-doubao']);
const unverified = new Set(['anthropic', 'ant-ling', 'cerebras', 'deepseek', 'groq', 'minimax', 'minimax-cn',
	'moonshotai', 'moonshotai-cn', 'typesafe', 'xai', 'xiaomi', 'zai-payg']);

export function isEmbeddingSubscription(id: string) {
	return subscriptions.test(id) || id === 'zai' || id === 'opencode-go'
		|| /(?:^|-)(?:token-plan|coding-plan|agent-plan|m-plan|subscription|token-pass)(?:-|$)/u.test(id);
}

export type EmbeddingPolicy = 'local' | 'api' | 'go' | 'restricted' | 'unknown';

/** Check the resolved route too. A custom display name or API alias cannot turn a plan into a standard API. */
export function embeddingPolicy(provider: string, model: string, address: string, customApi = false): EmbeddingPolicy {
	const url = URL.parse(address);
	const host = url?.hostname.replace(/\.$/u, '') ?? '';
	let path = '';
	try { path = decodeURIComponent(url?.pathname ?? '').toLowerCase(); }
	catch { return 'unknown'; }
	if (provider === 'opencode-go') {
		const expected = !address || address.replace(/\/+$/u, '') === goEndpoint.replace('/embeddings', '') || address === goEndpoint;
		return expected && goEmbeddingModels.includes(model) ? 'go' : 'restricted';
	}
	if (isEmbeddingSubscription(provider) || /^(?:token-plan(?:-[a-z]+)?\.|coding\.dashscope\.)/u.test(host)
		|| /\/(?:coding|plan|token-plan|token-pass|coding-plan|agent-plan)(?:\/|$)/u.test(path)
		|| (host === 'opencode.ai' && /^\/inference\/go(?:\/|$)/u.test(path))
		|| host === 'radius.pi.dev' || host === 'api.githubcopilot.com') return 'restricted';
	if (unverified.has(provider) || (host === 'integrate.api.nvidia.com' || host === 'ai.api.nvidia.com')) return 'unknown';
	if (url && isLoopbackHost(host)) return 'local';
	// Custom API entries are separate from subscription presets. Recognized plan routes were filtered above.
	if (apiProviders.has(provider) || customApi || /^(?:local|custom)(?:-|$)/u.test(provider)) return 'api';
	return 'unknown';
}

export const permitsIndexing = (policy: EmbeddingPolicy) => policy === 'go' || policy === 'api' || policy === 'local';

