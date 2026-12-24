import { mediaAdapters } from '../communication/mediaRegistry';
import { AGENT_PLAN_PROVIDER_ID, CONFIGURED_MODEL_TYPES, confirmedCatalogModelType, isModelOffered, knownMediaModelType,
	MEDIA_MODELS } from '../orchestration/settings/mediaSettings';
import type { ConfiguredModelType, ModelProviderInfo, ScribeSettings } from '../types';
import type { ModelCatalogStore } from '../orchestration/storage/modelCatalogStore';
import type { ProviderGroup } from './providerGroups';
import { modelCatalogAddress, modelDetailsForConnection } from './modelCapabilityIcons';

type Connection = Parameters<typeof modelDetailsForConnection>[2];
type Choice = { model: string; type: ConfiguredModelType };

/** The same eligible models feed the provider search and the model picker. Never infer capabilities from a search term. */
export function modelChoices(provider: ModelProviderInfo, connection: Connection, selected: readonly string[], custom?: Iterable<string>) {
	const { catalog } = connection;
	const special = catalog?.specializedModels ?? [...catalog?.details ?? []]
		.flatMap(([id, { type }]) => type && type !== 'text' ? [id] : []);
	const explicit = new Set([...selected, ...(catalog?.models ?? []), ...(catalog && custom ? custom : [])]);
	const ids = new Set([
		...explicit, ...special,
		...(provider.id === AGENT_PLAN_PROVIDER_ID ? Object.values(MEDIA_MODELS).flat() : []),
		...mediaAdapters.flatMap(adapter => adapter.providerId === provider.id ? adapter.models : []),
	]);
	const withdrawn = new Set(catalog?.unavailable);
	const specialized = new Set(special);
	return [...ids].flatMap(model => {
		if (withdrawn.has(model) && !selected.includes(model)) return [];
		const evidence = modelDetailsForConnection(provider, model, connection);
		const confirmed = knownMediaModelType(provider.id, model) ?? confirmedCatalogModelType(evidence.details, evidence.bundled);
		if (specialized.has(model) && !explicit.has(model) && (!confirmed || confirmed === 'text')) return [];
		if (!isModelOffered(provider.id, model, confirmed)) return [];
		return [{ model, evidence, type: confirmed ?? evidence.override?.type ?? 'text' }];
	});
}

export const normalizeSearch = (query: string) => query.normalize('NFKC').trim().toLowerCase();

const embeddingTerms = /^(?:(?:文本|文字|语义|語義)?(?:嵌入|向量化?|嵌入向量化?|向量嵌入)(?:模型|服务|服務)?|(?:text )?(?:embed(?:dings?)?|vectors?)(?:[- ]?models?|模型)?)$/u;
function matchesModel(item: Choice, query: string) {
	if (!query) return true;
	if (embeddingTerms.test(query)) return item.type === 'embedding';
	const id = normalizeSearch(item.model);
	return query.split(/\s+/u).every(part => id.includes(part) || (item.type === 'embedding' && embeddingTerms.test(part)));
}

/** Search all types before choosing a tab. The user's explicit tab survives clearing the query. */
export function searchModelChoices<T extends Choice>(items: T[], query: string, preferred: ConfiguredModelType) {
	const normalized = normalizeSearch(query);
	const matches = items.filter(item => matchesModel(item, normalized));
	const populated = new Set((matches.length ? matches : items).map(item => item.type));
	const types = CONFIGURED_MODEL_TYPES.filter(type => populated.has(type));
	const exact = normalized && matches.find(item => normalizeSearch(item.model) === normalized);
	const activeType = exact ? exact.type : types.includes(preferred) ? preferred : types[0];
	return { types, activeType, visible: matches.filter(item => item.type === activeType) };
}

// A live directory or a dedicated deployment is required for these connections.
// Show the entry point for a capability search, never fabricate a model ID.
export function embeddingDiscovery(providerId: string) {
	switch (providerId) {
		case 'openrouter':
		case 'opencode':
		case 'opencode-go':
		case 'vercel-ai-gateway': return 'fetch';
		case 'baseten': return 'deployment';
		case 'together': return 'account';
		default: return undefined;
	}
}

export function isEmbeddingSearch(query: string) {
	return embeddingTerms.test(query) || /embed|嵌入|向量|(?:^|\/)bge-/u.test(query);
}

/** Search settings-local snapshots. Typing must never initiate provider requests or read a credential. */
export function providerSearch(settings: ScribeSettings, store: ModelCatalogStore) {
	const cache = new Map<string, Choice[]>();
	function choices(provider: ModelProviderInfo) {
		const { id } = provider;
		const cached = cache.get(id);
		if (cached) return cached;
		const baseUrl = settings.communication.baseUrls[id] ?? provider.baseUrl;
		const catalog = store.snapshot?.(provider);
		const rows = modelChoices(provider, {
			baseUrl, catalog, catalogAddress: modelCatalogAddress(provider, baseUrl, false),
			protocol: settings.communication.protocols[id] ?? provider.protocol,
			overrides: settings.modelOverrides[id],
		}, settings.providerModels[id] ?? []);
		const result = rows.map(({ model, type }) => ({ model, type }));
		if (!catalog && !settings.communication.baseUrls[id]) {
			for (const model of provider.models) result.push({ model: model.id, type: 'text' });
		}
		cache.set(id, result);
		return result;
	}
	return {
		clear: () => cache.clear(),
		find(group: ProviderGroup, query: string) {
			const first = group.providers[0];
			if (!first) return;
			const label = normalizeSearch(group.label);
			if (!query || label.includes(query)) return { provider: first };
			const exact = group.providers.find(provider => provider.id === query || normalizeSearch(provider.label) === query);
			if (exact) return { provider: exact };
			const prefix = query.split(/\s+/u)[0]!;
			const suffix = query.slice(prefix.length).trim();
			let fallback: { provider: ModelProviderInfo; initialModelQuery?: string } | undefined;
			for (const provider of group.providers) {
				const name = normalizeSearch(provider.label);
				if (provider.id.includes(query) || name.includes(query)) return { provider };
				const term = suffix && (name.includes(prefix) || label.includes(prefix) || provider.id.includes(prefix)) ? suffix
					: query.startsWith(label) && isEmbeddingSearch(query.slice(label.length)) ? query.slice(label.length).trim() : query;
				const selection = choices(provider).filter(item => matchesModel(item, term));
				const embeddings = selection.filter(item => item.type === 'embedding');
				if (embeddings.length && (isEmbeddingSearch(term) || selection.length === embeddings.length
					|| embeddings.some(item => normalizeSearch(item.model) === term))) {
					return { provider, initialModelQuery: term };
				}
				if (selection.length) fallback ??= { provider: first };
				if (embeddingTerms.test(term) && embeddingDiscovery(provider.id)) fallback ??= { provider, initialModelQuery: term };
			}
			return fallback;
		},
	};
}
