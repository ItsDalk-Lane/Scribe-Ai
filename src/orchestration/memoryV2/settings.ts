import type {
	MemoryV2EffectiveSettings, MemoryV2LibrarySettings, MemoryV2SettingsView,
	MemoryV2WorkspaceOverride,
} from './types';
import { MemoryV2Error } from './types';

/** 深度回忆的可选接收模型与限额配置；未配置时深度模式明确不可用，不回退其他模型。 */
export interface MemoryV2DeepSettings {
	model: { providerId: string; model: string } | null;
	paused?: boolean;
	parallel?: boolean;
	taskLimit?: number;
	dailyLimit?: number;
	monthlyLimit?: number;
	maxInputBytes?: number;
	maxOutputTokens?: number;
	timeoutMs?: number;
	/** 同步或尾块深度结果预算（Token，200～8000），实际还受工具剩余空间约束。 */
	resultBudgetTokens?: number;
	/** 是否允许把已核验原文证据转交给深度模型；默认关闭，仅发送卡片。 */
	originalTextAuthorized?: boolean;
	originalTextRecipient?: string;
}

/** 第五阶段后台提取/整理的可选接收模型与限额；未配置时对应模型路径明确不可用，不回退其他模型。
 *  提取与更新裁决共用提取接收方；整理与主题重建共用整理接收方。后台四项共用日月限额，深度独立。 */
export interface MemoryV2BackgroundSettings {
	extractModel: { providerId: string; model: string } | null;
	consolidateModel: { providerId: string; model: string } | null;
	paused?: boolean;
	dailyLimit?: number;
	monthlyLimit?: number;
	maxInputBytes?: number;
	maxOutputTokens?: number;
	timeoutMs?: number;
	/** 技能建议默认关闭；只有另行开启且具备独立实证时才进入既有人工审核。 */
	skillsEnabled?: boolean;
	skillsRecipient?: string;
}

/** 插件级运行模式选择：新装只装配 V2，旧版选择只表示停用。 */
export interface MemoryV2PluginSettings {
	runtime: 'legacy' | 'v2';
	/** 每次撤销附加授权后推进。旧页面或已排队的整份选项不能据此重新授予权限。 */
	consentVersion?: number;
	/** 是否允许把来源原文摘录转交主模型；默认关闭，仅发送卡片与结论。 */
	originalTextAuthorized?: boolean;
	deep?: MemoryV2DeepSettings;
	background?: MemoryV2BackgroundSettings;
	/** 从 V2 回退到旧管线：旧数据只读保留，不得隐式恢复旧写入与旧模型授权。 */
	rolledBackFromV2?: boolean;
}

export const DEFAULT_MEMORY_V2_SETTINGS: MemoryV2PluginSettings = { runtime: 'v2' };

function deepInt(value: unknown, fallback: number, min: number, max: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
}

function normalizeDeepSettings(raw: unknown): MemoryV2DeepSettings | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const source = raw as Record<string, unknown>;
	const choice = source.model && typeof source.model === 'object' && !Array.isArray(source.model)
		? source.model as { providerId?: unknown; model?: unknown } : undefined;
	const providerId = typeof choice?.providerId === 'string' ? choice.providerId.trim() : '';
	const model = typeof choice?.model === 'string' ? choice.model.trim() : '';
	return {
		model: providerId && model && providerId.length <= 256 && model.length <= 512 ? { providerId, model } : null,
		paused: source.paused === true,
		parallel: source.parallel === true,
		taskLimit: deepInt(source.taskLimit, 1, 0, 1000),
		dailyLimit: deepInt(source.dailyLimit, 5, 0, 1000),
		monthlyLimit: deepInt(source.monthlyLimit, 50, 0, 100_000),
		maxInputBytes: deepInt(source.maxInputBytes, 12_000, 64, 500_000),
		maxOutputTokens: deepInt(source.maxOutputTokens, 1_500, 64, 100_000),
		timeoutMs: deepInt(source.timeoutMs, 60_000, 1_000, 600_000),
		resultBudgetTokens: deepInt(source.resultBudgetTokens, 1_600, 200, 8_000),
		originalTextAuthorized: source.originalTextAuthorized === true,
		...(typeof source.originalTextRecipient==='string' && /^[0-9a-f]{64}$/u.test(source.originalTextRecipient) ? { originalTextRecipient:source.originalTextRecipient } : {}),
	};
}

export function consentVersionAfter(previous: MemoryV2PluginSettings, next: MemoryV2PluginSettings) {
	const revoked = (previous.originalTextAuthorized && !next.originalTextAuthorized)
		|| (previous.deep?.originalTextAuthorized && !next.deep?.originalTextAuthorized)
		|| (previous.background?.skillsEnabled && !next.background?.skillsEnabled);
	return revoked ? (previous.consentVersion ?? 0) + 1 : previous.consentVersion;
}

export function normalizeMemoryV2Settings(raw: unknown): MemoryV2PluginSettings {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_MEMORY_V2_SETTINGS };
	const source = raw as { runtime?: unknown; consentVersion?: unknown; originalTextAuthorized?: unknown; deep?: unknown; background?: unknown; rolledBackFromV2?: unknown };
	const runtime = source.runtime === 'v2' || (source.runtime === undefined && source.rolledBackFromV2 !== true) ? 'v2' : 'legacy';
	const deep = normalizeDeepSettings(source.deep);
	const background = normalizeBackgroundSettings(source.background);
	return {
		runtime,
		...(typeof source.consentVersion === 'number' && Number.isSafeInteger(source.consentVersion) && source.consentVersion > 0
			? { consentVersion: source.consentVersion } : {}),
		...(source.originalTextAuthorized === true ? { originalTextAuthorized: true } : {}),
		...(deep ? { deep } : {}),
		...(background ? { background } : {}),
		// 回退标记只在旧管线模式下有意义；重新启用 V2 时清除。
		...(runtime === 'legacy' ? { rolledBackFromV2: true } : {}),
	};
}

function modelChoice(raw: unknown): { providerId: string; model: string } | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const choice = raw as { providerId?: unknown; model?: unknown };
	const providerId = typeof choice.providerId === 'string' ? choice.providerId.trim() : '';
	const model = typeof choice.model === 'string' ? choice.model.trim() : '';
	return providerId && model && providerId.length <= 256 && model.length <= 512 ? { providerId, model } : null;
}

export function normalizeBackgroundSettings(raw: unknown): MemoryV2BackgroundSettings | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const source = raw as Record<string, unknown>;
	return {
		extractModel: modelChoice(source.extractModel),
		consolidateModel: modelChoice(source.consolidateModel),
		paused: source.paused === true,
		dailyLimit: deepInt(source.dailyLimit, 12, 0, 1000),
		monthlyLimit: deepInt(source.monthlyLimit, 120, 0, 100_000),
		maxInputBytes: deepInt(source.maxInputBytes, 12_000, 64, 500_000),
		maxOutputTokens: deepInt(source.maxOutputTokens, 1_500, 64, 100_000),
		timeoutMs: deepInt(source.timeoutMs, 60_000, 1_000, 600_000),
		skillsEnabled: source.skillsEnabled === true,
		...(typeof source.skillsRecipient==='string' && /^[0-9a-f]{64}$/u.test(source.skillsRecipient) ? { skillsRecipient:source.skillsRecipient } : {}),
	};
}

export const RESIDENT_BUDGET_RANGE = { min: 200, max: 20_000 } as const;
export const RECALL_BUDGET_RANGE = { min: 200, max: 50_000 } as const;
export const RECALL_LIMIT_RANGE = { min: 1, max: 10 } as const;
export const PASSIVE_SEARCH_LIMITS = { fastCandidates: 20, quickRecallDefault: 3 } as const;

export const DEFAULT_MEMORY_V2_LIBRARY_SETTINGS: MemoryV2LibrarySettings = {
	masterEnabled: false,
	residentEnabled: true,
	residentBudgetTokens: 1_200,
	recallEnabled: true,
	recallBudgetTokens: 800,
	recallLimit: 3,
	localSemantic: true,
	historyEnabled: false,
	historyArchived: false,
	extractEnabled: false,
	extractAuthorized: false,
	consolidateEnabled: false,
	consolidateAuthorized: false,
	deepEnabled: false,
	deepAuthorized: false,
};

function integerIn(value: unknown, range: { min: number; max: number }): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= range.min && value <= range.max ? value : undefined;
}

function flag(value: unknown): boolean | undefined {
	return typeof value === 'boolean' ? value : undefined;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
	return typeof value === 'boolean' ? value : fallback;
}

export function normalizeLibrarySettings(raw: unknown): MemoryV2LibrarySettings {
	const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
	const d = DEFAULT_MEMORY_V2_LIBRARY_SETTINGS;
	return {
		masterEnabled: booleanOr(source.masterEnabled, d.masterEnabled),
		residentEnabled: booleanOr(source.residentEnabled, d.residentEnabled),
		residentBudgetTokens: integerIn(source.residentBudgetTokens, RESIDENT_BUDGET_RANGE) ?? d.residentBudgetTokens,
		recallEnabled: booleanOr(source.recallEnabled, d.recallEnabled),
		recallBudgetTokens: integerIn(source.recallBudgetTokens, RECALL_BUDGET_RANGE) ?? d.recallBudgetTokens,
		recallLimit: integerIn(source.recallLimit, RECALL_LIMIT_RANGE) ?? d.recallLimit,
		localSemantic: booleanOr(source.localSemantic, d.localSemantic),
		historyEnabled: source.historyEnabled === true,
		historyArchived: source.historyArchived === true,
		extractEnabled: booleanOr(source.extractEnabled, d.extractEnabled),
		extractAuthorized: booleanOr(source.extractAuthorized, d.extractAuthorized),
		consolidateEnabled: booleanOr(source.consolidateEnabled, d.consolidateEnabled),
		consolidateAuthorized: booleanOr(source.consolidateAuthorized, d.consolidateAuthorized),
		deepEnabled: booleanOr(source.deepEnabled, d.deepEnabled),
		deepAuthorized: booleanOr(source.deepAuthorized, d.deepAuthorized),
	};
}

const libraryKeys = new Set(Object.keys(DEFAULT_MEMORY_V2_LIBRARY_SETTINGS));
const overrideKeys = new Set(['residentEnabled', 'residentBudgetTokens', 'recallEnabled', 'recallBudgetTokens', 'recallLimit']);

export function validateLibraryPatch(patch: unknown): Partial<MemoryV2LibrarySettings> {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new MemoryV2Error('invalid', '设置格式无效。');
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
		if (!libraryKeys.has(key)) throw new MemoryV2Error('invalid', `未知设置项：${key}`);
		if (key === 'residentBudgetTokens') {
			const parsed = integerIn(value, RESIDENT_BUDGET_RANGE);
			if (parsed === undefined) throw new MemoryV2Error('invalid', '常驻预算必须是 200～20000 的整数。');
			result[key] = parsed;
		} else if (key === 'recallBudgetTokens') {
			const parsed = integerIn(value, RECALL_BUDGET_RANGE);
			if (parsed === undefined) throw new MemoryV2Error('invalid', '快速召回预算必须是 200～50000 的整数。');
			result[key] = parsed;
		} else if (key === 'recallLimit') {
			const parsed = integerIn(value, RECALL_LIMIT_RANGE);
			if (parsed === undefined) throw new MemoryV2Error('invalid', '快速召回条数必须是 1～10 的整数。');
			result[key] = parsed;
		} else {
			const parsed = flag(value);
			if (parsed === undefined) throw new MemoryV2Error('invalid', `设置项 ${key} 必须是布尔值。`);
			result[key] = parsed;
		}
	}
	return result;
}

export function validateWorkspacePatch(patch: unknown): MemoryV2WorkspaceOverride {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new MemoryV2Error('invalid', '工作区覆盖格式无效。');
	const result: MemoryV2WorkspaceOverride = {};
	for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
		if (!overrideKeys.has(key)) {
			throw new MemoryV2Error('invalid', key === 'masterEnabled' ? '工作区覆盖不能打开或关闭库级总开关。' : `未知覆盖项：${key}`);
		}
		if (key === 'residentBudgetTokens') {
			const parsed = integerIn(value, RESIDENT_BUDGET_RANGE);
			if (parsed === undefined) throw new MemoryV2Error('invalid', '常驻预算必须是 200～20000 的整数。');
			result.residentBudgetTokens = parsed;
		} else if (key === 'recallBudgetTokens') {
			const parsed = integerIn(value, RECALL_BUDGET_RANGE);
			if (parsed === undefined) throw new MemoryV2Error('invalid', '快速召回预算必须是 200～50000 的整数。');
			result.recallBudgetTokens = parsed;
		} else if (key === 'recallLimit') {
			const parsed = integerIn(value, RECALL_LIMIT_RANGE);
			if (parsed === undefined) throw new MemoryV2Error('invalid', '快速召回条数必须是 1～10 的整数。');
			result.recallLimit = parsed;
		} else {
			const parsed = flag(value);
			if (parsed === undefined) throw new MemoryV2Error('invalid', `设置项 ${key} 必须是布尔值。`);
			if (key === 'residentEnabled') result.residentEnabled = parsed;
			else result.recallEnabled = parsed;
		}
	}
	return result;
}

export function normalizeWorkspaceOverride(raw: unknown): MemoryV2WorkspaceOverride {
	const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
	const result: MemoryV2WorkspaceOverride = {};
	for (const key of ['residentEnabled', 'recallEnabled'] as const) {
		const value = flag(source[key]);
		if (value !== undefined) result[key] = value;
	}
	const resident = integerIn(source.residentBudgetTokens, RESIDENT_BUDGET_RANGE);
	if (resident !== undefined) result.residentBudgetTokens = resident;
	const recall = integerIn(source.recallBudgetTokens, RECALL_BUDGET_RANGE);
	if (recall !== undefined) result.recallBudgetTokens = recall;
	const limit = integerIn(source.recallLimit, RECALL_LIMIT_RANGE);
	if (limit !== undefined) result.recallLimit = limit;
	return result;
}

export function effectiveSettings(library: MemoryV2LibrarySettings, overrides: MemoryV2WorkspaceOverride): MemoryV2EffectiveSettings {
	return {
		...library,
		...(overrides.residentEnabled !== undefined ? { residentEnabled: overrides.residentEnabled } : {}),
		...(overrides.residentBudgetTokens !== undefined ? { residentBudgetTokens: overrides.residentBudgetTokens } : {}),
		...(overrides.recallEnabled !== undefined ? { recallEnabled: overrides.recallEnabled } : {}),
		...(overrides.recallBudgetTokens !== undefined ? { recallBudgetTokens: overrides.recallBudgetTokens } : {}),
		...(overrides.recallLimit !== undefined ? { recallLimit: overrides.recallLimit } : {}),
		// 工作区覆盖永远不能改变库级总开关与模型授权。
		masterEnabled: library.masterEnabled,
		extractEnabled: library.extractEnabled,
		extractAuthorized: library.extractAuthorized,
		consolidateEnabled: library.consolidateEnabled,
		consolidateAuthorized: library.consolidateAuthorized,
		deepEnabled: library.deepEnabled,
		deepAuthorized: library.deepAuthorized,
	};
}

export function settingsView(library: MemoryV2LibrarySettings, overrides: MemoryV2WorkspaceOverride, configVersion: number, workspaceKey?: string): MemoryV2SettingsView {
	return { library: { ...library }, overrides: { ...overrides }, effective: effectiveSettings(library, overrides),
		configVersion, ...(workspaceKey !== undefined ? { workspaceKey } : {}) };
}
