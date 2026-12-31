import type { ScribeServices } from '../../types';
import { createInternal } from './internal';
import { updateLibrarySettings } from './settingsOps';
import { organizerKey,routeDigest } from './recipientConsent';
import { recipientMatches } from './grants';
import { consentVersionAfter, normalizeMemoryV2Settings, type MemoryV2PluginSettings } from './settings';
import { memoryOptionsForSave, sameMemoryModel, type createMemoryLifetime, type MemoryDestination, type MemoryRuntimeLifecycle } from './runtime';
import type { MemoryV2RecipientBinding } from './types';

type Purpose = 'deep' | 'extract' | 'consolidate';
type Destinations = Record<Purpose, MemoryV2RecipientBinding | undefined>;
const purposes: Purpose[] = ['deep', 'extract', 'consolidate'];

interface Wiring extends Pick<ScribeServices, 'settings' | 'memoryV2'> {
	lifetime: ReturnType<typeof createMemoryLifetime>;
	vaultRoot: string;
	ownerContext: string;
	destinations: (options?:MemoryV2PluginSettings) => Destinations;
	persistRevocations?: () => Promise<void>;
	cancelWarming: () => void;
	detach: (unload: boolean) => void;
}

function changed(a: MemoryV2RecipientBinding | undefined, b: MemoryV2RecipientBinding | undefined) {
	return !recipientMatches(a, b);
}

/** 主服务与备用入口共享一次装配的生命周期。切换只退出当前实例，目标由下一次加载创建。 */
export function memoryLifecycle(wiring: Wiring): MemoryRuntimeLifecycle {
	const { lifetime, settings, memoryV2: service } = wiring;
	const ctx = lifetime.controlContext;
	let last = service ? wiring.destinations() : undefined;
	let stopping: Promise<void> | undefined;
	let changes = Promise.resolve();
	const unsubscribe = service?.subscribe(event => {
		if (event.kind === 'settings' || event.kind === 'grant') wiring.cancelWarming();
	});

	function requireActive() {
		if (!service || !lifetime.active('v2')) throw new Error('当前记忆服务未启用或已退出，请重新加载插件。');
	}

	// 地址和协议可能由模型目录异步变动。先同步关闭受影响的发送，再与选项保存串行撤权。
	// 同一用途在写入过程中再次切换时，不得由前一次完成回调提前解封。
	let revision = 0;
	const pending = new Map<Purpose, number>();
	let narrowed = 0;
	function narrowExtras(routes:Destinations) {
		const options = settings.memoryV2;
		if (!options) return;
		const { deep, background } = options;
		const before = narrowed;
		if(deep?.originalTextAuthorized && (!deep.originalTextRecipient || deep.originalTextRecipient!==routeDigest(routes.deep))){
			deep.originalTextAuthorized=false;
			delete deep.originalTextRecipient;
			pending.set('deep',++revision);
			lifetime.block(['deep']);
			narrowed = revision;
		}
		if(background?.skillsEnabled && (!background.skillsRecipient || background.skillsRecipient!==routeDigest(routes.consolidate))){
			background.skillsEnabled=false;
			delete background.skillsRecipient;
			pending.set('consolidate',++revision);
			lifetime.block(['consolidate']);
			narrowed = revision;
		}
		if (narrowed !== before) options.consentVersion = (options.consentVersion ?? 0) + 1;
	}
	function observeConnections() {
		if (!last || !lifetime.active('v2')) return;
		const current = wiring.destinations();
		narrowExtras(current);
		const previous = last;
		const affected = purposes.filter(key => changed(previous[key], current[key]));
		last = current;
		if (affected.length) {
			lifetime.block(affected);
			wiring.cancelWarming();
			for (const purpose of affected) pending.set(purpose, ++revision);
		}
	}

	function transition(previous: MemoryV2PluginSettings, target: MemoryV2PluginSettings) {
		const changedModels = new Set<Purpose>();
		if (!sameMemoryModel(previous.deep?.model, target.deep?.model)) changedModels.add('deep');
		if (!sameMemoryModel(previous.background?.model, target.background?.model)) changedModels.add('extract');
		if (!sameMemoryModel(previous.background?.model, target.background?.model)) changedModels.add('consolidate');
		const removeOriginal = previous.originalTextAuthorized === true && !target.originalTextAuthorized;
		const removeDeep = previous.deep?.originalTextAuthorized === true && !target.deep?.originalTextAuthorized;
		const blocked = new Set<MemoryDestination>(changedModels);
		if (removeOriginal) blocked.add('original');
		if (removeDeep || (!previous.deep?.paused && target.deep?.paused)) blocked.add('deep');
		if (!previous.background?.paused && target.background?.paused) {
			blocked.add('extract');
			blocked.add('consolidate');
		}
		return { changedModels, blocked, removeDeep, removeOriginal };
	}

	// 在等待插件设置队列或内部队列之前绑定用户当时看到的接收方。已有摘要只校验，不重绑。
	function captureOptions(input: MemoryV2PluginSettings) {
		observeConnections();
		const options = normalizeMemoryV2Settings(input);
		const { deep, background } = options;
		if (deep?.originalTextAuthorized) {
			deep.originalTextRecipient ??= routeDigest(last?.deep);
			if (!deep.originalTextRecipient || pending.has('deep')) deep.originalTextAuthorized = false;
		}
		if (background?.skillsEnabled) {
			background.skillsRecipient ??= routeDigest(last?.consolidate);
			if (!background.skillsRecipient || pending.has('consolidate')) background.skillsEnabled = false;
		}
		return options;
	}

	function reserveOptions(input: MemoryV2PluginSettings) {
		const options = captureOptions(input);
		const previous = normalizeMemoryV2Settings(settings.memoryV2);
		const { blocked } = transition(previous, memoryOptionsForSave(previous, options));
		if (blocked.size) wiring.cancelWarming();
		return { options, release: lifetime.reserve([...blocked]) };
	}

	async function change(next?: MemoryV2PluginSettings, persist?: (options: MemoryV2PluginSettings) => Promise<void>,
		writeRevocations?: () => Promise<void>) {
		requireActive();
		if (!service) return;
		observeConnections();
		const previous = normalizeMemoryV2Settings(settings.memoryV2);
		const target = next ? memoryOptionsForSave(previous, next) : previous;
		const external = new Map(pending);
		if (next && last) {
			const { deep, background } = target;
			if (deep) {
				deep.originalTextAuthorized = Boolean(deep.originalTextAuthorized && deep.originalTextRecipient
					&& deep.originalTextRecipient === routeDigest(last.deep) && !external.has('deep'));
				if (!deep.originalTextAuthorized) delete deep.originalTextRecipient;
			}
			if (background) {
				background.skillsEnabled = Boolean(background.skillsEnabled && background.skillsRecipient
					&& background.skillsRecipient === routeDigest(last.consolidate) && !external.has('consolidate'));
				if (!background.skillsEnabled) delete background.skillsRecipient;
			}
			target.consentVersion = consentVersionAfter(previous, target);
		}
		const { changedModels, blocked, removeDeep, removeOriginal } = transition(previous, target);
		const affected = new Set([...external.keys(), ...changedModels]);
		if (!affected.size && !persist) return;
		for (const key of affected) blocked.add(key);
		lifetime.block([...blocked]);
		if (blocked.size) wiring.cancelWarming();
		const keyFor=(options:MemoryV2PluginSettings)=>organizerKey(wiring.destinations(options).extract,
			options.background?.paused,options.background?.skillsEnabled);
		let revisionToken:number|undefined;
		try {
			const organizerChanged=affected.has('extract') || affected.has('consolidate')
				|| Boolean(previous.background?.paused)!==Boolean(target.background?.paused)
				|| Boolean(previous.background?.skillsEnabled)!==Boolean(target.background?.skillsEnabled);
			if (affected.size || removeOriginal || removeDeep || organizerChanged) {
				const db = await service.status();
				if (!db.available || db.readOnly) throw new Error('记忆库不可用，无法确认原授权已撤销。');
				requireActive();
				if (db.exists) {
					if (affected.size) {
						await service.updateLibrarySettings(ctx, {
							...(affected.has('deep') ? { deepAuthorized: false } : {}),
						});
					}
					if(organizerChanged) revisionToken=await service.backgroundReconfigure(keyFor(target));
					await lifetime.narrowOriginal(removeOriginal, removeDeep || affected.has('deep'));
				}
			}
			requireActive();
			const version = narrowed;
			if (persist) {
				if (version && [...pending].some(([purpose, id]) => external.get(purpose) !== id)) {
					throw new Error('保存期间接收方已变化，请重新核对授权。');
				}
				try { await persist(target); }
				catch(error) {
					// 持久化失败时只撤回自己登记的版本，其他窗口更晚的选择优先。
					if(revisionToken!==undefined) await service.backgroundReconfigure(keyFor(previous),revisionToken);
					throw error;
				}
			} else if (version) await writeRevocations?.();
			if ((persist || writeRevocations) && narrowed === version) narrowed = 0;
			requireActive();
			for (const [purpose, version] of external) {
				if (pending.get(purpose) === version) pending.delete(purpose);
			}
			if (last && changedModels.size) {
				const actual = wiring.destinations();
				for (const key of changedModels) last[key] = actual[key];
			}
			if (!previous.background?.paused && target.background?.paused) service.backgroundPause();
			if (!target.background?.paused && (previous.background?.paused || affected.has('extract') || affected.has('consolidate'))) service.backgroundResume();
		} finally {
			// 选项写入失败沿用原选择，已撤销的授权不会恢复。已生效的外部地址变化则保持拦截，直到撤权成功。
			lifetime.release([...blocked].filter(key => key === 'original' || key === 'legacy' || key === 'vector' || !pending.has(key)));
		}
	}

	function serialize(save: () => Promise<void>) {
		const operation = changes.then(save);
		changes = operation.catch(() => undefined);
		return operation;
	}

	function stop(reason: 'switch' | 'unload') {
		// 更换版本时仍保留聊天模型目录监听，卸载时才移除整个插件的监听。
		wiring.detach(reason === 'unload');
		if (stopping) return stopping;
		lifetime.retire();
		unsubscribe?.();
		wiring.cancelWarming();
		service?.backgroundPause();
		stopping = (async () => {
			try {
				await changes;
				if (reason === 'switch' && service) {
					const status = await service.status();
					if (status.available && status.exists && !status.readOnly) {
						// 整体停用收回投递、任务和模型权限。记录、来源、容量选项与账本原样保留。
						await service.updateLibrarySettings(ctx, { masterEnabled: false });

					}
				}
			} finally {
				await service?.dispose();
			}
		})();
		return stopping;
	}

	// 回退时主库可能暂时只读或不可用。再次选择 V2 时，在旧实例已关闭之后才允许核对现有授权。
	// 这里没有提交监听、模型、恢复队列或迁移能力，也不会为不存在的库创建文件。
	async function prepareReactivation() {
		if (!stopping || !settings.memoryV2?.rolledBackFromV2) throw new Error('当前版本尚未完成回退。');
		await stopping;
		const rt = createInternal({ vaultRoot: wiring.vaultRoot, ownerContext: wiring.ownerContext, existingOnly: true });
		try {
			const db = await rt.db.readDb();
			if (db) await updateLibrarySettings(rt, { actor: wiring.ownerContext }, { masterEnabled: false });
		} finally {
			rt.db.close();
		}
	}

	return {
		active: lifetime.active, stop, prepareReactivation, reserveOptions,
		async connectionsChanged(writeRevocations) {
			observeConnections();
			if (!service || !lifetime.active('v2')) return;
			// 目录通知与启动检查先收窄权限。进入记忆队列前申请设置保存，
			// 队列内只允许直接落盘，绝不反向等待插件设置队列。
			const version = narrowed;
			if (version && !writeRevocations && wiring.persistRevocations) {
				await wiring.persistRevocations();
				if (narrowed === version) narrowed = 0;
			}
			await serialize(async () => {
				if (!lifetime.active('v2')) return;
				if (pending.size) await change(undefined, undefined, writeRevocations);
				await service.recheckRecipients(ctx);
			});
		},
		saveOptions(input, persist) {
			const snapshot = captureOptions(input);
			return serialize(() => change(snapshot, persist));
		},
	};
}
