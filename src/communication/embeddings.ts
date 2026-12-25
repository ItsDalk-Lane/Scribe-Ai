import type { CredentialStore, ModelConnection, Transport } from '../types';
import { embeddingConnection, embeddingResources, embeddingRoute, type EmbeddingRoute } from './embeddingConnection';
import { embeddingOptions, embeddingProfile, type EmbeddingOptions } from './embeddingProfiles';
import { embeddingHeaders } from './embeddingAuth';
import { checkEmbeddingResponse, checkGoUsage, EmbeddingHttpError, EmbeddingPause, type EmbeddingMeter, type Control } from './embeddingLimits';
import { goEndpoint, goEmbeddingModels } from './embeddingPolicy';
import type { DiagnosticRequestInit } from './nodeFetch';

export { embeddingRoute } from './embeddingConnection';

export interface EmbeddingInput {
	providerId: string;
	model: string;
	input: string[];
	query: boolean;
	control?: Control;
	signal: AbortSignal;
	/** Expected index width. This must not be sent to models with fixed dimensions. */
	dimensions?: number;
	authorize?: (endpoint: string) => void;
	onDispatch?: () => void;
	onUsage?: (usage: { count: number; tokens?: number; duration: number }) => void;
}

export { EmbeddingHttpError } from './embeddingLimits';

export class EmbeddingValidationError extends Error {}
class EmbeddingAuthenticationError extends Error {}

/** Keep provider diagnostics and credential paths out of UI and stored traces. */
export function embeddingFailure(error: unknown) {
	if (error instanceof EmbeddingPause) return error.reason;
	if (error instanceof EmbeddingAuthenticationError) return 'denied';
	if (error instanceof EmbeddingValidationError) return 'invalid';
	if (error instanceof EmbeddingHttpError) {
		if (error.status === 402) return 'quota';
		if (error.status === 429) return 'rate-limit';
		if ([401, 403].includes(error.status)) return 'denied';
		if ([400, 404, 405, 413, 422].includes(error.status)) return 'invalid';
	}
	return error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'offline';
}

export function embeddingTemplate(model: string, query: boolean, text: string) {
	if (/gemini-embedding-2/iu.test(model)) return query ? 'task: search result | query: ' + text : 'title: none | text: ' + text;
	if (/nomic-embed-text/iu.test(model)) return (query ? 'search_query: ' : 'search_document: ') + text;
	if (/multilingual-e5-(?:small|base|large)$/iu.test(model)) return (query ? 'query: ' : 'passage: ') + text;
	if (query && /bge.*zh/iu.test(model)) return '为这个句子生成表示以用于检索相关文章：' + text;
	if (query && /qwen3-embedding-/iu.test(model)) return 'Instruct: Retrieve relevant notes and conversation passages.\nQuery:' + text;
	return text;
}

/** Keep transport splits and durable index checkpoints aligned, even for variable-width text. */
export function embeddingBatch(model: string, query: boolean, texts: string[], totalLimit?: number) {
	const batch: string[] = [];
	let bytes = 0;
	const encoder = totalLimit ? new TextEncoder() : undefined;
	for (const raw of texts) {
		const text = embeddingTemplate(model, query, raw);
		const length = encoder?.encode(text).length ?? 0;
		if (batch.length && totalLimit && bytes + length > totalLimit) break;
		batch.push(text);
		bytes += length;
	}
	return batch;
}

type Reply = {
	data?: unknown;
	embedding?: unknown;
	embeddings?: unknown;
	output?: { embeddings?: unknown };
	predictions?: { embeddings?: { values?: unknown }; textEmbedding?: unknown }[];
	usage?: { prompt_tokens?: number; total_tokens?: number; input_tokens?: number };
	usageMetadata?: { promptTokenCount?: number };
	inputTextTokenCount?: number;
};

async function post(request: EmbeddingInput, route: EmbeddingRoute, input: string[], payload: object,
	credentials: Pick<CredentialStore, 'read'>, fetcher: Transport['fetch'], seconds: number, meter: EmbeddingMeter): Promise<Reply> {
	const { endpoint } = route;
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(seconds * 1000)]);
	const check = () => {
		signal.throwIfAborted();
		request.authorize?.(endpoint);
	};
	check();
	const body = JSON.stringify(payload);
	const credential = await credentials.read(request.providerId, { signal });
	const headers = await embeddingHeaders(request.providerId, route, credential, body).catch(() => {
		check();
		throw new EmbeddingAuthenticationError('Check the embedding provider credentials.');
	});
	check();
	if (request.providerId === 'opencode-go') {
		headers['user-agent'] = 'ScribeAI-Obsidian/1.0';
		await checkGoUsage(fetcher, headers, signal, check, meter);
		check();
	}
	const start = Date.now();
	const init: DiagnosticRequestInit = { method: 'POST', signal, redirect: 'error', headers, body, beforeDispatch: check, onDispatched: request.onDispatch };
	meter.sentAt = start;
	meter.dispatched = true;
	const response = await fetcher(endpoint, init);
	await checkEmbeddingResponse(response);
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let text = '';
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
			if (text.length > 4_000_000 + input.length * 200_000) throw new EmbeddingValidationError('Embedding response too large.');
		}
	} finally { await reader.cancel().catch(() => {}); }
	check();
	let reply: Reply;
	try { reply = JSON.parse(text + decoder.decode()) as Reply; }
	catch { throw new EmbeddingValidationError('Invalid embedding response.'); }
	if (!reply || typeof reply !== 'object') throw new EmbeddingValidationError('Invalid embedding response.');
	const tokens = reply.usage?.prompt_tokens ?? reply.usage?.input_tokens ?? reply.usage?.total_tokens
		?? reply.usageMetadata?.promptTokenCount ?? reply.inputTextTokenCount;
	if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0) meter.tokens = tokens;
	request.onUsage?.({ count: input.length, duration: Date.now() - start,
		...(typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0 && { tokens }) });
	return reply;
}

/** Convert native, positionally ordered outputs to the same strict indexed batch as OpenAI. */
function ordered(rows: unknown) {
	if (!Array.isArray(rows)) throw new EmbeddingValidationError('Invalid embedding response.');
	return { data: rows.map((embedding: unknown, index) => ({ embedding, index })) };
}

async function inferBatch(request: EmbeddingInput, route: EmbeddingRoute, input: string[], options: EmbeddingOptions,
	send: (payload: object) => Promise<Reply>): Promise<unknown> {
	const { providerId, model, query } = request;
	const d = options.dimensions;
	const id = options.deployment || model;
	const inputType = query ? 'search_query' : 'search_document';
	const retrieval = query ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
	if (route.api === 'cohere' || (route.api === 'bedrock' && model.includes('cohere.embed-'))) {
		const result = await send({ ...(route.api === 'cohere' && { model: id }), texts: input, input_type: inputType,
			embedding_types: ['float'], ...(d && { output_dimension: d }) });
		return ordered(Array.isArray(result.embeddings) ? result.embeddings : (result.embeddings as { float?: unknown } | undefined)?.float);
	}
	switch (route.api) {
		case 'gemini': {
			const data = await send({ requests: input.map(text => ({
				model: 'models/' + model, content: { parts: [{ text }] },
				...(!model.startsWith('gemini-embedding-2') && { taskType: retrieval }),
				...(d && { outputDimensionality: d }),
			})) });
			return ordered((data.embeddings as { values?: unknown }[] | undefined)?.map(row => row.values));
		}
		case 'vertex': {
			if (model.startsWith('gemini-embedding-2')) {
				const reply = await send({ content: { parts: [{ text: input[0] }] }, ...(d && { outputDimensionality: d }) });
				return ordered([(reply.embedding as { values?: unknown })?.values]);
			}
			const multi = model.startsWith('multimodalembedding');
			const data = await send({
				instances: input.map(text => multi ? { text } : { content: text, task_type: retrieval }),
				...(d && { parameters: multi ? { dimension: d } : { outputDimensionality: d } }),
			});
			return ordered(data.predictions?.map(row => row.embeddings?.values ?? row.textEmbedding));
		}
		case 'bedrock': {
			if (model.includes('nova-2-multimodal-embeddings')) {
				const data = await send({ taskType: 'SINGLE_EMBEDDING', singleEmbeddingParams: {
					embeddingPurpose: query ? 'TEXT_RETRIEVAL' : 'GENERIC_INDEX', embeddingDimension: d ?? 3072,
					text: { truncationMode: 'END', value: input[0] },
				} });
				return ordered((data.embeddings as { embedding?: unknown }[] | undefined)?.map(row => row.embedding));
			}
			const settings = model.includes('titan-embed-image') ? { embeddingConfig: { outputEmbeddingLength: d } } : { dimensions: d };
			return ordered([(await send({ inputText: input[0], ...(d && settings) })).embedding]);
		}
		case 'ark': {
			const { data } = await send({ model: id, input: [{ type: 'text', text: input[0] }], ...(d && { dimensions: d }) });
			return Array.isArray(data) ? { data } : ordered([(data as { embedding?: unknown })?.embedding]);
		}
		case 'dashscope': {
			const data = await send({ model: id, input: { contents: input.map(text => ({ text })) }, ...(d && { parameters: { dimension: d } }) });
			return { data: data.output?.embeddings };
		}
		case 'ollama': return ordered((await send({ model: id, input })).embeddings);
		case 'openai': {
			const url = new URL(route.endpoint);
			const voyage = url.hostname === 'api.voyageai.com' || (providerId === 'fireworks' && /voyage-/u.test(model));
			const purpose = voyage ? { input_type: query ? 'query' : 'document' }
				: providerId === 'nvidia' ? { input_type: query ? 'query' : 'passage' } : {};
			const dimension = providerId === 'mistral' || voyage ? { output_dimension: d } : { dimensions: d };
			return send({ model: id, input, ...purpose, ...(d && dimension) });
		}
	}
}

export async function providerEmbeddings(request: EmbeddingInput, connection: ModelConnection,
	credentials: Pick<CredentialStore, 'read'>, fetcher: Transport['fetch'], configured?: EmbeddingOptions): Promise<Float32Array[]> {
	const { providerId, model, input, signal } = request;
	signal.throwIfAborted();
	if (!input.length || input.some(text => !text.trim())) throw new EmbeddingValidationError('Empty embedding input.');
	const options = embeddingOptions(providerId, model, configured, connection.baseUrl);
	if (configured?.deployment && !options.deployment) throw new EmbeddingValidationError('Invalid embedding deployment.');
	if (configured?.dimensions !== undefined && !options.dimensions) throw new EmbeddingValidationError('Unsupported embedding dimension.');
	let resolved = connection;
	if (['azure', 'google-vertex', 'amazon-bedrock', 'cloudflare-workers-ai', 'cloudflare-ai-gateway'].includes(providerId)) {
		const stored = await credentials.read(providerId, { signal });
		resolved = embeddingConnection(providerId, connection, options, embeddingResources(providerId, stored?.type === 'api_key' ? stored.env : undefined));
	}
	if (connection.gatewayId && connection.gatewayId !== resolved.gatewayId) throw new EmbeddingValidationError('Embedding gateway changed.');
	const route = embeddingRoute(providerId, model, resolved, options);
	if (!route) throw new EmbeddingValidationError('Unsupported embedding connection.');
	if (providerId === 'opencode-go' && (route.endpoint !== goEndpoint || !goEmbeddingModels.includes(model) || options.deployment)) {
		throw new EmbeddingValidationError('Unsupported Go embedding model or endpoint.');
	}
	const profile = embeddingProfile(providerId, model, connection.baseUrl);
	const size = Math.min(options.batchSize ?? 8, profile.batchLimit);
	const rows: Float32Array[] = [];
	let expected = request.dimensions ?? options.dimensions;
	for (let start = 0; start < input.length;) {
		const batch = embeddingBatch(model, request.query, input.slice(start, start + size), profile.totalLimit);
		start += batch.length;
		const reply = await inferBatch(request, route, batch, options, payload => {
			const send = (meter: EmbeddingMeter) => post(request, route, batch, payload, credentials, fetcher, options.timeoutSeconds ?? 60, meter);
			return !route.local && request.control ? request.control(batch, signal, () => request.authorize?.(route.endpoint), send) : send({});
		});
		const vectors = normalizeResponse(reply, batch.length, expected);
		expected ??= vectors[0]!.length;
		rows.push(...vectors);
	}
	return rows;
}

export function normalizeResponse(payload: unknown, count: number, dimensions?: number): Float32Array[] {
	const data = (payload as { data?: { index: number; embedding: unknown }[] })?.data;
	if (!Array.isArray(data) || data.length !== count || data.some(row => !Number.isInteger(row?.index))) throw new EmbeddingValidationError('Incomplete embedding batch.');
	return data.slice().sort((a, b) => a.index - b.index).map(({ index, embedding }, i) => {
		if (index !== i || !Array.isArray(embedding) || embedding.length < 2 || embedding.length > 8192
			|| !embedding.every(n => typeof n === 'number' && Number.isFinite(n))) throw new EmbeddingValidationError('Invalid embedding.');
		dimensions ??= embedding.length;
		const norm = Math.hypot(...(embedding as number[]));
		if (!norm || !Number.isFinite(norm) || dimensions !== embedding.length) throw new EmbeddingValidationError('Embedding dimensions changed.');
		return Float32Array.from(embedding, n => n / norm);
	});
}
