import { randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelService, ScribeSettings } from '../types';
import { publicServiceAddress } from '../communication/serviceAddress';
import type { EmbeddingService, EmbeddingRef } from './semantic/backend';
import { SCRIBE_DATA_DIRECTORY } from './storage/paths';
import {
	KnowledgeError,
	KnowledgeTranscriptionService,
	createProductionKnowledgeGateway,
	knowledgeConfigFingerprint,
	isScopeCoveredBy,
	knowledgeError,
	normalizeDirectoryPath,
	normalizeVaultRelativePath,
	openKnowledgeService,
	scopeSnapshot,
	sha256Hex,
	validateKnowledgeConfig,
	type KnowledgeBuildLimits,
	type KnowledgeConfig,
	type KnowledgeConfigPatch,
	type KnowledgeDiagnostic,
	type KnowledgeFileDetail,
	type KnowledgeFileFilter,
	type KnowledgeFileSummary,
	type KnowledgeGateway,
	type KnowledgeModelChoice,
	type KnowledgePreScanResult,
	type KnowledgeReceiptReadResult,
	type KnowledgeRetrievalAccess,
	type KnowledgeSearchOptions,
	type KnowledgeSearchResult,
	type KnowledgeService,
	type KnowledgeServiceOptions,
	type KnowledgeServiceStatus,
	type KnowledgeVaultLike,
	type PdfJsLoader,
	type SqliteModuleLoader,
} from './knowledge';
import {
	normalizeKnowledgeRetrievalSettings,
	type KnowledgeRetrievalSettings,
} from './knowledgeSettings';
import { isModelAvailable } from './settings/modelAvailability';

export type KnowledgeHostAvailability = 'loading' | 'ready' | 'unavailable';

export interface KnowledgeHostSnapshot {
	availability: KnowledgeHostAvailability;
	diagnostic?: KnowledgeDiagnostic;
	status?: KnowledgeServiceStatus;
}

export interface KnowledgeHostOptions {
	vaultRoot: string;
	/** Obsidian Vault；测试可传入兼容的假实现，用来验证文件事件挂接与卸载。 */
	vault?: KnowledgeVaultLike;
	settings: ScribeSettings;
	models: ModelService;
	embeddings: EmbeddingService;
	configDir: string;
	/** 本机设备标识；授权绑定该值，默认注入 localState.memoryScope。 */
	deviceId: string;
	pluginDataDir?: string;
	/** 当前与历史记忆根目录；记忆根目录变化后重新核对可清除旧索引副本。 */
	memoryRoots?: () => readonly string[];
	legacyPreferences?: unknown;
	readLegacyPreferences?: () => unknown;
	loadPdfJs?: PdfJsLoader | null;
	gateway?: KnowledgeGateway;
	openService?: typeof openKnowledgeService;
	openSqlite?: SqliteModuleLoader;
	debounceMs?: number;
	now?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	maxAttempts?: number;
}

export interface KnowledgeCompletionChoice {
	choice: KnowledgeModelChoice;
	label: string;
}

export interface KnowledgeReceiverDescriptor {
	role: 'extraction' | 'deep' | 'embedding';
	providerId: string;
	model: string;
	available: boolean;
	address: string;
	local: boolean;
	restricted: boolean;
	endpoint?: string;
}

/** 一次预扫描结果：确认前不会应用配置，也不会发起任何模型调用或后台任务。 */
export interface KnowledgeChangeReview {
	token: string;
	patch: KnowledgeConfigPatch;
	enable: boolean;
	candidate: KnowledgeConfig;
	prescan: KnowledgePreScanResult;
	receivers: KnowledgeReceiverDescriptor[];
	limits: KnowledgeBuildLimits;
	fingerprint: string;
	/** 预扫描开始前的原始配置摘要；确认前任何配置改动都会使本次确认失效。 */
	baseFingerprint: string;
	/** 预览时展示的接收方绑定摘要；写盘与授权都必须与它一致。 */
	bindingDigest: string | null;
	createdAt: number;
}

function cleanKnowledgePatch(patch: KnowledgeConfigPatch): KnowledgeConfigPatch {
	return {
		...(patch.scope !== undefined ? { scope: patch.scope } : {}),
		...(patch.excludeDirectories !== undefined ? { excludeDirectories: patch.excludeDirectories } : {}),
		...(patch.excludeFiles !== undefined ? { excludeFiles: patch.excludeFiles } : {}),
		...(patch.categories !== undefined ? { categories: patch.categories } : {}),
		...(patch.extractionModel !== undefined ? { extractionModel: patch.extractionModel } : {}),
		...(patch.deepModel !== undefined ? { deepModel: patch.deepModel } : {}),
		...(patch.embeddingModel !== undefined ? { embeddingModel: patch.embeddingModel } : {}),
		...(patch.limits !== undefined ? { limits: patch.limits } : {}),
		...(patch.extractionBatching !== undefined ? { extractionBatching: patch.extractionBatching } : {}),
		...(patch.paused !== undefined ? { paused: patch.paused } : {}),
	};
}

function sameModelChoice(a: KnowledgeModelChoice | null, b: KnowledgeModelChoice | null): boolean {
	return a?.providerId === b?.providerId && a?.model === b?.model;
}

function sameEmbeddingRef(a: EmbeddingRef, b: EmbeddingRef): boolean {
	return a.providerId === b.providerId && a.model === b.model;
}

/** 预览与界面只展示脱敏地址；本机占位值原样保留，无法解析的地址直接省略。 */
function displayAddress(value: string): string {
	if (!value || value === 'local') return value;
	return publicServiceAddress(value) ?? '';
}

/** 授权指纹只包含会改变接收方或数据范围、以及预扫描中展示的限额；用于阻止预扫后配置变化被误授权。 */
export function knowledgeAuthorizationFingerprint(
	config: Pick<KnowledgeConfig, 'scope' | 'excludeDirectories' | 'excludeFiles' | 'categories' | 'extractionModel' | 'deepModel' | 'embeddingModel' | 'limits'>,
): string {
	const snapshot = scopeSnapshot(config);
	return sha256Hex(JSON.stringify({
		scope: snapshot.scope,
		excludeDirectories: snapshot.excludeDirectories,
		excludeFiles: snapshot.excludeFiles,
		categories: snapshot.categories,
		extractionModel: config.extractionModel,
		deepModel: config.deepModel,
		embeddingModel: config.embeddingModel,
		limits: { ...config.limits },
	}));
}

/**
 * 判断一项修改是否必须走预扫描确认：
 * - 启用、更换任一模型接收方时；
 * - 启用状态下扩大范围（范围、排除项或类别变宽）；
 * - 缩小范围不需要确认，可直接即时生效。
 */
export function knowledgeChangeRequiresReview(
	current: KnowledgeConfig,
	patch: KnowledgeConfigPatch,
	options: { enable?: boolean } = {},
): boolean {
	if (patch.enabled === false && !options.enable) return false;
	if (options.enable === true || patch.enabled === true) return true;
	const changes = cleanKnowledgePatch(patch);
	const candidate = validateKnowledgeConfig({ ...current, ...changes, version: 1, authorization: current.authorization });
	const modelChanged = !sameModelChoice(current.extractionModel, candidate.extractionModel)
		|| !sameModelChoice(current.deepModel, candidate.deepModel)
		|| !sameEmbeddingRef(current.embeddingModel, candidate.embeddingModel);
	if (modelChanged && (current.enabled || current.authorization !== null)) return true;
	const currentScope = JSON.stringify(scopeSnapshot(current));
	const nextSnapshot = scopeSnapshot(candidate);
	if (currentScope === JSON.stringify(nextSnapshot)) return false;
	if (!current.enabled) return false;
	const granted = current.authorization?.scope;
	if (granted && isScopeCoveredBy(nextSnapshot, granted)) return false;
	// 未授权时也没有可扩大的已授权范围；相对当前配置的收缩直接生效。
	if (isScopeCoveredBy(nextSnapshot, scopeSnapshot(current))) return false;
	return true;
}

export function restoreExclusionPatch(
	config: Pick<KnowledgeConfig, 'excludeFiles' | 'excludeDirectories'>,
	target: { file?: string; directory?: string },
): KnowledgeConfigPatch {
	const patch: KnowledgeConfigPatch = {};
	if (target.file !== undefined) {
		const file = normalizeVaultRelativePath(target.file);
		if (file === undefined) throw knowledgeError('scope-invalid', '排除文件必须是库内相对路径。');
		patch.excludeFiles = config.excludeFiles.filter((item) => item !== file);
	}
	if (target.directory !== undefined) {
		const directory = normalizeDirectoryPath(target.directory);
		if (directory === undefined) throw knowledgeError('scope-invalid', '排除目录必须是库内相对路径。');
		patch.excludeDirectories = config.excludeDirectories.filter((item) => item !== directory);
	}
	return patch;
}

/** 知识库服务宿主：异步打开数据库、挂接文件事件、隔离不可用环境，并在其上提供经确认的配置入口。 */
export class KnowledgeHost {
	private readonly gateway: KnowledgeGateway;
	private serviceInstance?: KnowledgeService;
	private availability: KnowledgeHostAvailability = 'loading';
	private diagnostic?: KnowledgeDiagnostic;
	private detachVault?: () => void;
	private unsubscribeService?: () => void;
	private readonly listeners = new Set<() => void>();
	private readonly reviews = new Map<string, KnowledgeChangeReview>();
	/** 配置变更会递增该序号，用来让正在写盘的确认立即作废。 */
	private reviewEpoch = 0;
	private opening?: Promise<void>;
	private disposed = false;

	constructor(private readonly options: KnowledgeHostOptions) {
		this.gateway = options.gateway ?? createProductionKnowledgeGateway({
			settings: options.settings,
			models: options.models,
			embeddings: options.embeddings,
		});
	}

	get vaultRoot(): string { return this.options.vaultRoot; }
	get deviceId(): string { return this.options.deviceId; }

	private transcriptionService?: KnowledgeTranscriptionService;

	/** 扫描件转写服务；宿主 PDF 解析器不可用时返回 null。与知识库授权和可用性相互独立。 */
	transcription(): KnowledgeTranscriptionService | null {
		if (!this.options.loadPdfJs) return null;
		this.transcriptionService ??= new KnowledgeTranscriptionService({
			vaultRoot: this.options.vaultRoot,
			settings: () => this.options.settings,
			models: this.options.models,
			loadPdfJs: this.options.loadPdfJs,
		});
		return this.transcriptionService;
	}

	memoryRoots(): readonly string[] {
		try { return this.options.memoryRoots?.() ?? []; } catch { return []; }
	}

	start(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		if (!this.opening) {
			this.opening = this.open().catch((error: unknown) => {
				if (this.disposed) return;
				this.availability = 'unavailable';
				this.diagnostic = this.diagnosticFrom(error);
				this.notify();
			});
		}
		return this.opening;
	}

	private diagnosticFrom(error: unknown): KnowledgeDiagnostic {
		if (error instanceof KnowledgeError) return error.diagnostic;
		return {
			code: 'database-unavailable',
			message: '本地知识库服务不可用：' + (error instanceof Error ? error.message : String(error)),
		};
	}

	/** 预扫后如果实际模型地址、凭据或接收方身份变化，也不能沿用旧确认。 */
	private reviewFingerprint(config: KnowledgeConfig): string {
		const extraction = config.extractionModel ? this.gateway.completionBinding(config.extractionModel) : undefined;
		const deepChoice = config.deepModel ?? config.extractionModel;
		const deep = deepChoice ? this.gateway.completionBinding(deepChoice) : undefined;
		const embedding = this.gateway.embeddingBinding(config.embeddingModel);
		return sha256Hex(JSON.stringify([
			knowledgeAuthorizationFingerprint(config),
			extraction?.identity ?? null,
			deep?.identity ?? null,
			embedding ? [embedding.identity, embedding.space, embedding.endpoint] : null,
		]));
	}

	private readLegacy(): unknown {
		try {
			return this.options.readLegacyPreferences ? this.options.readLegacyPreferences() : this.options.legacyPreferences;
		} catch {
			return undefined;
		}
	}

	private async open(): Promise<void> {
		const legacy = this.readLegacy();
		const serviceOptions: KnowledgeServiceOptions = {
			vaultRoot: this.options.vaultRoot,
			gateway: this.gateway,
			configDir: this.options.configDir,
			deviceId: this.options.deviceId,
			...(legacy !== undefined ? { legacyPreferences: legacy } : {}),
			...(this.options.pluginDataDir ? { pluginDataDir: this.options.pluginDataDir } : {}),
			...(this.options.memoryRoots ? { memoryRoots: this.options.memoryRoots } : {}),
			...(this.options.loadPdfJs !== undefined ? { loadPdfJs: this.options.loadPdfJs } : {}),
			...(this.options.openSqlite ? { openSqlite: this.options.openSqlite } : {}),
			...(this.options.debounceMs !== undefined ? { debounceMs: this.options.debounceMs } : {}),
			...(this.options.now ? { now: this.options.now } : {}),
			...(this.options.sleep ? { sleep: this.options.sleep } : {}),
			...(this.options.maxAttempts !== undefined ? { maxAttempts: this.options.maxAttempts } : {}),
		};
		const result = await (this.options.openService ?? openKnowledgeService)(serviceOptions);
		if (this.disposed) {
			if (result.status === 'ready') result.service.dispose();
			return;
		}
		if (result.status === 'unavailable') {
			this.availability = 'unavailable';
			this.diagnostic = result.diagnostic;
			this.notify();
			return;
		}
		const service = result.service;
		this.serviceInstance = service;
		this.availability = 'ready';
		this.diagnostic = undefined;
		this.unsubscribeService = service.subscribe(() => { this.notify(); });
		try {
			if (this.options.vault) this.detachVault = service.attach(this.options.vault);
		} catch {
			// 宿主事件挂接失败时仍保留手动与查询能力。
		}
		this.notify();
		try {
			await service.start();
		} catch {
			// 首次核对失败时保持服务对象可用；范围扫描的结果已由服务自身记录。
			this.notify();
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		try { this.detachVault?.(); } catch { /* 忽略宿主卸载失败 */ }
		this.detachVault = undefined;
		try { this.unsubscribeService?.(); } catch { /* 忽略 */ }
		this.unsubscribeService = undefined;
		this.reviews.clear();
		const service = this.serviceInstance;
		this.serviceInstance = undefined;
		try { service?.dispose(); } catch { /* 忽略关闭失败 */ }
		this.listeners.clear();
	}

	subscribe(listener: () => void): () => void {
		if (this.disposed) return () => {};
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	notify(): void {
		for (const listener of [...this.listeners]) {
			try { listener(); } catch { /* 订阅者异常不影响知识库 */ }
		}
	}

	modelsChanged(): void {
		this.notify();
	}

	service(): KnowledgeService | undefined {
		return this.serviceInstance;
	}

	requireService(): KnowledgeService {
		if (this.serviceInstance) return this.serviceInstance;
		if (this.availability === 'unavailable') {
			throw new KnowledgeError(this.diagnostic ?? {
				code: 'database-unavailable',
				message: '本地知识库服务不可用；其他功能不受影响。',
			});
		}
		throw knowledgeError('not-ready', '本地知识库服务尚未就绪。');
	}

	snapshot(): KnowledgeHostSnapshot {
		if (this.availability === 'ready' && this.serviceInstance) {
			return { availability: 'ready', status: this.serviceInstance.getStatus(), ...(this.diagnostic ? { diagnostic: this.diagnostic } : {}) };
		}
		if (this.availability === 'unavailable') {
			return { availability: 'unavailable', ...(this.diagnostic ? { diagnostic: this.diagnostic } : {}) };
		}
		return { availability: 'loading' };
	}

	config(): KnowledgeConfig | undefined {
		return this.serviceInstance?.getConfig();
	}

	getStatus(): KnowledgeServiceStatus | undefined {
		return this.serviceInstance?.getStatus();
	}

	getRetrievalSettings(): KnowledgeRetrievalSettings {
		return normalizeKnowledgeRetrievalSettings(this.options.settings.knowledge);
	}

	completionChoices(): KnowledgeCompletionChoice[] {
		const { settings, models } = this.options;
		const providerLabels = new Map(models.providers().map((provider) => [provider.id, provider.label]));
		const result: KnowledgeCompletionChoice[] = [];
		for (const [providerId, ids] of Object.entries(settings.providerModels)) {
			const provider = settings.communication.providerNames?.[providerId]
				?? providerLabels.get(providerId)
				?? settings.customProviders?.[providerId]?.label
				?? providerId;
			for (const model of ids) {
				const choice = { providerId, model };
				if (!this.completionModelAllowed(choice)) continue;
				result.push({ choice, label: provider + ' / ' + model });
			}
		}
		return result;
	}

	/** 知识库只列可用的真实文本模型：排除图像等非文本类型，以及官方确认必须保持推理的模型。 */
	private completionModelAllowed(choice: KnowledgeModelChoice): boolean {
		const { settings, models } = this.options;
		if (!isModelAvailable(settings, choice, models.modelType)) return false;
		const offSupport = models.thinkingOffSupport?.(choice.providerId, choice.model);
		if (offSupport === false) return false;
		// 没有官方关闭推理结论的服务（测试替身）按能力接口判断是否仅能推理。
		if (models.thinkingOffSupport === undefined && models.canRunWithoutReasoning?.(choice.providerId, choice.model) === false) return false;
		return Boolean(this.gateway.completionBinding(choice));
	}

	isCompletionAvailable(choice: KnowledgeModelChoice): boolean {
		return this.completionModelAllowed(choice);
	}

	private completionDescriptor(
		role: 'extraction' | 'deep',
		choice: KnowledgeModelChoice | null,
		binding: ReturnType<KnowledgeGateway['completionBinding']>,
	): KnowledgeReceiverDescriptor {
		return {
			role,
			providerId: choice?.providerId ?? '',
			model: choice?.model ?? '',
			available: Boolean(binding),
			address: displayAddress(binding?.address ?? ''),
			local: binding?.local === true,
			restricted: binding?.restricted === true,
		};
	}

	describeReceivers(config: KnowledgeConfig | undefined = this.config()): KnowledgeReceiverDescriptor[] {
		if (!config) return [];
		const extraction = config.extractionModel;
		const extractionBinding = extraction ? this.gateway.completionBinding(extraction) : undefined;
		const deep = config.deepModel ?? extraction;
		const deepBinding = deep ? this.gateway.completionBinding(deep) : undefined;
		const embedding = config.embeddingModel;
		const embeddingBinding = this.gateway.embeddingBinding(embedding);
		const embeddingEndpoint = displayAddress(embeddingBinding?.endpoint ?? '');
		const embeddingAddress = embeddingEndpoint || displayAddress(embeddingBinding?.address ?? '');
		return [
			this.completionDescriptor('extraction', extraction, extractionBinding),
			this.completionDescriptor('deep', deep, deepBinding),
			{
				role: 'embedding',
				providerId: embedding.providerId,
				model: embedding.model,
				available: Boolean(embeddingBinding) && embeddingBinding?.restricted !== true,
				address: embeddingAddress,
				local: embeddingBinding?.local === true,
				restricted: embeddingBinding?.restricted === true,
				...(embeddingEndpoint ? { endpoint: embeddingEndpoint } : {}),
			},
		];
	}

	/** 供小说工作台等只读调用方核对查询期间的范围、接收方与授权未变化。 */
	retrievalSignature(): string {
		const snapshot = this.snapshot();
		if (snapshot.availability !== 'ready' || !snapshot.status) return snapshot.availability;
		const config = this.config();
		const embedding = config ? this.gateway.embeddingBinding(config.embeddingModel) : undefined;
		return JSON.stringify({
			availability: snapshot.availability,
			enabled: snapshot.status.enabled,
			authorization: snapshot.status.authorization,
			scope: snapshot.status.scope,
			embedding: snapshot.status.models.embedding,
			embeddingIdentity: embedding?.identity ?? null,
			embeddingSpace: embedding?.space ?? null,
			embeddingLocal: embedding?.local ?? null,
			generation: snapshot.status.generation,
			configDir: this.options.configDir,
		});
	}

	private assertBindings(config: KnowledgeConfig): void {
		if (!config.extractionModel) throw knowledgeError('authorization-required', '请先选择提炼模型。');
		if (!this.gateway.completionBinding(config.extractionModel)) {
			throw knowledgeError('authorization-required', '所选提炼模型当前不可用。');
		}
		const deep = config.deepModel ?? config.extractionModel;
		if (!this.gateway.completionBinding(deep)) {
			throw knowledgeError('authorization-required', '所选深度模型当前不可用。');
		}
		const embedding = this.gateway.embeddingBinding(config.embeddingModel);
		if (!embedding) throw knowledgeError('authorization-required', '所选嵌入模型当前不可用。');
		if (embedding.restricted) throw knowledgeError('authorization-required', '所选嵌入模型不允许用于本地索引。');
		if (!this.options.deviceId) throw knowledgeError('authorization-required', '缺少本机设备标识，无法绑定授权。');
	}

	private invalidateReviews(): void {
		this.reviewEpoch++;
		this.reviews.clear();
	}

	/** 仅允许无需确认的更改：缩小范围、关闭状态下调整（尚未授权），或限额修改。 */
	async applyConfig(patch: KnowledgeConfigPatch): Promise<KnowledgeConfig> {
		const service = this.requireService();
		if (patch.enabled === true) {
			throw knowledgeError('authorization-required', '启用知识库前必须先预扫描并确认授权。');
		}
		this.invalidateReviews();
		const clean = cleanKnowledgePatch(patch);
		if (patch.enabled === false) return service.disable();
		const current = service.getConfig();
		if (knowledgeChangeRequiresReview(current, clean)) {
			throw knowledgeError('authorization-required', '此更改会更换接收方或扩大范围，请先预扫描并确认授权。');
		}
		return service.updateConfig(clean);
	}

	async prescan(overrides: Parameters<KnowledgeService['prescan']>[0] = {}): Promise<KnowledgePreScanResult> {
		const result = await this.requireService().prescan(overrides);
		// 整体扫描失败后，之前待定的预扫确认也必须失效，恢复后需重新预扫。
		if (result.scanFailed) this.invalidateReviews();
		return result;
	}

	async prepareReview(patch: KnowledgeConfigPatch = {}, options: { enable?: boolean } = {}): Promise<KnowledgeChangeReview> {
		const service = this.requireService();
		const current = service.getConfig();
		const baseFingerprint = knowledgeConfigFingerprint(current);
		const enable = options.enable === true || patch.enabled === true;
		const clean = cleanKnowledgePatch(patch);
		const candidate = validateKnowledgeConfig({ ...current, ...clean, version: 1, authorization: current.authorization });
		const prescan = await service.prescan({
			scope: candidate.scope,
			excludeDirectories: candidate.excludeDirectories,
			excludeFiles: candidate.excludeFiles,
			categories: candidate.categories,
			extractionModel: candidate.extractionModel,
			embeddingModel: candidate.embeddingModel,
		});
		if (prescan.scanFailed) {
			// 整个范围扫描失败时不签发可确认令牌，目录恢复后也必须重新预扫。
			this.invalidateReviews();
			throw new KnowledgeError(prescan.diagnostics[0] ?? {
				code: 'scope-invalid',
				message: '知识库范围扫描失败，请检查所选范围后重新预扫描。',
			});
		}
		if (knowledgeConfigFingerprint(service.getConfig()) !== baseFingerprint) {
			throw knowledgeError('authorization-required', '配置在预扫描期间已发生变化，请重新预扫描并确认授权。');
		}
		const review: KnowledgeChangeReview = {
			token: randomUUID(),
			patch: clean,
			enable,
			candidate,
			prescan,
			receivers: this.describeReceivers(candidate),
			limits: { ...candidate.limits },
			fingerprint: this.reviewFingerprint(candidate),
			baseFingerprint,
			bindingDigest: service.bindingDigestFor(candidate),
			createdAt: this.options.now?.() ?? Date.now(),
		};
		this.reviews.set(review.token, review);
		if (this.reviews.size > 8) {
			const oldest = this.reviews.keys().next().value;
			if (oldest !== undefined && oldest !== review.token) this.reviews.delete(oldest);
		}
		this.notify();
		return review;
	}

	discardReview(token: string): void {
		this.reviews.delete(token);
	}

	async confirmReview(token: string): Promise<KnowledgeConfig> {
		const service = this.requireService();
		const review = this.reviews.get(token);
		if (!review) throw knowledgeError('authorization-required', '预扫描结果已失效，请重新预扫描并确认。');
		// 一次性凭证，任何确认尝试后都必须重新预扫描。
		this.reviews.delete(token);
		const epoch = this.reviewEpoch;
		const assertCurrent = () => {
			if (this.reviewEpoch !== epoch) {
				throw knowledgeError('authorization-required', '配置在确认期间已发生变化，请重新预扫描并确认授权。');
			}
		};
		const current = service.getConfig();
		if (knowledgeConfigFingerprint(current) !== review.baseFingerprint) {
			throw knowledgeError('authorization-required', '配置在预扫描后已发生变化，请重新预扫描并确认授权。');
		}
		const candidate = validateKnowledgeConfig({ ...current, ...review.patch, version: 1, authorization: current.authorization });
		if (this.reviewFingerprint(candidate) !== review.fingerprint) {
			throw knowledgeError('authorization-required', '配置或模型接收方在预扫描后已发生变化，请重新预扫描并确认授权。');
		}
		const willEnable = review.enable || candidate.enabled;
		let digest: string | undefined;
		if (willEnable) {
			this.assertBindings(candidate);
			if (!review.bindingDigest) throw knowledgeError('authorization-required', '模型接收方信息不完整，无法授权。');
			digest = review.bindingDigest;
		}
		await service.updateConfig(review.patch, { baseFingerprint: review.baseFingerprint, expectedBindingDigest: review.bindingDigest });
		assertCurrent();
		if (willEnable) {
			await service.authorize(digest);
			assertCurrent();
			if (review.enable && !service.getConfig().enabled) await service.enable(digest);
			assertCurrent();
		}
		this.notify();
		return service.getConfig();
	}

	async pause(): Promise<KnowledgeConfig> {
		this.invalidateReviews();
		return this.requireService().pause();
	}

	async resume(): Promise<KnowledgeConfig> {
		this.invalidateReviews();
		return this.requireService().resume();
	}

	async disable(): Promise<KnowledgeConfig> {
		this.invalidateReviews();
		return this.requireService().disable();
	}

	async excludeFile(path: string): Promise<KnowledgeConfig> {
		this.invalidateReviews();
		return this.requireService().excludeFile(path);
	}

	async excludeDirectory(path: string): Promise<KnowledgeConfig> {
		this.invalidateReviews();
		return this.requireService().excludeDirectory(path);
	}

	async removeExclusion(target: { file?: string; directory?: string }): Promise<KnowledgeConfig> {
		this.invalidateReviews();
		const service = this.requireService();
		const patch = restoreExclusionPatch(service.getConfig(), target);
		return this.applyConfig(patch);
	}

	async retryFailed(): Promise<number> {
		const service = this.requireService();
		const paths = new Set<string>();
		for (const file of service.listFiles()) {
			if (file.status !== 'indexed' || file.missingVectors > 0) paths.add(file.path);
		}
		for (const failure of service.getFailures({ limit: 1000 })) {
			if (failure.path) paths.add(failure.path);
		}
		let queued = 0;
		for (const path of paths) {
			try {
				await service.retryDocument(path);
				queued++;
			} catch (error) {
				if (error instanceof KnowledgeError && error.diagnostic.code === 'scope-protected') continue;
				if (error instanceof KnowledgeError && error.diagnostic.code === 'invalid-argument') continue;
				throw error;
			}
		}
		return queued;
	}

	async rebuild(): Promise<Awaited<ReturnType<KnowledgeService['rebuild']>>> {
		return this.requireService().rebuild();
	}

	/** 重新核对当前范围；记忆根目录切换后用于清除已排除位置的索引副本。 */
	async reconcile(): Promise<Awaited<ReturnType<KnowledgeService['reconcile']>>> {
		return this.requireService().reconcile();
	}

	/** 清空索引前先无条件停用并撤销授权，同时使在途确认作废；原始笔记保持不变。 */
	async clear(): Promise<number> {
		const service = this.requireService();
		this.invalidateReviews();
		await service.disable();
		const removed = await service.clear();
		this.notify();
		return removed;
	}

	listFiles(filter: KnowledgeFileFilter = {}): KnowledgeFileSummary[] {
		return this.requireService().listFiles(filter);
	}

	getFileDetail(path: string): KnowledgeFileDetail {
		return this.requireService().getFileDetail(path);
	}

	async retryDocument(path: string): Promise<{ queued: boolean; path: string }> {
		return this.requireService().retryDocument(path);
	}

	search(options: KnowledgeSearchOptions): Promise<KnowledgeSearchResult> {
		return this.requireService().search(options);
	}

	readReceipt(receipt: unknown, options: { access?: KnowledgeRetrievalAccess } = {}): KnowledgeReceiptReadResult {
		return this.requireService().readReceipt(receipt, options);
	}

	async indexBytes(): Promise<number> {
		const directory = join(this.options.vaultRoot, this.options.pluginDataDir ?? SCRIBE_DATA_DIRECTORY, 'knowledge');
		let total = 0;
		try {
			for (const entry of await readdir(directory, { withFileTypes: true })) {
				if (!entry.isFile()) continue;
				try { total += (await stat(join(directory, entry.name))).size; } catch { /* 并发清理时忽略 */ }
			}
		} catch {
			// 尚未创建或已清理时按 0 处理。
		}
		return total;
	}
}

export function createKnowledgeHost(options: KnowledgeHostOptions): KnowledgeHost {
	return new KnowledgeHost(options);
}

export type { KnowledgeRetrievalSettings };