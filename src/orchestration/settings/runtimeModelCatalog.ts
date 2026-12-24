import { isOpenCodeProvider, openCodeConnection } from '../../communication/openCodeModels';
import { AsyncScope } from '../../runtime/asyncScope';
import type { ModelCatalogDetails, ModelProviderInfo, ModelService, ScribeSettings } from '../../types';
import { catalogConnection, catalogConnectionKey, queryCatalog } from '../storage/modelCatalogStore';

export function createRuntimeModelCatalog(settings: ScribeSettings, models: () => ModelService,
	localDetails?: (providerId: string, model: string, baseUrl?: string) => ModelCatalogDetails | undefined) {
	type Selection = { providerId: string; model: string };
	type Prepared = { provider: ModelProviderInfo; connection: string; details?: ModelCatalogDetails; protocol?: string };
	type Scope = { prepared: Map<string, Prepared>; pending: Map<string, Promise<void>>; users: number };
	const scope = new AsyncScope<Scope>();
	const key = ({ providerId, model }: Selection) => JSON.stringify([providerId, model]);

	function lookup(providerId: string, model: string, baseUrl?: string, checkBase = false): Prepared | undefined {
		const result = scope.getStore()?.prepared.get(key({ providerId, model }));
		if (!result) return;
		const current = catalogConnection(settings, result.provider);
		if (result.connection !== catalogConnectionKey(checkBase ? { ...current, baseUrl } : current)) return;
		return result;
	}

	async function withPreparedModels<T>(work: () => Promise<T>): Promise<T> {
		const use = async (current: Scope) => {
			current.users++;
			try { return await work(); }
			finally {
				if (--current.users === 0) {
					current.prepared.clear();
					current.pending.clear();
				}
			}
		};
		const parent = scope.getStore();
		if (parent?.users) return use(parent);
		const current: Scope = { prepared: new Map(), pending: new Map(), users: 0 };
		return scope.run(current, () => use(current));
	}

	async function prepareModel(selection: Selection, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		const current = scope.getStore();
		if (!current?.users || lookup(selection.providerId, selection.model)) return;
		const { providerId, model } = selection;
		const service = models();
		const provider = service.providers().find((item) => item.id === providerId);
		if (!provider) return;
		const connection = catalogConnection(settings, provider);
		const binding = catalogConnectionKey(connection);
		const taskKey = key(selection);
		const existing = current.pending.get(taskKey);
		if (existing) {
			await existing;
			signal?.throwIfAborted();
			return;
		}
		const load = async () => {
			const override = settings.modelOverrides[providerId]?.[model];
			const known = provider.models.some(({ id }) => id === model) || provider.nonChatModelTypes?.has(model);
			// 本地已有资料（内置模型或用户已配置）就直接发送，不在每次发送前联网核对，避免拖慢首条消息显示；
			// 只有本地没有资料、或本地定不了接口协议（OpenCode 未知模型）时才联网核对。
			const mustVerify = isOpenCodeProvider(providerId) && !known && !override?.protocol?.trim() && !connection.protocol;
			if (!mustVerify && (known || override)) {
				// 用户可能只改了长度上限。同一连接已有的能力记录也要随任务保留，避免发送时丢失协议参数。
				const details = localDetails?.(providerId, model, connection.baseUrl);
				current.prepared.set(taskKey, { provider, connection: binding, details });
				return;
			}
			const requestSignal = signal ?? new AbortController().signal;
			const catalog = await queryCatalog(provider, connection, service, requestSignal).catch(() => undefined);
			requestSignal.throwIfAborted();
			if (!current.users) throw new Error('模型任务已结束。');
			if (binding !== catalogConnectionKey(catalogConnection(settings, provider))) {
				throw new Error('查询模型资料期间连接已变更，请重新提交。');
			}
			const details = catalog?.details?.get(model);
			const protocol = !connection.baseUrl && !connection.protocol
				? openCodeConnection(providerId, details?.connectionProtocol)?.api : undefined;
			if (isOpenCodeProvider(providerId) && !known && !protocol && !override?.protocol?.trim() && !connection.protocol) {
				throw new Error('无法确认所选 OpenCode 模型的 API 协议，请在模型配置中明确选择后重试。');
			}
			current.prepared.set(taskKey, { provider, connection: binding, details, protocol });
		};
		const task = load();
		current.pending.set(taskKey, task);
		try { await task; }
		finally { if (current.pending.get(taskKey) === task) current.pending.delete(taskKey); }
	}

	return {
		active: () => scope.getStore() !== undefined,
		withPreparedModels,
		prepareModel,
		details: (id: string, model: string, baseUrl?: string) => {
			const prepared = lookup(id, model, baseUrl, true);
			if (prepared) return prepared.details;
			// An agent prepares the chat model. Recall in that same task also needs the saved embedding connection.
			if (!scope.getStore()?.users || settings.providerModelDetails?.[id]?.models[model]?.type !== 'embedding') return;
			const embedding = localDetails?.(id, model, baseUrl);
			return embedding?.type === 'embedding' ? embedding : undefined;
		},
		protocol: (id: string, model: string) => lookup(id, model)?.protocol,
	};
}
