import { publicServiceAddress } from '../../communication/serviceAddress';
import { isModelAvailable } from '../../orchestration/settings/modelAvailability';
import { queuedModelDestination } from '../../orchestration/settings/modelConnection';
import { normalizeRecipientBinding, recipientFromDestination } from '../../orchestration/memoryV2/capture';
import { routeDigest } from '../../orchestration/memoryV2/recipientConsent';
import { recipientMatches } from '../../orchestration/memoryV2/grants';
import { type MemoryV2PluginSettings, normalizeMemoryV2Settings, consentVersionAfter } from '../../orchestration/memoryV2/settings';
import type { MemoryV2Service } from '../../orchestration/memoryV2/service';
import type {
	MemoryV2Context, MemoryV2LibrarySettings, MemoryV2ManagementView, MemoryV2RecipientBinding, MemoryV2SettingsView,
} from '../../orchestration/memoryV2/types';
import type { MemoryHost } from '../memory/memoryCommon';
import { localizeUi, selectUiText, type Localized } from '../uiLanguage';

export type SettingsHost = MemoryHost;

export interface SettingsProps {
	service: MemoryV2Service;
	context: MemoryV2Context;
	host?: SettingsHost;
	readOnly?: boolean;
	onChanged?: () => void;
	requestId?: string;
	taskId?: string;
	recordId?: string;
}

export type Purpose = 'extract' | 'consolidate' | 'deep';
export type Model = Pick<MemoryV2RecipientBinding, 'providerId' | 'model'>;
export const purposes = ['extract', 'consolidate', 'deep'] as const;
export const names: Record<Purpose, Localized<string>> = {
	extract: ['Automatic extraction', '自动提取', '自動擷取'],
	consolidate: ['Consolidation', '后台整理', '背景整理'],
	deep: ['Deep recall', '深度回忆', '深度回憶'],
};

export const ui = localizeUi;
export type SettingsIssue = 'sqlite-unavailable' | 'too-new' | 'migration-failed' | 'corrupt' | 'rebind-required' | 'unavailable' | 'readOnly' | 'stale' | 'route' | 'host' | 'partial' | 'save';
export class SettingsError extends Error {
	constructor(readonly issue: SettingsIssue) { super(issue); }
}

const errors: Record<SettingsIssue, Localized<string>> = {
	'sqlite-unavailable': ['SQLite is unavailable. Memory settings cannot be accessed.', '当前无法使用 SQLite，记忆设置暂不可访问。', '目前無法使用 SQLite，記憶設定暫時無法存取。'],
	'too-new': ['This vault uses a newer memory format. Update the plug-in before editing.', '本库记忆格式版本较新，请更新插件后再编辑。', '此儲存庫的記憶格式版本較新，請更新外掛後再編輯。'],
	'migration-failed': ['The memory upgrade did not finish. Settings are unavailable.', '记忆存储升级未完成，暂时无法访问设置。', '記憶儲存升級未完成，暫時無法存取設定。'],
	corrupt: ['Memory storage is damaged. Changes are disabled.', '记忆存储损坏，已禁止修改。', '記憶儲存損壞，已禁止變更。'],
	'rebind-required': ['Confirm this device and vault before editing memory settings.', '须先确认本机与库的绑定，再修改记忆设置。', '須先確認本機與儲存庫的綁定，再修改記憶設定。'],
	unavailable: ['Memory storage is unavailable. No changes can be saved.', '记忆存储不可用，无法保存更改。', '記憶儲存空間無法使用，無法儲存變更。'],
	readOnly: ['This is a read-only view. Return to the active workspace to make changes.', '此视图只读。请回到当前工作区修改。', '此檢視為唯讀。請回到目前工作區修改。'],
	stale: ['The settings or workspace changed. Review the latest values before saving.', '设置或工作区已变化。请重新核对后保存。', '設定或工作區已變更。請重新核對後儲存。'],
	route: ['The destination changed or is unavailable. Select it again before granting access.', '接收方已变化或不可用，请重新选择后授权。', '接收方已變更或無法使用，請重新選擇後授權。'],
	host: ['The plug-in settings bridge is unavailable. Reopen the center from the plug-in.', '当前入口无法写入插件配置，请从插件重新打开记忆中心。', '目前入口無法寫入外掛設定，請從外掛重新開啟記憶中心。'],
	partial: ['Only part of the change was saved. Check the current switches and permissions before continuing.', '只保存了部分更改。请核对当前开关和授权状态后再继续。', '只儲存了部分變更。請核對目前開關和授權狀態後再繼續。'],
	save: ['The change could not be confirmed. Reload the settings before retrying.', '无法确认更改是否保存，请刷新设置后重试。', '無法確認變更是否已儲存，請重新整理設定後重試。'],
};
export function issueText(error: unknown) {
	return selectUiText(errors[error instanceof SettingsError ? error.issue : 'save']);
}

export interface SettingsSnapshot {
	view: MemoryV2SettingsView;
	management: MemoryV2ManagementView;
	plugin: MemoryV2PluginSettings;
	locked: boolean;
}

function pluginOptions(host?: SettingsHost) {
	return normalizeMemoryV2Settings(host?.services.settings.memoryV2);
}

export async function loadSettings({ service, context, host, readOnly }: SettingsProps): Promise<SettingsSnapshot> {
	const status = await service.status();
	if (!status.available) throw new SettingsError(status.reason ?? 'unavailable');
	const management = await service.management(context);
	const dialog = context.conversationKind === 'dialog' || context.entry === 'dialog';
	const key = !dialog ? management.workspaceKey ?? undefined : undefined;
	const view = await service.getSettings(context, key);
	const locked = Boolean(readOnly || status.readOnly || management.readOnly ||
		(key && !management.workspaces.some(w => w.current && w.key === key)) ||
		(host && (host.services.memoryV2 !== service || host.services.settings.memoryV2?.runtime !== 'v2')));
	return { view, management, plugin: pluginOptions(host), locked };
}

export function selectedModel(options: MemoryV2PluginSettings, purpose: Purpose): Model | null {
	if (purpose === 'deep') return options.deep?.model ?? null;
	return options.background?.[purpose === 'extract' ? 'extractModel' : 'consolidateModel'] ?? null;
}

export function modelKey(choice: Model | null) {
	return choice ? JSON.stringify([choice.providerId, choice.model]) : 'none';
}

export function modelList(host?: SettingsHost): Model[] {
	if (!host) return [];
	const { settings, communication } = host.services;
	const choices = new Map<string, Model>();
	for (const [providerId, models] of Object.entries(settings.providerModels ?? {})) {
		for (const model of models) {
			const choice = { providerId, model };
			if (providerId && model && providerId.length <= 256 && model.length <= 512 &&
				isModelAvailable(settings, choice, communication.models.modelType)) choices.set(modelKey(choice), choice);
		}
	}
	return [...choices.values()];
}

export function routeFor(host: SettingsHost | undefined, choice: Model | null): MemoryV2RecipientBinding | undefined {
	if (!host || !choice) return;
	try {
		const { settings, communication } = host.services;
		if (!isModelAvailable(settings, choice, communication.models.modelType)) return;
		const destination = queuedModelDestination(choice, communication.models.modelConnection);
		return destination ? normalizeRecipientBinding(recipientFromDestination(choice, destination)) : undefined;
	} catch { return; }
}

export function actualRoute(props: SettingsProps, purpose: Purpose): MemoryV2RecipientBinding | undefined {
	try {
		const configured = routeFor(props.host, selectedModel(pluginOptions(props.host), purpose));
		const actual = purpose === 'deep' ? props.service.deepReceiver() : props.service.backgroundReceivers()[purpose];
		return actual && recipientMatches(configured, actual) ? actual : undefined;
	} catch { return; }
}

export function publicRoute(route: MemoryV2RecipientBinding | undefined) {
	const address = route && publicServiceAddress(route.baseUrl);
	return route && address ? [route.providerId, route.model, route.protocol, address].join(' · ') : undefined;
}

export function assertRoute(expected: MemoryV2RecipientBinding | undefined, current: MemoryV2RecipientBinding | undefined) {
	if (!expected || !current || !publicRoute(current) || !recipientMatches(expected, current)) throw new SettingsError('route');
}

export function permission(purpose: Purpose, active: boolean): Partial<MemoryV2LibrarySettings> {
	switch (purpose) {
		case 'extract': return { extractEnabled: active, extractAuthorized: active };
		case 'consolidate': return { consolidateEnabled: active, consolidateAuthorized: active };
		case 'deep': return { deepEnabled: active, deepAuthorized: active };
	}
}

export function resetAuxiliary(options: MemoryV2PluginSettings, purpose?: Purpose): MemoryV2PluginSettings {
	return {
		...options,
		...(!purpose ? { originalTextAuthorized: false } : {}),
		...((!purpose || purpose === 'deep') && options.deep ? { deep: { ...options.deep, originalTextAuthorized: false } } : {}),
		...((!purpose || purpose === 'consolidate') && options.background ? { background: { ...options.background, skillsEnabled: false } } : {}),
	};
}

export function replaceModel(options: MemoryV2PluginSettings, purpose: Purpose, choice: Model | null): MemoryV2PluginSettings {
	const cleared = resetAuxiliary(options, purpose);
	if (purpose === 'deep') return { ...cleared, deep: { ...cleared.deep, model: choice } };
	const key = purpose === 'extract' ? 'extractModel' : 'consolidateModel';
	return {
		...cleared,
		background: { extractModel: null, consolidateModel: null, ...cleared.background, [key]: choice },
	};
}

export type Mutation = {
	library(this: void, patch: Partial<MemoryV2LibrarySettings>, beforeWrite?: () => void): Promise<void>;
	options(this: void, next: MemoryV2PluginSettings, beforeWrite?: () => void): Promise<void>;
};
export type SettingsAction = (mutation: Mutation) => Promise<string | void>;
export interface SettingsPanel extends SettingsProps, SettingsSnapshot {
	busy: boolean;
	canSaveOptions: boolean;
	apply: (action: SettingsAction) => void;
}

// 数据库和插件设置是两套存储。先收窄旧授权，再换接收方。任何一步失败都不得把旧授权补回去。
export async function applyAction(
	props: SettingsProps, previous: SettingsSnapshot, action: SettingsAction, active: () => boolean,
) {
	const { service, context, host } = props;
	let expected = previous.view;
	let plugin = previous.plugin;
	let changed = false;
	async function current() {
		const next = await loadSettings(props);
		if (next.locked) throw new SettingsError('readOnly');
		if (!active() || next.management.workspaceKey !== previous.management.workspaceKey
			|| next.view.configVersion !== expected.configVersion
			|| JSON.stringify(next.view.library) !== JSON.stringify(expected.library)
			|| JSON.stringify(next.view.overrides) !== JSON.stringify(expected.overrides)
			|| JSON.stringify(next.plugin) !== JSON.stringify(plugin)) throw new SettingsError('stale');
	}
	await current();
	try {
		return await action({
			async library(patch, beforeWrite) {
				await current();
				beforeWrite?.();
				expected = await service.updateLibrarySettings(context, patch);
				changed = true;
			},
			async options(next, beforeWrite) {
				await current();
				beforeWrite?.();
				if (!host?.saveMemoryV2Options || plugin.runtime !== 'v2' || next.runtime !== plugin.runtime) throw new SettingsError('host');
				const normalized = normalizeMemoryV2Settings(next);
				// 两项附加授权的摘要由保存层推导，不能拿界面传入的旧摘要校验新值。
				const deep = normalized.deep?.originalTextAuthorized ? routeDigest(actualRoute(props, 'deep')) : undefined;
				const skills = normalized.background?.skillsEnabled ? routeDigest(actualRoute(props, 'consolidate')) : undefined;
				if ((normalized.deep?.originalTextAuthorized && !deep) || (normalized.background?.skillsEnabled && !skills)) {
					throw new SettingsError('route');
				}
				const expectedOptions = normalizeMemoryV2Settings({
					...normalized,
					consentVersion: consentVersionAfter(plugin, normalized),
					deep: normalized.deep && { ...normalized.deep, originalTextRecipient: deep },
					background: normalized.background && { ...normalized.background, skillsRecipient: skills },
				});
				await host.saveMemoryV2Options(normalized);
				changed = true;
				plugin = pluginOptions(host);
				if (JSON.stringify(plugin) !== JSON.stringify(expectedOptions)
					|| (deep && deep !== routeDigest(actualRoute(props, 'deep')))
					|| (skills && skills !== routeDigest(actualRoute(props, 'consolidate')))) throw new SettingsError('partial');
			},
		});
	} catch (error) {
		if (changed) throw new SettingsError('partial');
		throw error;
	}
}
