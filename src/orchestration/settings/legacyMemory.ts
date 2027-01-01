import { DEFAULT_MEMORY_ROOT, normalizeMemoryRootList, validateMemoryRoot } from './memoryPaths';

// 只保留旧设置的读取、往返保存和历史目录排除。此处的授权字段不参与当前服务的权限判断。
interface ModelChoice {
	providerId: string;
	model: string;
}

/** 旧配置记录的复盘选项和用量上限。 */
interface MemoryRetrospectiveSettings {
	enabled: boolean;
	authorized: boolean;
	/** 留空表示沿用来源任务本轮的实际目的地模型。 */
	model: ModelChoice | null;
	paused: boolean;
	/** 每个自然日最多发起的复盘模型调用次数。 */
	dailyLimit: number;
	/** 每个自然月最多发起的复盘模型调用次数。 */
	monthlyLimit: number;
	/** 单次复盘输入正文的最大 UTF-8 字节数。 */
	maxInputBytes: number;
}

const DEFAULT_MEMORY_RETROSPECTIVE_SETTINGS: MemoryRetrospectiveSettings = {
	enabled: false,
	authorized: false,
	model: null,
	paused: false,
	dailyLimit: 12,
	monthlyLimit: 120,
	maxInputBytes: 12_000,
};

/** 旧配置分别保存整理与技能建议开关。 */
interface MemoryConsolidationSettings {
	enabled: boolean;
	skillsEnabled: boolean;
}

const DEFAULT_MEMORY_CONSOLIDATION_SETTINGS: MemoryConsolidationSettings = {
	enabled: true,
	skillsEnabled: true,
};

/** 旧配置记录的召回预算和条数。 */
interface MemoryRecallSettings {
	budgetTokens: number;
	/** 自动召回经验在所有临时 memories 提示中的整轮总预算（token）。 */
	experienceBudgetTokens: number;
	limit: number;
}

const DEFAULT_MEMORY_RECALL_SETTINGS: MemoryRecallSettings = {
	budgetTokens: 1_600,
	experienceBudgetTokens: 2_400,
	limit: 3,
};

/** 兼容旧配置保存的历史目录数量上限。 */
const MAX_MEMORY_HISTORICAL_ROOTS = 100;

/** 保留旧设置的存储结构，读取开关不授予运行权限。 */
export interface MemorySettings {
	enabled: boolean;
	/** 记忆 Markdown 的库内根目录；缺省使用默认目录。 */
	root?: string;
	/** 此前配置过的记忆根目录，切换后仍须排除在知识库与笔记索引之外。 */
	historicalRoots?: string[];
	recall?: MemoryRecallSettings;
	retrospective?: MemoryRetrospectiveSettings;
	consolidation?: MemoryConsolidationSettings;
}

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = { enabled: false };

function integerWithin(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
	const rounded = Math.floor(value);
	return rounded < min ? min : rounded > max ? max : rounded;
}

function modelChoice(value: unknown): ModelChoice | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const { providerId, model } = value as { providerId?: unknown; model?: unknown };
	const provider = typeof providerId === 'string' ? providerId.trim() : '';
	const name = typeof model === 'string' ? model.trim() : '';
	return provider && name && provider.length <= 256 && name.length <= 512 ? { providerId: provider, model: name } : null;
}

function normalizeMemoryRetrospectiveSettings(raw: unknown): MemoryRetrospectiveSettings {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_MEMORY_RETROSPECTIVE_SETTINGS };
	const value = raw as Record<string, unknown>;
	return {
		enabled: value.enabled === true,
		authorized: value.enabled === true && value.authorized === true,
		model: modelChoice(value.model),
		paused: value.paused === true,
		dailyLimit: integerWithin(value.dailyLimit, DEFAULT_MEMORY_RETROSPECTIVE_SETTINGS.dailyLimit, 1, 1_000),
		monthlyLimit: integerWithin(value.monthlyLimit, DEFAULT_MEMORY_RETROSPECTIVE_SETTINGS.monthlyLimit, 1, 100_000),
		maxInputBytes: integerWithin(value.maxInputBytes, DEFAULT_MEMORY_RETROSPECTIVE_SETTINGS.maxInputBytes, 64, 500_000),
	};
}

function normalizeMemoryConsolidationSettings(raw: unknown): MemoryConsolidationSettings {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_MEMORY_CONSOLIDATION_SETTINGS };
	const value = raw as Record<string, unknown>;
	return {
		enabled: value.enabled !== false,
		skillsEnabled: value.enabled !== false && value.skillsEnabled !== false,
	};
}

function normalizeMemoryRecallSettings(raw: unknown): MemoryRecallSettings {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_MEMORY_RECALL_SETTINGS };
	const value = raw as Record<string, unknown>;
	return {
		budgetTokens: integerWithin(value.budgetTokens, DEFAULT_MEMORY_RECALL_SETTINGS.budgetTokens, 200, 20_000),
		experienceBudgetTokens: integerWithin(value.experienceBudgetTokens, DEFAULT_MEMORY_RECALL_SETTINGS.experienceBudgetTokens, 200, 50_000),
		limit: integerWithin(value.limit, DEFAULT_MEMORY_RECALL_SETTINGS.limit, 1, 10),
	};
}

function validRoot(raw: unknown): string | undefined {
	if (typeof raw !== 'string' || !raw.trim()) return undefined;
	try { return validateMemoryRoot(raw); } catch { return undefined; }
}

function validRootHistory(raw: unknown, current: string | undefined): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const roots: string[] = [];
	for (const item of raw) {
		const root = validRoot(item);
		if (!root || root === current || roots.includes(root)) continue;
		roots.push(root);
		if (roots.length >= MAX_MEMORY_HISTORICAL_ROOTS) break;
	}
	return roots;
}

/** 当前与历史记忆根目录；无论设置是否自定义都包含默认目录，供知识库与笔记索引统一排除。 */
export function memoryRoots(settings: Pick<MemorySettings, 'root' | 'historicalRoots'> | null | undefined): string[] {
	return normalizeMemoryRootList({
		memoryRoots: [DEFAULT_MEMORY_ROOT, ...(settings?.root ? [settings.root] : []), ...(settings?.historicalRoots ?? [])],
	});
}

export function normalizeMemorySettings(raw: unknown): MemorySettings {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_MEMORY_SETTINGS };
	const source = raw as { enabled?: unknown; root?: unknown; historicalRoots?: unknown; recall?: unknown; retrospective?: unknown; consolidation?: unknown };
	const enabled = source.enabled;
	const root = source.root !== undefined ? validRoot(source.root) : undefined;
	const historicalRoots = validRootHistory(source.historicalRoots, root);
	return {
		enabled: enabled === true,
		// 未保存过的可选字段保持缺省，读取方按默认值处理。
		...(root !== undefined ? { root } : {}),
		...(historicalRoots !== undefined && historicalRoots.length ? { historicalRoots } : {}),
		...(source.recall !== undefined ? { recall: normalizeMemoryRecallSettings(source.recall) } : {}),
		...(source.retrospective !== undefined ? { retrospective: normalizeMemoryRetrospectiveSettings(source.retrospective) } : {}),
		...(source.consolidation !== undefined ? { consolidation: normalizeMemoryConsolidationSettings(source.consolidation) } : {}),
	};
}
