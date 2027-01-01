import { cancelDocumentChecks } from './wikiBatchReview';
import { checkDocuments,documentBatch,type WikiBatch } from './wikiDocuments';
import {editWiki,type WikiOperation} from './wikiGraph';
import {libraryView,archiveTopic} from './libraryView';
import { editRule, type RuleRow, type RuleChange } from './habits';
import { inTransaction } from './db';
import { publish } from './pair';
import { assertMasterEnabled } from './internal';
import { clearHistoryIndex, invalidateHistoryDocument } from './history';
import type { Workspace } from '../workspace';
import type { SqliteModule } from '../knowledge/sqlite';
import { createInternal, actorOf, assertContextWritable, workspaceBindingFor, type MemoryV2Internal, type MemoryV2ServiceOptions } from './internal';
import { libraryIdForVault, resolveWorkspaceBinding } from './scope';
import {
	createRecord, correctRecord, supersedeRecord, disableRecord, restoreRecord, forgetRecord, preparePurge, purgeRecord,
	setPin, getPinOrder, reorderPins, previewUndo, undoOperation, listUndoableOperations,
} from './recordWrite';
import { loadRecord } from './rows';
import { listChanges, listRelations, type ManagementPage, type VisibleOperation } from './managementHistory';
import { listConsolidationSuggestions, reviewConsolidation, type ConsolidationPage, type ConsolidationDecision } from './consolidationReview';
import { listRecords, snapshotRecords, getRecord, getVersions, previewForm, addRelation, createDerivedItem, getDerivedItem, listInvalidations } from './recordRead';
import {
	recheckRecipients, getSettings, updateLibrarySettings, updateWorkspaceSettings, clearWorkspaceSettings,
} from './settingsOps';
import {
	createSource, getSource, verifySource, verifyRecordSources, verifyAllSources, blockSource, listSources, listSourceBlocks,
	handleConversationDeleted, handleConversationChanged, handleSourcePreferencesChanged,
} from './sourcesOps';
import {
	captureGrant, getGrant, listGrants, revokeGrant, revokeAll, bindGrantTask, bindGrantWorkspace, bindGrantSources, evaluateTaskGrant,
	previewHistoryExtraction, cancelHistoryPreview, authorizeHistoryExtraction, previewRebind, confirmRebind,
} from './grantsOps';
import { createQuickEngine } from './quickEngine';
import { withRetrievalPriority } from './retrievalPriority';
import { normalizeRecipientBinding } from './grants';
import { sha256 } from './scope';
import { createSearchEngine } from './searchOps';
import { createDeepEngine, type DeepPanelResult, type DeepPreflightResult } from './deepOps';
import { createWriteEngine } from './writeOps';
import { createBackgroundEngine, type BackgroundJobInfo } from './backgroundOps';
import { createReceiptRuntime, type ProjectReceiptInput, type ProjectReceiptResult, type ReceiptIssueSearchMeta, type SavedMemoryV2Receipt } from './toolReceipts';
import { DEFAULT_MEMORY_V2_DEEP_LIMITS, type MemoryV2DeepJobInfo, type MemoryV2SearchInput, type MemoryV2SearchResult, type MemoryV2ToolRunOptions, type MemoryV2WriteInput, type MemoryV2WritePreview, type MemoryV2WriteResult } from './toolTypes';
import type { MemoryV2QuickCard } from './quickTypes';
import type { MemoryV2QuickPrepareInput, MemoryV2QuickRestoreInput, MemoryV2QuickResult, MemoryV2QuickValidateInput, MemoryV2QuickValidateResult } from './quickTypes';
import type {
	MemoryV2BlockResult, MemoryV2CaptureGrantInput, MemoryV2Context, MemoryV2CorrectRecordInput, MemoryV2CreateRecordInput,
	MemoryV2DerivedItem, MemoryV2FormDraft, MemoryV2FormPreview, MemoryV2GrantEvaluation, MemoryV2GrantEvaluationInput,
	MemoryV2HistoryPreview, MemoryV2HistoryPreviewInput, MemoryV2Invalidation,
	MemoryV2LibrarySettings, MemoryV2QuotaSnapshot, MemoryV2ManagementView, MemoryV2MutationResult, MemoryV2Operation, MemoryV2PinInput,
	MemoryV2PurgePreview, MemoryV2PurgeResult, MemoryV2RebindPreview, MemoryV2RebindResult, MemoryV2Record, MemoryV2RecordVersion,
	MemoryV2RecipientInput, MemoryV2Relation, MemoryV2ReorderInput, MemoryV2ReorderResult, MemoryV2SettingsView, MemoryV2Source,
	MemoryV2SourceBlock, MemoryV2SourceQuery, MemoryV2SupersedeRecordInput, MemoryV2SupersedeResult,
	MemoryV2TaskGrant, MemoryV2UndoPreview, MemoryV2UndoResult, MemoryV2VerificationSummary, MemoryV2VersionMutationInput,
	MemoryV2WorkspaceBinding, MemoryV2WorkspaceOverride, MemoryV2DatabaseStatus, MemoryV2RecipientBinding,
} from './types';

export type { MemoryV2ServiceOptions } from './internal';
export type { SourceAuthorizer } from './sources';

export interface MemoryV2Service {
	wikiDocuments(ctx:MemoryV2Context,batch:WikiBatch):ReturnType<typeof documentBatch>;
	recheckDocuments():Promise<void>;
	editWiki(ctx:MemoryV2Context,input:WikiOperation):ReturnType<typeof editWiki>;
	libraryView(ctx:MemoryV2Context,watch?:boolean):ReturnType<typeof libraryView>;
	archiveTopic(ctx:MemoryV2Context,id:string,version:number,cold:boolean):Promise<void>;
	listRules(ctx:MemoryV2Context):Promise<RuleRow[]>;
	changeRule(ctx:MemoryV2Context,change:RuleChange):Promise<string>;
	readonly vaultRoot: string;
	readonly dbPath: string;
	status(): Promise<MemoryV2DatabaseStatus>;
	recheckRecipients(ctx:MemoryV2Context):Promise<void>;
	dispose(): Promise<void>;
	resolveWorkspace(workspace?: Workspace): Promise<MemoryV2WorkspaceBinding>;
	getPinOrder(ctx: MemoryV2Context): Promise<{configVersion:number; orderedIds:string[]}>;
	listRelations(ctx: MemoryV2Context): Promise<MemoryV2Relation[]>;
	listChanges(ctx: MemoryV2Context, before?: number): Promise<ManagementPage<VisibleOperation>>;
	backgroundPaused(): boolean;
	management(ctx?: MemoryV2Context): Promise<MemoryV2ManagementView>;
	// 记录与常驻
	createRecord(ctx: MemoryV2Context | undefined, input: MemoryV2CreateRecordInput): Promise<MemoryV2MutationResult>;
	getRecord(ctx: MemoryV2Context | undefined, id: string, options?: { includeForgotten?: boolean; includePurged?: boolean }): Promise<MemoryV2Record | undefined>;
	snapshotRecords(ctx: MemoryV2Context): Promise<MemoryV2Record[]>;
	listRecords(ctx: MemoryV2Context | undefined, filter?: { includeForgotten?: boolean; includePurged?: boolean; pinned?: boolean; search?: string; status?: string; scopeType?: import('./types').MemoryV2ScopeType }): Promise<MemoryV2Record[]>;
	getVersions(ctx: MemoryV2Context | undefined, id: string): Promise<MemoryV2RecordVersion[]>;
	correctRecord(ctx: MemoryV2Context | undefined, input: MemoryV2CorrectRecordInput): Promise<MemoryV2MutationResult>;
	supersedeRecord(ctx: MemoryV2Context | undefined, input: MemoryV2SupersedeRecordInput): Promise<MemoryV2SupersedeResult>;
	disableRecord(ctx: MemoryV2Context | undefined, input: MemoryV2VersionMutationInput): Promise<MemoryV2MutationResult>;
	restoreRecord(ctx: MemoryV2Context | undefined, input: MemoryV2VersionMutationInput): Promise<MemoryV2MutationResult>;
	forgetRecord(ctx: MemoryV2Context | undefined, input: MemoryV2VersionMutationInput): Promise<MemoryV2MutationResult>;
	preparePurge(ctx: MemoryV2Context | undefined, id: string): Promise<MemoryV2PurgePreview>;
	purgeRecord(ctx: MemoryV2Context | undefined, input: { id: string; token: string }): Promise<MemoryV2PurgeResult>;
	setPin(ctx: MemoryV2Context | undefined, input: MemoryV2PinInput): Promise<MemoryV2MutationResult & { configVersion: number }>;
	reorderPins(ctx: MemoryV2Context | undefined, input: MemoryV2ReorderInput): Promise<MemoryV2ReorderResult>;
	previewForm(ctx: MemoryV2Context | undefined, draft: MemoryV2FormDraft): Promise<MemoryV2FormPreview>;
	previewUndo(ctx: MemoryV2Context | undefined, operationId: string): Promise<MemoryV2UndoPreview>;
	undo(ctx: MemoryV2Context | undefined, input: { operationId: string; versions?: Record<string, number | null> }): Promise<MemoryV2UndoResult>;
	addRelation(ctx: MemoryV2Context | undefined, input: { fromId: string; toId: string; kind?: MemoryV2Relation['kind']; fromVersion?: number; toVersion?: number }): Promise<MemoryV2Relation>;
	createDerivedItem(ctx: MemoryV2Context | undefined, input: { id?: string; kind: string; scopeType?: import('./types').MemoryV2ScopeType; inputs: { recordId: string; version: number }[]; content?: string }): Promise<MemoryV2DerivedItem>;
	listConsolidationSuggestions(ctx: MemoryV2Context, after?: string): Promise<ConsolidationPage>;
	reviewConsolidation(ctx: MemoryV2Context, decision: ConsolidationDecision): Promise<{ operationId: string }>;
	getDerivedItem(idOrCtx: string | MemoryV2Context | undefined, maybe?: string | MemoryV2Context): Promise<MemoryV2DerivedItem | undefined>;
	listInvalidations(first?: string | MemoryV2Context, second?: string | MemoryV2Context): Promise<MemoryV2Invalidation[]>;
	listUndoableOperations(ctx?: MemoryV2Context): Promise<{ operationId: string; action: string; appliedAt: number; targetIds: string[] }[]>;
	// 来源
	createSource(ctx: MemoryV2Context | undefined, query: MemoryV2SourceQuery): Promise<MemoryV2Source>;
	getSource(idOrCtx: string | MemoryV2Context | undefined, maybe?: string | MemoryV2Context): Promise<MemoryV2Source | undefined>;
	verifySource(ctx: MemoryV2Context | undefined, sourceId: string): Promise<MemoryV2Source>;
	verifyRecordSources(ctx: MemoryV2Context | undefined, recordId: string): Promise<MemoryV2Record>;
	verifyAllSources(ctx: MemoryV2Context | undefined): Promise<MemoryV2VerificationSummary>;
	blockSource(ctx: MemoryV2Context | undefined, input: { sourceId?: string; sourceIds?: string[]; reason?: string }): Promise<MemoryV2BlockResult>;
	listSources(ctx: MemoryV2Context | undefined, recordId: string): Promise<MemoryV2Source[]>;
	listSourceBlocks(): Promise<MemoryV2SourceBlock[]>;
	handleConversationDeleted(conversationId: string): Promise<{ invalidated: number }>;
	handleConversationChanged(conversationId: string): Promise<{ checked: number; invalidated: number }>;
	handleSourcePreferencesChanged(): Promise<{ checked: number; invalidated: number }>;
	// 设置
	getSettings(ctx: MemoryV2Context | undefined, workspaceKey?: string): Promise<MemoryV2SettingsView>;
	updateLibrarySettings(ctx: MemoryV2Context | undefined, patch: Partial<MemoryV2LibrarySettings>): Promise<MemoryV2SettingsView>;
	updateWorkspaceSettings(ctx: MemoryV2Context | undefined, workspaceKey: string, patch: MemoryV2WorkspaceOverride): Promise<MemoryV2SettingsView>;
	clearWorkspaceSettings(ctx: MemoryV2Context | undefined, workspaceKey: string): Promise<MemoryV2SettingsView>;
	// 授权
	captureGrant(ctx: MemoryV2Context | undefined, input: MemoryV2CaptureGrantInput): Promise<MemoryV2TaskGrant>;
	getGrant(id: string): Promise<MemoryV2TaskGrant | undefined>;
	listGrants(): Promise<MemoryV2TaskGrant[]>;
	revokeGrant(ctx: MemoryV2Context | undefined, input: { grantId: string; purposes?: import('./types').MemoryV2Purpose[]; reason?: string }): Promise<MemoryV2TaskGrant>;
	revokeAll(ctx: MemoryV2Context | undefined, reason: string): Promise<number>;
	bindGrantTask(ctx: MemoryV2Context | undefined, grantId: string, taskId: string, options?: { workspaceKey?: string | null }): Promise<MemoryV2TaskGrant>;
	bindGrantWorkspace(ctx: MemoryV2Context | undefined, grantId: string, workspaceKey: string | null): Promise<MemoryV2TaskGrant>;
	bindGrantSources(ctx: MemoryV2Context | undefined, grantId: string, sourceVersions: string[]): Promise<MemoryV2TaskGrant>;
	evaluateTaskGrant(ctx: MemoryV2Context | undefined, input: MemoryV2GrantEvaluationInput): Promise<MemoryV2GrantEvaluation>;
	previewHistoryExtraction(ctx: MemoryV2Context | undefined, input: MemoryV2HistoryPreviewInput): Promise<MemoryV2HistoryPreview>;
	cancelHistoryPreview(ctx: MemoryV2Context | undefined, token: string): Promise<void>;
	authorizeHistoryExtraction(ctx: MemoryV2Context | undefined, input: { token: string; recipient?: MemoryV2RecipientInput; confirm: boolean }): Promise<MemoryV2TaskGrant>;
	previewRebind(): Promise<MemoryV2RebindPreview>;
	confirmRebind(token: string): Promise<MemoryV2RebindResult>;
	getOperation(idOrDedupe: string): Promise<MemoryV2Operation | undefined>;
	// 第三阶段快速路径：双块、独立预算、本地检索与快照恢复
	residentPage: import('./quickEngine').QuickEngine['residentPage'];
	dispatched: import('./quickEngine').QuickEngine['dispatched'];
	quickPrepare(ctx: MemoryV2Context | undefined, input: MemoryV2QuickPrepareInput): Promise<MemoryV2QuickResult>;
	quickRestore(ctx: MemoryV2Context | undefined, input: MemoryV2QuickRestoreInput): Promise<MemoryV2QuickResult>;
	quickValidate(ctx: MemoryV2Context | undefined, input: MemoryV2QuickValidateInput): Promise<MemoryV2QuickValidateResult>;
	// 第四阶段工具、深度执行器与回执引用
	search(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, options?: MemoryV2ToolRunOptions): Promise<MemoryV2SearchResult>;
	searchDeepPreflight(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, options?: MemoryV2ToolRunOptions): Promise<DeepPreflightResult | { allowed: false; result: MemoryV2SearchResult }>;
	write(ctx: MemoryV2Context | undefined, input: MemoryV2WriteInput, options?: MemoryV2ToolRunOptions): Promise<MemoryV2WriteResult>;
	confirmWrite(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WriteResult>;
	cancelWrite(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WriteResult>;
	cancelTaskPendingWrites(ctx: MemoryV2Context | undefined, reason?: string): Promise<number>;
	getPendingWrite(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WritePreview | undefined>;
	listPendingWrites(ctx: MemoryV2Context | undefined): Promise<MemoryV2WritePreview[]>;
	undoWriteToken(ctx: MemoryV2Context | undefined, token: string): Promise<MemoryV2WriteResult>;
	getWriteUndoFeedback(ctx: MemoryV2Context | undefined, token: string): Promise<{ action: string; versions: Record<string, number | null>; duplicate: boolean; undoable: boolean } | undefined>;
	getWriteFeedback(ctx: MemoryV2Context | undefined, query: { undo?: string; pendingId?: string }): Promise<{
		action: string; entryId: string | null; version: number | null; versions: Record<string, number | null>;
		duplicate: boolean; undoable: boolean; undoToken?: string; removed: boolean;
	} | undefined>;
	/** 订阅写入、记录、来源、设置、授权与深度任务变更，供聊天反馈和面板实时刷新；只携带标识，不含正文。 */
	subscribe(listener: (change: { kind: 'write' | 'deep' | 'record' | 'source' | 'settings' | 'grant'; conversationId?: string; taskId?: string }) => void): () => void;
	deepReceiver(): MemoryV2RecipientBinding | undefined;
	/** 绑定实时插件级原文许可读取器；取消或未提供时保持已提交授权，仍只收窄不扩大。 */
	setAuthorizationProvider(reader?: () => { originalTextAuthorized?: boolean; deepOriginalAuthorized?: boolean }): void;
	getDeepJob(ctx: MemoryV2Context | undefined, jobId: string): Promise<MemoryV2DeepJobInfo | undefined>;
	listDeepJobs(ctx: MemoryV2Context | undefined): Promise<MemoryV2DeepJobInfo[]>;
	collectDeepDelivery(ctx: MemoryV2Context | undefined, options?: { grant?: import('./types').MemoryV2TaskGrant | null }): Promise<{ jobs: { id: string; cards: MemoryV2QuickCard[] }[] }>;
	markDeepDelivered(ctx: MemoryV2Context | undefined, jobIds: readonly string[]): Promise<void>;
	releaseDeepTask(ctx: MemoryV2Context | undefined): void;
	getDeepJobResult(ctx: MemoryV2Context | undefined, jobId: string): Promise<DeepPanelResult | undefined>;
	getDeepJobResultForTask(input: import('./deepOps').DeepPanelTaskInput): Promise<DeepPanelResult | undefined>;
	allocateReceiptToken(tool: 'SearchMemory' | 'WriteMemory'): string;
	issueSearchReceipt(ctx: MemoryV2Context, token: string, result: MemoryV2SearchResult, meta: ReceiptIssueSearchMeta, options?: MemoryV2ToolRunOptions): Promise<SavedMemoryV2Receipt>;
	issueWriteReceipt(ctx: MemoryV2Context, token: string, result: MemoryV2WriteResult, options?: MemoryV2ToolRunOptions & { pendingId?: string }): Promise<SavedMemoryV2Receipt>;
	peekReceipt(token: string): SavedMemoryV2Receipt | undefined;
	projectToolReceipt(ctx: MemoryV2Context, input: ProjectReceiptInput): Promise<ProjectReceiptResult>;
	validateToolReceipt(ctx: MemoryV2Context, descriptor: SavedMemoryV2Receipt, grant?: import('./types').MemoryV2TaskGrant | null): Promise<boolean>;
	recordDeliveredReceipt(token: string, descriptor: SavedMemoryV2Receipt, content: string): void;
	backgroundNotifyCommitted(conversationId: string, entries: readonly unknown[]): void;
	backgroundPersistIntent(conversationId: string, entries: readonly unknown[]): Promise<void>;
	backgroundNotifyConversationDeleted(conversationId: string): void;
	backgroundFlush(): Promise<void>;
	backgroundEnqueueHistory(ctx: MemoryV2Context | undefined, grant: MemoryV2TaskGrant): Promise<number>;
	backgroundEnqueueConsolidation(ctx: MemoryV2Context | undefined, input: { scopeType?: import('./types').MemoryV2ScopeType; topic?: string; topicId?:string }): Promise<number>;
	backgroundDrain(): Promise<{ processed: number; succeeded: number; failed: number }>;
	backgroundRecover(): Promise<{ recovered: number }>;
	backgroundPause(): void;
	backgroundResume(): void;
	backgroundCancel(jobId: string, ctx: MemoryV2Context): Promise<boolean>;
	backgroundRetry(jobId: string, ctx: MemoryV2Context): Promise<boolean>;
	memoryQuotas(ctx: MemoryV2Context): Promise<{ deep: MemoryV2QuotaSnapshot } | undefined>;
	backgroundRebuildIndex(ctx: MemoryV2Context): Promise<number>;
	backgroundListJobs(ctx: MemoryV2Context | undefined): Promise<BackgroundJobInfo[]>;
	backgroundInvalidateConversation(conversationId: string): Promise<number>;
	/** 当前后台提取/整理接收方；提交入口必须把它们与主聊天接收方分别绑定。 */
	backgroundReconfigure(configuration:string,expected?:number): Promise<number|undefined>;
	backgroundReceivers(): { extract?: MemoryV2RecipientBinding; consolidate?: MemoryV2RecipientBinding };
	backgroundNotifyRecordsChanged(ctx: MemoryV2Context | undefined, topics?: readonly string[]): void;
}

export function createMemoryV2Service(options: MemoryV2ServiceOptions): MemoryV2Service {
	const rt: MemoryV2Internal = createInternal(options);
	const vaultRoot = options.vaultRoot;
	const quick = createQuickEngine(rt, options.quick);
	const listeners = new Set<(change: { kind: 'write' | 'deep' | 'record' | 'source' | 'settings' | 'grant'; conversationId?: string; taskId?: string }) => void>();
	const notify = (change: { kind: 'write' | 'deep' | 'record' | 'source' | 'settings' | 'grant'; conversationId?: string; taskId?: string }) => {
		for (const listener of listeners) { try { listener(change); } catch { /* 订阅者失败不影响业务 */ } }
	};
	// 知识库事件和管理页重读可能同时发现同一次撤权。只让实际提交变化的一方通知。
	const recheckSources=async()=>{
		if(await checkDocuments(rt))notify({kind:'source'});
	};
	let onRecordChanged: ((ctx: MemoryV2Context | undefined, topics?: readonly string[]) => void) | undefined;
	const notifyCtx = (kind: 'write' | 'deep' | 'record' | 'source' | 'settings' | 'grant', ctx?: MemoryV2Context, topics?: readonly string[]) => {
		notify({ kind, ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}), ...(ctx?.taskId ? { taskId: ctx.taskId } : {}) });
		if (kind === 'record') onRecordChanged?.(ctx, topics);
	};
	let searchEngine: ReturnType<typeof createSearchEngine> | undefined;
	const deepEngine = createDeepEngine(rt, { ...(options.deep ?? {}), onJobChange: () => notify({ kind: 'deep' }) }, () => searchEngine!);
	const limits = { ...DEFAULT_MEMORY_V2_DEEP_LIMITS, ...(options.deep?.limits ?? {}) };
	searchEngine = createSearchEngine(rt, deepEngine, limits);
	const receipts = createReceiptRuntime(rt, () => searchEngine, deepEngine);
	const writes = createWriteEngine(rt);
	const background = createBackgroundEngine(rt, {
		...(options.background ?? {}),
		embedder: options.background?.embedder ?? options.quick?.embedder,
		vectorCachePath: options.background?.vectorCachePath ?? options.quick?.vectorCachePath,
		onJobChange: () => notify({ kind: 'record' }),
	});
	// 记录变更立即安排整理、主题重建与本地索引维护；旧派生页由写入事务同步失效。
	onRecordChanged = (ctx, topics) => { background.notifyRecordsChanged(ctx, topics); };
	// 通知仍发到原会话，后台按实际落库范围合并维护，个人共享不继承操作界面的工作区。
	const recordChanged = (ctx: MemoryV2Context | undefined, record: MemoryV2Record) => {
		const owner = record.scope.type === 'personal' ? { actor: rt.ownerContext } : ctx;
		notifyCtx('record', owner, [record.topic ?? record.subject ?? '']);
	};
	const toolWriteFinished = (ctx: MemoryV2Context | undefined, result: MemoryV2WriteResult) => {
		notifyCtx('write', ctx);
		if (result.status !== 'applied' || !result.id) return;
		try {
			const db = rt.db.tryOpenDbSync();
			const record = db && loadRecord(db, result.id, { includeForgotten: true });
			if (record && (record.scope.type === 'workspace' || record.scope.type === 'personal')) recordChanged(ctx, record);
			else background.notifyIndexChanged(ctx);
		} catch { /* 记录已经提交，维护通知失败不能让工具误报提交失败。 */ }
	};
	const receiptBinding = async (ctx: MemoryV2Context, grant?: import('./types').MemoryV2TaskGrant | null) => {
		const { workspaceKeyOf } = await import('./internal');
		const workspaceKey = (ctx.entry === 'dialog' || ctx.conversationKind === 'dialog') && !ctx.workspace && !ctx.workspaceBinding
			? null : await workspaceKeyOf(rt, ctx).catch(() => null);
		const recipient = normalizeRecipientBinding(ctx.recipient);
		const recipientKey = recipient ? sha256('scribe-memory-v2-receipt-recipient\0' + JSON.stringify([recipient.providerId, recipient.model, recipient.protocol, recipient.baseUrl, recipient.fingerprint])) : undefined;
		return {
			taskId: ctx.taskId ?? '', targetVersion: ctx.targetVersion ?? '', conversationId: ctx.conversationId ?? '',
			workspaceKey, ...(grant?.id ? { grantId: grant.id } : {}), ...(recipientKey ? { recipientKey } : {}),
		};
	};
	return {
		vaultRoot,
		dbPath: rt.db.path,
		status: () => rt.db.status(),
		wikiDocuments:async(ctx,batch)=>{
			const result=await documentBatch(rt,ctx,batch,()=>background.isPaused());
			if(result.saved.length) {await background.pruneDocuments();notifyCtx('record',ctx);background.notifyIndexChanged(ctx);}
			return result;
		},
		recheckDocuments:async()=>{await recheckSources();await background.pruneDocuments();},
		editWiki:(ctx,input)=>editWiki(rt,ctx,input),
		libraryView:async(ctx,watch)=>{await recheckSources();return libraryView(rt,ctx,watch);},
		archiveTopic:(ctx,id,version,cold)=>archiveTopic(rt,ctx,id,version,cold),
		async listRules(ctx) {
			actorOf(rt,ctx);
			await assertContextWritable(rt,ctx);
			const db=await rt.db.readDb();
			return db?db.prepare('SELECT * FROM resident.rules ORDER BY rank,id').all() as unknown as RuleRow[]:[];
		},
		async changeRule(ctx,change) {
			await assertContextWritable(rt,ctx);
			const db=await rt.db.writeDb();
			const id=inTransaction(db,()=>{
				actorOf(rt,ctx);
				assertMasterEnabled(db);
				const rule=editRule(db,change,rt.now());
				publish(db);
				return rule;
			});
			notify({kind:'record'});
			return id;
		},
		dispose: async () => { cancelDocumentChecks(rt);clearHistoryIndex(rt); receipts.dispose(); writes.dispose(); await background.dispose(); await deepEngine.dispose(); listeners.clear(); rt.db.close(); },
		async resolveWorkspace(workspace?: Workspace) {
			const libraryId = await libraryIdForVault(vaultRoot);
			return resolveWorkspaceBinding({
				vaultRoot, ownerContext: rt.ownerContext, deviceBinding: rt.deviceBinding,
				workspace, libraryId, verifyWorkspace: rt.verifyWorkspace,
			});
		},
		getPinOrder: ctx=>getPinOrder(rt,ctx),
		listRelations: ctx=>listRelations(rt,ctx),
		listChanges: (ctx,before)=>listChanges(rt,ctx,before),
		backgroundPaused: ()=>background.isPaused(),
		async management(ctx?: MemoryV2Context): Promise<MemoryV2ManagementView> {
			actorOf(rt, ctx);
			const currentBinding = await workspaceBindingFor(rt, ctx);
			const rootBinding = await resolveWorkspaceBinding({ vaultRoot, ownerContext: rt.ownerContext, deviceBinding: rt.deviceBinding });
			const db = await rt.db.readDb();
			const rows = db ? db.prepare('SELECT key, kind, canonical_path FROM workspaces ORDER BY created_at, key').all() as { key?: string; kind?: string; canonical_path?: string }[] : [];
			const workspaces = new Map<string, MemoryV2ManagementView['workspaces'][number]>();
			const add = (binding: MemoryV2WorkspaceBinding) => {
				if (workspaces.has(binding.key)) return;
				workspaces.set(binding.key, {
					key: binding.key, kind: binding.kind, canonicalPath: binding.canonicalPath,
					root: binding.kind === 'vault-root', current: binding.key === currentBinding?.key,
				});
			};
			add(rootBinding);
			if (currentBinding) add(currentBinding);
			for (const row of rows) {
				const key = typeof row.key === 'string' ? row.key : '';
				if (!key || workspaces.has(key)) continue;
				const kind = row.kind === 'vault-root' ? 'vault-root' : 'directory';
				workspaces.set(key, { key, kind, canonicalPath: typeof row.canonical_path === 'string' ? row.canonical_path : '', root: kind === 'vault-root', current: key === currentBinding?.key });
			}
			const viewKey = ctx?.managementViewWorkspaceKey ?? currentBinding?.key ?? null;
			const readOnly = ctx?.managementViewWorkspaceKey !== undefined && ctx.managementViewWorkspaceKey !== (currentBinding?.key ?? null);
			return { readOnly, workspaceKey: viewKey, workspaces: [...workspaces.values()] };
		},
		createRecord: async (ctx, input) => { const res = await createRecord(rt, ctx, input); recordChanged(ctx, res.record); return res; },
		getRecord: (ctx, id, opts) => getRecord(rt, ctx, id, opts),
		snapshotRecords: ctx=>snapshotRecords(rt,ctx),
		listRecords: (ctx, filter) => listRecords(rt, ctx, filter),
		getVersions: (ctx, id) => getVersions(rt, ctx, id),
		correctRecord: async (ctx, input) => { const res = await correctRecord(rt, ctx, input); recordChanged(ctx, res.record); return res; },
		supersedeRecord: async (ctx, input) => { const res = await supersedeRecord(rt, ctx, input); recordChanged(ctx, res.record); return res; },
		disableRecord: async (ctx, input) => { const res = await disableRecord(rt, ctx, input); recordChanged(ctx, res.record); return res; },
		restoreRecord: async (ctx, input) => { const res = await restoreRecord(rt, ctx, input); recordChanged(ctx, res.record); return res; },
		forgetRecord: async (ctx, input) => { const res = await forgetRecord(rt, ctx, input); recordChanged(ctx, res.record); return res; },
		preparePurge: (ctx, id) => preparePurge(rt, ctx, id),
		purgeRecord: async (ctx, input) => { const res = await purgeRecord(rt, ctx, input); await background.pruneDocuments();notifyCtx('record', ctx); return res; },
		setPin: async (ctx, input) => { const res = await setPin(rt, ctx, input); notifyCtx('record', ctx); return res; },
		reorderPins: async (ctx, input) => { const res = await reorderPins(rt, ctx, input); notifyCtx('record', ctx); return res; },
		previewForm: (ctx, draft) => previewForm(rt, ctx, draft),
		previewUndo: (ctx, operationId) => previewUndo(rt, ctx, operationId),
		undo: async (ctx, input) => { const res = await undoOperation(rt, ctx, input); for (const record of res.records) recordChanged(ctx, record); return res; },
		addRelation: async (ctx, input) => { const res = await addRelation(rt, ctx, input); notifyCtx('record', ctx); return res; },
		createDerivedItem: (ctx, input) => createDerivedItem(rt, ctx, input),
		getDerivedItem: (first, second) => getDerivedItem(rt, first, second),
		listConsolidationSuggestions: (ctx,after) => listConsolidationSuggestions(rt,ctx,after),
		reviewConsolidation: async (ctx,decision) => {
			const { operationId,changedRecords } = await reviewConsolidation(rt,ctx,decision);
			for (const record of changedRecords) recordChanged(ctx,record);
			if (!changedRecords.length) notify({kind:'record'});
			return {operationId};
		},
		listInvalidations: (first, second) => listInvalidations(rt, first, second),
		listUndoableOperations: (ctx) => listUndoableOperations(rt, ctx),
		createSource: async (ctx, query) => { const res = await createSource(rt, ctx, query); notifyCtx('source', ctx); return res; },
		getSource: (first, second) => getSource(rt, first, second),
		verifySource: async (ctx, sourceId) => { const res = await verifySource(rt, ctx, sourceId); notifyCtx('source', ctx); background.notifyIndexChanged(ctx); return res; },
		verifyRecordSources: async (ctx, recordId) => { const res = await verifyRecordSources(rt, ctx, recordId); notifyCtx('source', ctx); background.notifyIndexChanged(ctx); return res; },
		verifyAllSources: async (ctx) => { const res = await verifyAllSources(rt, ctx); notifyCtx('source', ctx); background.notifyIndexChanged(ctx); return res; },
		blockSource: async (ctx, input) => { const res = await blockSource(rt, ctx, input); notifyCtx('source', ctx); background.notifyIndexChanged(ctx); return res; },
		listSources: (ctx, recordId) => listSources(rt, ctx, recordId),
		listSourceBlocks: () => listSourceBlocks(rt),
		handleConversationDeleted: async (conversationId) => { invalidateHistoryDocument(rt, conversationId); const res = await handleConversationDeleted(rt, conversationId); background.notifyIndexChanged({ actor: rt.ownerContext }); notify({ kind: 'source', conversationId }); return res; },
		handleConversationChanged: async (conversationId) => { invalidateHistoryDocument(rt, conversationId); const res = await handleConversationChanged(rt, conversationId); background.notifyIndexChanged({ actor: rt.ownerContext }); notify({ kind: 'source', conversationId }); return res; },
		handleSourcePreferencesChanged: async () => { clearHistoryIndex(rt); const res = await handleSourcePreferencesChanged(rt); background.notifyIndexChanged({ actor: rt.ownerContext }); notify({ kind: 'source' }); return res; },
		recheckRecipients: ctx => recheckRecipients(rt,ctx),
		getSettings: (ctx, workspaceKey) => getSettings(rt, ctx, workspaceKey),
		async updateLibrarySettings(ctx, patch) {
			const view = await updateLibrarySettings(rt, ctx, patch);
			if (patch.masterEnabled === false || patch.deepEnabled === false || patch.deepAuthorized === false) {
				deepEngine.cancelJobs({ all: true, reason: 'deep-disabled' });
			}
			// 本地语义开关变化进入索引维护：禁用后清理向量，启用后重建。
			if (patch.localSemantic !== undefined || patch.masterEnabled === false) background.notifyIndexChanged(ctx);
			notifyCtx('settings', ctx);
			return view;
		},
		async updateWorkspaceSettings(ctx, workspaceKey, patch) {
			const view = await updateWorkspaceSettings(rt, ctx, workspaceKey, patch);
			notifyCtx('settings', ctx);
			return view;
		},
		async clearWorkspaceSettings(ctx, workspaceKey) {
			const view = await clearWorkspaceSettings(rt, ctx, workspaceKey);
			notifyCtx('settings', ctx);
			return view;
		},
		async captureGrant(ctx, input) {
			const grant = await captureGrant(rt, ctx, input);
			// 插话会同步收窄整条父授权链，已展示的深度分析也必须按新权限重核。
			if (input.capturedBy === 'steer') notifyCtx('grant', ctx);
			return grant;
		},
		getGrant: (id) => getGrant(rt, id),
		listGrants: () => listGrants(rt),
		async revokeGrant(ctx, input) {
			const grant = await withRetrievalPriority(() => revokeGrant(rt, ctx, input));
			background.notifyIndexChanged(ctx);
			// 读取或深度用途撤回都会使深度任务失去读取与查询权限，必须立即中止在途等待。
			if (!input.purposes?.length || input.purposes.includes('deep') || input.purposes.includes('read')) {
				deepEngine.cancelJobs({ grantId: input.grantId, reason: input.reason ?? 'revoked' });
				notify({ kind: 'deep', ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}), ...(ctx?.taskId ? { taskId: ctx.taskId } : {}) });
			}
			notifyCtx('grant', ctx);
			return grant;
		},
		async revokeAll(ctx, reason) {
			const count = await revokeAll(rt, ctx, reason);
			background.notifyIndexChanged(ctx);
			deepEngine.cancelJobs({ all: true, reason });
			notifyCtx('grant', ctx);
			return count;
		},
		bindGrantTask: async (ctx, grantId, taskId, options) => { const res = await bindGrantTask(rt, ctx, grantId, taskId, options); notifyCtx('grant', ctx); return res; },
		bindGrantWorkspace: async (ctx, grantId, workspaceKey) => { const res = await bindGrantWorkspace(rt, ctx, grantId, workspaceKey); notifyCtx('grant', ctx); return res; },
		bindGrantSources: async (ctx, grantId, sourceVersions) => { const res = await bindGrantSources(rt, ctx, grantId, sourceVersions); notifyCtx('grant', ctx); return res; },
		evaluateTaskGrant: (ctx, input) => evaluateTaskGrant(rt, ctx, input),
		previewHistoryExtraction: (ctx, input) => previewHistoryExtraction(rt, ctx, input),
		cancelHistoryPreview: (ctx, token) => cancelHistoryPreview(rt, ctx, token),
		authorizeHistoryExtraction: (ctx, input) => authorizeHistoryExtraction(rt, ctx, input),
		previewRebind: () => previewRebind(rt),
		confirmRebind: async (token) => { const res = await confirmRebind(rt, token); notify({ kind: 'grant' }); return res; },
		async getOperation(idOrDedupe: string) {
			const db = await rt.db.readDb();
			if (!db) return undefined;
			const rows = await import('./rows');
			return rows.getOperationById(db, idOrDedupe) ?? rows.getOperationByDedupe(db, idOrDedupe);
		},
		residentPage:(ctx,input)=>quick.residentPage(ctx,input),dispatched:(selection,sheet,ids,pages)=>quick.dispatched(selection,sheet,ids,pages),
		quickPrepare: (ctx, input) => withRetrievalPriority(() => quick.prepare(ctx, input)),
		quickRestore: (ctx, input) => withRetrievalPriority(() => quick.restore(ctx, input)),
		quickValidate: (ctx, input) => withRetrievalPriority(() => quick.validate(ctx, input)),
		search: (ctx, input, runOptions) => searchEngine.search(ctx, input, runOptions),
		searchDeepPreflight: (ctx, input, runOptions) => deepEngine.preflight(ctx, input, runOptions),
		write: async (ctx, input, runOptions) => {
			const result = await writes.write(ctx, input, runOptions);
			toolWriteFinished(ctx, result);
			return result;
		},
		confirmWrite: async (ctx, previewId) => {
			const result = await writes.confirm(ctx, previewId);
			toolWriteFinished(ctx, result);
			return result;
		},
		cancelWrite: async (ctx, previewId) => {
			const result = await writes.cancel(ctx, previewId);
			notify({ kind: 'write', ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}), ...(ctx?.taskId ? { taskId: ctx.taskId } : {}) });
			return result;
		},
		cancelTaskPendingWrites: async (ctx, reason) => {
			const count = await writes.cancelTask(ctx, reason);
			if (count > 0) notify({ kind: 'write', ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}), ...(ctx?.taskId ? { taskId: ctx.taskId } : {}) });
			return count;
		},
		getPendingWrite: (ctx, previewId) => writes.getPreview(ctx, previewId),
		listPendingWrites: (ctx) => writes.listPreviews(ctx),
		undoWriteToken: async (ctx, token) => {
			const result = await writes.undoByToken(ctx, token);
			toolWriteFinished(ctx, result);
			return result;
		},
		getWriteUndoFeedback: (ctx, token) => writes.getUndoFeedback(ctx, token),
		getWriteFeedback: (ctx, query) => writes.getFeedback(ctx, query),
		subscribe(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		deepReceiver: () => deepEngine.receiver(),
		setAuthorizationProvider: (reader) => { rt.authorization = reader; notify({ kind: 'grant' }); },
		getDeepJob: (ctx, jobId) => deepEngine.getJob(ctx, jobId),
		listDeepJobs: (ctx) => deepEngine.listJobs(ctx),
		collectDeepDelivery: (ctx, collectOptions) => deepEngine.collectDelivery(ctx, collectOptions?.grant),
		markDeepDelivered: (ctx, jobIds) => deepEngine.markDelivered(ctx, jobIds),
		releaseDeepTask: (ctx) => {
			deepEngine.releaseTask(ctx);
			if (ctx) receipts.releaseTask(ctx);
			notify({ kind: 'deep', ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}), ...(ctx?.taskId ? { taskId: ctx.taskId } : {}) });
		},
		getDeepJobResult: (ctx, jobId) => deepEngine.getJobResult(ctx, jobId),
		getDeepJobResultForTask: (input) => deepEngine.getJobResultForTask(input),
		allocateReceiptToken: (tool) => receipts.allocateToken(tool),
		peekReceipt: (token) => receipts.peek(token),
		async issueSearchReceipt(ctx, token, result, meta, runOptions) {
			const deepSent = deepEngine.snapshotOf(result);
			return receipts.registerSearch(ctx, token, result, deepSent ? { ...meta, deepSent } : meta, await receiptBinding(ctx, runOptions?.grant));
		},
		async issueWriteReceipt(ctx, token, result, runOptions) {
			return receipts.registerWrite(ctx, token, result, await receiptBinding(ctx, runOptions?.grant), {
				...(runOptions?.pendingId ? { pendingId: runOptions.pendingId } : {}),
				...(runOptions?.callId ? { callId: runOptions.callId } : {}),
			});
		},
		projectToolReceipt: (ctx, input) => receipts.project(ctx, input),
		validateToolReceipt: (ctx, descriptor, grant) => receipts.validate(ctx, descriptor, grant),
		recordDeliveredReceipt: (token, descriptor, content) => receipts.recordDelivered(token, descriptor, content),
		backgroundNotifyCommitted: (conversationId, entries) => background.notifyCommitted(conversationId, entries),
		backgroundPersistIntent: (conversationId, entries) => background.persistIntent(conversationId, entries),
		backgroundNotifyConversationDeleted: (conversationId) => background.notifyConversationDeleted(conversationId),
		backgroundFlush: () => background.flush(),
		backgroundEnqueueHistory: (ctx, grant) => background.enqueueHistory(ctx, grant),
		backgroundEnqueueConsolidation: (ctx, input) => background.enqueueConsolidation(ctx, input),
		backgroundDrain: () => background.drain(),
		backgroundRecover: () => background.recover(),
		backgroundPause: () => background.pause(),
		backgroundResume: () => background.resume(),
		backgroundCancel: (jobId, ctx) => background.cancel(jobId, ctx),
		backgroundRetry: (jobId, ctx) => background.retry(jobId, ctx),
		memoryQuotas: async ctx => {
			// 只在可管理当前库的设置页展示库级额度，跨区只读页面不展示。
			await assertContextWritable(rt,ctx);
			const db = await rt.db.readDb();
			if (!db) return undefined;
			const at = rt.now();
			return {deep:deepEngine.quotaSnapshot(db,ctx,at)};
		},
		backgroundRebuildIndex: (ctx) => background.rebuildIndex(ctx),
		backgroundListJobs: (ctx) => background.listJobs(ctx),
		backgroundInvalidateConversation: (conversationId) => background.invalidateConversation(conversationId),
		backgroundReconfigure: async (configuration,expected) => {
			const db=await rt.db.readDb();
			if(!db) return;
			return inTransaction(db,()=>{
				const row=db.prepare('UPDATE executor SET configuration=configuration+1 WHERE id=1 AND (? IS NULL OR configuration=?) RETURNING configuration')
					.get(expected??null,expected??null);
				if(!row) return;
				db.prepare("INSERT INTO meta(key,value) VALUES('organizer',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(configuration);
				db.exec(`UPDATE background_jobs SET status=CASE WHEN dispatch_outcome IN ('unknown','received') THEN 'failed' ELSE 'queued' END,
				error=CASE WHEN dispatch_outcome IN ('unknown','received') THEN 'unknown-dispatch' ELSE 'receiver-changed' END,claim_token=NULL
				WHERE status IN ('running','waiting-model') AND kind!='index'`);
				return Number(row.configuration);
			});
		},
		backgroundReceivers: () => ({
			extract: normalizeRecipientBinding(options.background?.resolveReceiver?.()),
			consolidate: normalizeRecipientBinding(options.background?.resolveReceiver?.()),
		}),
		backgroundNotifyRecordsChanged: (ctx, topics) => background.notifyRecordsChanged(ctx, topics),
	};
}

export type { SqliteModule };
