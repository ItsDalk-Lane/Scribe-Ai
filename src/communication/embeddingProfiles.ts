import { embeddingPolicy, goEmbeddingModels, isEmbeddingSubscription, permitsIndexing } from './embeddingPolicy';

/**
 * One description is shared by discovery, the model editor and inference.
 * Only options that have meaning for this model are sent on the wire.
 */
export interface EmbeddingOptions {
	dimensions?: number;
	batchSize?: number;
	timeoutSeconds?: number;
	/** Deployments can have an alias different from the published model name. */
	deployment?: string;
	accountId?: string;
	gatewayId?: string;
	projectId?: string;
	region?: string;
}

export interface EmbeddingProfile {
	dimensions?: readonly number[];
	defaultDimensions?: number;
	dimensionRange?: { min: number; max: number };
	batchLimit: number;
	inputLimit?: number;
	totalLimit?: number;
	restricted?: boolean;
}

export function embeddingName(id: string): boolean {
	const name = id.split('/').pop() ?? '';
	if (/rerank|(?:^|-)async-/iu.test(name)) return false;
	return /^(?:text-embedding-|gemini-embedding-|embeddinggemma(?:$|[-:])|all-minilm(?:$|[-:])|embedding-\d|mistral-embed$|codestral-embed|voyage-|nomic-embed-|doubao-embedding-|bge-(?:m3|small|base|large)(?:-|$)|jina-embeddings-|embed-(?:v|english|multilingual)|multimodalembedding@|text-multilingual-embedding-|multimodal-embedding-|tongyi-embedding-|amazon\.(?:titan-embed-(?:text|image)|nova-2-multimodal-embeddings)|cohere\.embed-)|(?:^|[-_])(?:nv-)?embed(?:dings?|qa|-qa)?(?:$|[-_.:])/iu.test(name);
}

export function isQwenMultimodal(model: string) {
	return /^(?:qwen3-vl-embedding|tongyi-embedding-vision-|multimodal-embedding-v)/iu.test(model);
}

export function isQwenPayg(id: string) {
	return id === 'qwen-payg' || id === 'qwen-payg-cn' || id === 'bailian-payg';
}

// Verified model families only. An account response still wins over these suggestions.
export function embeddingCandidates(provider: string, baseUrl: string): string[] {
	const url = URL.parse(baseUrl);
	const host = url?.hostname ?? '';
	if (isQwenPayg(provider)) {
		if (!/(?:^|\.)(?:qianwenaiapi|qwencloudapi|aliyuncs)\.com$/u.test(host)) return [];
		if (host.includes('cn-hongkong')) return ['text-embedding-v4'];
		if (host.includes('global')) return ['qwen3.7-text-embedding'];
		if (provider === 'qwen-payg' && host.includes('cn-beijing')) return ['text-embedding-v4', 'qwen3-vl-embedding', 'multimodal-embedding-v1'];
		if (host.includes('ap-southeast-1') || host.includes('dashscope-intl')) {
			return ['qwen3.7-text-embedding', 'text-embedding-v4', 'text-embedding-v3', 'tongyi-embedding-vision-plus', 'tongyi-embedding-vision-flash'];
		}
		if (host.includes('cn-beijing') || host === 'dashscope.aliyuncs.com') {
			return ['qwen3.7-text-embedding', 'qwen3.7-text-embedding-flash', 'text-embedding-v4', 'text-embedding-v3',
				'text-embedding-v2', 'text-embedding-v1', 'qwen3-vl-embedding', 'tongyi-embedding-vision-plus',
				'tongyi-embedding-vision-flash', 'multimodal-embedding-v1'];
		}
		return [];
	}
	switch (provider) {
		case 'opencode-go': return !baseUrl || host === 'opencode.ai' ? [...goEmbeddingModels] : [];
		case 'zai-payg-cn': return host === 'open.bigmodel.cn' ? ['embedding-3', 'embedding-2'] : [];
		case 'volcengine-doubao': return ['doubao-embedding-vision-251215'];
		case 'volcengine-agent-plan':
		case 'volcengine-coding-plan': return ['doubao-embedding-vision'];
		case 'fireworks': return ['fireworks/qwen3-embedding-8b'];
		case 'google': return ['gemini-embedding-2', 'gemini-embedding-001'];
		case 'google-vertex': return ['gemini-embedding-2', 'gemini-embedding-001', 'text-embedding-005', 'text-multilingual-embedding-002', 'multimodalembedding@001'];
		case 'amazon-bedrock': return ['amazon.titan-embed-text-v2:0', 'amazon.titan-embed-text-v1',
			'amazon.titan-embed-image-v1', 'amazon.nova-2-multimodal-embeddings-v1:0',
			'cohere.embed-multilingual-v3', 'cohere.embed-english-v3', 'cohere.embed-v4:0'];
		case 'baseten': return url && /^model-[\w-]+\.api\.baseten\.co$/u.test(host)
			&& /^\/environments\/[\w-]+\/sync\/v1\/?$/u.test(url.pathname) ? ['not-required'] : [];
		case 'cloudflare-ai-gateway':
			if (host === 'gateway.ai.cloudflare.com' && url?.pathname.endsWith('/openai')) {
				return ['text-embedding-3-small', 'text-embedding-3-large', 'text-embedding-ada-002'];
			}
			return ['@cf/baai/bge-m3', '@cf/baai/bge-base-en-v1.5'];
		case 'cloudflare-workers-ai': return ['@cf/baai/bge-m3', '@cf/baai/bge-base-en-v1.5'];
		case 'mistral': return ['mistral-embed', 'codestral-embed'];
		case 'nvidia': return ['nvidia/llama-3.2-nv-embedqa-1b-v1', 'nvidia/nemotron-3.5-embed-1b'];
		case 'huggingface': return ['Qwen/Qwen3-Embedding-8B'];
		case 'azure':
		case 'openai': return ['text-embedding-3-small', 'text-embedding-3-large', 'text-embedding-ada-002'];
		default: return [];
	}
}

export function embeddingProfile(provider: string, model: string, address = ''): EmbeddingProfile {
	const leaf = model.split('/').pop()?.toLowerCase() ?? '';
	const name = provider === 'amazon-bedrock' ? leaf.replace(/^[a-z]+\.(?=cohere\.|amazon\.)/u, '') : leaf;
	const limited = !permitsIndexing(embeddingPolicy(provider, model, address));
	const profile: EmbeddingProfile = { batchLimit: 64, ...(limited && { restricted: true }) };
	const dims = (dimensions: number[], defaultDimensions: number, batchLimit: number, inputLimit?: number): EmbeddingProfile =>
		({ ...profile, dimensions, defaultDimensions, batchLimit, inputLimit });
	const range = (min: number, max: number, defaultDimensions: number, batchLimit: number): EmbeddingProfile =>
		({ ...profile, dimensionRange: { min, max }, defaultDimensions, batchLimit });
	if (provider === 'amazon-bedrock') {
		if (name.includes('titan-embed-image')) return dims([256, 384, 1024], 1024, 1, 128);
		if (name.includes('nova-2-multimodal-embeddings')) return dims([256, 384, 1024, 3072], 3072, 1);
		if (name.includes('titan-embed-text-v2')) return dims([256, 512, 1024], 1024, 1, 8192);
		if (!name.includes('cohere.embed-')) return { ...profile, batchLimit: 1 };
	}
	if (name.startsWith('cohere.embed-v4') || name.startsWith('embed-v4') && /^api\.cohere\.(?:ai|com)$/u.test(URL.parse(address)?.hostname ?? '')) return dims([256, 512, 1024, 1536], 1536, 64);
	if (name.startsWith('cohere.embed-')) return { ...profile, inputLimit: 512 };
	if (provider === 'opencode-go' && name === 'gemini-embedding-2') return { ...range(128, 3072, 3072, 32), inputLimit: 8192, totalLimit: 20000 };
	if (isQwenPayg(provider) || isEmbeddingSubscription(provider)) {
		if (name === 'qwen3.7-text-embedding') return { ...dims([256, 512, 768, 1024, 1536, 2048, 2560], 1024, 20, 128000), totalLimit: 128000 };
		if (name === 'qwen3.7-text-embedding-flash') return { ...dims([256, 512, 768, 1024], 1024, 20, 128000), totalLimit: 128000 };
		if (name === 'text-embedding-v4') return dims([64, 128, 256, 512, 768, 1024, 1536, 2048], 1024, 10, 8192);
		if (name === 'text-embedding-v3') return dims(/ap-southeast|intl/iu.test(address) ? [512, 768, 1024] : [64, 128, 256, 512, 768, 1024], 1024, 10, 8192);
		if (/^text-embedding-v[12]$/u.test(name)) return { ...profile, batchLimit: 25, inputLimit: 2048 };
		if (name.startsWith('qwen3-vl-embedding')) return dims([256, 512, 768, 1024, 1536, 2048, 2560], 2560, 1, 32000);
		if (name.startsWith('tongyi-embedding-vision-plus')) return dims([64, 128, 256, 512, 1024, 1152], 1152, 1, 1024);
		if (name.startsWith('tongyi-embedding-vision-flash')) return dims([64, 128, 256, 512, 768], 768, 1, 1024);
		if (name.startsWith('multimodal-embedding-v1')) return { ...profile, batchLimit: 1, inputLimit: 512 };
	}
	if (provider.startsWith('volcengine-') && name.startsWith('doubao-embedding-vision')) return dims([1024, 2048], 2048, 1);
	if (name === 'embedding-3' && provider.startsWith('zai-')) return { ...range(256, 2048, 2048, 64), inputLimit: 3072, totalLimit: 3072 };
	if (/^text-embedding-3-(large|small)$/u.test(name)) {
		const size = name.endsWith('large') ? 3072 : 1536;
		return { ...range(2, size, size, 64), inputLimit: 8191 };
	}
	if (provider === 'google-vertex' && name.startsWith('multimodalembedding')) return dims([128, 256, 512, 1408], 1408, 1, 32);
	if (provider === 'google' || provider === 'google-vertex') {
		const size = name.startsWith('gemini-embedding') ? 3072 : 768;
		return { ...range(name.startsWith('gemini-embedding-2') ? 128 : 2, size, size, provider === 'google-vertex' && size === 3072 ? 1 : 32),
			inputLimit: name.startsWith('gemini-embedding-2') ? 8192 : 2048, totalLimit: 20000 };
	}
	if (provider === 'mistral' && name.startsWith('codestral-embed')) return range(2, 3072, 1536, 64);
	return profile;
}

export function validDimensions(profile: EmbeddingProfile, n: number) {
	return Number.isSafeInteger(n) && n >= 2 && (profile.dimensions?.includes(n) ||
		!!profile.dimensionRange && n >= profile.dimensionRange.min && n <= profile.dimensionRange.max);
}

/** The account's Bedrock application profile can be an ARN, never an arbitrary resource path. */
export function validBedrockProfile(value: string) {
	return /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u.test(value)
		|| /^arn:aws(?:-[a-z-]+)?:bedrock:[a-z0-9-]+:\d{12}:(?:application-)?inference-profile\/[a-zA-Z0-9_.:-]{1,200}$/u.test(value);
}

/** Revalidate persisted data and discard options left over from another model. */
export function embeddingOptions(providerId: string, model: string, raw?: EmbeddingOptions, baseUrl?: string): EmbeddingOptions {
	const profile = embeddingProfile(providerId, model, baseUrl);
	const result: EmbeddingOptions = {};
	if (raw?.dimensions && validDimensions(profile, raw.dimensions)) result.dimensions = raw.dimensions;
	if (raw?.batchSize && Number.isSafeInteger(raw.batchSize) && raw.batchSize > 0 && raw.batchSize <= profile.batchLimit) result.batchSize = raw.batchSize;
	if (raw?.timeoutSeconds && Number.isSafeInteger(raw.timeoutSeconds) && raw.timeoutSeconds >= 1 && raw.timeoutSeconds <= 600) result.timeoutSeconds = raw.timeoutSeconds;
	for (const key of ['deployment', 'region', 'accountId', 'projectId', 'gatewayId'] as const) {
		const value = raw?.[key];
		if (typeof value !== 'string') continue;
		const valid = providerId === 'amazon-bedrock' && key === 'deployment' ? validBedrockProfile(value.trim())
			: /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u.test(value.trim());
		if (valid) result[key] = value.trim();
	}
	return result;
}
