import { DEFAULT_MEMORY_ROOT, ENTRY_ID_PATTERN, normalizeMemoryRootList, parseMemoryPath, safeMemoryRelativePath, validateMemoryRoot } from './paths';
import type { ModelChoice } from './types';

/** 复盘设置：独立开关与授权；默认关闭，未授权、暂停或切换接收方时不运行。 */
export interface MemoryRetrospectiveSettings {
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

export const DEFAULT_MEMORY_RETROSPECTIVE_SETTINGS: MemoryRetrospectiveSettings = {
	enabled: false,
	authorized: false,
	model: null,
	paused: false,
	dailyLimit: 12,
	monthlyLimit: 120,
	maxInputBytes: 12_000,
};

/** 记忆整理设置：整理合并与技能建议各有独立开关，默认在长期记忆启用后生效。 */
export interface MemoryConsolidationSettings {
	enabled: boolean;
	skillsEnabled: boolean;
}

export const DEFAULT_MEMORY_CONSOLIDATION_SETTINGS: MemoryConsolidationSettings = {
	enabled: true,
	skillsEnabled: true,
};

/** 召回设置：常驻记忆总预算（按 2 字节/token 估算）与每轮自动召回的经验条数。 */
export interface MemoryRecallSettings {
	budgetTokens: number;
	/** 自动召回经验在所有临时 memories 提示中的整轮总预算（token）。 */
	experienceBudgetTokens: number;
	limit: number;
}

export const DEFAULT_MEMORY_RECALL_SETTINGS: MemoryRecallSettings = {
	budgetTokens: 1_600,
	experienceBudgetTokens: 2_400,
	limit: 3,
};

/** 历史记忆目录保留上限；达到上限时拒绝切换而不是静默丢弃旧排除。 */
export const MAX_MEMORY_HISTORICAL_ROOTS = 100;

/** 长期记忆设置：启用即主聊天默认使用；默认关闭，独立于旧聊天原话授权。 */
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

export function normalizeMemoryRetrospectiveSettings(raw: unknown): MemoryRetrospectiveSettings {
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

export function normalizeMemoryConsolidationSettings(raw: unknown): MemoryConsolidationSettings {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_MEMORY_CONSOLIDATION_SETTINGS };
	const value = raw as Record<string, unknown>;
	return {
		enabled: value.enabled !== false,
		skillsEnabled: value.enabled !== false && value.skillsEnabled !== false,
	};
}

export function normalizeMemoryRecallSettings(raw: unknown): MemoryRecallSettings {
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

/** 切换长期记忆总开关时保留其他所有新字段；关闭后自动撤销复盘授权。 */
export function setMemoryEnabled(raw: unknown, enabled: boolean): MemorySettings {
	const current = normalizeMemorySettings(raw);
	const retrospective = current.retrospective;
	const consolidation = current.consolidation;
	return normalizeMemorySettings({
		...current,
		enabled,
		...(retrospective !== undefined
			? { retrospective: enabled ? retrospective : { ...normalizeMemoryRetrospectiveSettings(retrospective), authorized: false } }
			: {}),
		...(consolidation !== undefined ? { consolidation } : {}),
	});
}

export interface ExistingMemoryFile {
	path: string;
	content?: string;
}

function validMemoryPathShape(root: string, path: string): boolean {
	if (!parseMemoryPath(root, path)) return false;
	const safe = safeMemoryRelativePath(path);
	if (!safe) return false;
	const name = safe.slice(root.length + 1).split('/').at(-1) ?? '';
	if (!name.endsWith('.md')) return false;
	const stem = name.slice(0, -3);
	return ENTRY_ID_PATTERN.test(stem);
}

function looksLikeMemoryMarkdown(content: string): boolean {
	// 只接受带记忆标记的合法记忆文件；普通笔记或损坏文件一律视作普通文件。
	const head = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(content);
	if (!head) return false;
	return /^scribe-memory:[ \t]*1[ \t]*$/mu.test(head[1] ?? '') && /(?:^|\n)##[ \t]+摘要[ \t]*(?:\r?\n|$)/u.test(content.slice(head[0].length));
}

/**
 * 计算根目录切换结果：记录旧目录并继续排除；若目标目录已含非记忆文件或结构不合法的记忆文件则拒绝，
 * 防止把普通笔记从知识库与笔记索引中隐藏。不自动迁移或重学旧目录的记忆。
 */
export function planMemoryRootChange(raw: unknown, nextRoot: unknown, existingFiles: readonly (string | ExistingMemoryFile)[] = []):
	| { ok: true; memory: MemorySettings }
	| { ok: false; reason: 'not-empty' }
	| { ok: false; reason: 'too-many-roots'; limit: number } {
	const normalized = validateMemoryRoot(typeof nextRoot === 'string' ? nextRoot.trim() : '');
	for (const entry of existingFiles) {
		const path = typeof entry === 'string' ? entry : entry.path;
		const content = typeof entry === 'string' ? undefined : entry.content;
		if (!path || (path !== normalized && !path.startsWith(normalized + '/'))) continue;
		if (!validMemoryPathShape(normalized, path)) return { ok: false, reason: 'not-empty' };
		// 任何文件缺少正文都无法确认是合法记忆，不能按目录形状放行。
		if (typeof content !== 'string' || !looksLikeMemoryMarkdown(content)) return { ok: false, reason: 'not-empty' };
	}
	const current = normalizeMemorySettings(raw);
	const currentRoot = current.root ?? DEFAULT_MEMORY_ROOT;
	if (normalized === currentRoot) return { ok: true, memory: current };
	const historicalRoots = [...new Set([...(current.historicalRoots ?? []), currentRoot])].filter(item => item !== normalized);
	if (historicalRoots.length > MAX_MEMORY_HISTORICAL_ROOTS) {
		return { ok: false, reason: 'too-many-roots', limit: MAX_MEMORY_HISTORICAL_ROOTS };
	}
	return { ok: true, memory: normalizeMemorySettings({ ...current, root: normalized, historicalRoots }) };
}

/** 更新复盘设置时保留其它字段；已授权状态下更换接收模型立即撤销授权。 */
export function updateMemoryRetrospectiveSettings(raw: unknown, update: Partial<MemoryRetrospectiveSettings>): MemorySettings {
	const current = normalizeMemorySettings(raw);
	const previous = normalizeMemoryRetrospectiveSettings(current.retrospective);
	const next = normalizeMemoryRetrospectiveSettings({ ...previous, ...update });
	const wasAuthorized = previous.enabled && previous.authorized;
	if (wasAuthorized && update.model !== undefined && !sameMemoryModelChoice(previous.model, next.model)) next.authorized = false;
	if (!next.enabled || !next.authorized) next.authorized = false;
	return normalizeMemorySettings({ ...current, retrospective: next });
}

export function updateMemoryRecallSettings(raw: unknown, update: Partial<MemoryRecallSettings>): MemorySettings {
	const current = normalizeMemorySettings(raw);
	return normalizeMemorySettings({ ...current, recall: normalizeMemoryRecallSettings({ ...normalizeMemoryRecallSettings(current.recall), ...update }) });
}

export function updateMemoryConsolidationSettings(raw: unknown, update: Partial<MemoryConsolidationSettings>): MemorySettings {
	const current = normalizeMemorySettings(raw);
	return normalizeMemorySettings({
		...current,
		consolidation: normalizeMemoryConsolidationSettings({ ...normalizeMemoryConsolidationSettings(current.consolidation), ...update }),
	});
}

export function sameMemoryModelChoice(a: ModelChoice | null | undefined, b: ModelChoice | null | undefined): boolean {
	return (a?.providerId ?? null) === (b?.providerId ?? null) && (a?.model ?? null) === (b?.model ?? null);
}