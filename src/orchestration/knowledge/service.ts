import { Buffer } from 'node:buffer';
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { EmbeddingPause, type PauseReason } from '../../communication/embeddingLimits';
import { embeddingBatch } from '../../communication/embeddings';
import type { EmbeddingRef } from '../semantic/backend';
import {
	authorizationState,
	grantAuthorization,
	isAuthorized,
	isScopeCoveredBy,
	knowledgeConfigFingerprint,
	knowledgeModelBindingDigest,
	loadKnowledgeConfig,
	reconcileAuthorization,
	saveKnowledgeConfig,
	scopeOptionsFrom,
	scopeSnapshot,
	validateKnowledgeConfig,
	type KnowledgeAuthorizationState,
	type KnowledgeBuildLimits,
	type KnowledgeConfig,
	type KnowledgeModelChoice,
	type KnowledgeScopeSnapshot,
} from './config';
import type { KnowledgeDatabase } from './database';
import {
	estimateExtractionOutputTokens,
	preScanKnowledge,
	type KnowledgePreScanResult,
} from './estimator';
import { planExtractionBatches } from './batching';
import {
	batchExtractionResponseSchema,
	batchExtractionSystemPrompt,
	batchExtractionUserPrompt,
	buildChunkExtractionBundle,
	chunkSourceOfParsed,
	entityEmbeddingText,
	extractionModelId,
	extractionResponseSchema,
	extractionSystemPrompt,
	extractionUserPrompt,
	knowledgePointEmbeddingText,
	parseBatchExtractionContent,
	parseExtractionContent,
	parseQueryEntitiesContent,
	parseRerankContent,
	queryEntitiesResponseSchema,
	queryEntitiesSystemPrompt,
	relationEmbeddingText,
	rerankResponseSchema,
	rerankSystemPrompt,
	rerankUserPrompt,
	type ChunkExtractionBundle,
	type ParsedExtraction,
} from './extraction';
import { documentKindForPath, isPathWithinDirectory, normalizeVaultRelativePath } from './formats';
import {
	entityContentHash,
	knowledgePointContentHash,
	relationContentHash,
	titleContentHash,
} from './hashing';
import {
	estimateTextTokens,
	type KnowledgeCallUsage,
	type KnowledgeEmbeddingBindingInfo,
	type KnowledgeGateway,
	type KnowledgeReceiverBindingInfo,
} from './gateway';
import { openKnowledgeDatabase } from './open';
import { KnowledgeRequestPacer } from './requestPacer';
import { documentInputFromParsed, parseKnowledgeFile, type KnowledgeParseOptions } from './parse';
import {
	createSearchReceipt,
	parseSearchReceipt,
	runKnowledgeRetrieval,
	verifySearchReceipt,
	type KnowledgeHitScores,
	type KnowledgeReceiptReadResult,
	type KnowledgeRetrievalAccess,
	type KnowledgeSearchHit,
	type KnowledgeSearchMode,
	type KnowledgeSearchOptions,
	type KnowledgeSearchReceipt,
	type KnowledgeSearchResult,
	type KnowledgeSearchStage,
	type KnowledgeSearchStatus,
} from './retrieval';
import { evaluateScopePath, scanKnowledgeScope } from './scope';
import type { SqliteModuleLoader } from './sqlite';
import {
	KnowledgeError,
	knowledgeAbortError,
	knowledgeError,
	type BuildJobRecord,
	type ChunkRecord,
	type EntityInput,
	type EntityRecord,
	type FailureRecord,
	type KnowledgeDiagnostic,
	type KnowledgeDocumentKind,
	type KnowledgeDocumentRecord,
	type KnowledgeDocumentInput,
	type KnowledgePointInput,
	type KnowledgePointRecord,
	type KnowledgeStats,
	type ObsidianMetadata,
	type ParsedChunk,
	type RelationInput,
	type RelationRecord,
	type ScopeScanSuccess,
	type UsageInput,
	type VectorKind,
} from './types';

/** 扫描失败的目录及其子项不能视为已删除。按路径段查找，避免把同名前缀的其他目录一起停用。 */
function unconfirmedInScan(scan: ScopeScanSuccess) {
	const paths = new Set<string>();
	for (const diagnostic of scan.diagnostics) {
		if (diagnostic.code === 'too-many-items') return () => true;
		if (diagnostic.path && (diagnostic.code === 'scope-unreadable' || diagnostic.code === 'file-unreadable')) paths.add(diagnostic.path);
	}
	if (!paths.size) return undefined;
	return (path: string) => {
		for (;;) {
			if (paths.has(path)) return true;
			const slash = path.lastIndexOf('/');
			if (slash < 0) return false;
			path = path.slice(0, slash);
		}
	};
}

function missingSource(error: unknown) {
	return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

export type KnowledgeServiceIssue = 'unavailable' | 'disabled' | 'paused' | 'authorization' | 'budget' | 'accounting';
export type KnowledgeBuildPhase = 'initial' | 'incremental' | 'deep' | 'query';

export interface KnowledgeServiceOptions {
	vaultRoot: string;
	gateway: KnowledgeGateway;
	/** 旧版 retrievalPreferences()，用于首次生成配置时沿用嵌入模型与排除项；生成后始终默认关闭。 */
	legacyPreferences?: unknown;
	configDir?: string;
	pluginDataDir?: string;
	/** 当前与历史记忆根目录（库内相对路径）；始终排除在知识库范围之外。 */
	memoryRoots?: () => readonly string[];
	loadPdfJs?: import('./pdf').PdfJsLoader | null;
	parseLimits?: import('./limits').KnowledgeParseLimits;
	debounceMs?: number;
	now?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	maxAttempts?: number;
	openSqlite?: SqliteModuleLoader;
	disableFts5?: boolean;
	/** 本机设备标识（阶段 3 注入）；授权绑定该标识，缺失或不匹配时授权无效且不外发。 */
	deviceId?: string;
}

export type KnowledgeServiceOpenResult =
	| { status: 'ready'; service: KnowledgeService }
	| { status: 'unavailable'; diagnostic: KnowledgeDiagnostic };

export type KnowledgeConfigPatch = Partial<Pick<
	KnowledgeConfig,
	| 'scope' | 'excludeDirectories' | 'excludeFiles' | 'categories'
	| 'extractionModel' | 'deepModel' | 'embeddingModel' | 'limits' | 'extractionBatching' | 'paused' | 'enabled'
>>;

/** 预扫描确认时的原子性约束：绑定原始配置状态与预览中的接收方绑定摘要。 */
export interface KnowledgeConfigUpdateGuard {
	baseFingerprint?: string;
	expectedBindingDigest?: string | null;
}

export interface KnowledgeReconcileSummary {
	scanned: number;
	removed: number;
	queued: number;
	diagnostics: KnowledgeDiagnostic[];
}

export interface KnowledgeFileFilter {
	kind?: KnowledgeDocumentKind;
	prefix?: string;
	status?: 'indexed' | 'partial' | 'failed';
	query?: string;
	missingVectors?: boolean;
	limit?: number;
}

export interface KnowledgeFileSummary extends KnowledgeDocumentRecord {
	knowledgePoints: number;
	entities: number;
	relations: number;
	vectors: number;
	missingVectors: number;
	failedAttempts: number;
}

export interface KnowledgeVectorStatus {
	kind: VectorKind;
	expected: number;
	present: number;
	missing: string[];
	model: string | null;
}

export interface KnowledgeFileDetail {
	document: KnowledgeDocumentRecord;
	chunks: ChunkRecord[];
	knowledgePoints: KnowledgePointRecord[];
	entities: EntityRecord[];
	relations: RelationRecord[];
	metadata: ObsidianMetadata | undefined;
	vectorStatus: KnowledgeVectorStatus[];
	failures: FailureRecord[];
}

export interface KnowledgeUsageBreakdown {
	calls: number;
	estimatedCalls?: number;
	inputTokens: number;
	outputTokens: number;
}

export interface KnowledgeUsageSummary {
	monthStart: number;
	monthLimit: number;
	monthUsed: number;
	monthReserved: number;
	month: { initial: KnowledgeUsageBreakdown; incremental: KnowledgeUsageBreakdown; deep: KnowledgeUsageBreakdown; query: KnowledgeUsageBreakdown; total: KnowledgeUsageBreakdown };
	allTime: { initial: KnowledgeUsageBreakdown; incremental: KnowledgeUsageBreakdown; deep: KnowledgeUsageBreakdown; query: KnowledgeUsageBreakdown; total: KnowledgeUsageBreakdown };
}

export interface KnowledgeServiceStatus {
	ready: boolean;
	enabled: boolean;
	paused: boolean;
	issue: KnowledgeServiceIssue | undefined;
	authorization: KnowledgeAuthorizationState;
	models: {
		extraction: KnowledgeModelChoice | null;
		deep: KnowledgeModelChoice | null;
		embedding: EmbeddingRef;
		extractionAvailable: boolean;
		deepAvailable: boolean;
		embeddingAvailable: boolean;
		vectorModel: string | null;
	};
	scope: KnowledgeScopeSnapshot;
	limits: KnowledgeBuildLimits;
	pending: number;
	active: number;
	progress: { processed: number; skipped: number; failed: number; active: number; pending: number; total: number };
	stats: KnowledgeStats;
	usage: KnowledgeUsageSummary;
	lastBuild?: BuildJobRecord;
	generation: number;
}

export interface KnowledgeVaultFile {
	path: string;
	children?: unknown;
}

export interface KnowledgeVaultLike {
	on(event: 'create' | 'modify' | 'delete', callback: (file: KnowledgeVaultFile) => void): unknown;
	on(event: 'rename', callback: (file: KnowledgeVaultFile, oldPath: string) => void): unknown;
	offref?(ref: unknown): void;
}

export type KnowledgeFileEvent =
	| { type: 'create' | 'modify' | 'delete'; path: string }
	| { type: 'rename'; path: string; oldPath: string; isDirectory?: boolean };

interface VectorOwnerSpec {
	kind: VectorKind;
	ownerKey: string;
	text: string;
	contentHash: string;
}

interface ReuseSnapshot {
	graph: { knowledgePoints: KnowledgePointRecord[]; entities: EntityRecord[]; relations: RelationRecord[] };
	vectors: Array<{ kind: VectorKind; ownerKey: string; model: string; vector: Float32Array; contentHash: string }>;
}

interface MonthMeter {
	start: number;
	used: number;
	reserved: number;
	buildBlocked: boolean;
	waiters: Set<() => void>;
}

interface RequestUsage extends KnowledgeCallUsage {
	calls?: number;
}

type SettledUsage = UsageInput & Required<Pick<UsageInput, 'createdAt' | 'calls' | 'inputTokens' | 'outputTokens'>>;

interface RequestReservation {
	maxTokens: number;
	onDispatch: () => void;
	onUsage: (usage: RequestUsage) => void;
}

function building(phase: KnowledgeBuildPhase): boolean {
	return phase === 'initial' || phase === 'incremental';
}

interface FileIdentity {
	ino: number;
	dev: number;
	size: number;
	mtimeMs: number;
	ctimeMs?: number;
}

interface ContentHashEntry {
	signature: string;
	hash: string;
}

interface DispatchGuard {
	/** 限速等待结束后的异步复核（含文件系统版本检查）。 */
	afterWait?: () => Promise<void>;
	/** 底层发送前的同步复核，网关 authorize 回调中再次执行。 */
	beforeSend?: () => void;
}

class DispatchBlockedError extends KnowledgeError {
	constructor(readonly block: 'paused' | 'invalid') {
		super({ code: 'cancelled', message: block === 'paused' ? '知识库已暂停，外发已取消。' : '文档或范围已变化，外发已取消。' });
		this.name = 'DispatchBlockedError';
	}
}

type TaskOutcome = 'processed' | 'skipped' | 'failed' | 'requeued' | 'discarded';
type MeteredPhase = KnowledgeBuildPhase;

const VECTOR_KIND_ORDER: readonly VectorKind[] = ['original', 'title', 'knowledge', 'entity', 'relation'];

function monthStartOf(now: number): number {
	const date = new Date(now);
	return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
}

function monthRange(start: number) {
	const date = new Date(start);
	return { since: start, until: new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime() };
}

function completionDescriptor(binding: KnowledgeReceiverBindingInfo): string {
	return JSON.stringify([binding.providerId, binding.model, binding.identity, binding.address, binding.api ?? '', binding.local ?? false, binding.restricted ?? false]);
}

function embeddingDescriptor(binding: KnowledgeEmbeddingBindingInfo): string {
	return JSON.stringify([
		binding.providerId, binding.model, binding.identity, binding.address, binding.api ?? '',
		binding.space, binding.endpoint, binding.dimensions ?? null, binding.local ?? false, binding.restricted ?? false,
	]);
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === 'AbortError';
}

function sameAddress(actual: string, expected: string): boolean {
	const left = URL.parse(actual);
	const right = URL.parse(expected);
	if (!left || !right) return false;
	if (left.origin !== right.origin) return false;
	const prefix = right.pathname.replace(/\/+$/u, '');
	return !prefix || left.pathname === prefix || left.pathname.startsWith(prefix + '/');
}

function cloneScopeSnapshot(snapshot: KnowledgeScopeSnapshot): KnowledgeScopeSnapshot {
	return {
		scope: { ...snapshot.scope },
		excludeDirectories: [...snapshot.excludeDirectories],
		excludeFiles: [...snapshot.excludeFiles],
		categories: { ...snapshot.categories },
	};
}

function cloneConfig(config: KnowledgeConfig): KnowledgeConfig {
	return {
		...config,
		scope: { ...config.scope },
		excludeDirectories: [...config.excludeDirectories],
		excludeFiles: [...config.excludeFiles],
		categories: { ...config.categories },
		extractionModel: config.extractionModel ? { ...config.extractionModel } : null,
		deepModel: config.deepModel ? { ...config.deepModel } : null,
		embeddingModel: { ...config.embeddingModel },
		limits: { ...config.limits },
		authorization: config.authorization ? { ...config.authorization, scope: cloneScopeSnapshot(config.authorization.scope) } : null,
	};
}

function sameModelChoice(a: KnowledgeModelChoice | null, b: KnowledgeModelChoice | null): boolean {
	return a?.providerId === b?.providerId && a?.model === b?.model;
}

function sameScopeRules(a: KnowledgeConfig, b: KnowledgeConfig): boolean {
	return JSON.stringify(scopeSnapshot(a)) === JSON.stringify(scopeSnapshot(b));
}

function emptyBreakdown(): KnowledgeUsageBreakdown {
	return { calls: 0, inputTokens: 0, outputTokens: 0 };
}

function addBreakdown(target: KnowledgeUsageBreakdown, row: KnowledgeUsageBreakdown): void {
	target.calls += row.calls;
	if (row.estimatedCalls) target.estimatedCalls = (target.estimatedCalls ?? 0) + row.estimatedCalls;
	target.inputTokens += row.inputTokens;
	target.outputTokens += row.outputTokens;
}

function buildUsageBlock(rows: ReadonlyArray<KnowledgeUsageBreakdown & { stage: string }>) {
	const block = { initial: emptyBreakdown(), incremental: emptyBreakdown(), deep: emptyBreakdown(), query: emptyBreakdown(), total: emptyBreakdown() };
	for (const row of rows) {
		const phase = row.stage.split(':')[0];
		if (phase === 'initial') addBreakdown(block.initial, row);
		else if (phase === 'incremental') addBreakdown(block.incremental, row);
		else if (phase === 'deep') addBreakdown(block.deep, row);
		else if (phase === 'query') addBreakdown(block.query, row);
		addBreakdown(block.total, row);
	}
	return block;
}

export class KnowledgeService {
	private config: KnowledgeConfig;
	private readonly db: KnowledgeDatabase;
	private readonly gateway: KnowledgeGateway;
	private readonly root: string;
	private readonly configDir?: string;
	private readonly pluginDataDir?: string;
	private readonly memoryRoots?: () => readonly string[];
	private readonly loadPdfJs: KnowledgeServiceOptions['loadPdfJs'];
	private readonly parseLimits: KnowledgeServiceOptions['parseLimits'];
	private readonly debounceMs: number;
	private readonly maxAttempts: number;
	private readonly now: () => number;
	private readonly pacer: KnowledgeRequestPacer;
	private readonly listeners = new Set<() => void>();
	private readonly pending = new Map<string, { phase: 'initial' | 'incremental' }>();
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly pathEpochs = new Map<string, number>();
	private readonly reuseSnapshots = new Map<string, ReuseSnapshot>();
	/** 建库或核对时记录的源文件身份；用于文件事件到达前快速识别替换。 */
	private readonly sourceIdentities = new Map<string, FileIdentity>();
	/** 按需缓存文件内容指纹，避免每次回执复核都同步读取整个文件。 */
	private readonly contentHashes = new Map<string, ContentHashEntry>();
	private readonly activeTasks = new Set<Promise<void>>();
	private readonly activePaths = new Map<string, number>();
	private readonly idleWaiters: Array<() => void> = [];
	private abortController = new AbortController();
	private foregroundAbort = new AbortController();
	private meter!: MonthMeter;
	private metering = 0;
	private dataVersion?: number;
	private readonly unsettled: Array<{ id?: number; row: SettledUsage }> = [];
	private configWriteChain: Promise<void> = Promise.resolve();
	/** 每次配置写入前递增；用于确认操作在异步写盘期间发现并发配置改动。 */
	private configRevision = 0;
	/** 安全相关配置写盘期间暂停调度，避免旧任务收尾时启动新外发。 */
	private configWritePending = 0;
	private generation = 0;
	private active = 0;
	private closed = false;
	private ready = false;
	private started = false;
	private initialPhase: boolean;
	private jobId: string | null = null;
	private jobStats = { processed: 0, skipped: 0, failed: 0 };
	private issue: KnowledgeServiceIssue | undefined;
	private embeddingPause: PauseReason | null = null;
	private readonly deviceId: string | undefined;
	private renameScans = 0;

	constructor(options: KnowledgeServiceOptions, db: KnowledgeDatabase, config: KnowledgeConfig) {
		this.db = db;
		this.gateway = options.gateway;
		this.root = db.vaultRoot;
		this.config = config;
		this.configDir = options.configDir;
		this.pluginDataDir = options.pluginDataDir;
		this.memoryRoots = options.memoryRoots;
		this.loadPdfJs = options.loadPdfJs;
		this.parseLimits = options.parseLimits;
		this.debounceMs = options.debounceMs ?? 300;
		this.maxAttempts = Math.max(1, options.maxAttempts ?? 2);
		this.now = options.now ?? (() => Date.now());
		this.deviceId = typeof options.deviceId === 'string' && options.deviceId && !options.deviceId.includes('\0') ? options.deviceId : undefined;
		const defaultSleep = (ms: number, signal?: AbortSignal) => delay(ms, undefined, signal ? { signal } : undefined).then(() => undefined);
		this.pacer = new KnowledgeRequestPacer(() => this.config.limits.requestsPerMinute, this.now, options.sleep ?? defaultSleep);
		this.initialPhase = db.listDocuments().length === 0;
		this.refreshMonth();
	}

	private assertOpen(): void {
		if (this.closed) throw knowledgeError('database-unavailable', '知识库服务已关闭。');
	}

	get vaultRoot(): string { return this.root; }

	getConfig(): KnowledgeConfig {
		return cloneConfig(this.config);
	}

	/** 指定配置在当前网关下的接收方绑定摘要；预扫描预览与确认都必须与它绑定。 */
	bindingDigestFor(config: KnowledgeConfig): string | null {
		return this.bindingsFor(config).digest;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private notify(): void {
		for (const listener of this.listeners) {
			try { listener(); } catch { /* 订阅者异常不应影响建库 */ }
		}
	}

	private refreshMonth(): void {
		if (this.closed) return;
		const start = monthStartOf(this.now());
		const version = this.db.dataVersion();
		if (this.meter?.start === start && this.dataVersion === version) return;
		const total = buildUsageBlock(this.usageRows(start)).total;
		this.dataVersion = version;
		const used = total.inputTokens + total.outputTokens;
		const previous = this.meter;
		if (previous?.start === start) {
			if (used < previous.used) previous.buildBlocked = false;
			previous.used = used;
			return;
		}
		// 跨月时替换计量对象。旧请求持有原月份的预留，只能结算到该月。
		this.meter = { start, used, reserved: 0, buildBlocked: false, waiters: new Set() };
		this.embeddingPause = null;
		if (previous) for (const wake of previous.waiters) wake();
	}

	private isAuthorizedNow(): boolean {
		return isAuthorized(this.config, this.currentBindings().digest, this.deviceId);
	}

	private authorizationToken(): string {
		const auth = this.config.authorization;
		return auth ? `${auth.modelBinding}\0${auth.deviceId}\0${auth.grantedAt}` : '';
	}

	private buildBlockedByPause(): boolean {
		return this.config.paused || this.embeddingPause !== null;
	}

	private pauseBuildForEmbedding(reason: PauseReason): void {
		if (this.embeddingPause === null) this.embeddingPause = reason;
		const issue: KnowledgeServiceIssue = reason === 'quota' || reason === 'budget' ? 'budget' : 'paused';
		this.issue = issue;
	}

	private scopeExtra() {
		let memoryRoots: readonly string[] | undefined;
		try { memoryRoots = this.memoryRoots?.(); } catch { memoryRoots = undefined; }
		return {
			...(this.configDir ? { configDir: this.configDir } : {}),
			...(this.pluginDataDir ? { pluginDataDir: this.pluginDataDir } : {}),
			...(memoryRoots ? { memoryRoots } : {}),
		};
	}

	private isPathAllowedFor(config: KnowledgeConfig, path: string): boolean {
		if (config.scope.kind === 'directory' && !isPathWithinDirectory(path, config.scope.path)) return false;
		const evaluation = evaluateScopePath(path, { ...scopeOptionsFrom(config, this.scopeExtra()) });
		return evaluation.allowed;
	}

	private isPathAllowed(path: string): boolean {
		return this.isPathAllowedFor(this.config, path);
	}

	private bindingsFor(config: KnowledgeConfig) {
		const extractionChoice = config.extractionModel;
		const deepChoice = config.deepModel ?? config.extractionModel;
		const extractionBinding = extractionChoice ? this.gateway.completionBinding(extractionChoice) : undefined;
		const deepBinding = deepChoice ? this.gateway.completionBinding(deepChoice) : undefined;
		const embeddingBinding = this.gateway.embeddingBinding(config.embeddingModel);
		const digest = knowledgeModelBindingDigest({
			extraction: extractionBinding ? completionDescriptor(extractionBinding) : null,
			deep: deepBinding ? completionDescriptor(deepBinding) : null,
			embedding: embeddingBinding ? embeddingDescriptor(embeddingBinding) : null,
		});
		return { extractionChoice, deepChoice, extractionBinding, deepBinding, embeddingBinding, digest };
	}

	private currentBindings() {
		return this.bindingsFor(this.config);
	}

	private vectorModelFor(binding: KnowledgeEmbeddingBindingInfo | undefined, ref: EmbeddingRef): string | null {
		if (!binding) return null;
		return `${ref.providerId || 'builtin'}::${ref.model}::${binding.space.slice(0, 16)}`;
	}

	private currentVectorModel(): string | null {
		return this.vectorModelFor(this.gateway.embeddingBinding(this.config.embeddingModel), this.config.embeddingModel);
	}

	private extractorIdFor(config: KnowledgeConfig): string | null {
		return config.extractionModel ? extractionModelId(config.extractionModel) : null;
	}

	private currentExtractorId(): string | null {
		return this.extractorIdFor(this.config);
	}

	private async persistConfig(next: KnowledgeConfig): Promise<void> {
		const task = this.configWriteChain.then(() => saveKnowledgeConfig(this.root, next));
		this.configWriteChain = task.catch(() => {});
		await task;
	}

	private async persistSafety(next: KnowledgeConfig): Promise<void> {
		this.configWritePending++;
		try {
			await this.persistConfig(next);
		} finally {
			this.configWritePending--;
		}
	}

	private configSaveFailure(error: unknown, message: string): KnowledgeError {
		if (error instanceof KnowledgeError) return error;
		const detail = error instanceof Error && error.message ? '：' + error.message : '';
		return knowledgeError('index-failed', message + detail);
	}

	private parseOptions(config: KnowledgeConfig): KnowledgeParseOptions {
		return {
			...(this.parseLimits ?? {}),
			...(this.loadPdfJs !== undefined ? { loadPdfJs: this.loadPdfJs } : {}),
		};
	}

	// ── 授权与配置 ────────────────────────────────────────────────

	private assertCompletionAuthorized(choice: KnowledgeModelChoice, purpose: 'extract' | 'extract-batch' | 'query-entities' | 'rerank', info: { binding: KnowledgeReceiverBindingInfo; address?: string }): void {
		const current = this.currentBindings();
		if (!isAuthorized(this.config, current.digest, this.deviceId)) {
			throw knowledgeError('authorization-required', '知识库授权已失效，已停止外发。');
		}
		const extract = purpose === 'extract' || purpose === 'extract-batch';
		const expectedChoice = extract ? current.extractionChoice : current.deepChoice;
		if (!expectedChoice || expectedChoice.providerId !== choice.providerId || expectedChoice.model !== choice.model) {
			throw knowledgeError('authorization-required', '模型选择与已授权配置不一致。');
		}
		const expected = extract ? current.extractionBinding : current.deepBinding;
		if (!expected || info.binding.identity !== expected.identity || info.binding.providerId !== expected.providerId
			|| info.binding.model !== expected.model || info.binding.address !== expected.address) {
			throw knowledgeError('authorization-required', '模型接收方与已授权绑定不一致。');
		}
		if (info.address && !sameAddress(info.address, expected.address)) {
			throw knowledgeError('authorization-required', '实际发送地址与已授权接收方不一致。');
		}
	}

	private assertEmbeddingAuthorized(ref: EmbeddingRef, info: KnowledgeEmbeddingBindingInfo): void {
		const current = this.currentBindings();
		if (!isAuthorized(this.config, current.digest, this.deviceId)) {
			throw knowledgeError('authorization-required', '知识库授权已失效，已停止外发。');
		}
		if (!current.embeddingBinding || ref.providerId !== this.config.embeddingModel.providerId || ref.model !== this.config.embeddingModel.model
			|| info.identity !== current.embeddingBinding.identity || info.space !== current.embeddingBinding.space
			|| info.endpoint !== current.embeddingBinding.endpoint || info.providerId !== current.embeddingBinding.providerId
			|| info.model !== current.embeddingBinding.model) {
			throw knowledgeError('authorization-required', '嵌入模型接收方与已授权绑定不一致。');
		}
		if (current.embeddingBinding.restricted) {
			throw knowledgeError('authorization-required', '所选嵌入模型不允许用于本地索引。');
		}
	}

	async authorize(expectedBindingDigest?: string): Promise<KnowledgeConfig> {
		this.assertOpen();
		const old = this.config;
		const oldFingerprint = knowledgeConfigFingerprint(old);
		const bindings = this.currentBindings();
		if (!this.config.extractionModel) throw knowledgeError('authorization-required', '请先选择提炼模型。');
		if (!bindings.extractionBinding) throw knowledgeError('authorization-required', '所选提炼模型当前不可用。');
		if (!bindings.deepBinding) throw knowledgeError('authorization-required', '所选深度模型当前不可用。');
		if (!bindings.embeddingBinding) throw knowledgeError('authorization-required', '所选嵌入模型当前不可用。');
		if (bindings.embeddingBinding.restricted) throw knowledgeError('authorization-required', '所选嵌入模型不允许用于本地索引。');
		if (!bindings.digest) throw knowledgeError('authorization-required', '模型接收方信息不完整，无法授权。');
		if (!this.deviceId) throw knowledgeError('authorization-required', '缺少本机设备标识，无法绑定授权。');
		if (expectedBindingDigest !== undefined && bindings.digest !== expectedBindingDigest) {
			throw knowledgeError('authorization-required', '模型接收方在预扫描后已发生变化，请重新预扫描并确认授权。');
		}
		const next = grantAuthorization(this.config, bindings.digest, this.deviceId, this.now());
		const mutation = ++this.configRevision;
		await this.persistConfig(next);
		if (expectedBindingDigest !== undefined) {
			const concurrent = this.configRevision !== mutation || knowledgeConfigFingerprint(this.config) !== oldFingerprint;
			const drifted = this.currentBindings().digest !== expectedBindingDigest;
			if (concurrent || drifted) {
				if (concurrent) {
					if (knowledgeConfigFingerprint(this.config) !== oldFingerprint) {
						try { await this.persistConfig(this.config); } catch { /* 恢复失败时保持内存中的最新配置 */ }
					}
				} else {
					try { await this.persistConfig(old); } catch { /* 回滚失败时内存仍保持旧配置，发送校验会阻断 */ }
				}
				throw knowledgeError('authorization-required', concurrent
					? '配置在预扫描后已发生变化，请重新预扫描并确认授权。'
					: '模型接收方在预扫描后已发生变化，请重新预扫描并确认授权。');
			}
		}
		this.config = next;
		this.notify();
		if (this.config.enabled) await this.reconcile();
		return this.getConfig();
	}

	async revokeAuthorization(): Promise<KnowledgeConfig> {
		this.assertOpen();
		const next: KnowledgeConfig = { ...this.config, authorization: null };
		this.configRevision++;
		this.config = next;
		this.bumpGeneration(false);
		this.abortForegroundWork();
		this.abortWork(true);
		this.cancelJob('cancelled');
		let failure: unknown;
		let failed = false;
		try {
			await this.persistSafety(next);
		} catch (error) {
			failed = true;
			failure = error;
		}
		await this.settleActiveTasks();
		this.notify();
		if (failed) throw this.configSaveFailure(failure, '保存知识库配置失败，授权已撤销并停止后台任务。');
		return this.getConfig();
	}

	async enable(expectedBindingDigest?: string): Promise<KnowledgeConfig> {
		this.assertOpen();
		const old = this.config;
		const oldFingerprint = knowledgeConfigFingerprint(old);
		const bindings = this.currentBindings();
		if (expectedBindingDigest !== undefined && bindings.digest !== expectedBindingDigest) {
			throw knowledgeError('authorization-required', '模型接收方在预扫描后已发生变化，请重新预扫描并确认授权。');
		}
		if (!this.config.authorization || !bindings.digest || this.config.authorization.modelBinding !== bindings.digest
			|| this.config.authorization.deviceId !== this.deviceId || !isScopeCoveredBy(scopeSnapshot(this.config), this.config.authorization.scope)) {
			throw knowledgeError('authorization-required', '启用知识库前必须先确认授权。');
		}
		const next = validateKnowledgeConfig({ ...this.config, enabled: true, paused: false });
		const mutation = ++this.configRevision;
		await this.persistConfig(next);
		if (expectedBindingDigest !== undefined) {
			const concurrent = this.configRevision !== mutation || knowledgeConfigFingerprint(this.config) !== oldFingerprint;
			const drifted = this.currentBindings().digest !== expectedBindingDigest;
			if (concurrent || drifted) {
				if (concurrent) {
					if (knowledgeConfigFingerprint(this.config) !== oldFingerprint) {
						try { await this.persistConfig(this.config); } catch { /* 恢复失败时保持内存中的最新配置 */ }
					}
				} else {
					try { await this.persistConfig(old); } catch { /* 回滚失败时内存仍保持旧配置，发送校验会阻断 */ }
				}
				throw knowledgeError('authorization-required', concurrent
					? '配置在预扫描后已发生变化，请重新预扫描并确认授权。'
					: '模型接收方在预扫描后已发生变化，请重新预扫描并确认授权。');
			}
		}
		this.config = next;
		this.started = true;
		this.meter.buildBlocked = false;
		this.embeddingPause = null;
		await this.reconcile();
		return this.getConfig();
	}

	async disable(): Promise<KnowledgeConfig> {
		this.assertOpen();
		const next = validateKnowledgeConfig({ ...this.config, enabled: false, authorization: null, paused: false });
		this.configRevision++;
		this.config = next;
		this.bumpGeneration(false);
		this.abortForegroundWork();
		this.abortWork(true);
		this.cancelJob('cancelled');
		let failure: unknown;
		let failed = false;
		try {
			await this.persistSafety(next);
		} catch (error) {
			failed = true;
			failure = error;
		}
		await this.settleActiveTasks();
		this.notify();
		if (failed) throw this.configSaveFailure(failure, '保存知识库配置失败，知识库已保持关闭。');
		return this.getConfig();
	}

	async pause(): Promise<KnowledgeConfig> {
		this.assertOpen();
		const next = { ...this.config, paused: true };
		this.configRevision++;
		this.config = next;
		try {
			await this.persistSafety(next);
		} catch (error) {
			this.notify();
			throw this.configSaveFailure(error, '保存知识库配置失败，知识库已保持暂停。');
		}
		this.notify();
		return this.getConfig();
	}

	async resume(): Promise<KnowledgeConfig> {
		this.assertOpen();
		this.saveCharges();
		if (this.unsettled.length) throw knowledgeError('database-unavailable', '知识库用量仍未能保存，请检查数据目录。');
		const next = { ...this.config, paused: false };
		this.configRevision++;
		await this.persistConfig(next);
		this.config = next;
		this.meter.buildBlocked = false;
		this.embeddingPause = null;
		await this.retryEmbeddingQuota();
		this.pump();
		this.notify();
		return this.getConfig();
	}

	/** 仅由用户主动恢复调用；带重置时间的限流/预算限制由账户额度表自行保留。 */
	private async retryEmbeddingQuota(): Promise<void> {
		try {
			await this.gateway.retryEmbeddingQuota?.(this.config.embeddingModel);
		} catch {
			// 额度表不可用时保持原限制，后续请求仍会给出明确暂停诊断。
		}
	}

	private abortForegroundWork(): void {
		const reason = new DOMException('知识库授权已失效。', 'AbortError');
		try { this.foregroundAbort.abort(reason); } catch { /* 已中止 */ }
		this.foregroundAbort = new AbortController();
	}

	async abort(): Promise<void> {
		this.assertOpen();
		this.bumpGeneration();
		this.abortWork(true);
		this.cancelJob('cancelled');
		await this.settleActiveTasks();
		this.notify();
	}

	async updateConfig(patch: KnowledgeConfigPatch, guard?: KnowledgeConfigUpdateGuard): Promise<KnowledgeConfig> {
		this.assertOpen();
		const old = this.config;
		const oldFingerprint = knowledgeConfigFingerprint(old);
		if (guard?.baseFingerprint !== undefined && oldFingerprint !== guard.baseFingerprint) {
			throw knowledgeError('authorization-required', '配置在预扫描后已发生变化，请重新预扫描并确认授权。');
		}
		const oldVectorModel = this.vectorModelFor(this.gateway.embeddingBinding(old.embeddingModel), old.embeddingModel);
		const candidate = validateKnowledgeConfig({ ...old, ...patch, version: 1, authorization: old.authorization });
		const newBindings = this.bindingsFor(candidate);
		if (guard?.expectedBindingDigest !== undefined && newBindings.digest !== guard.expectedBindingDigest) {
			throw knowledgeError('authorization-required', '模型接收方在预扫描后已发生变化，请重新预扫描并确认授权。');
		}
		const newVectorModel = this.vectorModelFor(newBindings.embeddingBinding, candidate.embeddingModel);
		let next = reconcileAuthorization(candidate, old, newBindings.digest, this.deviceId);
		if (patch.enabled !== undefined && patch.enabled !== old.enabled) {
			if (patch.enabled) {
				if (!next.authorization || !newBindings.digest || next.authorization.modelBinding !== newBindings.digest
					|| next.authorization.deviceId !== this.deviceId
					|| !isScopeCoveredBy(scopeSnapshot(next), next.authorization.scope)) {
					throw knowledgeError('authorization-required', '启用知识库前必须先确认授权。');
				}
				next = { ...next, paused: false };
			} else {
				next = { ...next, authorization: null, paused: false };
			}
		}
		if (patch.paused === false) next = { ...next, paused: false };
		const mutation = ++this.configRevision;
		const scopeChanged = !sameScopeRules(old, next);
		const extractionChanged = !sameModelChoice(old.extractionModel, next.extractionModel);
		const deepChanged = !sameModelChoice(old.deepModel, next.deepModel);
		const embeddingChanged = old.embeddingModel.providerId !== next.embeddingModel.providerId || old.embeddingModel.model !== next.embeddingModel.model
			|| oldVectorModel !== newVectorModel;
		const modelChanged = extractionChanged || deepChanged || embeddingChanged;
		const authorizationLost = Boolean(old.authorization) && !next.authorization;
		const authorizationChanged = old.authorization?.modelBinding !== next.authorization?.modelBinding
			|| old.authorization?.grantedAt !== next.authorization?.grantedAt;
		const disabling = old.enabled && !next.enabled;
		const nextFingerprint = knowledgeConfigFingerprint(next);
		// 写盘前先切到新配置并中止将失效的工作，避免撤销授权、缩小范围或暂停期间继续外发。
		this.config = next;
		if (scopeChanged || modelChanged || authorizationLost || authorizationChanged || disabling) {
			this.bumpGeneration(false);
			if (modelChanged || authorizationLost || authorizationChanged || disabling) this.abortForegroundWork();
			if (modelChanged || authorizationLost || scopeChanged || disabling) this.abortWork(disabling);
			if (disabling) this.cancelJob('cancelled');
		}
		try {
			await this.persistSafety(next);
		} catch (error) {
			this.notify();
			throw this.configSaveFailure(error, '保存知识库配置失败，新配置未写入磁盘。');
		}
		if (guard) {
			const concurrent = this.configRevision !== mutation || knowledgeConfigFingerprint(this.config) !== nextFingerprint;
			const drifted = guard.expectedBindingDigest !== undefined && this.bindingsFor(next).digest !== guard.expectedBindingDigest;
			if (concurrent || drifted) {
				if (concurrent) {
					if (knowledgeConfigFingerprint(this.config) !== nextFingerprint) {
						try { await this.persistConfig(this.config); } catch { /* 恢复失败时保持内存中的最新配置 */ }
					}
				} else {
					this.config = old;
					try { await this.persistConfig(old); } catch { /* 回滚失败时内存仍保持旧配置，发送校验会阻断 */ }
					this.pump();
				}
				this.notify();
				throw knowledgeError('authorization-required', concurrent
					? '配置在预扫描后已发生变化，请重新预扫描并确认授权。'
					: '模型接收方在预扫描后已发生变化，请重新预扫描并确认授权。');
			}
		}
		if ((modelChanged || authorizationLost || scopeChanged || disabling) && !this.closed) {
			await this.settleActiveTasks();
		}
		if (scopeChanged) await this.applyScopeFilter(next);
		if (embeddingChanged && newVectorModel) {
			try { this.db.deleteVectorsExceptModel(newVectorModel); } catch { /* 数据库关闭时忽略 */ }
		}
		if (old.limits.monthlyTokens !== next.limits.monthlyTokens) {
			this.meter.buildBlocked = false;
			if (this.embeddingPause !== null) this.embeddingPause = null;
		}
		if (patch.paused === false) {
			this.meter.buildBlocked = false;
			this.embeddingPause = null;
			await this.retryEmbeddingQuota();
		}
		if (next.enabled !== old.enabled && !next.enabled) {
			this.abortWork(true);
			this.cancelJob('cancelled');
			await this.settleActiveTasks();
		}
		if (next.enabled && (scopeChanged || embeddingChanged || extractionChanged)) {
			await this.reconcile();
		} else {
			this.pump();
		}
		this.notify();
		return this.getConfig();
	}

	async excludeFile(path: string): Promise<KnowledgeConfig> {
		const normalized = normalizeVaultRelativePath(path);
		if (normalized === undefined) throw knowledgeError('scope-invalid', '排除文件必须是库内相对路径。');
		if (this.config.excludeFiles.includes(normalized)) return this.getConfig();
		return this.updateConfig({ excludeFiles: [...this.config.excludeFiles, normalized].sort() });
	}

	async excludeDirectory(path: string): Promise<KnowledgeConfig> {
		const normalized = normalizeVaultRelativePath(path);
		if (normalized === undefined) throw knowledgeError('scope-invalid', '排除目录必须是库内相对路径。');
		if (this.config.excludeDirectories.includes(normalized)) return this.getConfig();
		return this.updateConfig({ excludeDirectories: [...this.config.excludeDirectories, normalized].sort() });
	}

	async removeExclusion(target: { file?: string; directory?: string }): Promise<KnowledgeConfig> {
		const patch: KnowledgeConfigPatch = {};
		if (target.file !== undefined) {
			const normalized = normalizeVaultRelativePath(target.file);
			if (normalized === undefined) throw knowledgeError('scope-invalid', '排除文件必须是库内相对路径。');
			patch.excludeFiles = this.config.excludeFiles.filter((item) => item !== normalized);
		}
		if (target.directory !== undefined) {
			const normalized = normalizeVaultRelativePath(target.directory);
			if (normalized === undefined) throw knowledgeError('scope-invalid', '排除目录必须是库内相对路径。');
			patch.excludeDirectories = this.config.excludeDirectories.filter((item) => item !== normalized);
		}
		return this.updateConfig(patch);
	}

	// ── 生命周期、监听与队列 ─────────────────────────────────────

	async start(): Promise<void> {
		if (this.closed || this.started) return;
		this.started = true;
		if (this.config.enabled) await this.reconcile();
		else this.ready = true;
		this.pump();
	}

	attach(vault: KnowledgeVaultLike): () => void {
		const refs: unknown[] = [];
		refs.push(vault.on('create', (file) => this.handleFileEvent({ type: 'create', path: file.path })));
		refs.push(vault.on('modify', (file) => this.handleFileEvent({ type: 'modify', path: file.path })));
		refs.push(vault.on('delete', (file) => this.handleFileEvent({ type: 'delete', path: file.path })));
		refs.push(vault.on('rename', (file, oldPath) => this.handleFileEvent({
			type: 'rename', path: file.path, oldPath, isDirectory: 'children' in file,
		})));
		return () => {
			for (const ref of refs) {
				try {
					if (vault.offref) vault.offref(ref);
					else (ref as { off?: () => void } | undefined)?.off?.();
				} catch { /* 宿主卸载事件失败不影响服务 */ }
			}
		};
	}

	handleFileEvent(event: KnowledgeFileEvent): void {
		if (this.closed) return;
		if (event.type === 'rename') {
			void this.handleRename(event.path, event.oldPath, event.isDirectory === true).catch(() => { this.notify(); });
			return;
		}
		const path = normalizeVaultRelativePath(event.path);
		if (path === undefined) return;
		if (event.type === 'create') {
			this.schedule(path, this.phaseFor());
			return;
		}
		if (event.type === 'modify') {
			this.markStale(path);
			this.bumpPath(path);
			this.cancelTimer(path);
			this.schedule(path, this.phaseFor());
			return;
		}
		this.purgePathOrPrefix(path);
	}

	private async handleRename(newPathRaw: string, oldPathRaw: string, isDirectory: boolean): Promise<void> {
		const newPath = normalizeVaultRelativePath(newPathRaw);
		const oldPath = normalizeVaultRelativePath(oldPathRaw);
		if (newPath === undefined || oldPath === undefined || newPath === oldPath) return;
		this.renameScans++;
		try {
			const oldDoc = this.db.getDocument(oldPath);
			const children = this.db.listDocuments({ prefix: oldPath }).filter((doc) => doc.path !== oldPath);
			let treatAsDirectory = isDirectory || (!oldDoc && children.length > 0);
			if (!treatAsDirectory && !oldDoc && children.length === 0) {
				const stat = await lstat(join(this.root, newPath)).catch(() => undefined);
				treatAsDirectory = Boolean(stat?.isDirectory());
			}
			if (treatAsDirectory) {
				this.migrateDirectoryRenameSync(oldPath, newPath, children);
				await this.scanMovedDirectory(newPath);
			} else {
				this.migrateFileRenameSync(oldPath, newPath, oldDoc);
			}
			this.pump();
			this.notify();
		} finally {
			this.renameScans--;
			this.pump();
			this.notifyIdle();
			this.notify();
		}
	}

	private migrateDirectoryRenameSync(oldPath: string, newPath: string, children: readonly KnowledgeDocumentRecord[]): void {
		const phase = this.phaseFor();
		for (const doc of children) {
			const target = newPath + doc.path.slice(oldPath.length);
			this.stashReuse(target, doc.path);
			this.db.removeDocument(doc.path);
			this.bumpPath(doc.path);
			this.clearPathQueue(doc.path);
			if (this.db.getDocument(target)) {
				this.db.removeDocument(target);
				this.bumpPath(target);
			}
			this.schedule(target, phase);
		}
		const activeOld = this.activePathsUnder(oldPath);
		for (const path of activeOld) {
			const target = newPath + path.slice(oldPath.length);
			this.bumpPath(path);
			this.schedule(target, phase);
		}
		this.bumpActivePathsUnder(newPath);
		for (const path of [...this.pending.keys()]) {
			if (path === oldPath || path.startsWith(oldPath + '/')) {
				const target = newPath + path.slice(oldPath.length);
				this.pending.delete(path);
				this.bumpPath(path);
				this.schedule(target, phase);
			}
		}
		for (const path of [...this.timers.keys()]) {
			if (path === oldPath || path.startsWith(oldPath + '/')) {
				const target = newPath + path.slice(oldPath.length);
				this.cancelTimer(path);
				this.bumpPath(path);
				this.schedule(target, phase);
			}
		}
		for (const key of [...this.reuseSnapshots.keys()]) {
			if (key === oldPath || key.startsWith(oldPath + '/')) this.reuseSnapshots.delete(key);
		}
	}

	private migrateFileRenameSync(oldPath: string, newPath: string, oldDoc: KnowledgeDocumentRecord | undefined): void {
		if (oldDoc) {
			this.stashReuse(newPath, oldPath);
			this.db.removeDocument(oldPath);
		}
		this.bumpPath(oldPath);
		this.bumpActivePathsUnder(oldPath);
		this.bumpActivePathsUnder(newPath);
		this.clearPathQueue(oldPath);
		this.bumpPath(newPath);
		if (this.db.getDocument(newPath)) this.db.removeDocument(newPath);
		this.cancelTimer(newPath);
		this.pending.delete(newPath);
		this.schedule(newPath, this.phaseFor());
	}

	/** 目录改名后重新核对目标子树（覆盖从未索引过的目录移入范围的情况）。 */
	private async scanMovedDirectory(newPath: string): Promise<void> {
		if (this.closed) return;
		const config = this.config;
		if (config.scope.kind === 'directory') {
			const within = isPathWithinDirectory(newPath, config.scope.path);
			const contains = isPathWithinDirectory(config.scope.path, newPath);
			if (!within && !contains) return;
		}
		const evaluation = evaluateScopePath(newPath, { ...scopeOptionsFrom(config, this.scopeExtra()), isDirectory: true });
		if (!evaluation.allowed) return;
		const scan = await scanKnowledgeScope(this.root, { kind: 'directory', path: newPath }, scopeOptionsFrom(config, this.scopeExtra()));
		if (this.closed || !scan.ok) return;
		const scanned = new Set(scan.files.map((file) => file.path));
		const uncertain = unconfirmedInScan(scan);
		for (const doc of this.db.listDocuments({ prefix: newPath })) {
			if (scanned.has(doc.path)) continue;
			if (uncertain?.(doc.path) && this.isPathAllowed(doc.path)) this.deferVerification(doc.path);
			else this.purgeDocument(doc.path);
		}
		for (const key of [...this.pending.keys()]) {
			if ((key === newPath || key.startsWith(newPath + '/')) && !scanned.has(key)) {
				this.pending.delete(key);
				this.bumpPath(key);
			}
		}
		for (const key of [...this.timers.keys()]) {
			if ((key === newPath || key.startsWith(newPath + '/')) && !scanned.has(key)) {
				this.cancelTimer(key);
				this.bumpPath(key);
			}
		}
		const phase = this.phaseFor();
		for (const file of scan.files) {
			if (!this.isPathAllowedFor(config, file.path)) continue;
			const existing = this.db.getDocument(file.path);
			if (existing) {
				const statChanged = existing.sourceSize !== file.size || existing.mtimeMs === null || Math.abs(existing.mtimeMs - file.mtimeMs) > 0.001
					|| (existing.sourceCtimeMs != null && file.ctimeMs !== undefined && Math.abs(existing.sourceCtimeMs - file.ctimeMs) > 0.001)
					|| (existing.sourceDev != null && file.dev !== undefined && existing.sourceDev !== file.dev)
					|| (existing.sourceIno != null && file.ino !== undefined && existing.sourceIno !== file.ino);
				if (statChanged) {
					this.markStale(file.path);
					this.bumpPath(file.path);
				}
				if (!statChanged && !this.documentNeedsWork(existing)) continue;
			}
			this.schedule(file.path, phase);
		}
	}

	private activePathsUnder(prefix: string): string[] {
		const result: string[] = [];
		for (const path of this.activePaths.keys()) {
			if (path === prefix || path.startsWith(prefix + '/')) result.push(path);
		}
		return result;
	}

	private bumpActivePathsUnder(prefix: string): void {
		for (const path of this.activePathsUnder(prefix)) this.bumpPath(path);
	}

	private stashReuse(targetPath: string, oldPath: string): void {
		try {
			const graph = this.db.getKnowledgeGraph(oldPath);
			const vectors = this.db.getVectors(oldPath).map((vector) => ({
				kind: vector.kind,
				ownerKey: vector.ownerKey,
				model: vector.model,
				vector: vector.vector,
				contentHash: vector.contentHash,
			}));
			this.reuseSnapshots.set(targetPath, { graph, vectors });
			if (this.reuseSnapshots.size > 500) {
				const first = this.reuseSnapshots.keys().next().value;
				if (first !== undefined) this.reuseSnapshots.delete(first);
			}
		} catch { /* 旧文档不可读时放弃复用 */ }
	}

	private purgePathOrPrefix(path: string): void {
		this.bumpPath(path);
		this.bumpActivePathsUnder(path);
		if (this.db.getDocument(path)) {
			this.db.removeDocument(path);
			this.clearPathQueue(path);
		}
		for (const doc of this.db.listDocuments({ prefix: path })) {
			this.db.removeDocument(doc.path);
			this.bumpPath(doc.path);
			this.clearPathQueue(doc.path);
		}
		for (const key of [...this.pending.keys()]) {
			if (key === path || key.startsWith(path + '/')) {
				this.pending.delete(key);
				this.bumpPath(key);
			}
		}
		for (const key of [...this.timers.keys()]) {
			if (key === path || key.startsWith(path + '/')) {
				this.cancelTimer(key);
				this.bumpPath(key);
			}
		}
		for (const key of [...this.reuseSnapshots.keys()]) {
			if (key === path || key.startsWith(path + '/')) this.reuseSnapshots.delete(key);
		}
		this.pump();
		this.notify();
	}

	private markStale(path: string): void {
		try {
			const doc = this.db.getDocument(path);
			if (doc && doc.status !== 'failed') this.db.setDocumentStatus(path, 'failed');
		} catch { /* 忽略 */ }
	}

	/** 复用持久化的不可检索状态，保留片段、图谱和向量，下一次成功扫描再核对源文件。 */
	private deferVerification(path: string) {
		if (this.db.getDocument(path)?.status !== 'failed') this.db.setDocumentStatus(path, 'failed');
		this.sourceIdentities.delete(path);
		this.contentHashes.delete(path);
		this.clearPathQueue(path);
		this.bumpPath(path);
	}

	private bumpPath(path: string): void {
		this.pathEpochs.set(path, (this.pathEpochs.get(path) ?? 0) + 1);
	}

	private bumpGeneration(notify = true): void {
		this.generation++;
		if (notify) this.notify();
	}

	private phaseFor(): 'initial' | 'incremental' {
		return this.initialPhase ? 'initial' : 'incremental';
	}

	private schedule(path: string, phase: 'initial' | 'incremental'): void {
		if (this.closed) return;
		if (!this.isPathAllowed(path)) {
			if (this.db.getDocument(path)) this.purgeDocument(path);
			return;
		}
		this.cancelTimer(path);
		const timer = setTimeout(() => {
			this.timers.delete(path);
			if (this.closed) return;
			if (!this.isPathAllowed(path)) {
				if (this.db.getDocument(path)) this.purgeDocument(path);
				return;
			}
			this.enqueue(path, phase);
			this.pump();
		}, this.debounceMs);
		this.timers.set(path, timer);
		this.notify();
	}

	private cancelTimer(path: string): void {
		const timer = this.timers.get(path);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.timers.delete(path);
		}
	}

	private clearPathQueue(path: string): void {
		this.cancelTimer(path);
		this.pending.delete(path);
	}

	private clearQueue(): void {
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		this.pending.clear();
		this.reuseSnapshots.clear();
	}

	private purgeDocument(path: string): void {
		try { this.db.removeDocument(path); } catch { /* 忽略 */ }
		this.forgetSourceIdentity(path);
		this.clearPathQueue(path);
		this.bumpPath(path);
		this.notify();
	}

	private enqueue(path: string, phase: 'initial' | 'incremental'): void {
		if (this.closed) return;
		if (!this.isPathAllowed(path)) {
			if (this.db.getDocument(path)) this.purgeDocument(path);
			return;
		}
		const existing = this.pending.get(path);
		this.pending.delete(path);
		this.pending.set(path, { phase: existing?.phase === 'initial' || phase === 'initial' ? 'initial' : 'incremental' });
		this.notify();
	}

	private abortWork(clearPending: boolean): void {
		const reason = new DOMException('知识库任务已中止。', 'AbortError');
		try { this.abortController.abort(reason); } catch { /* 已中止 */ }
		this.abortController = new AbortController();
		if (clearPending) this.clearQueue();
	}

	private async settleActiveTasks(): Promise<void> {
		if (!this.activeTasks.size) return;
		await Promise.allSettled([...this.activeTasks]);
	}

	private currentBlockReason(): KnowledgeServiceIssue | undefined {
		if (this.closed) return 'unavailable';
		if (!this.config.enabled) return 'disabled';
		if (this.unsettled.length) return 'accounting';
		if (this.config.paused) return 'paused';
		const bindings = this.currentBindings();
		if (!isAuthorized(this.config, bindings.digest, this.deviceId)) return 'authorization';
		if (this.embeddingPause) return this.embeddingPause === 'quota' || this.embeddingPause === 'budget' ? 'budget' : 'paused';
		this.refreshMonth();
		if (this.meter.buildBlocked || this.meter.used >= this.config.limits.monthlyTokens) return 'budget';
		return undefined;
	}

	private pump(): void {
		if (this.closed) return;
		if (this.configWritePending > 0) return;
		this.refreshMonth();
		const blocked = this.currentBlockReason();
		if (blocked) {
			this.issue = blocked;
			if (blocked !== 'paused' && blocked !== 'authorization') this.cancelJob(blocked === 'budget' || blocked === 'accounting' ? 'paused' : 'cancelled');
			this.notifyIdle();
			this.notify();
			return;
		}
		this.issue = undefined;
		const limit = this.config.limits.concurrency;
		while (this.active < limit && this.pending.size) {
			const entry = this.pending.entries().next().value as [string, { phase: 'initial' | 'incremental' }];
			this.pending.delete(entry[0]);
			if (!this.jobId) {
				this.jobStats = { processed: 0, skipped: 0, failed: 0 };
				this.jobId = this.db.createBuild({ scope: this.config.scope, status: 'running', total: this.pending.size + this.active + 1 }).id;
			}
			this.active++;
			this.updateJobProgress();
			const generation = this.generation;
			const signal = this.abortController.signal;
			const task = this.runTask(entry[0], entry[1].phase, generation, signal).finally(() => {
				this.active--;
				this.activeTasks.delete(task);
				this.pump();
				this.notifyIdle();
				this.notify();
			});
			this.activeTasks.add(task);
		}
		if (this.active === 0 && this.pending.size === 0 && this.timers.size === 0 && this.renameScans === 0) {
			this.finishJobIfIdle();
			if (this.ready && this.initialPhase) this.initialPhase = false;
		}
		this.notifyIdle();
		this.notify();
	}

	private notifyIdle(): void {
		if (this.active !== 0 || this.timers.size !== 0 || this.renameScans !== 0) return;
		const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
		for (const resolve of waiters) resolve();
	}

	private updateJobProgress(): void {
		if (!this.jobId) return;
		try {
			this.db.updateBuild(this.jobId, {
				processed: this.jobStats.processed,
				skipped: this.jobStats.skipped,
				failed: this.jobStats.failed,
				total: this.jobStats.processed + this.jobStats.skipped + this.jobStats.failed + this.pending.size + this.active,
			});
		} catch { /* 任务进度写入失败不阻断建库 */ }
	}

	private finishJobIfIdle(): void {
		if (!this.jobId || this.active !== 0 || this.pending.size !== 0 || this.timers.size !== 0 || this.renameScans !== 0) return;
		const total = this.jobStats.processed + this.jobStats.skipped + this.jobStats.failed;
		try {
			this.db.finishBuild(this.jobId, {
				status: 'completed',
				processed: this.jobStats.processed,
				skipped: this.jobStats.skipped,
				failed: this.jobStats.failed,
				total,
				error: this.jobStats.failed ? `${this.jobStats.failed} 个文档处理未完全成功` : null,
			});
		} catch { /* 忽略 */ }
		this.jobId = null;
	}

	private cancelJob(status: 'cancelled' | 'paused'): void {
		if (!this.jobId) return;
		const total = this.jobStats.processed + this.jobStats.skipped + this.jobStats.failed;
		try {
			this.db.finishBuild(this.jobId, {
				status,
				processed: this.jobStats.processed,
				skipped: this.jobStats.skipped,
				failed: this.jobStats.failed,
				total,
			});
		} catch { /* 忽略 */ }
		this.jobId = null;
	}

	async flush(): Promise<void> {
		if (this.closed) return;
		for (const [path, timer] of [...this.timers]) {
			clearTimeout(timer);
			this.timers.delete(path);
			this.enqueue(path, this.phaseFor());
		}
		this.pump();
		if (this.active === 0 && this.timers.size === 0 && this.renameScans === 0) return;
		await new Promise<void>((resolve) => { this.idleWaiters.push(resolve); });
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		try { this.abortController.abort(new DOMException('知识库服务已关闭。', 'AbortError')); } catch { /* 已中止 */ }
		try { this.foregroundAbort.abort(new DOMException('知识库服务已关闭。', 'AbortError')); } catch { /* 已中止 */ }
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		this.pending.clear();
		this.reuseSnapshots.clear();
		this.sourceIdentities.clear();
		this.contentHashes.clear();
		this.cancelJob('cancelled');
		const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
		for (const resolve of waiters) resolve();
		this.saveCharges();
		if (!this.metering) this.db.close();
	}

	// ── 协调与文档处理 ───────────────────────────────────────────

	async reconcile(): Promise<KnowledgeReconcileSummary> {
		this.assertOpen();
		const config = this.config;
		const generation = this.generation;
		const stale = () => this.closed || this.generation !== generation;
		const scan = await scanKnowledgeScope(this.root, config.scope, scopeOptionsFrom(config, this.scopeExtra()));
		if (stale()) return { scanned: 0, removed: 0, queued: 0, diagnostics: [] };
		if (!scan.ok) {
			// 整体扫描失败不代表范围为空，保留现有索引与知识数据，等待恢复后重新核对。
			this.recordScopeFailure(scan.diagnostics);
			this.ready = true;
			this.notify();
			return { scanned: 0, removed: 0, queued: 0, diagnostics: scan.diagnostics };
		}
		return this.applyScan(scan, stale);
	}

	private recordScopeFailure(diagnostics: KnowledgeDiagnostic[]): void {
		const diagnostic = diagnostics[0] ?? { code: 'scope-invalid' as const, message: '知识库范围扫描失败。' };
		if (diagnostic.code === 'scope-unreadable') {
			for (const doc of this.db.listDocuments()) this.deferVerification(doc.path);
		}
		try { this.db.recordFailure({ jobId: this.jobId, stage: 'scope', diagnostic }); } catch { /* 忽略 */ }
	}

	private async applyScan(scan: ScopeScanSuccess, stale: () => boolean): Promise<KnowledgeReconcileSummary> {
		const scanned = new Map(scan.files.map((file) => [file.path, file]));
		const uncertain = unconfirmedInScan(scan);
		const existing = this.db.listDocuments();
		const existingPaths = new Set<string>();
		let removed = 0;
		let queued = 0;
		const phase = this.phaseFor();
		for (const doc of existing) {
			existingPaths.add(doc.path);
			const file = scanned.get(doc.path);
			if (!file) {
				if (uncertain?.(doc.path) && this.isPathAllowed(doc.path)) {
					this.deferVerification(doc.path);
					continue;
				}
				this.db.removeDocument(doc.path);
				this.forgetSourceIdentity(doc.path);
				this.clearPathQueue(doc.path);
				this.bumpPath(doc.path);
				removed++;
				continue;
			}
			const statChanged = doc.sourceSize !== file.size || doc.mtimeMs === null || Math.abs(doc.mtimeMs - file.mtimeMs) > 0.001
				|| (doc.sourceCtimeMs != null && file.ctimeMs !== undefined && Math.abs(doc.sourceCtimeMs - file.ctimeMs) > 0.001)
				|| (doc.sourceDev != null && file.dev !== undefined && doc.sourceDev !== file.dev)
				|| (doc.sourceIno != null && file.ino !== undefined && doc.sourceIno !== file.ino);
			if (statChanged) {
				this.forgetSourceIdentity(doc.path);
				this.markStale(doc.path);
				this.bumpPath(doc.path);
				this.enqueue(doc.path, phase);
				queued++;
				if (stale()) return { scanned: scan.files.length, removed, queued, diagnostics: scan.diagnostics };
				continue;
			}
			if (file.dev !== undefined && file.ino !== undefined) {
				this.rememberSourceIdentity(doc.path, { dev: file.dev, ino: file.ino, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs });
				if (doc.sourceCtimeMs == null && file.ctimeMs !== undefined) {
					try {
						this.db.updateDocumentSourceIdentity(doc.path, {
							sourceSize: doc.sourceSize, sourceDev: doc.sourceDev ?? file.dev, sourceIno: doc.sourceIno ?? file.ino,
							mtimeMs: doc.mtimeMs, sourceCtimeMs: file.ctimeMs,
						});
					} catch { /* 旧记录补写失败不影响当前核对 */ }
				}
			}
			if (this.documentNeedsWork(doc)) {
				this.enqueue(doc.path, phase);
				queued++;
				if (stale()) return { scanned: scan.files.length, removed, queued, diagnostics: scan.diagnostics };
			}
		}
		for (const path of [...this.pending.keys()]) {
			if (!scanned.has(path)) {
				this.pending.delete(path);
				this.bumpPath(path);
			}
		}
		for (const path of [...this.timers.keys()]) {
			if (!scanned.has(path)) {
				this.cancelTimer(path);
				this.bumpPath(path);
			}
		}
		for (const file of scan.files) {
			if (existingPaths.has(file.path)) continue;
			this.enqueue(file.path, phase);
			queued++;
			if (stale()) return { scanned: scan.files.length, removed, queued, diagnostics: scan.diagnostics };
		}
		this.ready = true;
		this.pump();
		this.notify();
		return { scanned: scan.files.length, removed, queued, diagnostics: scan.diagnostics };
	}

	private documentNeedsWork(doc: KnowledgeDocumentRecord): boolean {
		if (doc.status !== 'indexed') return true;
		const extractor = this.currentExtractorId();
		if (extractor) {
			if (!this.pointsMatchExtractor(doc, extractor)) return true;
		}
		const vectorModel = this.currentVectorModel();
		if (vectorModel && this.missingVectorOwners(doc.path, vectorModel).length) return true;
		return false;
	}

	private pointsMatchExtractor(doc: KnowledgeDocumentRecord, extractor: string): boolean {
		const points = this.db.listKnowledgePoints({ docPaths: [doc.path] });
		if (doc.chunkCount > 0 && points.length === 0) return false;
		return points.every((point) => point.metadata?.extractor === extractor);
	}

	private async applyScopeFilter(config: KnowledgeConfig): Promise<void> {
		for (const doc of this.db.listDocuments()) {
			if (this.isPathAllowedFor(config, doc.path)) continue;
			this.db.removeDocument(doc.path);
			this.forgetSourceIdentity(doc.path);
			this.clearPathQueue(doc.path);
			this.bumpPath(doc.path);
		}
		for (const key of [...this.pending.keys()]) {
			if (this.isPathAllowedFor(config, key)) continue;
			this.pending.delete(key);
			this.cancelTimer(key);
			this.bumpPath(key);
		}
		for (const key of [...this.timers.keys()]) {
			if (this.isPathAllowedFor(config, key)) continue;
			this.cancelTimer(key);
			this.bumpPath(key);
		}
	}

	private async runTask(path: string, phase: 'initial' | 'incremental', generation: number, signal: AbortSignal): Promise<void> {
		this.activePaths.set(path, (this.activePaths.get(path) ?? 0) + 1);
		try {
			const outcome = await this.processDocument(path, phase, generation, signal);
			if (outcome === 'processed') this.jobStats.processed++;
			else if (outcome === 'skipped') this.jobStats.skipped++;
			else if (outcome === 'failed') this.jobStats.failed++;
			if (outcome !== 'discarded' && outcome !== 'requeued') this.updateJobProgress();
		} catch (error) {
			if (isAbortError(error) || signal.aborted || this.closed || this.generation !== generation) return;
			if (error instanceof KnowledgeError) {
				if (error.diagnostic.code === 'build-quota-exceeded') {
					this.enqueue(path, phase);
					if (this.embeddingPause === null) this.issue = 'budget';
					return;
				}
				if (error.diagnostic.code === 'authorization-required') {
					this.enqueue(path, phase);
					this.issue = 'authorization';
					return;
				}
				try { this.db.recordFailure({ jobId: this.jobId, path, stage: 'index', diagnostic: error.diagnostic }); } catch { /* 忽略 */ }
			} else {
				try { this.db.recordFailure({ jobId: this.jobId, path, stage: 'index', diagnostic: { code: 'index-failed', message: '文档处理失败。' } }); } catch { /* 忽略 */ }
			}
			this.jobStats.failed++;
			this.updateJobProgress();
		} finally {
			const count = (this.activePaths.get(path) ?? 1) - 1;
			if (count > 0) this.activePaths.set(path, count);
			else this.activePaths.delete(path);
		}
	}

	private validCheck(path: string, generation: number, pathEpoch: number, signal: AbortSignal): boolean {
		return !this.closed && this.generation === generation && (this.pathEpochs.get(path) ?? 0) === pathEpoch
			&& !signal.aborted && this.isPathAllowed(path);
	}

	private identityOf(stat: { ino: number; dev: number; size: number; mtimeMs: number; ctimeMs?: number }): FileIdentity {
		return {
			ino: Number(stat.ino), dev: Number(stat.dev), size: Number(stat.size), mtimeMs: Number(stat.mtimeMs),
			...(stat.ctimeMs === undefined ? {} : { ctimeMs: Number(stat.ctimeMs) }),
		};
	}

	private identitySignature(stat: { ino: number; dev: number; size: number; mtimeMs: number; ctimeMs?: number }): string {
		return [Number(stat.dev), Number(stat.ino), Number(stat.size), Number(stat.mtimeMs),
			stat.ctimeMs === undefined ? '' : Number(stat.ctimeMs)].join(':');
	}

	private sameIdentity(stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs?: number }, expected: FileIdentity): boolean {
		return Number(stat.ino) === Number(expected.ino) && Number(stat.dev) === Number(expected.dev)
			&& Number(stat.size) === Number(expected.size) && Math.abs(Number(stat.mtimeMs) - Number(expected.mtimeMs)) <= 0.001
			&& (expected.ctimeMs === undefined
				|| (stat.ctimeMs !== undefined && Math.abs(Number(stat.ctimeMs) - Number(expected.ctimeMs)) <= 0.001));
	}

	private rememberSourceIdentity(path: string, stat: { ino: number; dev: number; size: number; mtimeMs: number; ctimeMs?: number }): void {
		const identity = this.identityOf(stat);
		if (Number.isFinite(identity.ino) && Number.isFinite(identity.dev)) this.sourceIdentities.set(path, identity);
	}

	private rememberContentHash(path: string, identity: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs?: number }, hash: string): void {
		this.contentHashes.set(path, { signature: this.identitySignature(identity), hash });
		if (this.contentHashes.size > 2048) {
			const first = this.contentHashes.keys().next().value;
			if (first !== undefined) this.contentHashes.delete(first);
		}
	}

	private hashFileContent(absolute: string, expected: FileIdentity): string | undefined {
		let fd: number | undefined;
		try {
			fd = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
			const info = fstatSync(fd);
			if (!info.isFile() || info.nlink !== 1 || !this.sameIdentity(info, expected)) return undefined;
			const hash = createHash('sha256');
			const buffer = Buffer.allocUnsafe(256 * 1024);
			let offset = 0;
			while (offset < info.size) {
				const read = readSync(fd, buffer, 0, Math.min(buffer.length, info.size - offset), offset);
				if (!read) return undefined;
				hash.update(buffer.subarray(0, read));
				offset += read;
			}
			const after = fstatSync(fd);
			if (!after.isFile() || after.nlink !== 1 || !this.sameIdentity(after, expected)) return undefined;
			return hash.digest('hex');
		} catch {
			return undefined;
		} finally {
			if (fd !== undefined) {
				try { closeSync(fd); } catch { /* 忽略关闭失败 */ }
			}
		}
	}

	private fileContentMatches(doc: KnowledgeDocumentRecord, absolute: string, stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): boolean {
		const signature = this.identitySignature(stat);
		const cached = this.contentHashes.get(doc.path);
		if (cached && cached.signature === signature) return cached.hash === doc.contentFingerprint;
		const expected: FileIdentity = {
			ino: Number(stat.ino), dev: Number(stat.dev), size: Number(stat.size), mtimeMs: Number(stat.mtimeMs), ctimeMs: Number(stat.ctimeMs),
		};
		const hash = this.hashFileContent(absolute, expected);
		if (hash === undefined) return false;
		this.rememberContentHash(doc.path, expected, hash);
		return hash === doc.contentFingerprint;
	}

	private forgetSourceIdentity(path: string): void {
		this.sourceIdentities.delete(path);
		this.contentHashes.delete(path);
		for (const key of [...this.sourceIdentities.keys()]) {
			if (key.startsWith(path + '/')) this.sourceIdentities.delete(key);
		}
		for (const key of [...this.contentHashes.keys()]) {
			if (key.startsWith(path + '/')) this.contentHashes.delete(key);
		}
	}

	/** 对照真实文件核对索引记录：先比身份/时间戳，再按需校验内容指纹并缓存。 */
	private sourceState(doc: KnowledgeDocumentRecord): 'ok' | 'changed' | 'removed' {
		const path = normalizeVaultRelativePath(doc.path);
		if (path !== doc.path) return 'changed';
		const absolute = join(this.root, path);
		let stat;
		try {
			stat = lstatSync(absolute);
		} catch (error) {
			const code = error instanceof Error && 'code' in error ? error.code : undefined;
			return code === 'ENOENT' || code === 'ENOTDIR' ? 'removed' : 'changed';
		}
		if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) return 'changed';
		if (Number(stat.size) !== doc.sourceSize) return 'changed';
		if (doc.mtimeMs !== null && Math.abs(Number(stat.mtimeMs) - doc.mtimeMs) > 0.001) return 'changed';
		if (doc.sourceCtimeMs != null && Math.abs(Number(stat.ctimeMs) - doc.sourceCtimeMs) > 0.001) return 'changed';
		if (doc.sourceDev != null && Number(stat.dev) !== doc.sourceDev) return 'changed';
		if (doc.sourceIno != null && Number(stat.ino) !== doc.sourceIno) return 'changed';
		const expected = this.sourceIdentities.get(path);
		if (expected && !this.sameIdentity(stat, expected)) return 'changed';
		try {
			if (realpathSync(absolute) !== absolute) return 'changed';
		} catch (error) {
			const code = error instanceof Error && 'code' in error ? error.code : undefined;
			return code === 'ENOENT' || code === 'ENOTDIR' ? 'removed' : 'changed';
		}
		if (!this.fileContentMatches(doc, absolute, stat)) return 'changed';
		return 'ok';
	}

	private async fileStillValid(path: string, expected: FileIdentity): Promise<boolean> {
		const stat = await lstat(join(this.root, path)).catch(() => undefined);
		if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return false;
		return this.sameIdentity(stat, expected);
	}

	private fileIdentityStillValid(path: string, expected: FileIdentity): boolean {
		try {
			const stat = lstatSync(join(this.root, path));
			if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return false;
			return this.sameIdentity(stat, expected);
		} catch {
			return false;
		}
	}

	private async requestGate(
		path: string,
		generation: number,
		pathEpoch: number,
		signal: AbortSignal,
		expected: FileIdentity,
	): Promise<'ok' | 'paused' | 'invalid'> {
		if (!this.validCheck(path, generation, pathEpoch, signal)) return 'invalid';
		if (!(await this.fileStillValid(path, expected))) return 'invalid';
		if (this.buildBlockedByPause() || this.meter.buildBlocked
			|| this.meter.used >= this.config.limits.monthlyTokens) return 'paused';
		return 'ok';
	}

	private async abandonWrittenVersion(path: string, versionFingerprint: string): Promise<void> {
		if (this.isPathAllowed(path)) {
			const stat = await lstat(join(this.root, path)).catch(error => missingSource(error) ? undefined : null);
			if (stat === null) { this.deferVerification(path); return; }
			if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) return;
		}
		try {
			const current = this.db.getDocument(path);
			if (current && current.versionFingerprint === versionFingerprint) {
				this.db.removeDocument(path);
				this.clearPathQueue(path);
				this.bumpPath(path);
			}
		} catch { /* 忽略清理失败 */ }
	}

	private restoreReusedVectors(path: string, vectorModel: string | null): void {
		const snapshot = this.reuseSnapshots.get(path);
		if (!snapshot) return;
		if (!vectorModel) return;
		const expected = new Map(this.collectExpectedVectorOwners(path).map((owner) => [owner.kind + '\0' + owner.ownerKey, owner.contentHash]));
		const present = new Set(this.db.getVectors(path, { model: vectorModel }).map((vector) => vector.kind + '\0' + vector.ownerKey));
		const inputs: Array<{ kind: VectorKind; ownerKey: string; model: string; vector: Float32Array }> = [];
		for (const vector of snapshot.vectors) {
			if (vector.model !== vectorModel) continue;
			const key = vector.kind + '\0' + vector.ownerKey;
			if (present.has(key) || expected.get(key) !== vector.contentHash) continue;
			inputs.push({ kind: vector.kind, ownerKey: vector.ownerKey, model: vectorModel, vector: vector.vector });
		}
		if (inputs.length) {
			try { this.db.saveVectors(path, inputs); } catch { /* 不匹配的旧向量直接放弃 */ }
		}
		this.reuseSnapshots.delete(path);
	}

	private async processDocument(path: string, phase: 'initial' | 'incremental', generation: number, signal: AbortSignal): Promise<TaskOutcome> {
		const pathEpoch = this.pathEpochs.get(path) ?? 0;
		const valid = () => this.validCheck(path, generation, pathEpoch, signal);
		if (!this.isPathAllowed(path)) {
			this.purgeDocument(path);
			return 'discarded';
		}
		const kind = documentKindForPath(path, this.config.categories);
		if (!kind) {
			this.purgeDocument(path);
			return 'discarded';
		}
		const statBefore = await lstat(join(this.root, path)).catch(error => missingSource(error) ? undefined : null);
		if (!valid()) return 'discarded';
		if (statBefore === null) {
			this.deferVerification(path);
			return 'failed';
		}
		if (!statBefore || !statBefore.isFile() || statBefore.isSymbolicLink() || statBefore.nlink !== 1) {
			this.purgeDocument(path);
			return 'discarded';
		}
		const expected = this.identityOf(statBefore);
		if (!valid()) return 'discarded';
		const dispatchPaused = () => this.buildBlockedByPause() || this.meter.buildBlocked
			|| this.meter.used >= this.config.limits.monthlyTokens;
		const dispatchGuard: DispatchGuard = {
			beforeSend: () => {
				if (!valid() || !this.fileIdentityStillValid(path, expected)) throw new DispatchBlockedError('invalid');
				if (dispatchPaused()) throw new DispatchBlockedError('paused');
			},
			afterWait: async () => {
				if (!valid() || !(await this.fileStillValid(path, expected)) || !valid()) throw new DispatchBlockedError('invalid');
				if (dispatchPaused()) throw new DispatchBlockedError('paused');
			},
		};
		const parsedResult = await parseKnowledgeFile(this.root, { path, kind }, this.parseOptions(this.config));
		if (!valid() || !(await this.fileStillValid(path, expected))) return 'discarded';
		if (!parsedResult.ok) {
			try { this.db.recordFailure({ jobId: this.jobId, path, stage: 'parse', diagnostic: parsedResult.diagnostic }); } catch { /* 忽略 */ }
			if (this.db.getDocument(path)) this.db.setDocumentStatus(path, 'failed');
			return 'failed';
		}
		const parsed = parsedResult.document;
		this.rememberContentHash(path, expected, parsed.contentFingerprint);
		const config = this.config;
		const extractor = this.extractorIdFor(config);
		const vectorModel = this.currentVectorModel();
		const existingDoc = this.db.getDocument(path);
		if (existingDoc && existingDoc.versionFingerprint === parsed.versionFingerprint && existingDoc.status === 'indexed'
			&& (!extractor || this.pointsMatchExtractor(existingDoc, extractor))
			&& this.missingVectorOwners(path, vectorModel).length === 0) {
			if (existingDoc.sourceSize !== parsed.byteLength || existingDoc.mtimeMs === null
				|| Math.abs(existingDoc.mtimeMs - statBefore.mtimeMs) > 0.001
				|| existingDoc.sourceCtimeMs == null || Math.abs(existingDoc.sourceCtimeMs - statBefore.ctimeMs) > 0.001
				|| existingDoc.sourceDev !== Number(statBefore.dev) || existingDoc.sourceIno !== Number(statBefore.ino)) {
				try {
					this.db.updateDocumentSourceIdentity(path, {
						sourceSize: parsed.byteLength, sourceDev: Number(statBefore.dev), sourceIno: Number(statBefore.ino),
						mtimeMs: statBefore.mtimeMs, sourceCtimeMs: Number(statBefore.ctimeMs),
					});
				} catch { /* 身份补写失败不阻断跳过 */ }
			}
			this.rememberSourceIdentity(path, expected);
			return 'skipped';
		}
		const reuse = this.buildReuseCache(path, existingDoc, extractor);

		// 同一文档内相同指纹的片段只提炼一次，映射到全部位置。
		const unique = new Map<string, { chunk: ParsedChunk; indexes: number[] }>();
		for (const chunk of parsed.chunks) {
			const entry = unique.get(chunk.contentHash);
			if (entry) entry.indexes.push(chunk.index);
			else unique.set(chunk.contentHash, { chunk, indexes: [chunk.index] });
		}

		const bundles: ChunkExtractionBundle[] = [];
		let extractionFailed = false;
		let quotaHit = false;
		let pausedHit = false;
		// 上下文自适应打包：只改变请求发送方式；存储分块、指纹与增量复用不变。
		// 批量成功的块直接入 bundles；协议失败或部分失败的块退回下方单块路径；传输层重试耗尽的块按块记失败，不再放大重试。
		const batchDone = new Set<string>();
		const batchFailed = new Set<string>();
		if (config.extractionBatching !== 'off' && extractor && config.extractionModel) {
			const candidates = [...unique].filter(([hash]) => !reuse.has(hash))
				.map(([hash, entry]) => ({ contentHash: hash, text: entry.chunk.text, headingPath: entry.chunk.headingPath }));
			if (candidates.length > 1) {
				const system = batchExtractionSystemPrompt();
				const batches = planExtractionBatches(candidates, {
					path, title: parsed.title, system,
					context: this.gateway.contextLimits?.(config.extractionModel),
					estimateOutput: estimateExtractionOutputTokens,
				});
				for (const batch of batches) {
					if (pausedHit || quotaHit) break;
					if (!valid()) return 'discarded';
					if (batch.items.length < 2) continue; // 单块包走下方逐块路径
					let pendingIds = batch.items.map((item) => item.contentHash);
					let lastDiagnostic: KnowledgeDiagnostic | null = null;
					let fellBack = false;
					for (let attempt = 0; attempt < this.maxAttempts && pendingIds.length; attempt++) {
						const gate = await this.requestGate(path, generation, pathEpoch, signal, expected);
						if (gate === 'invalid') return 'discarded';
						if (gate === 'paused') { pausedHit = true; break; }
						try {
							const content = await this.completeContent(
								config.extractionModel, 'extract-batch', system,
								batchExtractionUserPrompt({
									path, title: parsed.title,
									chunks: pendingIds.map((id) => {
										const entry = unique.get(id)!;
										return { id, headingPath: entry.chunk.headingPath, text: entry.chunk.text };
									}),
								}),
								batch.outputReserve, phase, path, signal, batchExtractionResponseSchema, dispatchGuard,
							);
							if (!valid() || !(await this.fileStillValid(path, expected))) {
								if (!this.isPathAllowed(path)) this.purgeDocument(path);
								return 'discarded';
							}
							let parsedBatch: ReturnType<typeof parseBatchExtractionContent>;
							try {
								parsedBatch = parseBatchExtractionContent(content, pendingIds);
							} catch {
								// 整包协议失败：不整包重试，全部降级为单块调用。
								fellBack = true;
								break;
							}
							for (const [id, extraction] of parsedBatch.results) {
								bundles.push(this.bundleForChunk(unique.get(id)!, extraction, extractor));
								batchDone.add(id);
							}
							pendingIds = parsedBatch.failedIds;
							// 部分失败只把坏块交给单块路径，不整包重试。
							fellBack = true;
							break;
						} catch (error) {
							if (!valid() || signal.aborted) return 'discarded';
							if (!(await this.fileStillValid(path, expected))) {
								if (!this.isPathAllowed(path)) this.purgeDocument(path);
								return 'discarded';
							}
							if (error instanceof DispatchBlockedError) {
								if (error.block === 'paused') { pausedHit = true; break; }
								if (!this.isPathAllowed(path)) this.purgeDocument(path);
								return 'discarded';
							}
							if (error instanceof KnowledgeError) {
								if (error.diagnostic.code === 'build-quota-exceeded') { quotaHit = true; break; }
								if (error.diagnostic.code === 'authorization-required') {
									if (this.db.getDocument(path)) this.db.setDocumentStatus(path, 'partial');
									this.enqueue(path, phase);
									this.issue = 'authorization';
									return 'requeued';
								}
								if (error.diagnostic.code === 'cancelled') return 'discarded';
								lastDiagnostic = error.diagnostic;
							} else if (!isAbortError(error)) {
								lastDiagnostic = { code: 'model-failed', message: '模型调用失败。' };
							}
						}
					}
					if (pausedHit || quotaHit) break;
					if (!fellBack && pendingIds.length) {
						for (const id of pendingIds) {
							batchFailed.add(id);
							extractionFailed = true;
							try {
								this.db.recordFailure({
									jobId: this.jobId, path, stage: 'extract',
									diagnostic: {
										code: lastDiagnostic?.code ?? 'model-failed',
										message: lastDiagnostic?.message ?? '片段提炼失败。',
										path,
										details: { ...(lastDiagnostic?.details ?? {}), chunkIndex: unique.get(id)!.chunk.index, contentHash: id },
									},
								});
							} catch { /* 忽略 */ }
						}
					}
				}
			}
		}
		for (const [hash, entry] of unique) {
			if (!valid()) return 'discarded';
			if (batchDone.has(hash) || batchFailed.has(hash)) continue;
			const cached = reuse.get(hash);
			if (cached) {
				bundles.push(this.rebaseBundle(cached, entry.chunk, entry.indexes));
				continue;
			}
			if (!extractor || !config.extractionModel) {
				extractionFailed = true;
				continue;
			}
			let bundle: ChunkExtractionBundle | null = null;
			let lastDiagnostic: KnowledgeDiagnostic | null = null;
			for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
				const gate = await this.requestGate(path, generation, pathEpoch, signal, expected);
				if (gate === 'invalid') return 'discarded';
				if (gate === 'paused') { pausedHit = true; break; }
				try {
					const content = await this.completeContent(
						config.extractionModel, 'extract', extractionSystemPrompt(),
						extractionUserPrompt({ path, title: parsed.title, headingPath: entry.chunk.headingPath, text: entry.chunk.text }),
						1600, phase, path, signal, extractionResponseSchema, dispatchGuard,
					);
					if (!valid() || !(await this.fileStillValid(path, expected))) {
						if (!this.isPathAllowed(path)) this.purgeDocument(path);
						return 'discarded';
					}
					const extraction = parseExtractionContent(content);
					bundle = this.bundleForChunk(entry, extraction, extractor);
					break;
				} catch (error) {
					if (!valid() || signal.aborted) return 'discarded';
					if (!(await this.fileStillValid(path, expected))) {
						if (!this.isPathAllowed(path)) this.purgeDocument(path);
						return 'discarded';
					}
					if (error instanceof DispatchBlockedError) {
						if (error.block === 'paused') { pausedHit = true; break; }
						if (!this.isPathAllowed(path)) this.purgeDocument(path);
						return 'discarded';
					}
					if (error instanceof KnowledgeError) {
						if (error.diagnostic.code === 'build-quota-exceeded') { quotaHit = true; break; }
						if (error.diagnostic.code === 'authorization-required') {
							if (this.db.getDocument(path)) this.db.setDocumentStatus(path, 'partial');
							this.enqueue(path, phase);
							this.issue = 'authorization';
							return 'requeued';
						}
						if (error.diagnostic.code === 'cancelled') return 'discarded';
						lastDiagnostic = error.diagnostic;
					} else if (!isAbortError(error)) {
						lastDiagnostic = { code: 'model-failed', message: '模型调用失败。' };
					}
				}
			}
			if (pausedHit) break;
			if (bundle) { bundles.push(bundle); continue; }
			if (quotaHit) break;
			extractionFailed = true;
			try {
				this.db.recordFailure({
					jobId: this.jobId, path, stage: 'extract',
					diagnostic: {
						code: lastDiagnostic?.code ?? 'model-failed',
						message: lastDiagnostic?.message ?? '片段提炼失败。',
						path,
						details: { ...(lastDiagnostic?.details ?? {}), chunkIndex: entry.chunk.index, contentHash: hash },
					},
				});
			} catch { /* 忽略 */ }
		}
		if (!valid()) return 'discarded';
		if (!(await this.fileStillValid(path, expected))) return 'discarded';
		const completeExtraction = !extractionFailed && !quotaHit && !pausedHit;
		const knowledgePoints: KnowledgePointInput[] = bundles.map((bundle) => bundle.knowledgePoint);
		const entities: EntityInput[] = bundles.flatMap((bundle) => bundle.entities);
		const relations: RelationInput[] = bundles.flatMap((bundle) => bundle.relations);
		const input = documentInputFromParsed(parsed, { knowledgePoints, entities, relations });
		const documentInput: KnowledgeDocumentInput = {
			...input,
			document: {
				...input.document,
				mtimeMs: statBefore.mtimeMs,
				sourceCtimeMs: Number(statBefore.ctimeMs),
				sourceSize: parsed.byteLength,
				sourceDev: Number(statBefore.dev),
				sourceIno: Number(statBefore.ino),
				status: completeExtraction ? 'indexed' : 'partial',
			},
		};
		// 写库前复核：文件仍存在、版本未变、范围与世代仍有效，才允许落库。
		if (!valid() || !(await this.fileStillValid(path, expected))) return 'discarded';
		try {
			this.db.replaceDocument(documentInput, { preserveVectors: true, skipIfUnchanged: false });
		} catch (error) {
			if (error instanceof KnowledgeError) throw error;
			throw knowledgeError('index-failed', '写入知识库索引失败。', { path });
		}
		this.rememberSourceIdentity(path, expected);
		this.restoreReusedVectors(path, vectorModel);

		let embedFailed = false;
		if (!pausedHit && !quotaHit && valid() && vectorModel) {
			const missing = this.missingVectorOwners(path, vectorModel);
			if (missing.length) {
				const groups = new Map<VectorKind, VectorOwnerSpec[]>();
				for (const owner of missing) {
					let list = groups.get(owner.kind);
					if (!list) { list = []; groups.set(owner.kind, list); }
					list.push(owner);
				}
				const ref = config.embeddingModel;
				for (const vectorKind of VECTOR_KIND_ORDER) {
					if (pausedHit || quotaHit) break;
					const owners = groups.get(vectorKind);
					if (!owners?.length) continue;
					let binding = this.gateway.embeddingBinding(ref);
					if (!binding) {
						embedFailed = true;
						break;
					}
					try {
						this.assertEmbeddingAuthorized(ref, binding);
					} catch (error) {
						if (error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required') {
							if (this.db.getDocument(path)) this.db.setDocumentStatus(path, 'partial');
							this.enqueue(path, phase);
							this.issue = 'authorization';
							return 'requeued';
						}
						throw error;
					}
					const batches = this.embeddingBatches(binding, ref, owners.map((owner) => owner.text), false);
					let offset = 0;
					for (const batch of batches) {
						if (pausedHit || quotaHit) break;
						if (offset >= owners.length) break;
						let saved = false;
						let lastDiagnostic: KnowledgeDiagnostic | null = null;
						for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
							const gate = await this.requestGate(path, generation, pathEpoch, signal, expected);
							if (gate === 'invalid') {
								await this.abandonWrittenVersion(path, parsed.versionFingerprint);
								return 'discarded';
							}
							if (gate === 'paused') { pausedHit = true; break; }
							try {
								binding = this.gateway.embeddingBinding(ref);
								if (!binding) throw knowledgeError('embedding-failed', '所选嵌入模型当前不可用。');
								this.assertEmbeddingAuthorized(ref, binding);
								const vectors = await this.embedBatch(ref, binding, batch, false, phase, 'embed', path, signal, dispatchGuard);
								if (!valid() || !(await this.fileStillValid(path, expected)) || !this.isPathAllowed(path)) {
									await this.abandonWrittenVersion(path, parsed.versionFingerprint);
									return 'discarded';
								}
								const current = this.db.getDocument(path);
								if (!current || current.versionFingerprint !== parsed.versionFingerprint) return 'discarded';
								const batchOwners = owners.slice(offset, offset + batch.length);
								if (batchOwners.length !== vectors.length) {
									throw knowledgeError('embedding-failed', '嵌入返回的向量数量与输入不一致。');
								}
								// 每批成功后立即持久化，后续批次失败时已成功向量不丢失。
								this.db.saveVectors(path, vectors.map((vector, index) => ({
									kind: batchOwners[index]!.kind,
									ownerKey: batchOwners[index]!.ownerKey,
									model: vectorModel,
									vector,
								})));
								saved = true;
								break;
							} catch (error) {
								if (!valid() || signal.aborted) {
									await this.abandonWrittenVersion(path, parsed.versionFingerprint);
									return 'discarded';
								}
								if (error instanceof DispatchBlockedError) {
									if (error.block === 'paused') { pausedHit = true; break; }
									await this.abandonWrittenVersion(path, parsed.versionFingerprint);
									return 'discarded';
								}
								if (error instanceof KnowledgeError) {
									if (error.diagnostic.code === 'build-quota-exceeded') { quotaHit = true; break; }
									if (error.diagnostic.code === 'authorization-required') {
										if (this.db.getDocument(path)) this.db.setDocumentStatus(path, 'partial');
										this.enqueue(path, phase);
										this.issue = 'authorization';
										return 'requeued';
									}
									if (error.diagnostic.code === 'cancelled') return 'discarded';
									lastDiagnostic = error.diagnostic;
								} else if (!isAbortError(error)) {
									lastDiagnostic = { code: 'embedding-failed', message: '向量化失败。' };
								}
							}
						}
						if (pausedHit || quotaHit) break;
						if (!saved) {
							embedFailed = true;
							try {
								this.db.recordFailure({
									jobId: this.jobId, path, stage: 'embed',
									diagnostic: {
										code: lastDiagnostic?.code ?? 'embedding-failed',
										message: lastDiagnostic?.message ?? '向量化失败。',
										path,
										details: { ...(lastDiagnostic?.details ?? {}), kind: vectorKind },
									},
								});
							} catch { /* 忽略 */ }
							break;
						}
						offset += batch.length;
					}
					if (embedFailed || pausedHit || quotaHit) break;
				}
			}
		}
		if (!valid() || !(await this.fileStillValid(path, expected))) {
			await this.abandonWrittenVersion(path, parsed.versionFingerprint);
			return 'discarded';
		}
		const remainingMissing = vectorModel ? this.missingVectorOwners(path, vectorModel) : [];
		const finalStatus = completeExtraction && !embedFailed && !quotaHit && !pausedHit && remainingMissing.length === 0 ? 'indexed' : 'partial';
		try { this.db.setDocumentStatus(path, finalStatus); } catch { /* 忽略 */ }
		if (pausedHit || quotaHit) {
			this.enqueue(path, phase);
			if (quotaHit && this.embeddingPause === null) this.issue = 'budget';
			return 'requeued';
		}
		return finalStatus === 'indexed' ? 'processed' : 'failed';
	}

	private buildReuseCache(path: string, existingDoc: KnowledgeDocumentRecord | undefined, extractor: string | null): Map<string, ChunkExtractionBundle> {
		const cache = new Map<string, ChunkExtractionBundle>();
		if (!extractor) return cache;
		let graph: ReuseSnapshot['graph'] | undefined;
		if (existingDoc) {
			try {
				graph = this.db.getKnowledgeGraph(path);
			} catch {
				return cache;
			}
		} else {
			graph = this.reuseSnapshots.get(path)?.graph;
		}
		if (!graph) return cache;
		const entitiesByHash = new Map<string, EntityInput[]>();
		for (const entity of graph.entities) {
			if (entity.metadata?.extractor !== extractor || typeof entity.metadata?.sourceHash !== 'string') continue;
			let list = entitiesByHash.get(entity.metadata.sourceHash);
			if (!list) { list = []; entitiesByHash.set(entity.metadata.sourceHash, list); }
			list.push(this.entityToInput(entity));
		}
		const relationsByHash = new Map<string, RelationInput[]>();
		for (const relation of graph.relations) {
			if (relation.metadata?.extractor !== extractor || typeof relation.metadata?.sourceHash !== 'string') continue;
			let list = relationsByHash.get(relation.metadata.sourceHash);
			if (!list) { list = []; relationsByHash.set(relation.metadata.sourceHash, list); }
			list.push(this.relationToInput(relation));
		}
		for (const point of graph.knowledgePoints) {
			if (point.metadata?.extractor !== extractor || typeof point.metadata?.sourceHash !== 'string') continue;
			const sourceHash = point.metadata.sourceHash;
			if (cache.has(sourceHash)) continue;
			cache.set(sourceHash, {
				knowledgePoint: this.pointToInput(point),
				entities: entitiesByHash.get(sourceHash) ?? [],
				relations: relationsByHash.get(sourceHash) ?? [],
			});
		}
		return cache;
	}

	private pointToInput(point: KnowledgePointRecord): KnowledgePointInput {
		return {
			key: point.key, title: point.title, ...(point.summary !== null ? { summary: point.summary } : {}),
			...(point.category !== null ? { category: point.category } : {}), keywords: [...point.keywords],
			...(point.content !== null ? { content: point.content } : {}),
			...(point.locator ? { locator: { ...point.locator } } : {}),
			chunkIndexes: [...point.chunkIndexes], metadata: { ...point.metadata },
		};
	}

	private entityToInput(entity: EntityRecord): EntityInput {
		return {
			key: entity.key, name: entity.name, type: entity.type,
			...(entity.description !== null ? { description: entity.description } : {}),
			aliases: [...entity.aliases], ...(entity.locator ? { locator: { ...entity.locator } } : {}),
			metadata: { ...entity.metadata },
		};
	}

	private relationToInput(relation: RelationRecord): RelationInput {
		return {
			key: relation.key, sourceKind: relation.sourceKind, sourceKey: relation.sourceKey,
			targetKind: relation.targetKind, targetKey: relation.targetKey, type: relation.type,
			...(relation.description !== null ? { description: relation.description } : {}),
			...(relation.weight !== null ? { weight: relation.weight } : {}),
			...(relation.locator ? { locator: { ...relation.locator } } : {}),
			metadata: { ...relation.metadata },
		};
	}

	/** 把逐块提炼结果映射为入库 bundle，并把同指纹的全部位置写回元数据（单块与批量共用）。 */
	private bundleForChunk(entry: { chunk: ParsedChunk; indexes: number[] }, extraction: ParsedExtraction, extractor: string): ChunkExtractionBundle {
		const bundle = buildChunkExtractionBundle({ ...chunkSourceOfParsed(entry.chunk) }, extraction, { extractor });
		bundle.knowledgePoint = {
			...bundle.knowledgePoint,
			chunkIndexes: [...entry.indexes],
			metadata: { ...bundle.knowledgePoint.metadata, sourceChunkIndexes: [...entry.indexes] },
		};
		bundle.entities = bundle.entities.map((entity) => ({
			...entity, metadata: { ...entity.metadata, sourceChunkIndexes: [...entry.indexes] },
		}));
		bundle.relations = bundle.relations.map((relation) => ({
			...relation, metadata: { ...relation.metadata, sourceChunkIndexes: [...entry.indexes] },
		}));
		return bundle;
	}

	private rebaseBundle(cached: ChunkExtractionBundle, chunk: ParsedChunk, indexes: readonly number[]): ChunkExtractionBundle {
		const locator = { ...chunk.locator };
		const updateMeta = (metadata: Record<string, unknown> | undefined) => ({
			...(metadata ?? {}),
			sourceHash: chunk.contentHash,
			sourceChunkIndex: chunk.index,
			sourceChunkIndexes: [...indexes],
		});
		return {
			knowledgePoint: {
				...cached.knowledgePoint,
				locator: { ...locator },
				chunkIndexes: [...indexes],
				metadata: updateMeta(cached.knowledgePoint.metadata),
			},
			entities: cached.entities.map((entity) => ({
				...entity,
				...(entity.aliases ? { aliases: [...entity.aliases] } : {}),
				locator: { ...locator },
				metadata: updateMeta(entity.metadata),
			})),
			relations: cached.relations.map((relation) => ({
				...relation,
				locator: { ...locator },
				metadata: updateMeta(relation.metadata),
			})),
		};
	}

	// ── 向量与模型调用 ───────────────────────────────────────────

	private collectExpectedVectorOwners(path: string): VectorOwnerSpec[] {
		const owners = new Map<string, VectorOwnerSpec>();
		const add = (kind: VectorKind, ownerKey: string, text: string, contentHash: string) => {
			const key = kind + '\0' + ownerKey;
			if (!owners.has(key)) owners.set(key, { kind, ownerKey, text, contentHash });
		};
		const chunks = this.db.getChunks(path);
		for (const chunk of chunks) add('original', chunk.contentHash, chunk.text, chunk.contentHash);
		const graph = this.db.getKnowledgeGraph(path);
		const pointTitles = new Map<string, string>();
		for (const point of graph.knowledgePoints) {
			pointTitles.set(point.key, point.title);
			const pointInput = {
				title: point.title,
				...(point.summary !== null ? { summary: point.summary } : {}),
				...(point.category !== null ? { category: point.category } : {}),
				keywords: point.keywords,
				...(point.content !== null ? { content: point.content } : {}),
			};
			add('title', point.key, point.title, titleContentHash(point.title));
			add('knowledge', point.key, knowledgePointEmbeddingText(pointInput), knowledgePointContentHash(pointInput));
		}
		const entityNames = new Map<string, string>();
		for (const entity of graph.entities) {
			entityNames.set(entity.key, entity.name);
			const entityInput = {
				name: entity.name, type: entity.type,
				...(entity.description !== null ? { description: entity.description } : {}),
				aliases: entity.aliases,
			};
			add('entity', entity.key, entityEmbeddingText(entityInput), entityContentHash(entityInput));
		}
		for (const relation of graph.relations) {
			const source = relation.sourceKind === 'entity' ? entityNames.get(relation.sourceKey) : pointTitles.get(relation.sourceKey);
			const target = relation.targetKind === 'entity' ? entityNames.get(relation.targetKey) : pointTitles.get(relation.targetKey);
			const relationInput = {
				sourceKind: relation.sourceKind, sourceKey: relation.sourceKey,
				targetKind: relation.targetKind, targetKey: relation.targetKey,
				type: relation.type,
				...(relation.description !== null ? { description: relation.description } : {}),
			};
			add('relation', relation.key, relationEmbeddingText(
				{ type: relation.type, ...(relation.description !== null ? { description: relation.description } : {}) },
				{ source, target },
			), relationContentHash(relationInput));
		}
		return VECTOR_KIND_ORDER.flatMap((kind) => [...owners.values()].filter((owner) => owner.kind === kind));
	}

	private missingVectorOwners(path: string, vectorModel: string | null): VectorOwnerSpec[] {
		if (!vectorModel) return [];
		let present: Set<string>;
		try {
			present = new Set(this.db.getVectors(path, { model: vectorModel }).map((vector) => vector.kind + '\0' + vector.ownerKey));
		} catch {
			return [];
		}
		return this.collectExpectedVectorOwners(path).filter((owner) => !present.has(owner.kind + '\0' + owner.ownerKey));
	}

	private async reserveBudget(background: boolean, input: number, output: number, minimum: number, signal: AbortSignal) {
		for (;;) {
			signal.throwIfAborted();
			if (this.unsettled.length) throw knowledgeError('build-quota-exceeded', '知识库用量未能保存，已暂停发送请求。');
			this.refreshMonth();
			const meter = this.meter;
			if (background && (meter.buildBlocked || this.embeddingPause !== null)) {
				throw knowledgeError('build-quota-exceeded', '后台任务因额度或限流暂停。');
			}
			const remaining = this.config.limits.monthlyTokens - meter.used - input;
			if (remaining < minimum) {
				if (background) meter.buildBlocked = true;
				throw knowledgeError('build-quota-exceeded', '本月知识库剩余额度不足以完成请求。');
			}
			if (remaining - meter.reserved < minimum) {
				// 只是并发请求占用了剩余额度，等它结算后再判断，不能永久暂停建库。
				await new Promise<void>((resolve, reject) => {
					const wake = () => {
						meter.waiters.delete(wake);
						signal.removeEventListener('abort', wake);
						if (signal.aborted) reject(knowledgeAbortError(signal));
						else resolve();
					};
					meter.waiters.add(wake);
					signal.addEventListener('abort', wake, { once: true });
				});
				continue;
			}
			// 等待速率空位期间不占预算。拿到空位后同步核对并预留，其他阶段不能重复使用。
			await this.pacer.acquire(!background, signal);
			signal.throwIfAborted();
			this.refreshMonth();
			const available = this.config.limits.monthlyTokens - meter.used - meter.reserved - input;
			if (this.meter !== meter || this.unsettled.length || available < minimum) continue;
			const maxTokens = Math.min(output, available);
			meter.reserved += input + maxTokens;
			return { meter, maxTokens, at: this.now() };
		}
	}

	// 账本暂时不可写时保留未结算的回执，暂停后续付费调用。恢复时只重试写入，不重发请求。
	private saveCharges() {
		while (this.unsettled.length) {
			const { id, row } = this.unsettled[0]!;
			try { this.db.recordUsage(row, id); }
			catch { return; }
			this.unsettled.shift();
		}
	}

	private usageRows(start?: number) {
		const rows = this.db.usageByStage(start === undefined ? {} : monthRange(start));
		for (const { row } of this.unsettled) {
			if (start !== undefined && monthStartOf(row.createdAt) !== start) continue;
			rows.push({ stage: row.stage, calls: row.calls, inputTokens: row.inputTokens, outputTokens: row.outputTokens,
				estimatedCalls: row.metadata?.estimated ? row.calls : 0 });
		}
		return rows;
	}

	private async metered<T>(
		meta: { phase: MeteredPhase; kind: string; model: string; docId?: string; estimateInput: number; estimateOutput: number; minOutput?: number },
		execute: (reservation: RequestReservation) => Promise<T>,
		signal: AbortSignal,
	): Promise<T> {
		const { estimateInput: input, estimateOutput: output } = meta;
		const background = building(meta.phase);
		const { meter, maxTokens, at } = await this.reserveBudget(background, input, output, meta.minOutput ?? output, signal);
		const identity = { jobId: background ? this.jobId : null, docId: meta.docId ?? null,
			stage: meta.phase + ':' + meta.kind, model: meta.model, createdAt: at };
		let dispatched = false, completed = false;
		let checkpoint: number | undefined;
		let usage: RequestUsage | undefined;
		const onDispatch = () => {
			if (dispatched) return;
			dispatched = true;
			try {
				checkpoint = this.db.checkpointUsage({ ...identity, calls: 1, inputTokens: input, outputTokens: maxTokens,
					metadata: { phase: meta.phase, kind: meta.kind, estimated: true, incomplete: true } });
			} catch { /* 请求已经发出，收尾时仍须尝试保存回执。 */ }
			if (!this.closed) this.notify();
		};
		this.metering++;
		try {
			signal.throwIfAborted();
			const result = await execute({
				maxTokens, onDispatch, onUsage: report => { usage = report; },
			});
			completed = true;
			return result;
		} finally {
			meter.reserved -= input + maxTokens;
			try {
				if (dispatched || usage || completed) {
					const inputTokens = usage?.inputTokens ?? input;
					const outputTokens = usage?.outputTokens ?? maxTokens;
					const estimated = usage?.estimated || usage?.inputTokens === undefined || usage.outputTokens === undefined;
					meter.used += inputTokens + outputTokens;
					this.unsettled.push({ id: checkpoint, row: {
						...identity, calls: usage?.calls ?? 1, inputTokens, outputTokens,
						metadata: { phase: meta.phase, kind: meta.kind, ...(estimated && { estimated: true }),
							...(!completed && { incomplete: true }), ...(usage?.cost !== undefined && { cost: usage.cost }) },
					} });
					this.saveCharges();
				}
			} finally {
				for (const wake of meter.waiters) wake();
				if (!this.closed) this.notify();
				if (!--this.metering && this.closed) this.db.close();
			}
		}
	}

	private async completeContent(
		choice: KnowledgeModelChoice,
		purpose: 'extract' | 'extract-batch' | 'query-entities' | 'rerank',
		system: string,
		user: string,
		maxTokens: number,
		phase: MeteredPhase,
		docId: string | undefined,
		signal: AbortSignal,
		schema: Record<string, unknown>,
		guard?: DispatchGuard,
	): Promise<string> {
		this.assertOpen();
		this.assertCompletionAuthorized(choice, purpose, { binding: this.requireCompletionBinding(choice, purpose) });
		const inputEstimate = estimateTextTokens(system + user);
		// 批量提炼仍须整批放行。单次请求可缩短输出上限，发送上限与实际预留一致。
		const minOutput = purpose === 'extract-batch' ? maxTokens : Math.min(maxTokens, purpose === 'extract' ? 512 : 256);
		const responseSchema = this.gateway.modelCapabilities?.(choice)?.structuredOutput ? schema : undefined;
		const model = `${choice.providerId}/${choice.model}`;
		try {
			return await this.metered({
				phase, kind: purpose, model, ...(docId ? { docId } : {}),
				estimateInput: inputEstimate, estimateOutput: maxTokens, minOutput,
			}, async reservation => {
				signal.throwIfAborted();
				await guard?.afterWait?.();
				this.assertCompletionAuthorized(choice, purpose, { binding: this.requireCompletionBinding(choice, purpose) });
				guard?.beforeSend?.();
				const checkAuthorize = (info: { binding: KnowledgeReceiverBindingInfo; address?: string }) => {
					guard?.beforeSend?.();
					this.assertCompletionAuthorized(choice, purpose, info);
				};
				const response = await this.gateway.complete({
					choice, purpose, system, user, signal, responseSchema, ...reservation,
					authorize: checkAuthorize,
				});
				reservation.onUsage(response.usage);
				return response.content;
			}, signal);
		} catch (error) {
			if (isAbortError(error) || signal.aborted) {
				throw error instanceof Error ? error : new DOMException('知识库任务已中止。', 'AbortError');
			}
			if (error instanceof KnowledgeError) throw error;
			throw knowledgeError('model-failed', '模型调用失败（' + (error instanceof Error ? error.name : 'unknown') + '）。');
		}
	}

	private requireCompletionBinding(choice: KnowledgeModelChoice, purpose: 'extract' | 'extract-batch' | 'query-entities' | 'rerank'): KnowledgeReceiverBindingInfo {
		const binding = this.gateway.completionBinding(choice);
		if (!binding) throw knowledgeError('authorization-required', purpose === 'extract' || purpose === 'extract-batch' ? '提炼模型当前不可用。' : '深度模型当前不可用。');
		return binding;
	}

	private clampEmbeddingText(text: string, inputLimit: number | undefined): string {
		if (!inputLimit || !Number.isFinite(inputLimit) || inputLimit < 1) return text;
		const maxBytes = Math.floor(inputLimit) * 2;
		if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
		let low = 0;
		let high = text.length;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
			else high = mid - 1;
		}
		let end = low;
		if (end > 0 && end < text.length) {
			const code = text.charCodeAt(end - 1);
			if (code >= 0xd800 && code <= 0xdbff) end--;
		}
		// 单字符超过上限时仍保留一个完整字符，避免生成空输入。
		if (end === 0) return Array.from(text)[0] ?? text;
		return text.slice(0, end);
	}

	private embeddingBatches(
		binding: KnowledgeEmbeddingBindingInfo,
		ref: EmbeddingRef,
		texts: readonly string[],
		query: boolean,
	): string[][] {
		const normalized = texts.map((text) => this.clampEmbeddingText(text, binding.inputLimit));
		const maxItems = binding.batch && Number.isFinite(binding.batch) && binding.batch >= 1 ? Math.floor(binding.batch) : normalized.length;
		const batches: string[][] = [];
		let index = 0;
		while (index < normalized.length) {
			let slice = normalized.slice(index, index + Math.max(1, maxItems));
			if (slice.length > 1 && binding.totalLimit && Number.isFinite(binding.totalLimit) && binding.totalLimit >= 1) {
				const count = embeddingBatch(ref.model, query, slice, Math.floor(binding.totalLimit)).length;
				if (count > 0 && count < slice.length) slice = slice.slice(0, count);
			}
			if (!slice.length) break;
			batches.push(slice);
			index += slice.length;
		}
		return batches;
	}

	private async embedBatch(
		ref: EmbeddingRef,
		binding: KnowledgeEmbeddingBindingInfo,
		texts: string[],
		query: boolean,
		phase: MeteredPhase,
		kind: string,
		docId: string | undefined,
		signal: AbortSignal,
		guard?: DispatchGuard,
	): Promise<Float32Array[]> {
		this.assertOpen();
		this.assertEmbeddingAuthorized(ref, binding);
		const inputEstimate = texts.reduce((total, text) => total + estimateTextTokens(text), 0);
		const model = `${ref.providerId}/${ref.model}`;
		let reportedTokens: number | undefined;
		let reportedCalls = 0;
		try {
			return await this.metered({
				phase, kind, model, ...(docId ? { docId } : {}), estimateInput: inputEstimate, estimateOutput: 0,
			}, async reservation => {
				signal.throwIfAborted();
				await guard?.afterWait?.();
				const liveBinding = this.gateway.embeddingBinding(ref);
				if (!liveBinding) throw knowledgeError('embedding-failed', '所选嵌入模型当前不可用。');
				this.assertEmbeddingAuthorized(ref, liveBinding);
				guard?.beforeSend?.();
				const vectors = await this.gateway.embed({
					ref, texts, query, signal, onDispatch: reservation.onDispatch,
					authorize: (info) => {
						guard?.beforeSend?.();
						this.assertEmbeddingAuthorized(ref, info);
					},
					onUsage: (usage) => {
						reportedCalls++;
						if (typeof usage.tokens === 'number') reportedTokens = (reportedTokens ?? 0) + usage.tokens;
						reservation.onUsage({ inputTokens: reportedTokens, outputTokens: 0, calls: reportedCalls });
					},
				});
				if (!Array.isArray(vectors) || vectors.length !== texts.length) {
					throw knowledgeError('embedding-failed', '嵌入返回的向量数量与输入不一致。');
				}
				return vectors;
			}, signal);
		} catch (error) {
			if (isAbortError(error) || signal.aborted) {
				throw error instanceof Error ? error : new DOMException('知识库任务已中止。', 'AbortError');
			}
			if (error instanceof EmbeddingPause) {
				if (building(phase)) this.pauseBuildForEmbedding(error.reason);
				throw knowledgeError('build-quota-exceeded', '嵌入服务额度或限流已暂停。', { details: { reason: error.reason } });
			}
			if (error instanceof KnowledgeError) throw error;
			throw knowledgeError('embedding-failed', '嵌入调用失败（' + (error instanceof Error ? error.name : 'unknown') + '）。');
		}
	}

	private async embedTexts(
		ref: EmbeddingRef,
		texts: string[],
		query: boolean,
		phase: MeteredPhase,
		kind: string,
		docId: string | undefined,
		signal: AbortSignal,
		guard?: DispatchGuard,
	): Promise<Float32Array[]> {
		this.assertOpen();
		let binding = this.gateway.embeddingBinding(ref);
		if (!binding) throw knowledgeError('embedding-failed', '所选嵌入模型当前不可用。');
		this.assertEmbeddingAuthorized(ref, binding);
		const batches = this.embeddingBatches(binding, ref, texts, query);
		const output: Float32Array[] = [];
		for (const batch of batches) {
			signal.throwIfAborted();
			binding = this.gateway.embeddingBinding(ref);
			if (!binding) throw knowledgeError('embedding-failed', '所选嵌入模型当前不可用。');
			this.assertEmbeddingAuthorized(ref, binding);
			const vectors = await this.embedBatch(ref, binding, batch, query, phase, kind, docId, signal, guard);
			output.push(...vectors);
		}
		return output;
	}

	// ── 检索与回执 ───────────────────────────────────────────────

	private retrievalHooks(mode: KnowledgeSearchMode, canContinue?: () => boolean) {
		const phase: MeteredPhase = mode === 'deep' ? 'deep' : 'query';
		const ensureAllowed = () => {
			if (canContinue && !canContinue()) throw knowledgeError('authorization-required', '调用方已取消或关闭本次检索。');
		};
		const dispatchGuard: DispatchGuard = {
			afterWait: async () => { ensureAllowed(); },
			beforeSend: () => ensureAllowed(),
		};
		return {
			embedQuery: async (query: string, signal: AbortSignal) => {
				ensureAllowed();
				const vectors = await this.embedTexts(this.config.embeddingModel, [query], true, phase, 'query-embed', undefined, signal, dispatchGuard);
				ensureAllowed();
				const vector = vectors[0];
				if (!vector) throw knowledgeError('embedding-failed', '查询向量为空。');
				return vector;
			},
			extractQueryEntities: async (query: string, signal: AbortSignal) => {
				const choice = this.config.deepModel ?? this.config.extractionModel;
				if (!choice) throw knowledgeError('authorization-required', '未配置深度模型。');
				ensureAllowed();
				const content = await this.completeContent(
					choice, 'query-entities', queryEntitiesSystemPrompt(), query, 512, 'deep', undefined, signal, queryEntitiesResponseSchema, dispatchGuard,
				);
				ensureAllowed();
				return parseQueryEntitiesContent(content);
			},
			rerank: async (
					query: string,
					candidates: readonly { title: string; summary: string; documentPath?: string; documentVersion?: string }[],
					signal: AbortSignal,
					validate?: () => boolean,
				) => {
					const choice = this.config.deepModel ?? this.config.extractionModel;
					if (!choice) throw knowledgeError('authorization-required', '未配置深度模型。');
					const beforeDispatch = () => {
						ensureAllowed();
						if (validate && !validate()) throw knowledgeError('authorization-required', '调用方权限或文档范围已变化，已取消重排。');
					};
					const content = await this.completeContent(
						choice, 'rerank', rerankSystemPrompt(), rerankUserPrompt(query, candidates), 768, 'deep', undefined, signal, rerankResponseSchema,
						{ afterWait: async () => { ensureAllowed(); }, beforeSend: beforeDispatch },
					);
					ensureAllowed();
					return parseRerankContent(content, candidates.length);
				},
			};
		}

		async search(options: KnowledgeSearchOptions): Promise<KnowledgeSearchResult> {
			const startedAt = this.now();
			const mode: KnowledgeSearchMode = options.mode === 'deep' ? 'deep' : 'fast';
			const generation = this.generation;
			const authToken = this.authorizationToken();
			const indexing = { pending: this.pending.size + this.timers.size, building: this.active > 0 };
			const notReady = (code: KnowledgeDiagnostic['code'], message: string): KnowledgeSearchResult => ({
				status: 'not-ready', mode, hits: [], receipt: null,
				durationMs: Math.max(0, this.now() - startedAt), stages: [], degraded: [], generation, indexing,
				diagnostic: { code, message },
			});
			if (this.closed) {
				return {
					status: 'failed', mode, hits: [], receipt: null, durationMs: Math.max(0, this.now() - startedAt),
					stages: [], degraded: [], generation, indexing,
					diagnostic: { code: 'database-unavailable', message: '知识库服务已关闭。' },
				};
			}
			if (!this.config.enabled) return notReady('not-ready', '知识库尚未启用。');
			const bindings = this.currentBindings();
			if (!isAuthorized(this.config, bindings.digest, this.deviceId)) return notReady('authorization-required', '知识库尚未授权或授权已失效。');
			if (!this.ready) return notReady('not-ready', '知识库索引尚未完成首次核对。');
			const foregroundSignal = this.foregroundAbort.signal;
			const signal = options.signal ? AbortSignal.any([options.signal, foregroundSignal]) : foregroundSignal;
			const result = await runKnowledgeRetrieval({
				db: this.db,
				getConfig: () => this.config,
				getGeneration: () => this.generation,
				getVectorModel: () => {
					const binding = this.gateway.embeddingBinding(this.config.embeddingModel);
					return this.vectorModelFor(binding, this.config.embeddingModel);
				},
				getExtractorId: () => this.currentExtractorId(),
				isPathAllowed: (path) => this.isPathAllowed(path),
				isDocumentFresh: (doc) => this.sourceState(doc) === 'ok',
				isAuthorized: () => this.isAuthorizedNow(),
				getAuthorizationToken: () => this.authorizationToken(),
				hooks: this.retrievalHooks(mode, options.canContinue),
				getPendingCount: () => this.pending.size + this.timers.size,
				getBuilding: () => this.active > 0,
				now: this.now,
			}, { ...options, mode, signal });
			if (this.closed) {
				return {
					status: 'failed', mode, hits: [], receipt: null, durationMs: Math.max(0, this.now() - startedAt),
					stages: result.stages, degraded: result.degraded, generation, indexing,
					diagnostic: { code: 'database-unavailable', message: '知识库服务已关闭。' },
				};
			}
			if (!this.isAuthorizedNow() || this.authorizationToken() !== authToken) {
				return notReady('authorization-required', '知识库授权已失效或接收方已变化，已放弃结果。');
			}
			if (result.hits.length) {
				result.hits = result.hits.filter((hit) => {
					if (!this.isPathAllowed(hit.documentPath)) return false;
					const doc = this.db.getDocument(hit.documentPath);
					return Boolean(doc && doc.status !== 'failed' && doc.versionFingerprint === hit.documentVersion
						&& this.sourceState(doc) === 'ok');
				});
				if (!result.hits.length && result.status === 'ok') result.status = 'no-hit';
			}
			if (result.status === 'ok' || result.status === 'no-hit') {
				result.receipt = createSearchReceipt({ query: options.query.trim(), mode, generation: result.generation, hits: result.hits, at: this.now() });
			}
			return result;
		}

	readReceipt(receipt: unknown, options: { access?: KnowledgeRetrievalAccess } = {}): KnowledgeReceiptReadResult {
		const startedAt = this.now();
		const parsed = typeof receipt === 'string' ? (() => { try { return JSON.parse(receipt) as unknown; } catch { return null; } })() : receipt;
		const normalized = parseSearchReceipt(parsed);
		if (!normalized) {
			return { status: 'failed', items: [], durationMs: Math.max(0, this.now() - startedAt), diagnostic: { code: 'invalid-argument', message: '检索回执格式无效。' } };
		}
		if (this.closed) {
			return { status: 'failed', items: [], durationMs: Math.max(0, this.now() - startedAt), diagnostic: { code: 'database-unavailable', message: '知识库服务已关闭。' } };
		}
		const unauthorizedItems = (): KnowledgeReceiptReadResult['items'] => normalized.items.map((item) => ({
			documentPath: item.documentPath,
			chunkIndex: item.chunkIndex,
			contentHash: item.contentHash,
			documentVersion: item.documentVersion,
			state: 'unauthorized' as const,
		}));
		if (!this.config.enabled) {
			return { status: 'not-ready', items: unauthorizedItems(), durationMs: Math.max(0, this.now() - startedAt), diagnostic: { code: 'not-ready', message: '知识库尚未启用。' } };
		}
		const bindings = this.currentBindings();
		if (!isAuthorized(this.config, bindings.digest, this.deviceId)) {
			return { status: 'not-ready', items: unauthorizedItems(), durationMs: Math.max(0, this.now() - startedAt), diagnostic: { code: 'authorization-required', message: '知识库尚未授权或授权已失效。' } };
		}
		if (!this.ready) {
			return { status: 'not-ready', items: unauthorizedItems(), durationMs: Math.max(0, this.now() - startedAt), diagnostic: { code: 'not-ready', message: '知识库索引尚未完成首次核对。' } };
		}
		return verifySearchReceipt(normalized, {
			db: this.db,
			getExtractorId: () => this.currentExtractorId(),
			isPathAllowed: (path) => this.isPathAllowed(path),
			now: this.now,
			sourceState: (doc) => this.sourceState(doc),
		}, options.access);
	}

	// ── 预扫描与管理接口 ─────────────────────────────────────────

	async prescan(overrides: Partial<Pick<KnowledgeConfig, 'scope' | 'excludeDirectories' | 'excludeFiles' | 'categories' | 'extractionModel' | 'embeddingModel'>> = {}): Promise<KnowledgePreScanResult> {
		this.assertOpen();
		const candidate = validateKnowledgeConfig({ ...this.config, ...overrides, version: 1, authorization: this.config.authorization });
		return preScanKnowledge({
			vaultRoot: this.root,
			config: candidate,
			gateway: this.gateway,
			loadPdfJs: this.loadPdfJs ?? null,
			configDir: this.configDir,
			pluginDataDir: this.pluginDataDir,
			memoryRoots: this.scopeExtra().memoryRoots,
			parseLimits: this.parseLimits,
		});
	}

	getStatus(): KnowledgeServiceStatus {
		const bindings = this.currentBindings();
		this.refreshMonth();
		const blocked = this.currentBlockReason();
		const stats = this.closed ? { documents: 0, chunks: 0, knowledgePoints: 0, entities: 0, relations: 0, vectors: 0, searchMode: 'terms' as const, schemaVersion: 0 } : this.db.getStats();
		const pending = this.pending.size + this.timers.size;
		const lastBuild = this.closed ? undefined : this.db.listBuilds(1)[0];
		return {
			ready: this.ready,
			enabled: this.config.enabled,
			paused: this.config.paused,
			issue: blocked,
			authorization: authorizationState(this.config, bindings.digest, this.deviceId),
			models: {
				extraction: this.config.extractionModel,
				deep: bindings.deepChoice,
				embedding: this.config.embeddingModel,
				extractionAvailable: Boolean(bindings.extractionBinding),
				deepAvailable: Boolean(bindings.deepBinding),
				embeddingAvailable: Boolean(bindings.embeddingBinding),
				vectorModel: this.vectorModelFor(bindings.embeddingBinding, this.config.embeddingModel),
			},
			scope: scopeSnapshot(this.config),
			limits: { ...this.config.limits },
			pending,
			active: this.active,
			progress: {
				processed: this.jobStats.processed,
				skipped: this.jobStats.skipped,
				failed: this.jobStats.failed,
				active: this.active,
				pending,
				total: this.jobStats.processed + this.jobStats.skipped + this.jobStats.failed + this.active + pending,
			},
			stats,
			usage: this.getUsageSummary(),
			...(lastBuild ? { lastBuild } : {}),
			generation: this.generation,
		};
	}

	getUsageSummary(): KnowledgeUsageSummary {
		this.refreshMonth();
		const month = buildUsageBlock(this.usageRows(this.meter.start));
		const allRows = this.usageRows();
		return {
			monthStart: this.meter.start,
			monthLimit: this.config.limits.monthlyTokens,
			monthUsed: month.total.inputTokens + month.total.outputTokens,
			monthReserved: this.meter.reserved,
			month,
			allTime: buildUsageBlock(allRows),
		};
	}

	getBuilds(limit = 20): BuildJobRecord[] {
		if (this.closed) return [];
		return this.db.listBuilds(limit);
	}

	getFailures(filter: { jobId?: string; path?: string; limit?: number } = {}): FailureRecord[] {
		if (this.closed) return [];
		return this.db.listFailures(filter);
	}

	listFiles(filter: KnowledgeFileFilter = {}): KnowledgeFileSummary[] {
		this.assertOpen();
		const summaries = this.db.listDocumentSummaries({
			...(filter.kind ? { kind: filter.kind } : {}),
			...(filter.prefix ? { prefix: filter.prefix } : {}),
			...(filter.status ? { status: filter.status } : {}),
		});
		const failureCounts = new Map<string, number>();
		for (const failure of this.db.listFailures({ limit: 1000 })) {
			if (!failure.path) continue;
			failureCounts.set(failure.path, (failureCounts.get(failure.path) ?? 0) + 1);
		}
		const query = filter.query?.trim().toLowerCase();
		const vectorModel = this.currentVectorModel();
		let list: KnowledgeFileSummary[] = summaries.map((doc) => ({
			...doc,
			missingVectors: vectorModel ? this.missingVectorOwners(doc.path, vectorModel).length : 0,
			failedAttempts: failureCounts.get(doc.path) ?? 0,
		}));
		if (query) list = list.filter((doc) => doc.path.toLowerCase().includes(query) || doc.title.toLowerCase().includes(query));
		if (filter.missingVectors) list = list.filter((doc) => doc.missingVectors > 0);
		return filter.limit !== undefined ? list.slice(0, Math.max(0, filter.limit)) : list;
	}

	getFileDetail(path: string): KnowledgeFileDetail {
		this.assertOpen();
		const id = normalizeVaultRelativePath(path);
		if (id === undefined) throw knowledgeError('invalid-argument', '无效的文档路径：' + String(path));
		const document = this.db.getDocument(id);
		if (!document) throw knowledgeError('invalid-argument', '文档不存在：' + id);
		const graph = this.db.getKnowledgeGraph(id);
		const vectorModel = this.currentVectorModel();
		const present = vectorModel
			? new Set(this.db.getVectors(id, { model: vectorModel }).map((vector) => vector.kind + '\0' + vector.ownerKey))
			: new Set<string>();
		const expected = this.collectExpectedVectorOwners(id);
		const vectorStatus: KnowledgeVectorStatus[] = VECTOR_KIND_ORDER.map((kind) => {
			const owners = expected.filter((owner) => owner.kind === kind);
			const missing = owners.filter((owner) => !present.has(owner.kind + '\0' + owner.ownerKey)).map((owner) => owner.ownerKey);
			return { kind, expected: owners.length, present: owners.length - missing.length, missing, model: vectorModel };
		});
		return {
			document,
			chunks: this.db.getChunks(id),
			knowledgePoints: graph.knowledgePoints,
			entities: graph.entities,
			relations: graph.relations,
			metadata: this.db.getObsidianMetadata(id),
			vectorStatus,
			failures: this.db.listFailures({ path: id }),
		};
	}

	async retryDocument(path: string): Promise<{ queued: boolean; path: string }> {
		this.assertOpen();
		const id = normalizeVaultRelativePath(path);
		if (id === undefined) throw knowledgeError('invalid-argument', '无效的文档路径：' + String(path));
		if (!this.isPathAllowed(id)) throw knowledgeError('scope-protected', '该路径不在当前知识库范围内：' + id, { path: id });
		this.cancelTimer(id);
		this.pending.delete(id);
		this.enqueue(id, this.phaseFor());
		this.pump();
		return { queued: true, path: id };
	}

	async rebuild(): Promise<KnowledgeReconcileSummary & { cleared: number }> {
		this.assertOpen();
		this.bumpGeneration();
		this.abortWork(true);
		this.cancelJob('cancelled');
		await this.settleActiveTasks();
		const config = this.config;
		const generation = this.generation;
		const stale = () => this.closed || this.generation !== generation;
		// 先确认范围可扫描；整体失败时不清空旧索引，避免把失败当成空库。
		const scan = await scanKnowledgeScope(this.root, config.scope, scopeOptionsFrom(config, this.scopeExtra()));
		if (stale()) return { scanned: 0, removed: 0, queued: 0, diagnostics: [], cleared: 0 };
		if (!scan.ok) {
			this.recordScopeFailure(scan.diagnostics);
			this.ready = true;
			this.notify();
			return { scanned: 0, removed: 0, queued: 0, diagnostics: scan.diagnostics, cleared: 0 };
		}
		this.sourceIdentities.clear();
		this.contentHashes.clear();
		const uncertain = unconfirmedInScan(scan);
		const cleared = uncertain
			? this.db.removeDocuments(this.db.listDocuments().map(doc => doc.path).filter(path => !uncertain(path) || !this.isPathAllowed(path)))
			: this.db.clear();
		try { this.db.clearFailures(); } catch { /* 忽略 */ }
		this.jobStats = { processed: 0, skipped: 0, failed: 0 };
		this.initialPhase = true;
		this.ready = false;
		const summary = await this.applyScan(scan, stale);
		return { ...summary, cleared };
	}

	async clear(options: { includeHistory?: boolean } = {}): Promise<number> {
		this.assertOpen();
		this.bumpGeneration();
		this.abortWork(true);
		this.cancelJob('cancelled');
		await this.settleActiveTasks();
		const removed = this.db.clear({ includeHistory: options.includeHistory === true });
		if (options.includeHistory) { this.meter.used = 0; this.meter.buildBlocked = false; }
		this.sourceIdentities.clear();
		this.contentHashes.clear();
		this.jobStats = { processed: 0, skipped: 0, failed: 0 };
		this.initialPhase = true;
		if (this.ready || this.config.enabled) this.ready = true;
		this.notify();
		return removed;
	}
}

export async function openKnowledgeService(options: KnowledgeServiceOptions): Promise<KnowledgeServiceOpenResult> {
	const opened = await openKnowledgeDatabase({
		vaultRoot: options.vaultRoot,
		...(options.openSqlite ? { loadSqlite: options.openSqlite } : {}),
		...(options.disableFts5 ? { disableFts5: true } : {}),
	});
	if (opened.status !== 'ready') return { status: 'unavailable', diagnostic: opened.diagnostic };
	const db = opened.database;
	const { config, existed } = await loadKnowledgeConfig(db.vaultRoot, options.legacyPreferences);
	if (!existed) await saveKnowledgeConfig(db.vaultRoot, config);
	return { status: 'ready', service: new KnowledgeService(options, db, config) };
}

export type {
	KnowledgeHitScores,
	KnowledgeReceiptReadResult,
	KnowledgeRetrievalAccess,
	KnowledgeSearchHit,
	KnowledgeSearchOptions,
	KnowledgeSearchReceipt,
	KnowledgeSearchResult,
	KnowledgeSearchStage,
	KnowledgeSearchStatus,
};
