import type { MemoryV2Context } from './types';
import type { ModelService, ScribeSettings } from '../../types';
import { normalizeMemoryV2Settings, type MemoryV2PluginSettings } from './settings';

export type MemoryV2RuntimeMode = 'legacy' | 'v2';

/** 默认只装配 V2。旧版配置仅供只读导入和停用识别。 */
export function resolveMemoryRuntime(settings: Pick<ScribeSettings, 'memoryV2'> | undefined): MemoryV2RuntimeMode {
	return normalizeMemoryV2Settings(settings?.memoryV2).runtime;
}

/** 从 V2 回退到旧管线时置位的只读停用标记：旧写入、旧调度与旧模型授权都不得隐式恢复。 */
export function memoryRolledBackFromV2(settings: Pick<ScribeSettings, 'memoryV2'> | undefined): boolean {
	return resolveMemoryRuntime(settings) === 'legacy';
}

export type MemoryPipeline = MemoryV2RuntimeMode | 'disabled';

/** 配置仍可显示旧版选择，但从 V2 回退的实例没有可写内核。 */
export function selectedMemoryPipeline(settings: Pick<ScribeSettings, 'memoryV2'> | undefined): MemoryPipeline {
	const config = settings?.memoryV2;
	return config?.runtime === 'v2' || (config?.runtime === undefined && !config?.rolledBackFromV2) ? 'v2' : 'disabled';
}

export function routeMemoryRuntime<TLegacy, TV2>(
	settings: Pick<ScribeSettings, 'memoryV2'> | undefined,
	builders: { legacy: () => TLegacy; v2: () => TV2 },
): { mode: 'legacy'; value: TLegacy } | { mode: 'v2'; value: TV2 } | { mode: 'disabled'; value: undefined } {
	const selected = selectedMemoryPipeline(settings);
	if (selected === 'disabled') return { mode: 'disabled', value: undefined };
	return { mode: 'v2', value: builders.v2() };
}

export type MemoryDestination = 'legacy' | 'deep' | 'extract' | 'consolidate' | 'original' | 'vector';
type NarrowOriginal = (main: boolean, deep: boolean) => Promise<void>;

export interface MemoryServiceLifetime {
	accepts(context: MemoryV2Context | undefined): boolean;
	bindOriginalRevocation(revoke: NarrowOriginal): void;
	cancel(purposes: readonly MemoryDestination[]): void;
}

export interface MemoryRuntimeLifecycle {
	active(mode: MemoryV2RuntimeMode): boolean;
	/** 等待插件设置队列期间就阻断旧通道。 */
	reserveOptions(next: MemoryV2PluginSettings): { options: MemoryV2PluginSettings; release: () => void };
	/** 先禁止派发、收回旧授权，再由传入的设置队列写入并公布新配置。 */
	saveOptions(next: MemoryV2PluginSettings, persist: (options: MemoryV2PluginSettings) => Promise<void>): Promise<void>;
	// 已进入插件保存队列的调用方直接提供写入出口，避免等待自身。
	connectionsChanged(writeRevocations?: () => Promise<void>): Promise<void>;
	prepareReactivation(): Promise<void>;
	stop(reason: 'switch' | 'unload'): Promise<void>;
}

/** 与一次服务装配同寿命。重新选择同一版本也不会使已退出的实例复活。 */
export function createMemoryLifetime(settings: Pick<ScribeSettings, 'memoryV2'>, actor?: string) {
	const controlContext: MemoryV2Context = { actor };
	let revokeOriginal: NarrowOriginal | undefined;
	const initial = selectedMemoryPipeline(settings);
	let retired = false;
	const blocked = new Set<MemoryDestination>();
	const reservations = new Map<MemoryDestination, number>();
	const requests = new Map<AbortController, MemoryDestination>();
	const active = (mode: MemoryV2RuntimeMode) => !retired && initial === mode && selectedMemoryPipeline(settings) === mode;
	const scope: MemoryServiceLifetime = {
		accepts: context => context === controlContext || active('v2'),
		bindOriginalRevocation: revoke => { revokeOriginal = revoke; },
		cancel: purposes => {
			for (const [controller, purpose] of requests) if (purposes.includes(purpose)) controller.abort();
		},
	};
	async function narrowOriginal(main: boolean, deep: boolean) {
		if (!revokeOriginal) throw new Error('当前记忆库未连接原文授权管理。');
		await revokeOriginal(main, deep);
	}
	const available = (purpose: MemoryDestination) => active(purpose === 'legacy' ? 'legacy' : 'v2')
		&& !blocked.has(purpose) && !reservations.has(purpose);
	function reserve(purposes: readonly MemoryDestination[]) {
		for (const key of purposes) reservations.set(key, (reservations.get(key) ?? 0) + 1);
		scope.cancel(purposes);
		return () => {
			for (const key of purposes) {
				const count = reservations.get(key) ?? 0;
				if (count > 1) reservations.set(key, count - 1);
				else reservations.delete(key);
			}
		};
	}
	function block(purposes: readonly MemoryDestination[]) {
		for (const purpose of purposes) blocked.add(purpose);
		scope.cancel(purposes);
	}
	function release(purposes: readonly MemoryDestination[]) {
		for (const purpose of purposes) blocked.delete(purpose);
	}
	function retire() {
		retired = true;
		for (const controller of requests.keys()) controller.abort();
	}
	// 传输层或本地工作线程即使不响应取消，也不能接纳迟到的结果。
	async function runScoped<T>(purpose: MemoryDestination, signal: AbortSignal | undefined,
		work: (signal: AbortSignal, ensureActive: () => void) => Promise<T>): Promise<T> {
		const controller = new AbortController();
		const cancel = () => controller.abort(signal?.reason);
		const ensureActive = () => {
			if (controller.signal.aborted || !available(purpose)) {
				throw Object.assign(new Error('记忆任务已停止或接收方已变更。'), { name: 'AbortError' });
			}
		};
		if (signal?.aborted) cancel();
		ensureActive();
		signal?.addEventListener('abort', cancel, { once: true });
		requests.set(controller, purpose);
		try {
			const result = await work(controller.signal, ensureActive);
			ensureActive();
			return result;
		} finally {
			signal?.removeEventListener('abort', cancel);
			requests.delete(controller);
		}
	}
	// 沿用单次通信和计量入口。已实际派发的用量仍交给原账本处理。
	function sender(purpose: MemoryDestination, service: ModelService): ModelService['send'] {
		return (request, onUsage) => runScoped(purpose, request.signal, (signal, ensureActive) => service.send({
			...request, signal,
			onTransmission: async (...args) => {
				ensureActive();
				await request.onTransmission?.(...args);
				ensureActive();
			},
			beforeSend: async (...args) => {
				ensureActive();
				await request.beforeSend?.(...args);
				ensureActive();
			},
		}, onUsage));
	}
	return { initial, active, available, block, release, reserve, retire, runScoped, sender, scope, controlContext, narrowOriginal };
}

/** 通用选项保存不能切换运行时，接收方更改也不能沿用上一模型的原文许可。 */
export function memoryOptionsForSave(current: MemoryV2PluginSettings | undefined, input: MemoryV2PluginSettings): MemoryV2PluginSettings {
	const previous = normalizeMemoryV2Settings(current);
	const options = normalizeMemoryV2Settings({ ...input, runtime: previous.runtime, rolledBackFromV2: previous.rolledBackFromV2 });
	if (previous.consentVersion !== options.consentVersion) {
		// 仍可暂停或收窄授权。新授权必须来自最新页面。
		if (!previous.originalTextAuthorized) delete options.originalTextAuthorized;
		if (options.deep && !previous.deep?.originalTextAuthorized) options.deep.originalTextAuthorized = false;
		if (options.background && !previous.background?.skillsEnabled) options.background.skillsEnabled = false;
	}
	if (options.deep && !sameMemoryModel(previous.deep?.model, options.deep.model)) options.deep.originalTextAuthorized = false;
	if (options.background && !sameMemoryModel(previous.background?.consolidateModel, options.background.consolidateModel)) {
		options.background.skillsEnabled = false;
	}
	return options;
}

type Model = { providerId: string; model: string } | null | undefined;
export function sameMemoryModel(a: Model, b: Model): boolean {
	return a?.providerId === b?.providerId && a?.model === b?.model;
}
