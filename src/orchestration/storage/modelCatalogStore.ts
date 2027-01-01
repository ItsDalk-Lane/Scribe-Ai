import { isQwenPayg } from '../../communication/embeddingProfiles';
import { supplementEmbeddings } from '../../communication/embeddingCatalog';
import { isVolcengineSubscriptionProvider } from '../../communication/extraProviders';
import { REASONING_CATALOG_FIELDS } from '../settings/thinking';
import { documentedModelDetails, mergeModelCatalogDetails, sourceModelCatalogDetails, stripProtocolCatalogDetails,
	stripProtocolCatalogMap } from '../../communication/modelCatalog';
import { openCodeConnection } from '../../communication/openCodeModels';
import type { ModelCatalogDetails, ModelCatalogEvidence, ModelCatalogField, ModelCatalogResult, ModelProviderInfo, ModelService, ProviderModelDetails,
	ScribeSettings } from '../../types';

export type Catalog = ModelCatalogResult & { baseUrl?: string };
type CatalogSettings = Pick<ScribeSettings, 'customProviders' | 'communication' | 'providerModelDetails'>;
export type CatalogConnection = { baseUrl?: string; credentialId?: string; protocol?: string };
type CatalogReader = Pick<ModelService, 'listProviderModels' | 'listCustomModels'>;
const sourcePriority: Record<Catalog['source'], number> = { provider: 4, docs: 3, pi: 2, 'models.dev': 1, bundled: 0 };

export interface ModelCatalogStore {
	/** Active connection only. Reads local catalog metadata without network or credential access. */
	snapshot(provider: ModelProviderInfo): Catalog | undefined;
	read(providerId: string, baseUrl?: string, credentialId?: string, protocol?: string): Promise<Catalog | undefined>;
	fetchConnection(provider: ModelProviderInfo, options: CatalogConnection, models: CatalogReader, signal: AbortSignal): Promise<Catalog | undefined>;
	rememberConnection(provider: ModelProviderInfo, options: CatalogConnection, result: Catalog): Promise<void>;
	details(providerId: string, model: string, baseUrl?: string): ModelCatalogDetails | undefined;
	protocol(providerId: string, model: string, credentialId?: string): string | undefined;
	subscribeProtocols(listener: () => void): () => void;
	clearSettings(): void;
	dispose(): void;
}

function address(value?: string): string {
	const trimmed = value?.trim() ?? '';
	return (URL.parse(trimmed)?.href ?? trimmed).replace(/\/+$/u, '');
}

export function catalogConnectionKey({ baseUrl, credentialId, protocol }: CatalogConnection): string {
	return JSON.stringify([address(baseUrl), credentialId || '', protocol || '']);
}

export function catalogConnection(settings: CatalogSettings, provider: ModelProviderInfo): CatalogConnection {
	const custom = settings.customProviders[provider.id];
	const base = address(settings.communication.baseUrls[provider.id] || custom?.baseUrl);
	const protocol = settings.communication.protocols[provider.id] || custom?.protocol;
	return {
		baseUrl: custom || (base && base !== address(provider.baseUrl)) ? base : undefined,
		credentialId: settings.communication.credentialIds[provider.id],
		protocol: custom || protocol !== provider.protocol ? protocol : undefined,
	};
}

/** 保存的资料在同地址同协议下完整沿用；同地址切换协议时仅沿用模型固有规格（Layer A）。 */
function routeKey({ baseUrl, protocol }: CatalogConnection): string {
	return catalogConnectionKey({ baseUrl, protocol });
}

function connectionBaseAddress(encoded: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(encoded);
		return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : undefined;
	} catch {
		return undefined;
	}
}

function savedDetails(settings: CatalogSettings, providerId: string, connection: CatalogConnection): ProviderModelDetails | undefined {
	const saved = settings.providerModelDetails?.[providerId];
	if (!saved) return undefined;
	if (saved.connection === routeKey(connection)) return saved;
	if (connectionBaseAddress(saved.connection) !== address(connection.baseUrl)) return undefined;
	const models = Object.fromEntries(Object.entries(saved.models).flatMap(([model, entry]) => {
		const intrinsic = stripProtocolCatalogDetails(entry);
		return intrinsic ? [[model, intrinsic]] : [];
	}));
	return Object.keys(models).length ? { ...saved, models } : undefined;
}

/** 记住目录确认的资料：按确定优先级保留所有已裁决字段与来源标记，不因来源分歧删除字段。 */
function confirmedFacts(details?: ModelCatalogDetails): ModelCatalogDetails | undefined {
	if (!details) return undefined;
	const { evidence, ...facts } = details;
	const keptEntries = Object.entries(facts).filter(([, value]) => value !== undefined);
	if (!keptEntries.length) return undefined;
	const cleanedEvidence: Partial<Record<ModelCatalogField, ModelCatalogEvidence>> = {};
	if (evidence) {
		for (const [field] of keptEntries) {
			const mark = evidence[field as ModelCatalogField];
			if (mark?.source) {
				cleanedEvidence[field as ModelCatalogField] = {
					source: mark.source,
					...(mark.checkedAt && { checkedAt: mark.checkedAt }),
					...(mark.effortRoute && { effortRoute: mark.effortRoute }),
					...(mark.conflict && REASONING_CATALOG_FIELDS.has(field) && { conflict: true }),
				};
			}
		}
	}
	return {
		...Object.fromEntries(keptEntries),
		...(Object.keys(cleanedEvidence).length && { evidence: cleanedEvidence }),
	};
}

/** 一次成功的在线刷新整体替换档位声明，不能把旧默认值与新选项拼成从未存在的配置。 */
function withoutEffortFacts(previous: ModelCatalogDetails, source: Catalog['source']): ModelCatalogDetails {
	const current = { ...previous, evidence: { ...previous.evidence } };
	for (const key of ['supportedEfforts', 'defaultEffort', 'reportedThinkingLevels', 'lmStudioReasoningOff'] as const) {
		// 仅刷新到公共目录时，清除旧的公共补充资料，保留本连接自身上次确认的声明。
		if (source !== 'provider' && (!current.evidence[key]?.effortRoute || current.evidence[key]?.source === 'provider')) continue;
		delete current[key];
		delete current.evidence[key];
	}
	return current;
}

/** 保存服务商时记下在线目录为已添加模型确认的资料；没有新目录或切换协议时沿用同地址下已记住的固有资料。 */
export function rememberModelDetails(settings: CatalogSettings, provider: ModelProviderInfo, models: readonly string[],
	source: Catalog['source'] | undefined, details?: ReadonlyMap<string, ModelCatalogDetails | undefined>): void {
	const current = catalogConnection(settings, provider);
	const connection = routeKey(current);
	const previous = savedDetails(settings, provider.id, current);
	const previousMap = previous ? new Map(Object.entries(previous.models)) : undefined;
	const saved = Object.fromEntries(models.flatMap((model) => {
		const original = previousMap?.get(model);
		const prev = original && details && source && source !== 'bundled' ? withoutEffortFacts(original, source) : original;
		const incoming = details ? confirmedFacts(details.get(model)) : undefined;
		if (incoming && prev) {
			const combined = mergeModelCatalogDetails(
				new Map([[model, prev]]),
				new Map([[model, incoming]]),
			).get(model);
			const confirmed = confirmedFacts(combined);
			return confirmed ? [[model, confirmed]] : [];
		}
		const chosen = incoming ?? (prev && confirmedFacts(prev));
		return chosen ? [[model, chosen]] : [];
	}));
	if (Object.keys(saved).length) {
		(settings.providerModelDetails ??= {})[provider.id] = { connection, source: source ?? previous?.source ?? 'bundled', models: saved };
	} else delete settings.providerModelDetails?.[provider.id];
}

export async function queryCatalog(provider: ModelProviderInfo, options: CatalogConnection, models: CatalogReader,
	signal: AbortSignal, refresh?: 'manual'): Promise<Catalog | undefined> {
	if (options.baseUrl === '') return;
	if (options.baseUrl) return { ...await models.listCustomModels(provider.id, options.baseUrl, signal), source: 'provider' };
	if (options.protocol && isVolcengineSubscriptionProvider(provider.id)) return;
	return models.listProviderModels(provider.id, signal, refresh);
}

function bundledCatalog(provider: ModelProviderInfo): Catalog {
	const details = new Map<string, ModelCatalogDetails>(provider.models.map((model) => [model.id, {
		type: 'text', contextWindow: model.contextWindow || undefined, maxTokens: model.maxTokens || undefined,
		reasoning: model.reasoning, thinkingLevels: model.thinkingLevels, inputModalities: model.input, outputModalities: ['text'],
	}]));
	for (const [id, type] of provider.nonChatModelTypes ?? []) if (!details.has(id)) details.set(id, { type });
	return supplementEmbeddings(provider.id, provider.baseUrl, { source: 'bundled', models: provider.models.map(({ id }) => id),
		details: mergeModelCatalogDetails(details, documentedModelDetails(provider.id)) });
}

export function createModelCatalogStore(settings: CatalogSettings, models: Pick<ModelService, 'providers'>): ModelCatalogStore {
	type Entry = { providerId: string; options: CatalogConnection; result: Catalog; order: number };
	let epoch = new AbortController();
	let fetched = new WeakMap<Catalog, Entry>();
	let sequence = 0;
	const catalogs = new Map<string, Entry>();
	const listeners = new Set<() => void>();
	let disposed = false;
	// Model resolution and each dispatch guard consult the catalog. Built-in provider
	// metadata is immutable for this service, so do not reconstruct every provider per batch.
	const providers = new Map<string, ModelProviderInfo>();
	const providerById = (id: string) => {
		if (settings.customProviders[id]) {
			const entry = settings.customProviders[id];
			const cached = providers.get(id);
			if (cached?.baseUrl === entry.baseUrl && cached.protocol === entry.protocol) return cached;
		} else if (providers.has(id)) return providers.get(id);
		const match = models.providers().find(provider => provider.id === id);
		if (match) providers.set(id, match);
		return match;
	};
	const match = (entry: Entry, current: CatalogConnection) => {
		if (catalogConnectionKey(entry.options) === catalogConnectionKey(current)) return true;
		const base = address(entry.options.baseUrl);
		return Boolean(base && entry.result.baseUrl === base + '/v1'
			&& catalogConnectionKey({ ...entry.options, baseUrl: entry.result.baseUrl }) === catalogConnectionKey(current));
	};
	const find = (id: string, options: CatalogConnection) => {
		const entry = catalogs.get(id);
		return entry && match(entry, options) ? entry : undefined;
	};
	const notify = () => {
		for (const listener of listeners) {
			try { listener(); } catch { /* 目录变更与界面重绘分开。 */ }
		}
	};
	const publish = (provider: ModelProviderInfo, entry: Entry) => {
		if ((catalogs.get(provider.id)?.order ?? 0) >= entry.order || !match(entry, catalogConnection(settings, provider))) return;
		catalogs.set(provider.id, entry);
		notify();
	};
	const clearSettings = () => {
		epoch.abort();
		epoch = new AbortController();
		fetched = new WeakMap();
		const changed = catalogs.size > 0;
		catalogs.clear();
		if (changed) notify();
	};
	const resolveLocal = (provider: ModelProviderInfo, selected: CatalogConnection) => {
		const id = provider.id;
		const live = find(id, selected)?.result;
		// 没有在线目录时用保存时记下的资料补齐，新目录到达后以新目录为准；切换协议时仍可提供内置固有规格。
		if (live) return live;
		const offline = selected.baseUrl === undefined && !settings.customProviders[id] ? bundledCatalog(provider) : undefined;
		if (offline && selected.protocol) offline.details = stripProtocolCatalogMap(offline.details);
		// 官方分区地址的型号与默认区域可能不同。只补充该区域已确认的嵌入候选。
		const region = selected.baseUrl && isQwenPayg(id) && !settings.customProviders[id]
			? supplementEmbeddings(id, selected.baseUrl, { source: 'docs', models: [] }) : undefined;
		const local = region?.specializedModels?.length ? region : offline;
		const saved = savedDetails(settings, id, selected);
		if (!saved) return local;
		const details = mergeModelCatalogDetails(local?.details, new Map(Object.entries(saved.models)));
		return { ...(local ?? { models: [], source: saved.source, stale: true as const }), details };
	};
	return {
		snapshot: provider => resolveLocal(provider, catalogConnection(settings, provider)),
		async read(id, baseUrl, credentialId, protocol) {
			const provider = providerById(id);
			if (!provider) return;
			return resolveLocal(provider, { baseUrl, credentialId, protocol: protocol ?? catalogConnection(settings, provider).protocol });
		},
		async fetchConnection(provider, options, reader, requestSignal) {
			if (disposed) return;
			const signal = AbortSignal.any([epoch.signal, requestSignal]);
			signal.throwIfAborted();
			const order = ++sequence;
			const incoming = await queryCatalog(provider, options, reader, signal, 'manual').catch(() => undefined);
			signal.throwIfAborted();
			const known = find(provider.id, options)?.result;
			if (!incoming && !known) return;
			const keepPrevious = known && (!incoming || sourcePriority[known.source] > sourcePriority[incoming.source]);
			const base = keepPrevious ? { ...known, stale: true as const } : incoming;
			if (!base) return;
			const checkedAt = new Date().toISOString();
			const saved = savedDetails(settings, provider.id, options);
			const notices = incoming?.notices ?? base.notices;
			const previous = mergeModelCatalogDetails(saved && new Map(Object.entries(saved.models)), known?.details);
			if (incoming?.details && incoming.source !== 'bundled') {
				for (const [model, facts] of previous) previous.set(model, withoutEffortFacts(facts, incoming.source));
			}
			const result = {
				...base, updatedAt: keepPrevious ? base.updatedAt : checkedAt,
				...(notices?.length && { notices }),
				details: mergeModelCatalogDetails(previous,
					incoming && sourceModelCatalogDetails(incoming.details, incoming.source, checkedAt)),
			};
			// An explicit withdrawal outlives a failed refresh or a fallback to the published catalog.
			// Only a live response for this connection can make the ID available again.
			const unavailable = new Set(known?.unavailable);
			if (incoming?.source === 'provider') {
				for (const id of unavailable) {
					const entry = incoming.details?.get(id);
					if (incoming.models.includes(id) || entry?.type && (!entry.evidence?.type || entry.evidence.type.source === 'provider')) unavailable.delete(id);
				}
			}
			for (const id of incoming?.unavailable ?? []) unavailable.add(id);
			result.unavailable = unavailable.size ? [...unavailable] : undefined;
			if (incoming?.embeddingNotice === 'partial' && known) {
				result.specializedModels = [...new Set([...result.specializedModels ?? [],
					...[...known.details ?? []].filter(([, entry]) => entry.type === 'embedding').map(([id]) => id)])];
			}
			if (unavailable.size) {
				for (const id of unavailable) result.details.delete(id);
				result.models = result.models.filter(id => !unavailable.has(id));
				result.specializedModels = result.specializedModels?.filter(id => !unavailable.has(id));
			}
			const entry = { providerId: provider.id, options, result, order };
			fetched.set(result, entry);
			publish(provider, entry);
			return result;
		},
		async rememberConnection(provider, options, result) {
			const entry = fetched.get(result);
			if (entry?.providerId === provider.id && match(entry, options)) publish(provider, entry);
		},
		details(id, model, baseUrl) {
			const provider = providerById(id);
			if (!provider) return;
			const current = { ...catalogConnection(settings, provider), baseUrl };
			const live = find(id, current)?.result;
			return live ? live.details?.get(model) : savedDetails(settings, id, current)?.models[model];
		},
		protocol(id, model, credentialId = settings.communication.credentialIds[id]) {
			const provider = providerById(id);
			if (!provider) return;
			const current = { ...catalogConnection(settings, provider), credentialId };
			if (current.baseUrl !== undefined || current.protocol) return;
			const live = find(id, current)?.result;
			const details = live ? live.details?.get(model) : savedDetails(settings, id, current)?.models[model];
			return openCodeConnection(id, details?.connectionProtocol)?.api;
		},
		subscribeProtocols(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		clearSettings,
		dispose() {
			disposed = true;
			listeners.clear();
			clearSettings();
		},
	};
}
