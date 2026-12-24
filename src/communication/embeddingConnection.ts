import type { ModelConnection } from '../types';
import { isQwenMultimodal, isQwenPayg, type EmbeddingOptions } from './embeddingProfiles';
import { openCodeConnection } from './openCodeModels';
import { isLoopbackHost, isSecureServiceUrl } from './serviceAddress';

export type EmbeddingProtocol = 'openai' | 'gemini' | 'cohere' | 'ark' | 'dashscope' | 'bedrock' | 'vertex' | 'ollama';
export interface EmbeddingRoute {
	api: EmbeddingProtocol;
	endpoint: string;
	local: boolean;
	gatewayId?: string;
}

export interface EmbeddingResources {
	accountId?: string;
	gatewayId?: string;
	projectId?: string;
	region?: string;
	azureEndpoint?: string;
}

// Read only the resource identifiers needed for the destination preview. Keys stay in the credential store.
export function embeddingResources(id: string, env?: Record<string, string | undefined>): EmbeddingResources {
	if (!env) return {};
	switch (id) {
		case 'amazon-bedrock': return { region: env.AWS_REGION || env.AWS_DEFAULT_REGION };
		case 'google-vertex': return { projectId: env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT, region: env.GOOGLE_CLOUD_LOCATION };
		case 'cloudflare-ai-gateway':
		case 'cloudflare-workers-ai': return { accountId: env.CLOUDFLARE_ACCOUNT_ID, gatewayId: env.CLOUDFLARE_GATEWAY_ID };
		case 'azure': return { azureEndpoint: env.AZURE_OPENAI_ENDPOINT || (env.AZURE_OPENAI_RESOURCE_NAME ?
			`https://${env.AZURE_OPENAI_RESOURCE_NAME}.openai.azure.com` : undefined) };
		default: return {};
	}
}

/** Resolve for the embedding operation, independently of the default chat protocol. Never replace a custom host. */
export function embeddingConnection(id: string, original: ModelConnection, opts: EmbeddingOptions = {}, resources: EmbeddingResources = {}): ModelConnection {
	let { accountId, gatewayId } = { ...resources, ...opts };
	gatewayId = original.gatewayId || gatewayId;
	const { projectId, region } = { ...resources, ...opts };
	let { baseUrl, api } = original;
	if (original.issue && !['missing-protocol', 'missing-address'].includes(original.issue)) return original;
	const configured = !!baseUrl && (original.source === 'configured' || original.issue === 'missing-protocol');
	const missing = (): ModelConnection => ({ baseUrl, api, source: 'unresolved', issue: 'missing-address' });
	switch (id) {
		case 'azure': {
			baseUrl ||= resources.azureEndpoint || '';
			api = 'openai-completions';
			break;
		}
		case 'amazon-bedrock': {
			const location = region || 'us-east-1';
			if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d+$/u.test(location)) return missing();
			if (!configured && (region || !baseUrl)) baseUrl = `https://bedrock-runtime.${location}.amazonaws.com`;
			api = 'bedrock-converse-stream';
			break;
		}
		case 'google-vertex': {
			if (!baseUrl || /\{location\}|%7blocation%7d/iu.test(baseUrl)) {
				const location = region || 'us-central1';
				if (!/^[a-z][a-z0-9-]+$/u.test(location)) return missing();
				baseUrl = !projectId || location === 'global' ? 'https://aiplatform.googleapis.com'
					: ['us', 'eu'].includes(location) ? `https://aiplatform.${location}.rep.googleapis.com`
						: `https://${location}-aiplatform.googleapis.com`;
				if (projectId) {
					if (!/^[a-z0-9][a-z0-9.-]*$/iu.test(projectId)) return missing();
					baseUrl += `/v1/projects/${projectId}/locations/${location}`;
				}
			}
			api = 'google-vertex';
			break;
		}
		case 'cloudflare-workers-ai':
		case 'cloudflare-ai-gateway': {
			const url = URL.parse(baseUrl);
			if (url?.hostname === 'gateway.ai.cloudflare.com') {
				const path = /^\/v1\/([a-f\d]{32})\/([\w-]+)(?:\/([\w-]+))?\/?$/iu.exec(url.pathname);
				if (path?.[3] === 'openai') {
					// A dedicated OpenAI upstream requires the upstream key and keeps its own path.
					api = 'openai-completions';
					gatewayId = undefined;
					break;
				}
				if (path) {
					accountId = path[1];
					gatewayId = path[2];
				} else if (configured && !/%7b/iu.test(url.pathname)) return missing();
			} else if (url?.hostname === 'api.cloudflare.com') {
				accountId = /^\/client\/v4\/accounts\/([a-f\d]{32})\/ai(?:\/v1)?\/?$/iu.exec(url.pathname)?.[1] || accountId;
			} else if (url) return missing();
			if (!accountId || !/^[a-f0-9]{32}$/iu.test(accountId)) return missing();
			if (id === 'cloudflare-ai-gateway' && !/^[\w-]+$/u.test(gatewayId || '')) return missing();
			baseUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`;
			api = 'openai-completions';
			break;
		}
		case 'baseten': api = 'openai-completions'; break;
		case 'openrouter': baseUrl ||= 'https://openrouter.ai/api/v1'; api = 'openai-completions'; break;
		case 'opencode':
		case 'opencode-go':
			if (!configured) baseUrl = openCodeConnection(id, 'openai-completions')!.baseUrl;
			api = 'openai-completions';
			break;
		case 'fireworks': baseUrl ||= 'https://api.fireworks.ai/inference'; api = 'openai-completions'; break;
		case 'vercel-ai-gateway': baseUrl ||= 'https://ai-gateway.vercel.sh'; api = 'openai-completions'; break;
	}
	if (!baseUrl || /\{|%7b/iu.test(baseUrl)) return missing();
	if (!api) return original;
	return { baseUrl, api, source: configured ? 'configured' : 'catalog',
		...(id === 'cloudflare-ai-gateway' && gatewayId && { gatewayId }) };
}

export function embeddingRoute(providerId: string, model: string, connection: ModelConnection, options: EmbeddingOptions = {}): EmbeddingRoute | undefined {
	const url = URL.parse(connection.baseUrl);
	if (connection.issue || !url || !isSecureServiceUrl(url) || url.hash || url.search || !model.trim() || /[{}]|%7b/iu.test(url.href)) return;
	const local = isLoopbackHost(url.hostname);
	const base = url.href.replace(/\/+$/u, '');
	const gatewayId = connection.gatewayId || (url.hostname === 'api.cloudflare.com' ? options.gatewayId : undefined);
	const route = (api: EmbeddingProtocol, endpoint: string): EmbeddingRoute => ({ api, endpoint, local, ...(gatewayId && { gatewayId }) });
	if (providerId === 'amazon-bedrock') {
		if (!/^bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com$/u.test(url.hostname) || url.port || !/^[\w.:-]+$/u.test(model)) return;
		if (!/(?:amazon\.(?:titan-embed-(?:text|image)|nova-2-multimodal-embeddings)|cohere\.embed-)/u.test(model)) return;
		return route('bedrock', `${url.origin}/model/${encodeURIComponent(options.deployment || model)}/invoke`);
	}
	if (providerId === 'google-vertex') {
		if (!/^(?:(?:[a-z0-9-]+-)?aiplatform|aiplatform\.(?:us|eu)\.rep)\.googleapis\.com$/u.test(url.hostname) || url.port || !/^[\w.@-]+$/u.test(model)) return;
		const scope = /^\/v1\/projects\/[\w.-]+\/locations\/[\w-]+/u.exec(url.pathname)?.[0];
		if (!scope && url.pathname !== '/' && url.pathname !== '/v1') return;
		const operation = model.startsWith('gemini-embedding-2') ? 'embedContent' : 'predict';
		return route('vertex', `${url.origin}${scope || '/v1'}/publishers/google/models/${model}:${operation}`);
	}
	if (providerId === 'azure') {
		if (!/^[\w-]+\.(?:openai|cognitiveservices|services\.ai)\.azure\.com$/u.test(url.hostname) || url.port) return;
		return route('openai', url.origin + '/openai/v1/embeddings');
	}
	if (connection.api === 'google-generative-ai') {
		if (!/^[\w.-]+$/u.test(model)) return;
		const path = /\/v\d+(?:beta\d*)?$/iu.test(base) ? base : base + '/v1beta';
		return route('gemini', path + '/models/' + model + ':batchEmbedContents');
	}
	if (url.hostname === 'api.cohere.com' || url.hostname === 'api.cohere.ai') return route('cohere', url.origin + '/v2/embed');
	if (providerId.startsWith('volcengine-') && model.startsWith('doubao-embedding-vision')) return route('ark', base + '/embeddings/multimodal');
	if (isQwenPayg(providerId) && isQwenMultimodal(model)) {
		const native = base.replace(/\/(?:compatible-mode|api)\/v1$/u, '');
		return route('dashscope', native + '/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding');
	}
	if (local && url.pathname.replace(/\/$/u, '') === '/api') return route('ollama', base + '/embed');
	if (!['openai-completions', 'openai-responses', 'azure-openai-responses', 'mistral-conversations'].includes(connection.api)) return;
	const addVersion = (['api.mistral.ai', 'ai-gateway.vercel.sh'].includes(url.hostname) && url.pathname === '/')
		|| (url.hostname === 'api.fireworks.ai' && /^\/inference\/?$/u.test(url.pathname));
	return route('openai', (addVersion ? base + '/v1' : base) + '/embeddings');
}
