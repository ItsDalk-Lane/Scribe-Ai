import type { MemoryV2Context, MemoryV2EffectiveSettings, MemoryV2EntryKind, MemoryV2RecipientBinding, MemoryV2RecipientInput, MemoryV2ScopeType, MemoryV2TaskGrant } from './types';
import type { MemoryV2BudgetOverflow } from './types';

export interface MemoryV2QuickCard {
	id: string;
	version: number;
	scope: MemoryV2ScopeType;
	text: string;
	when: string;
	at: string | null;
	refs: string[];
	title: string;
	pinnedGroup?: 'manual' | 'confirmed' | 'topic' | null;
	rank?: number;
	/** 宿主内部字段：真实条目编号，不进入模型可见卡片。 */
	recordId: string;
	order: number;
	sourceFingerprints: string[];
}

export interface MemoryV2QuickBinding {
	ownerContext: string;
	libraryId: string;
	workspaceKey: string | null;
	workspaceKind?: 'vault-root' | 'directory';
	conversationId: string;
	entry: MemoryV2EntryKind;
	taskId: string;
	targetVersion: string;
	recipient?: MemoryV2RecipientBinding;
	grantId?: string;
}

export interface MemoryV2SelectionItem {
	recordId: string;
	alias: string;
	version: number;
	scope: MemoryV2ScopeType;
	sourceFingerprints: string[];
	order: number;
}

export interface MemoryV2BlockRecord {
	enabled: boolean;
	budgetTokens: number;
	tokens: number;
	items: MemoryV2SelectionItem[];
	overflow: MemoryV2BudgetOverflow[];
}

export interface MemoryV2QuickSelection {
	format: 1;
	templateVersion: string;
	budgetVersion: string;
	queryHash: string;
	binding: MemoryV2QuickBinding;
	configVersion: number;
	pinConfigVersion: number;
	residentLimit?: number;
	recallLimit: number;
	resident: MemoryV2BlockRecord;
	recall: MemoryV2BlockRecord;
	/** 分段交付校验所需的条目数（与 resident/recall items 长度一致）。 */
	residentCount: number;
	recallCount: number;
}

export interface MemoryV2QuickCache {
	queryVector?: Float32Array;
	queryVectorAttempted?: boolean;
	queryVectorSpace?: string;
	/** 查询向量对应的有效目标签名：目标替换后立即失效，不得沿用旧目标查询向量。 */
	queryVectorTargetKey?: string;
}

export interface MemoryV2QuickPrepareInput {
	readAvailable?: boolean;
	queryAvailable?: boolean;
	instruction: string;
	steeringTexts?: string[];
	/** 最近已提交对话的非隐藏文本，仅用于活动对象、状态与关联判断，不落盘。 */
	recentTexts?: string[];
	/** 当前活动对象（例如打开笔记标题），仅作为相关性信号。 */
	activeSubject?: string;
	/** 历史、摘要或工具回执中已经出现的等价文字（仅用于去重，不落盘）。 */
	presentTexts?: string[];
	grant?: MemoryV2TaskGrant | null;
	previous?: { selection: MemoryV2QuickSelection; deltaTexts?: string[]; targetChanged?: boolean } | null;
	cache?: MemoryV2QuickCache;
	signal?: AbortSignal;
}

export interface MemoryV2QuickRestoreInput {
	selection?: MemoryV2QuickSelection | null;
	instruction: string;
	steeringTexts?: string[];
	recentTexts?: string[];
	activeSubject?: string;
	presentTexts?: string[];
	grant?: MemoryV2TaskGrant | null;
}

export interface MemoryV2QuickValidateInput {
	selection: MemoryV2QuickSelection;
	instruction?: string;
	steeringTexts?: string[];
	grant?: MemoryV2TaskGrant | null;
}

export interface MemoryV2QuickValidateResult {
	valid: boolean;
	reason?: string;
	residentCards?: MemoryV2QuickCard[];
	recallCards?: MemoryV2QuickCard[];
}

export type MemoryV2QuickVectorStatus =
	| 'disabled' | 'no-store' | 'used' | 'skipped' | 'missing' | 'timeout' | 'error' | 'corrupt'
	| 'identity-mismatch' | 'dimension-mismatch';

export type MemoryV2QuickSelectionMode = 'fresh' | 'reuse' | 'refresh' | 'restore' | 'restore-invalid' | 'empty';

export interface MemoryV2QuickDiagnostics {
	vector: MemoryV2QuickVectorStatus;
	candidatesBeforeLimit: number;
	candidatesAfterLimit: number;
	expanded: number;
	selectedResident: number;
	selectedRecall: number;
	residentReused: boolean;
	mode: MemoryV2QuickSelectionMode;
	elapsedMs: number;
}

export interface MemoryV2QuickResult {
	allowed: boolean;
	mainRule: boolean;
	reason?: string;
	selection: MemoryV2QuickSelection | null;
	residentCards: MemoryV2QuickCard[];
	residentSheet?: import('./resident').ResidentSheet;
	recallCards: MemoryV2QuickCard[];
	/** 实际渲染给模型的正文（已转义、无外标签），用于一致性校验与脱敏诊断；不落盘。 */
	cardsPayload: string;
	effective: MemoryV2EffectiveSettings | null;
	binding: MemoryV2QuickBinding | null;
	configVersion: number;
	diagnostics: MemoryV2QuickDiagnostics;
}

export interface MemoryV2QuickEmbedder {
	identity(): string;
	dimensions?(): number;
	available?(): Promise<boolean> | boolean;
	embed(texts: string[], query: boolean, signal: AbortSignal): Promise<Float32Array[]>;
	/**
	 * 明确声明该实现本身已在独立工作线程/非阻塞通道中隔离（如内置 BGE Worker），不会同步阻塞调用线程。
	 * 未声明时，可选向量路径仅在可安全放入独立线程执行时运行；无法安全隔离时提前跳过向量分支并保留文本检索。
	 */
	isolated?: boolean;
}

export interface MemoryV2QuickOptions {
	embedder?: MemoryV2QuickEmbedder;
	optionalTimeoutMs?: number;
	vectorCachePath?: string;
	/** 可选的独立工作线程加载器（默认使用 node:worker_threads；返回空表示当前环境不具备独立线程隔离能力）。 */
	loadWorker?: () => Promise<typeof import('node:worker_threads').Worker | undefined> | typeof import('node:worker_threads').Worker | undefined;
}

export interface MemoryV2RunContext {
	service: import('./service').MemoryV2Service;
	context: MemoryV2Context;
}

export type { MemoryV2Context, MemoryV2EffectiveSettings, MemoryV2RecipientInput, MemoryV2TaskGrant };
