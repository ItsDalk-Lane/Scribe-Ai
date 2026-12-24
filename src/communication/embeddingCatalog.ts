import type { ModelCatalogDetails, ModelCatalogResult, Transport } from '../types';
import { isEmbeddingSubscription } from './embeddingPolicy';
import { embeddingCandidates, isQwenPayg } from './embeddingProfiles';
import { fetchCatalogJson, fetchModelList } from './modelCatalog';

/** A supplemental catalog must not change chat eligibility, addresses or credentials. */
export function mergeEmbeddingCatalog(base: ModelCatalogResult, extra: ModelCatalogResult | undefined): ModelCatalogResult {
	const details = new Map(base.details);
	const unavailable = new Set([...base.unavailable ?? [], ...extra?.unavailable ?? []]);
	for (const [id, row] of extra?.details ?? []) {
		if (unavailable.has(id) || row.type !== 'embedding' || base.models.includes(id) || details.get(id)?.type === 'text') continue;
		details.set(id, { ...details.get(id), ...row });
	}
	for (const id of unavailable) details.delete(id);
	return { ...base, details, models: base.models.filter(id => !unavailable.has(id)),
		...(base.specializedModels && { specializedModels: [...details].filter(([, v]) => v.type && v.type !== 'text').map(([id]) => id) }),
		...(unavailable.size && { unavailable: [...unavailable] }),
		...(!extra && { partial: true, embeddingNotice: 'partial' as const }) };
}

export function supplementEmbeddings(provider: string, address: string, result: ModelCatalogResult, official?: ModelCatalogResult): ModelCatalogResult {
	const details = new Map(result.details);
	const blocked = new Set([...result.unavailable ?? [], ...official?.unavailable ?? []]);
	const special = new Set(result.specializedModels ?? [...details].filter(([, row]) => row.type && row.type !== 'text').map(([id]) => id));
	const notice = official?.embeddingNotice ?? result.embeddingNotice;
	const hasEmbeddings = [...special].some(id => !blocked.has(id) && details.get(id)?.type === 'embedding');
	const candidates = embeddingCandidates(provider, address);
	// Providers with incomplete general-purpose catalogs also publish separate model tables.
	if (!hasEmbeddings || provider === 'opencode-go' || isQwenPayg(provider) || provider === 'zai-payg-cn' || provider === 'google-vertex') {
		for (const id of candidates) {
			if (blocked.has(id) || details.get(id)?.type && details.get(id)?.type !== 'embedding') continue;
			if (result.models.includes(id)) continue;
			if (!details.get(id)?.type) details.set(id, { type: 'embedding', inputModalities: ['text'],
				evidence: { type: { source: 'docs' }, inputModalities: { source: 'docs' } } });
			special.add(id);
		}
	}
	for (const id of blocked) {
		special.delete(id);
		details.delete(id);
	}
	const status = isEmbeddingSubscription(provider) && provider !== 'opencode-go' && !hasEmbeddings ? 'subscription' : notice;
	return { ...result, details, models: result.models.filter(id => !blocked.has(id)),
		...((special.size || result.specializedModels) && { specializedModels: [...special] }),
		...(status && { embeddingNotice: status }), ...(blocked.size && { unavailable: [...blocked] }) };
}

export async function readIndependentEmbeddings(provider: string, fetch: Transport['fetch'], signal: AbortSignal): Promise<ModelCatalogResult> {
	if (provider === 'openrouter') {
		const url = new URL('https://openrouter.ai/api/v1/embeddings/models');
		const list = await fetchModelList(fetch, url, {}, signal, provider);
		// Older versions of this endpoint return only IDs, without type or modalities.
		const details = new Map<string, ModelCatalogDetails>();
		for (const [id, row] of list.details ?? []) {
			if (!row.type || row.type === 'embedding') details.set(id, { ...row, type: 'embedding', connectionProtocol: 'openai-completions' });
		}
		return { ...list, models: [], details };
	}

	// The general HF OpenAI directory mostly lists chat. Verify a live mapping for each
	// individual model, since the Hub also returns classifiers for this pipeline tag.
	const url = new URL('https://huggingface.co/api/models?inference_provider=all&pipeline_tag=feature-extraction&expand=inferenceProviderMapping&limit=1000');
	const page = await fetchCatalogJson(fetch, url, { accept: 'application/json' }, signal);
	if (!Array.isArray(page)) throw new Error('Invalid Hugging Face model list.');
	const details = new Map<string, ModelCatalogDetails>();
	for (const row of page as { id?: unknown; inferenceProviderMapping?: unknown }[]) {
		if (typeof row?.id !== 'string' || !row.id.trim() || !row.inferenceProviderMapping) continue;
		const entries = Object.values(row.inferenceProviderMapping as Record<string, { task?: string; status?: string }>);
		if (!entries.some(mapping => mapping?.status === 'live' && ['feature-extraction', 'embeddings'].includes(mapping.task ?? ''))) continue;
		if (/rerank/iu.test(row.id)) continue;
		details.set(row.id, { type: 'embedding', connectionProtocol: 'openai-completions' });
	}
	return { models: [], source: 'provider', details };
}
