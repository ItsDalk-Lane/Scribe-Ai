import type { Workspace } from '../workspace';

/** 记忆系统 的数据类型与对外约定。 */

export type MemoryV2Kind = 'episode' | 'cognition' | 'experience' | 'topic' | 'task';
export type MemoryV2Status = 'active' | 'pending' | 'conflict' | 'invalid' | 'disabled' | 'superseded' | 'forgotten' | 'purged';
export type MemoryV2EvidenceKind = 'manual' | 'verified' | 'unverified' | 'derived';
export type MemoryV2ScopeType = 'personal' | 'workspace' | 'conversation' | 'task';
export type MemoryV2Verification = 'ok' | 'pending' | 'invalid';

export type MemoryV2EntryKind =
	| 'agent' | 'dialog' | 'side' | 'subagent' | 'plan' | 'review' | 'selection'
	| 'automation' | 'goal' | 'notice' | 'deep' | 'extract' | 'consolidate' | 'wiki';

export type MemoryV2Purpose = 'read' | 'tool-write' | 'auto-extract' | 'consolidate' | 'deep';

export interface MemoryV2Scope {
	type: MemoryV2ScopeType;
	key: string;
}

export interface MemoryV2WorkspaceBinding {
	key: string;
	kind: 'vault-root' | 'directory';
	canonicalPath: string;
	deviceBinding: string;
	libraryId: string;
}

export interface MemoryV2Validity {
	from?: number;
	until?: number;
}

export interface MemoryV2Context {
	actor?: string;
	entry?: MemoryV2EntryKind;
	workspace?: Workspace;
	workspaceBinding?: MemoryV2WorkspaceBinding;
	conversationId?: string;
	/** 记忆范围沿用的对话：侧聊与子代理沿用主对话的本对话范围；缺省为当前会话。 */
	scopeConversationId?: string;
	conversationKind?: 'dialog';
	taskId?: string;
	targetVersion?: string;
	recipient?: MemoryV2RecipientInput;
	managementViewWorkspaceKey?: string;
}

export interface MemoryV2SourceLocator {
	conversationId: string;
	taskId?: string;
	messageId?: string;
	callId?: string;
	ordinal?: number;
	instructionFingerprint?: string;
	contentFingerprint?: string;
	/** 来源性质：用户直接录入与旧库导入分开保留，不互相伪装。 */
	origin?: 'user-entry' | 'legacy-import';
	legacyKey?: string;
	format?: string;
}

export type MemoryV2SourceStatus = 'active' | 'excluded' | 'deleted' | 'changed' | 'unreadable' | 'blocked';
export type MemoryV2ReceiptVerification = 'verified' | 'unverified' | 'truncated' | 'failed' | 'missing' | 'excluded';

export interface MemoryV2Source {
	id: string;
	kind: 'manual' | 'document' | 'conversation' | 'task' | 'message' | 'receipt';
	identityKey: string;
	blockKey: string;
	independenceKey: string;
	fingerprint: string;
	status: MemoryV2SourceStatus;
	verification?: MemoryV2ReceiptVerification;
	conversationId?: string;
	taskId?: string;
	messageId?: string;
	callId?: string;
	ordinal?: number;
	instructionFingerprint?: string;
	contentFingerprint?: string;
	branchKey?: string;
	locator?: MemoryV2SourceLocator;
	workspaceKey?: string;
	manualVersion?: number;
	manualAt?: number;
	createdAt: number;
	verifiedAt: number;
	blockReason?: string;
}

export interface MemoryV2SourceQuery {
	kind: 'conversation' | 'task' | 'message' | 'receipt';
	conversationId: string;
	taskId?: string;
	messageId?: string;
	callId?: string;
	ordinal?: number;
	branch?: string;
	workspaceKey?: string;
}

export interface MemoryV2SourceInput {
	sourceId?: string;
}

export interface MemoryV2Record {
	id: string;
	libraryId: string;
	version: number;
	kind: MemoryV2Kind;
	scope: MemoryV2Scope;
	title: string;
	summary: string;
	body: string;
	conditions: string;
	validity: MemoryV2Validity;
	/** 事件实际发生日期（YYYY-MM-DD），独立于生效时间 validity；没有明确事件日期时留空。 */
	eventDate?: string;
	evidenceKind: MemoryV2EvidenceKind;
	status: MemoryV2Status;
	manualLocked: boolean;
	subject?: string;
	topic?: string;
	pinned: boolean;
	pinGroup: 'manual' | 'confirmed' | 'topic' | null;
	pinOrder: number | null;
	sourceIds: string[];
	documentBound?: true;
	independentSourceCount: number;
	verification: MemoryV2Verification;
	invalidationReason?: string;
	createdAt: number;
	updatedAt: number;
	deletedAt?: number;
	purgedAt?: number;
}

export interface MemoryV2RecordVersion {
	recordId: string;
	version: number;
	title: string;
	summary: string;
	body: string;
	conditions: string;
	validity: MemoryV2Validity;
	eventDate?: string;
	evidenceKind: MemoryV2EvidenceKind;
	status: MemoryV2Status;
	manualLocked: boolean;
	subject?: string;
	topic?: string;
	sourceIds: string[];
	createdAt: number;
	operationId?: string;
}

export interface MemoryV2PreviewGuard {
	expectedResidents?: string;
	expectedVerification?: MemoryV2Verification;
	previewExpiresAt?: number;
	expectedConfigVersion?: number;
	expectedSettingsVersion?: number;
	expectedPinned?: boolean;
}

export interface MemoryV2CreateRecordInput extends MemoryV2PreviewGuard {
	kind?: MemoryV2Kind;
	scope?: MemoryV2Scope;
	scopeType?: MemoryV2ScopeType;
	title?: string;
	summary: string;
	body?: string;
	conditions?: string;
	subject?: string;
	topic?: string;
	evidenceKind?: MemoryV2EvidenceKind;
	validity?: MemoryV2Validity;
	/** 可选的事件日期（YYYY-MM-DD）；不传或 null/空串表示清除，不从正文猜测。 */
	eventDate?: string | null;
	pinned?: boolean;
	pinGroup?: 'manual' | 'confirmed' | 'topic';
	sourceIds?: string[];
	derivedFrom?: { recordId: string; version: number }[];
	confirmations?: { scopeExpansion?: boolean; pin?: boolean };
	operationId?: string;
}

export interface MemoryV2CorrectRecordInput extends MemoryV2PreviewGuard {
	id: string;
	expectedVersion: number;
	title?: string;
	summary?: string;
	body?: string;
	conditions?: string;
	subject?: string;
	topic?: string;
	kind?: MemoryV2Kind;
	validity?: MemoryV2Validity;
	eventDate?: string | null;
	scope?: MemoryV2Scope;
	scopeType?: MemoryV2ScopeType;
	pinned?: boolean;
	pinGroup?: 'manual' | 'confirmed' | 'topic';
	confirmations?: { scopeExpansion?: boolean; pin?: boolean };
	operationId?: string;
}

export interface MemoryV2SupersedeRecordInput extends MemoryV2CreateRecordInput {
	id: string;
	expectedVersion: number;
	confirmations?: { scopeExpansion?: boolean; pin?: boolean };
}

export interface MemoryV2MutationResult {
	record: MemoryV2Record;
	operationId: string;
	duplicate: boolean;
	configVersion?: number;
}

export interface MemoryV2SupersedeResult extends MemoryV2MutationResult {
	superseded: MemoryV2Record;
}

export interface MemoryV2VersionMutationInput {
	id: string;
	expectedVersion: number;
	operationId?: string;
}

export interface MemoryV2PurgePreview {
	recordId: string;
	token: string;
	versions: number;
	undoOperations: number;
	derivedItems: number;
	relations: number;
	sources: number;
	requiresSecondConfirmation: true;
}

export interface MemoryV2PurgeResult {
	purged: true;
	alreadyPurged: boolean;
	recordId: string;
	clearedVersions: number;
	retainedSourceBlocks: number;
}

export interface MemoryV2UndoPreview {
	operationId: string;
	eligible: boolean;
	reason?: string;
	versions: Record<string, number | null>;
}

export interface MemoryV2UndoResult {
	applied: boolean;
	operationId: string;
	newOperationId: string;
	versions: Record<string, number | null>;
	records: MemoryV2Record[];
}

export interface MemoryV2PinInput extends MemoryV2PreviewGuard {
	expectedVersion?: number;
	id: string;
	pinned: boolean;
	confirmations?: { pin?: boolean };
	operationId?: string;
}

export interface MemoryV2ReorderInput {
	orderedIds: string[];
	expectedConfigVersion?: number;
	operationId?: string;
}

export interface MemoryV2ReorderResult {
	order: string[];
	configVersion: number;
	operationId: string;
	duplicate: boolean;
}

export interface MemoryV2BudgetItem {
	id: string;
	title: string;
	tokens: number;
}

export interface MemoryV2BudgetOverflow {
	id?: string;
	/** 只供本地预算和版本归因。派发记录只带摘要与原因。 */
	recordId?: string;
	version?: number;
	title: string;
	reason: string;
}

export interface MemoryV2BudgetPreview {
	blockEnabled: boolean;
	capTokens: number;
	usedTokens: number;
	items: MemoryV2BudgetItem[];
	overflow: MemoryV2BudgetOverflow[];
	estimate: 'estimate';
}

export interface MemoryV2FormDraft {
	eventDate?: string | null;
	pinOnly?: boolean;
	/** 编辑现有记录时传入，用于在预算预览中替换对应候选而不是重复计入。 */
	recordId?: string;
	kind?: MemoryV2Kind;
	title?: string;
	summary: string;
	body?: string;
	conditions?: string;
	scopeType?: MemoryV2ScopeType;
	pinned?: boolean;
	validity?: MemoryV2Validity;
}

export interface MemoryV2FormPreview {
	validityNotice?: 'future' | 'expired';
	guard: MemoryV2PreviewGuard;
	scopeType: MemoryV2ScopeType;
	visibility: {
		scopeType: MemoryV2ScopeType;
		sharedWithAllWorkspaces: boolean;
		workspaceKeys: string[];
		conversationIds: string[];
	};
	title: string;
	shortText: string;
	estimatedTokens: number;
	budget: { resident: MemoryV2BudgetPreview; recall: MemoryV2BudgetPreview };
	overflow: MemoryV2BudgetOverflow[];
	requiresConfirmation: { scopeExpansion: boolean; pin: boolean };
}

export interface MemoryV2LibrarySettings {
	masterEnabled: boolean;
	residentEnabled: boolean;
	residentLines: number;
	residentBytes: number;
	/** 仅用于兼容派发诊断，按字节换算。 */
	residentBudgetTokens: number;
	recallEnabled: boolean;
	recallBudgetTokens: number;
	recallLimit: number;
	localSemantic: boolean;
	historyEnabled: boolean;
	historyArchived: boolean;
	deepEnabled: boolean;
	deepAuthorized: boolean;
}

export interface MemoryV2WorkspaceOverride {
	residentEnabled?: boolean;
	residentBudgetTokens?: number;
	recallEnabled?: boolean;
	recallBudgetTokens?: number;
	recallLimit?: number;
}

export type MemoryV2EffectiveSettings = MemoryV2LibrarySettings & MemoryV2WorkspaceOverride;

/** 运行中实际扣减的次数含在途预留。是否能再次请求仍由派发时的授权和全部限额决定。 */
export interface MemoryV2QuotaSnapshot {
	day: number;
	month: number;
	dayLimit: number;
	monthLimit: number;
}

export interface MemoryV2SettingsView {
	library: MemoryV2LibrarySettings;
	overrides: MemoryV2WorkspaceOverride;
	effective: MemoryV2EffectiveSettings;
	workspaceKey?: string;
	configVersion: number;
}

export interface MemoryV2RecipientInput {
	providerId: string;
	model: string;
	protocol?: string;
	api?: string;
	baseUrl?: string;
	fingerprint?: string;
}

export interface MemoryV2RecipientBinding {
	providerId: string;
	model: string;
	protocol: string;
	baseUrl: string;
	fingerprint: string;
}

export interface MemoryV2PurposeGrant {
	/** 仅 read 使用，旧授权没有此字段，不能获得跨会话原话访问权。 */
	history?: { policy: string; cutoff: number };
	decision: 'allowed' | 'denied' | 'missing';
	reason?: string;
	recipient?: MemoryV2RecipientBinding;
}

export interface MemoryV2TaskGrant {
	version: 1;
	id: string;
	ownerContext: string;
	libraryId: string;
	workspaceKey: string | null;
	workspaceKind?: 'vault-root' | 'directory';
	conversationId: string;
	conversationKind?: 'dialog';
	entry: MemoryV2EntryKind;
	taskId?: string;
	targetVersion: string;
	sourceVersions: string[];
	recipient?: MemoryV2RecipientBinding;
	purposes: Record<MemoryV2Purpose, MemoryV2PurposeGrant>;
	capturedBy: string;
	capturedAt: number;
	parentGrantId?: string;
	personalWriteConfirmed?: boolean;
	/** 原文转交许可分别绑定主模型与深度模型接收方；未明确许可时只发送记忆卡片摘要。 */
	originalText?: boolean;
	deepOriginal?: boolean;
	revokedAt?: number;
	revocation?: { purposes: MemoryV2Purpose[] | 'all'; reason: string; at: number };
	batch?: { wiki?:WikiQuestionTarget; taskIds: string[]; conversationIds?: string[]; workspaceKey?: string; maxInputBytes?: number;
		/** 单次授权确认时的来源版本集合；入队与执行不得替换或扩大。 */
		items?: { conversationId: string; taskId: string; versionFingerprint: string; origin?:string }[] };
}

export interface MemoryV2CaptureGrantInput {
	request: {
		memoryV2Disabled?: true;
		conversationId: string; instruction: string; refs?: unknown[]; conversationKind?: 'dialog'; intent?: string;
		approvedPlanTaskId?: string; approvedPlanMode?: string; approvedPlanRevision?: string; revisesPlanTaskId?: string;
		target?: { kind?: string; id?: string; label?: string };
		goalRound?: unknown; automation?: unknown; selection?: unknown; reviewMaterial?: string;
		subagentCallerTaskId?: string; sideChatParentId?: string; subagentMemory?: unknown;
		conversationSource?: unknown; subagentNotice?: unknown; knowledgeLookup?: unknown;
		skillNotePaths?: unknown[]; chatQuotes?: unknown[]; imageSourcePath?: string; imageLinkEnd?: number;
	};
	entry: MemoryV2EntryKind;
	capturedBy: 'submit' | 'queue' | 'steer' | 'resume' | 'target-change' | 'history-batch';
	recipient?: MemoryV2RecipientInput;
	workspace?: Workspace;
	workspaceKey?: string;
	workspaceKind?: 'vault-root' | 'directory';
	taskId?: string;
	targetVersion?: string;
	sourceVersions?: string[];
	parentGrantId?: string;
	parentGrant?: MemoryV2TaskGrant;
	/** 额外约束（例如排队消息自身已捕获的授权）：中途指令与它们取交集。 */
	narrowGrantIds?: string[];
	deepAuthorized?: boolean;
	deepRecipient?: MemoryV2RecipientInput;
	extractRecipient?: MemoryV2RecipientInput;
	consolidateRecipient?: MemoryV2RecipientInput;
	originalTextAuthorized?: boolean;
	deepOriginalAuthorized?: boolean;
	personalSharedWriteConfirmed?: boolean;
	/** 插话的原队列记录完全缺少授权快照时，按无权限处理。 */
	queueGrantMissing?: boolean;
}

export interface MemoryV2GrantEvaluationInput {
	grant?: MemoryV2TaskGrant | null;
	current?: {
		ownerContext?: string;
		libraryId?: string;
		entry?: MemoryV2EntryKind;
		workspaceKey?: string | null;
		conversationId?: string;
		taskId?: string;
		targetVersion?: string;
		sourceVersions?: string[];
		recipient?: MemoryV2RecipientInput;
		deepRecipient?: MemoryV2RecipientInput;
		extractRecipient?: MemoryV2RecipientInput;
		consolidateRecipient?: MemoryV2RecipientInput;
		masterEnabled?: boolean;
	};
}

export interface MemoryV2PurposeEvaluation {
	allowed: boolean;
	state: 'allowed' | 'denied' | 'missing' | 'stale';
	reason: string;
	recipient?: MemoryV2RecipientBinding;
}

export interface MemoryV2GrantEvaluation {
	state: 'allowed' | 'denied' | 'missing' | 'stale';
	purposes: Record<MemoryV2Purpose, MemoryV2PurposeEvaluation>;
	scopes: { resident: MemoryV2ScopeType[]; recall: MemoryV2ScopeType[]; write: MemoryV2ScopeType[] };
	tools: { query: boolean; write: boolean };
	deep: boolean;
	deepOriginal: boolean;
	originalText: boolean;
	/** 仅用于主模型的工具选择提示。读取时仍须重新核对范围、来源和授权。 */
	historyAvailable?: boolean;
	autoLearn: boolean;
	entry: MemoryV2EntryKind;
}

export interface WikiQuestionTarget {topic:string; version:number; question:string}

export interface MemoryV2HistoryPreviewInput {
	wiki?:WikiQuestionTarget;
	conversationIds?: string[];
	taskIds?: string[];
	recipient?: MemoryV2RecipientInput;
	maxInputBytes?: number;
	/** S5-FIX2：历史提炼日期筛选输入（含端点），范围外任务不进入可用集合。 */
	dateStart?: string;
	dateEnd?: string;
}

export interface MemoryV2HistoryPreviewItem {
	conversationId: string;
	taskId: string;
	instructionFingerprint: string;
	versionFingerprint: string;
}

export interface MemoryV2HistoryPreview {
	/** 仅限本次用户选定的可用范围。收窄到建议项后必须重新预览。 */
	suggestions?: {conversationId:string;taskId:string;day?:string}[];
	token: string;
	available: MemoryV2HistoryPreviewItem[];
	skipped: { conversationId: string; taskId?: string; reason: string }[];
	recipient?: MemoryV2RecipientBinding;
	estimatedInputBytes: number;
	maxInputBytes: number;
	/** S5-FIX1：工作区、完整日期范围及实际可投影的字节。 */
	workspaceKey: string;
	dateRange: { start: string | null; end: string | null };
	costEstimate: { known: boolean; input?: number; output?: number; endpoint?: string; projectedExtractBytes?: number;
		inputTokensKnown?: boolean; method?: 'protocol-limit' };
	/** S5-FIX2：按任务数与可能裁决估算的请求数。 */
	requestCount?: { extract: number };
}

export interface MemoryV2DatabaseStatus {
	available: boolean;
	reason?: 'sqlite-unavailable' | 'too-new' | 'migration-failed' | 'corrupt' | 'rebind-required';
	exists: boolean;
	readOnly: boolean;
	schemaVersion: number | null;
	path: string;
}

export interface MemoryV2RebindPreview {
	token: string;
	schemaVersion: number;
	targetVersion: number;
	entries: number;
	grantsToRevoke: number;
	fromOwnerContext: string;
	toOwnerContext: string;
	libraryId: string;
}

export interface MemoryV2RebindResult {
	rebound: true;
	revokedGrants: number;
	libraryId: string;
}

export interface MemoryV2ManagementView {
	readOnly: boolean;
	workspaceKey: string | null;
	workspaces: { key: string; kind: 'vault-root' | 'directory'; canonicalPath: string; root: boolean; current: boolean }[];
}

export interface MemoryV2DerivedItem {
	id: string;
	kind: string;
	scope: MemoryV2Scope;
	status: 'valid' | 'invalid';
	content?: string;
	inputs: { recordId: string; version: number }[];
	invalidatedAt?: number;
	reason?: string;
	updatedAt: number;
}

export interface MemoryV2Relation {
	id: string;
	kind: 'source' | 'supplement' | 'depends' | 'conflict' | 'supersedes';
	fromId: string;
	fromVersion: number;
	toId: string;
	toVersion: number;
	createdAt: number;
	createdBy?: string;
}

export interface MemoryV2Invalidation {
	id: string;
	targetKind: string;
	targetId: string;
	targetVersion?: number;
	reason: string;
	createdAt: number;
	resolvedAt?: number;
}

export interface MemoryV2OperationTarget {
	recordId: string;
	beforeVersion: number | null;
	afterVersion: number | null;
}

export interface MemoryV2Operation {
	id: string;
	dedupeKey: string;
	action: string;
	actor: string;
	targets: MemoryV2OperationTarget[];
	result: unknown;
	appliedAt: number;
	undoOf?: string;
	undoneBy?: string;
	undoable: boolean;
}

export interface MemoryV2SourceBlock {
	key: string;
	kind: string;
	reason: string;
	createdAt: number;
}

export interface MemoryV2VerificationSummary {
	checked: number;
	invalidated: number;
}

export interface MemoryV2BlockResult {
	blocked: number;
	affectedRecords: string[];
}

export type MemoryV2ErrorCode =
	| 'invalid' | 'not-found' | 'conflict' | 'denied' | 'unavailable' | 'too-new' | 'migration-failed'
	| 'rebind-required' | 'confirmation-required' | 'undo-invalid' | 'source-invalid' | 'unlocatable'
	| 'workspace-unavailable' | 'blocked' | 'cancelled';

export class MemoryV2Error extends Error {
	constructor(public readonly code: MemoryV2ErrorCode, message: string, public readonly details?: Record<string, unknown>) {
		super(message);
		this.name = 'MemoryV2Error';
	}
}
