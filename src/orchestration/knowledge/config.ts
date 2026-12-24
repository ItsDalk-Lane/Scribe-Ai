import { join } from 'node:path';
import type { EmbeddingRef } from '../semantic/backend';
import { ensurePrivateStoredDirectory, readStoredJson, writeStoredJson } from '../storage/jsonFile';
import { SCRIBE_DATA_DIRECTORY } from '../storage/paths';
import { DEFAULT_KNOWLEDGE_CATEGORIES, knowledgeError, type KnowledgeCategoryConfig, type KnowledgeScope } from './types';
import { applyCategories, isPathWithinDirectory, normalizeDirectoryPath, normalizeVaultRelativePath } from './formats';
import { sha256Hex } from './hashing';

/** 一个模型选择；主聊天以外的知识库任务只用文本/嵌入模型。 */
export interface KnowledgeModelChoice {
	providerId: string;
	model: string;
}

export interface KnowledgeBuildLimits {
	/** 同时处理的文档数，即后台外部请求的最大并发。 */
	concurrency: number;
	/** 每分钟外部模型/嵌入请求上限。 */
	requestsPerMinute: number;
	/** 每月全部知识库任务（建库与深度检索）的 Token 上限。 */
	monthlyTokens: number;
}

export interface KnowledgeScopeSnapshot {
	scope: KnowledgeScope;
	excludeDirectories: string[];
	excludeFiles: string[];
	categories: Required<KnowledgeCategoryConfig>;
}

/** 授权绑定：模型/提供商/地址摘要 + 本机设备标识 + 已同意的最小范围快照。范围只能继续缩小，扩大需重新确认。 */
export interface KnowledgeAuthorization {
	modelBinding: string;
	deviceId: string;
	scope: KnowledgeScopeSnapshot;
	grantedAt: number;
}

export interface KnowledgeConfig {
	version: 1;
	enabled: boolean;
	scope: KnowledgeScope;
	excludeDirectories: string[];
	excludeFiles: string[];
	categories: Required<KnowledgeCategoryConfig>;
	extractionModel: KnowledgeModelChoice | null;
	/** null 表示深度检索与提炼共用同一模型。 */
	deepModel: KnowledgeModelChoice | null;
	embeddingModel: EmbeddingRef;
	limits: KnowledgeBuildLimits;
	/**
	 * 提炼请求打包：auto 按提炼模型上下文自适应合包；off 逐块单独调用。
	 * 只改变请求发送方式，不改变存储分块与指纹，切换不触发重建，也不进入授权指纹。
	 */
	extractionBatching: 'auto' | 'off';
	authorization: KnowledgeAuthorization | null;
	paused: boolean;
}

export const DEFAULT_EMBEDDING_REF: EmbeddingRef = { providerId: '', model: 'BGE-small-zh-v1.5' };
export const DEFAULT_KNOWLEDGE_LIMITS: KnowledgeBuildLimits = { concurrency: 1, requestsPerMinute: 30, monthlyTokens: 2_000_000 };

const MAX_CONCURRENCY = 8;
const MAX_REQUESTS_PER_MINUTE = 600;
const MAX_MONTHLY_TOKENS = 1_000_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return [...new Set(raw.filter((item): item is string => typeof item === 'string' && Boolean(item)))];
}

function modelChoice(raw: unknown): KnowledgeModelChoice | null {
	if (!isRecord(raw) || typeof raw.providerId !== 'string' || typeof raw.model !== 'string') return null;
	if (!raw.providerId || !raw.model || raw.providerId.includes('\0') || raw.model.includes('\0')) return null;
	return { providerId: raw.providerId, model: raw.model };
}

function embeddingRef(raw: unknown): EmbeddingRef {
	const parsed = modelChoice(raw);
	return parsed && (parsed.providerId || parsed.model) ? parsed : { ...DEFAULT_EMBEDDING_REF };
}

function finiteLimit(value: unknown, fallback: number, max: number): number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max ? value : fallback;
}

export function normalizeKnowledgeScope(scope: unknown): KnowledgeScope {
	if (!isRecord(scope)) return { kind: 'vault' };
	if (scope.kind === 'vault') return { kind: 'vault' };
	if (scope.kind === 'directory') {
		const path = normalizeDirectoryPath(scope.path as string);
		if (path !== undefined) return { kind: 'directory', path };
	}
	throw knowledgeError('scope-invalid', '知识库范围必须是整库或库内目录。');
}

function normalizedExclusions(raw: unknown): string[] {
	const result: string[] = [];
	for (const item of stringList(raw).sort()) {
		const directory = normalizeDirectoryPath(item);
		if (directory === undefined) throw knowledgeError('scope-invalid', '排除目录必须是库内相对路径：' + item);
		if (!result.includes(directory)) result.push(directory);
	}
	return result;
}

function normalizedFiles(raw: unknown): string[] {
	const result: string[] = [];
	for (const item of stringList(raw).sort()) {
		const file = normalizeVaultRelativePath(item);
		if (file === undefined) throw knowledgeError('scope-invalid', '排除文件必须是库内相对路径：' + item);
		if (!result.includes(file)) result.push(file);
	}
	return result;
}

function normalizedCategories(raw: unknown): Required<KnowledgeCategoryConfig> {
	if (raw !== undefined && raw !== null && !isRecord(raw)) throw knowledgeError('invalid-argument', '文档类别配置无效。');
	return applyCategories(raw as KnowledgeCategoryConfig | undefined);
}

export function validateKnowledgeConfig(config: unknown): KnowledgeConfig {
	if (!isRecord(config)) throw knowledgeError('invalid-argument', '知识库配置格式无效。');
	const limitsRaw = isRecord(config.limits) ? config.limits : {};
	return {
		version: 1,
		enabled: config.enabled === true,
		scope: normalizeKnowledgeScope(config.scope),
		excludeDirectories: normalizedExclusions(config.excludeDirectories),
		excludeFiles: normalizedFiles(config.excludeFiles),
		categories: normalizedCategories(config.categories),
		extractionModel: modelChoice(config.extractionModel),
		deepModel: modelChoice(config.deepModel),
		embeddingModel: embeddingRef(config.embeddingModel),
		limits: {
			concurrency: finiteLimit(limitsRaw.concurrency, DEFAULT_KNOWLEDGE_LIMITS.concurrency, MAX_CONCURRENCY),
			requestsPerMinute: finiteLimit(limitsRaw.requestsPerMinute, DEFAULT_KNOWLEDGE_LIMITS.requestsPerMinute, MAX_REQUESTS_PER_MINUTE),
			monthlyTokens: finiteLimit(limitsRaw.monthlyTokens, DEFAULT_KNOWLEDGE_LIMITS.monthlyTokens, MAX_MONTHLY_TOKENS),
		},
		extractionBatching: config.extractionBatching === 'off' ? 'off' : 'auto',
		authorization: normalizeAuthorization(config.authorization),
		paused: config.paused === true,
	};
}

function normalizeAuthorization(raw: unknown): KnowledgeAuthorization | null {
	if (!isRecord(raw) || typeof raw.modelBinding !== 'string' || !raw.modelBinding) return null;
	// 授权必须记录本机设备标识；缺失的旧授权一律视为无效，避免同步到其他设备后自动外发。
	if (typeof raw.deviceId !== 'string' || !raw.deviceId || raw.deviceId.includes('\0')) return null;
	if (!isRecord(raw.scope)) return null;
	try {
		return {
			modelBinding: raw.modelBinding,
			deviceId: raw.deviceId,
			scope: scopeSnapshotFrom(raw.scope),
			grantedAt: typeof raw.grantedAt === 'number' && Number.isFinite(raw.grantedAt) ? raw.grantedAt : 0,
		};
	} catch {
		return null;
	}
}

function scopeSnapshotFrom(raw: Record<string, unknown>): KnowledgeScopeSnapshot {
	return {
		scope: normalizeKnowledgeScope(raw.scope),
		excludeDirectories: normalizedExclusions(raw.excludeDirectories),
		excludeFiles: normalizedFiles(raw.excludeFiles),
		categories: normalizedCategories(raw.categories),
	};
}

export function scopeSnapshot(config: Pick<KnowledgeConfig, 'scope' | 'excludeDirectories' | 'excludeFiles' | 'categories'>): KnowledgeScopeSnapshot {
	return {
		scope: normalizeKnowledgeScope(config.scope),
		excludeDirectories: normalizedExclusions(config.excludeDirectories),
		excludeFiles: normalizedFiles(config.excludeFiles),
		categories: normalizedCategories(config.categories),
	};
}

/** 新范围是否被已授权范围完全覆盖（只看范围本身，不看模型）。 */
export function isScopeCoveredBy(next: KnowledgeScopeSnapshot, granted: KnowledgeScopeSnapshot): boolean {
	if (granted.scope.kind === 'directory') {
		if (next.scope.kind !== 'directory' || !isPathWithinDirectory(next.scope.path, granted.scope.path)) return false;
	}
	for (const old of granted.excludeDirectories) {
		const covered = next.excludeDirectories.some((directory) => isPathWithinDirectory(old, directory));
		if (!covered) return false;
	}
	for (const old of granted.excludeFiles) {
		const covered = next.excludeFiles.includes(old)
			|| next.excludeDirectories.some((directory) => isPathWithinDirectory(old, directory));
		if (!covered) return false;
	}
	for (const kind of Object.keys(DEFAULT_KNOWLEDGE_CATEGORIES) as (keyof KnowledgeCategoryConfig)[]) {
		if (next.categories[kind] && !granted.categories[kind]) return false;
	}
	return true;
}

/** 配置整体状态摘要：绑定预扫描开始前的原始配置，任何配置变化都会使旧确认失效。 */
export function knowledgeConfigFingerprint(config: KnowledgeConfig): string {
	const snapshot = scopeSnapshot(config);
	const authorization = config.authorization;
	return sha256Hex(JSON.stringify({
		enabled: config.enabled,
		scope: snapshot,
		extractionModel: config.extractionModel,
		deepModel: config.deepModel,
		embeddingModel: config.embeddingModel,
		limits: { ...config.limits },
		extractionBatching: config.extractionBatching,
		authorization: authorization ? {
			modelBinding: authorization.modelBinding,
			deviceId: authorization.deviceId,
			scope: scopeSnapshot(authorization.scope),
			grantedAt: authorization.grantedAt,
		} : null,
		paused: config.paused,
	}));
}

export interface KnowledgeModelBinding {
	extraction: string | null;
	deep: string | null;
	embedding: string | null;
}

/** 只有三个接收方都可用时才形成完整绑定。 */
export function knowledgeModelBindingDigest(binding: KnowledgeModelBinding): string | null {
	if (!binding.extraction || !binding.deep || !binding.embedding) return null;
	return sha256Hex(JSON.stringify([binding.extraction, binding.deep, binding.embedding]));
}

export type KnowledgeAuthorizationState = 'valid' | 'disabled' | 'missing' | 'incomplete' | 'model-changed' | 'scope-expanded' | 'device-mismatch';

export function authorizationState(
	config: KnowledgeConfig,
	bindingDigest: string | null,
	deviceId?: string,
): KnowledgeAuthorizationState {
	if (!config.authorization) return config.enabled ? 'missing' : 'disabled';
	if (!bindingDigest) return 'incomplete';
	if (!deviceId || !config.authorization.deviceId || config.authorization.deviceId !== deviceId) return 'device-mismatch';
	if (config.authorization.modelBinding !== bindingDigest) return 'model-changed';
	if (!isScopeCoveredBy(scopeSnapshot(config), config.authorization.scope)) return 'scope-expanded';
	return 'valid';
}

/** 是否允许向模型或嵌入服务发送内容（知识库提炼、嵌入与深度检索都要求启用且授权有效）。 */
export function isAuthorized(config: KnowledgeConfig, bindingDigest: string | null, deviceId?: string): boolean {
	return config.enabled && authorizationState(config, bindingDigest, deviceId) === 'valid';
}

export function grantAuthorization(config: KnowledgeConfig, bindingDigest: string, deviceId: string, now = Date.now()): KnowledgeConfig {
	if (!bindingDigest) throw knowledgeError('authorization-required', '请先选择可用的提炼模型、深度模型与嵌入模型，再确认授权。');
	if (typeof deviceId !== 'string' || !deviceId || deviceId.includes('\0')) {
		throw knowledgeError('authorization-required', '缺少本机设备标识，无法绑定授权。');
	}
	return {
		...config,
		authorization: { modelBinding: bindingDigest, deviceId, scope: scopeSnapshot(config), grantedAt: now },
	};
}

/** 配置变化后收窄授权快照；模型/接收方/设备变化或范围扩大则撤销授权。 */
export function reconcileAuthorization(
	next: KnowledgeConfig,
	previous: KnowledgeConfig,
	bindingDigest: string | null,
	deviceId?: string,
): KnowledgeConfig {
	const auth = previous.authorization;
	if (!auth) return next.authorization === auth ? next : { ...next, authorization: null };
	if (!deviceId || auth.deviceId !== deviceId || !bindingDigest || auth.modelBinding !== bindingDigest || !isScopeCoveredBy(scopeSnapshot(next), auth.scope)) {
		return { ...next, authorization: null };
	}
	return { ...next, authorization: { ...auth, scope: scopeSnapshot(next) } };
}

/** 旧笔记来源的排除项按路径段前缀或精确文件处理；只有已知文档扩展名才归为文件，其余保守按目录前缀。 */
const LEGACY_FILE_PATTERN = /\.(?:md|markdown|txt|pdf|docx|xlsx)$/iu;

function legacyExcludes(raw: unknown): { directories: string[]; files: string[] } {
	const directories: string[] = [];
	const files: string[] = [];
	for (const item of stringList(raw)) {
		const trimmed = item.trim();
		const directory = normalizeDirectoryPath(item);
		if (directory === undefined) continue;
		if (!trimmed.endsWith('/') && LEGACY_FILE_PATTERN.test(directory)) {
			const file = normalizeVaultRelativePath(directory);
			if (file && !files.includes(file)) files.push(file);
		} else if (!directories.includes(directory)) {
			directories.push(directory);
		}
	}
	return { directories: directories.sort(), files: files.sort() };
}

function legacyModel(legacy: Record<string, unknown> | undefined): EmbeddingRef {
	if (!legacy) return { ...DEFAULT_EMBEDDING_REF };
	if (isRecord(legacy.model)) return embeddingRef(legacy.model);
	if (typeof legacy.providerModel === 'string' || typeof legacy.providerId === 'string') {
		return embeddingRef({ providerId: legacy.providerId ?? '', model: legacy.providerModel ?? '' });
	}
	return { ...DEFAULT_EMBEDDING_REF };
}

function tolerantList(raw: unknown, normalize: (item: string) => string | undefined): string[] {
	const result: string[] = [];
	for (const item of stringList(raw).sort()) {
		const normalized = normalize(item);
		if (normalized !== undefined && !result.includes(normalized)) result.push(normalized);
	}
	return result;
}

/**
 * 从旧笔记来源的偏好初始化默认配置：沿用嵌入模型与排除项，但始终默认关闭且不带授权。
 * 支持 v2 的 notes 对象（含 exclude）与旧版顶层 exclude，也兼容分离的新格式字段。
 */
export function initializeKnowledgeConfig(legacyPreferences?: unknown): KnowledgeConfig {
	const root = isRecord(legacyPreferences) ? legacyPreferences : {};
	const notes = isRecord(root.notes) ? root.notes : undefined;
	const legacy = notes ?? (Array.isArray(root.exclude) || Array.isArray(root.excludeDirectories) || Array.isArray(root.excludeFiles)
		|| typeof root.model === 'string' || typeof root.providerModel === 'string' ? root : undefined);
	const model = legacyModel(legacy);
	const prefixSources = [notes?.exclude, root.exclude].flatMap((raw) => legacyExcludes(raw).directories);
	const prefixFiles = [notes?.exclude, root.exclude].flatMap((raw) => legacyExcludes(raw).files);
	const directories = [...new Set([
		...tolerantList(notes?.excludeDirectories, normalizeDirectoryPath),
		...tolerantList(root.excludeDirectories, normalizeDirectoryPath),
		...prefixSources,
	])].sort();
	const files = [...new Set([
		...tolerantList(notes?.excludeFiles, normalizeVaultRelativePath),
		...tolerantList(root.excludeFiles, normalizeVaultRelativePath),
		...prefixFiles,
	])].sort();
	return {
		version: 1,
		enabled: false,
		scope: { kind: 'vault' },
		excludeDirectories: directories,
		excludeFiles: files,
		categories: { ...DEFAULT_KNOWLEDGE_CATEGORIES },
		extractionModel: null,
		deepModel: null,
		embeddingModel: model,
		limits: { ...DEFAULT_KNOWLEDGE_LIMITS },
		extractionBatching: 'auto',
		authorization: null,
		paused: false,
	};
}

export function knowledgeConfigPath(vaultRoot: string): string {
	return join(vaultRoot, SCRIBE_DATA_DIRECTORY, 'knowledge', 'config.json');
}

async function ensureKnowledgeDirectory(vaultRoot: string): Promise<string> {
	await ensurePrivateStoredDirectory(join(vaultRoot, SCRIBE_DATA_DIRECTORY), true);
	const directory = join(vaultRoot, SCRIBE_DATA_DIRECTORY, 'knowledge');
	await ensurePrivateStoredDirectory(directory);
	return directory;
}

/** 读取独立配置文件；不存在或损坏时退回默认（关闭）配置，并由调用方决定是否写回。 */
export async function loadKnowledgeConfig(vaultRoot: string, legacyPreferences?: unknown): Promise<{ config: KnowledgeConfig; existed: boolean }> {
	const path = knowledgeConfigPath(vaultRoot);
	const stored = await readStoredJson(path).catch((error: unknown) => {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	});
	if (stored === undefined) return { config: initializeKnowledgeConfig(legacyPreferences), existed: false };
	try {
		const config = validateKnowledgeConfig(stored);
		// 手动改坏或旧版本导致授权快照不完整时，保持关闭更安全。
		return { config, existed: true };
	} catch {
		return { config: initializeKnowledgeConfig(legacyPreferences), existed: false };
	}
}

export async function saveKnowledgeConfig(vaultRoot: string, config: KnowledgeConfig): Promise<void> {
	await ensureKnowledgeDirectory(vaultRoot);
	await writeStoredJson(knowledgeConfigPath(vaultRoot), config);
}

export function scopeOptionsFrom(
	config: Pick<KnowledgeConfig, 'scope' | 'excludeDirectories' | 'excludeFiles' | 'categories'>,
	extra?: { configDir?: string; pluginDataDir?: string; memoryRoots?: readonly string[] },
) {
	return {
		excludeDirectories: config.excludeDirectories,
		excludeFiles: config.excludeFiles,
		categories: config.categories,
		...(extra?.configDir ? { configDir: extra.configDir } : {}),
		...(extra?.pluginDataDir ? { pluginDataDir: extra.pluginDataDir } : {}),
		...(extra?.memoryRoots ? { memoryRoots: extra.memoryRoots } : {}),
	};
}