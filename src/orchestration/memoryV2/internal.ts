import { checkConsent, type Routes } from './recipientConsent';
import type { ConversationSnapshot, ConversationStore } from '../../types';
import type { Workspace } from '../workspace';
import type { SqliteModule } from '../knowledge/sqlite';
import { inTransaction, MemoryV2Database } from './db';
import { invalidatePendingDeliveriesInDb } from './grantRows';
import type { MemoryServiceLifetime } from './runtime';
import { entryPolicy } from './grants';
import type { SourceAuthorizer } from './sources';
import {
	MemoryV2Error, type MemoryV2Context, type MemoryV2LibrarySettings, type MemoryV2Record, type MemoryV2Scope,
	type MemoryV2ScopeType, type MemoryV2WorkspaceBinding, type MemoryV2WorkspaceOverride,
} from './types';
import { resolveWorkspaceBinding, conversationScopeKey, taskScopeKey, libraryIdForVault, sha256 } from './scope';
import { rowString } from './rows';
import { normalizeLibrarySettings, normalizeWorkspaceOverride, settingsView } from './settings';

export interface MemoryV2ServiceOptions {
	documentChat?:()=>import('./types').MemoryV2RecipientBinding|undefined;
	wikiDocument?:import('./wikiDocuments').WikiDocumentReader;
	lifetime?: MemoryServiceLifetime;
	destinations?: () => Routes;
	existingOnly?: boolean;
	vaultRoot: string;
	ownerContext: string;
	deviceBinding?: string;
	/** 只读来源适配：传入真实会话存储的 load。 */
	conversations?: Pick<ConversationStore, 'load'> & Partial<Pick<ConversationStore, 'list' | 'getSummary'>>;
	authorizeSource?: SourceAuthorizer;
	sqliteLoader?: () => Promise<SqliteModule | undefined>;
	/** 仅供迁移失败测试注入中断点。 */
	migrationFault?: (stage: string) => void;
	verifyWorkspace?: (workspace: Workspace) => Promise<boolean> | boolean;
	/** 排除、恢复、删除均使已排队查询的原话授权失效。 */
	historyPolicy?: () => string | undefined;
	filterHistoryParts?: (snapshot: ConversationSnapshot, parts: import('../semantic/sources').Part[]) => Promise<import('../semantic/sources').Part[]>;
	now?: () => number;
	/** 第三阶段快速路径的可选本地向量与超时配置（不下载、不联网、不补库）。 */
	quick?: import('./quickTypes').MemoryV2QuickOptions;
	/** 第四阶段深度回忆的模型接收方、发送通道与限额；未配置时深度模式不可用。 */
	deep?: import('./toolTypes').MemoryV2DeepOptions;
	/** 第五阶段后台提取/整理/主题重建的模型接收方、发送通道与限额；未配置时后台模型路径不可用。 */
	background?: import('./backgroundOps').MemoryV2BackgroundOptions;
	/** 当前插件级原文外发许可读取器；只用于与提交授权取交集，不能扩大既有授权。 */
	authorization?: () => { originalTextAuthorized?: boolean; deepOriginalAuthorized?: boolean };
}

export interface MemoryV2Internal {
	options: MemoryV2ServiceOptions;
	ownerContext: string;
	deviceBinding: string;
	db: MemoryV2Database;
	now: () => number;
	libraryId?: Promise<string>;
	conversations?: Pick<ConversationStore, 'load'> & Partial<Pick<ConversationStore, 'list' | 'getSummary'>>;
	authorizeSource?: SourceAuthorizer;
	verifyWorkspace?: (workspace: Workspace) => Promise<boolean> | boolean;
	authorization?: () => { originalTextAuthorized?: boolean; deepOriginalAuthorized?: boolean };
}

export function createInternal(options: MemoryV2ServiceOptions): MemoryV2Internal {
	const deviceBinding = options.deviceBinding ?? options.ownerContext;
	const db = new MemoryV2Database({
		vaultRoot: options.vaultRoot, ownerContext: options.ownerContext, deviceBinding,
		sqliteLoader: options.sqliteLoader, migrationFault: options.migrationFault,
		clock: options.now, existingOnly: options.existingOnly,
	});
	// 只收窄原文转交位。撤销整个 read 用途会把已保存的关联来源也排除。
	options.lifetime?.bindOriginalRevocation(async (main, deep) => {
		if (!main && !deep) return;
		if (!await db.readDb()) return;
		const existing = await db.writeDb();
		inTransaction(existing, () => {
			if (main) existing.prepare('UPDATE grants SET original_text = 0 WHERE owner_context = ? AND original_text = 1').run(options.ownerContext);
			if (deep) existing.prepare('UPDATE grants SET deep_original = 0 WHERE owner_context = ? AND deep_original = 1').run(options.ownerContext);
			invalidatePendingDeliveriesInDb(existing, 'original-text-disabled', options.now?.() ?? Date.now());
		});
	});
	return {
		options, ownerContext: options.ownerContext, deviceBinding, db,
		now: options.now ?? (() => Date.now()),
		conversations: options.conversations,
		authorizeSource: options.authorizeSource,
		verifyWorkspace: options.verifyWorkspace,
		authorization: options.authorization,
	};
}

export async function libraryIdOf(rt: MemoryV2Internal): Promise<string> {
	rt.libraryId ??= libraryIdForVault(rt.options.vaultRoot);
	return rt.libraryId;
}

export function actorOf(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined): string {
	// 退出后的管理操作只能由本次装配持有的关闭上下文发起，旧会话和工具句柄全部失效。
	if (rt.options.lifetime && !rt.options.lifetime.accepts(ctx)) throw new MemoryV2Error('unavailable', '本次记忆服务已退出。');
	const actor = ctx?.actor ?? rt.ownerContext;
	if (actor !== rt.ownerContext) throw new MemoryV2Error('denied', '只有当前本地所有者可以管理记忆。', { reason: 'actor' });
	return actor;
}

/** 每次都按当前真实目录与信任检查核验工作区；目录改名或失效后旧对象不能继续写入。 */
export async function workspaceBindingFor(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined): Promise<MemoryV2WorkspaceBinding | null> {
	if (!ctx) return null;
	const libraryId = await libraryIdOf(rt);
	if (ctx.workspaceBinding) {
		if (ctx.workspaceBinding.libraryId !== libraryId || ctx.workspaceBinding.deviceBinding !== rt.deviceBinding) {
			throw new MemoryV2Error('workspace-unavailable', '工作区绑定与当前笔记库或本地身份不一致。');
		}
		const workspace: Workspace = ctx.workspaceBinding.kind === 'vault-root'
			? { mode: 'vault', path: ctx.workspaceBinding.canonicalPath }
			: { mode: 'directory', path: ctx.workspaceBinding.canonicalPath, device: rt.deviceBinding };
		// 只有已在主库登记且路径、设备、笔记库均一致的可信绑定才可复用；不得凭调用方重建的目录对象通过签名检查。
		const fresh = await resolveWorkspaceBinding({
			vaultRoot: rt.options.vaultRoot, ownerContext: rt.ownerContext, deviceBinding: rt.deviceBinding,
			workspace, libraryId,
		});
		if (fresh.key !== ctx.workspaceBinding.key) {
			throw new MemoryV2Error('workspace-unavailable', '工作区真实位置已变化，需重新核验。');
		}
		const db = await rt.db.readDb();
		const registered = db?.prepare('SELECT canonical_path, device_binding, library_id FROM workspaces WHERE key = ?').get(fresh.key);
		if (!registered
			|| rowString(registered, 'canonical_path') !== fresh.canonicalPath
			|| rowString(registered, 'device_binding') !== fresh.deviceBinding
			|| rowString(registered, 'library_id') !== fresh.libraryId) {
			throw new MemoryV2Error('workspace-unavailable', '工作区绑定尚未经过核验或真实位置已变化。');
		}
		return fresh;
	}
	if (!ctx.workspace) return null;
	return resolveWorkspaceBinding({
		vaultRoot: rt.options.vaultRoot, ownerContext: rt.ownerContext, deviceBinding: rt.deviceBinding,
		workspace: ctx.workspace, libraryId, verifyWorkspace: rt.verifyWorkspace,
	});
}

export async function workspaceKeyOf(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined): Promise<string | null> {
	if (ctx?.conversationKind === 'dialog' && !ctx.workspace && !ctx.workspaceBinding) return null;
	return (await workspaceBindingFor(rt, ctx))?.key ?? null;
}

export interface ResolvedScope {
	scope: MemoryV2Scope;
	bindingWorkspaceKey: string | null;
	conversationId?: string;
	taskId?: string;
	targetVersion?: string;
}

export async function resolveScope(
	rt: MemoryV2Internal,
	ctx: MemoryV2Context | undefined,
	requested: { scope?: MemoryV2Scope; scopeType?: MemoryV2ScopeType } | undefined,
): Promise<ResolvedScope> {
	const type = requested?.scope ? requested.scope.type : requested?.scopeType
		?? (ctx?.conversationKind === 'dialog' && ctx.conversationId ? 'conversation' : 'workspace');
	if (!['personal', 'workspace', 'conversation', 'task'].includes(type)) {
		throw new MemoryV2Error('invalid', '记忆作用范围无效。');
	}
	const binding = ctx?.conversationKind === 'dialog' && !ctx.workspace && !ctx.workspaceBinding ? null : await workspaceBindingFor(rt, ctx);
	const check = (key: string): string => {
		if (requested?.scope && requested.scope.key !== key) {
			throw new MemoryV2Error('invalid', '作用范围编号与当前核验结果不一致。');
		}
		return key;
	};
	if (type === 'personal') return { scope: { type, key: check('personal') }, bindingWorkspaceKey: null, ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}) };
	if (type === 'workspace') {
		if (!binding) throw new MemoryV2Error('workspace-unavailable', '当前工作区无法核验，不能改用库根或个人范围。');
		return { scope: { type, key: check(binding.key) }, bindingWorkspaceKey: binding.key };
	}
	if (!ctx?.conversationId) throw new MemoryV2Error('invalid', '本对话范围需要已提交的会话编号。');
	if (type === 'conversation') {
		const bindingKey = ctx.conversationKind === 'dialog' ? null : binding?.key ?? null;
		const key = conversationScopeKey(ctx.conversationId, bindingKey);
		return { scope: { type, key: check(key) }, bindingWorkspaceKey: bindingKey, conversationId: ctx.conversationId };
	}
	if (!ctx.taskId || !ctx.targetVersion) throw new MemoryV2Error('invalid', '本任务范围需要任务编号与目标版本。');
	const conversationKey = conversationScopeKey(ctx.conversationId, ctx.conversationKind === 'dialog' ? null : binding?.key ?? null);
	const key = taskScopeKey(conversationKey, ctx.taskId, ctx.targetVersion);
	return {
		scope: { type, key: check(key) }, bindingWorkspaceKey: binding?.key ?? null,
		conversationId: ctx.conversationId, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
	};
}

export async function assertContextWritable(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined): Promise<string | null> {
	actorOf(rt, ctx);
	const current = await workspaceKeyOf(rt, ctx);
	actorOf(rt,ctx);
	if (ctx?.managementViewWorkspaceKey !== undefined && ctx.managementViewWorkspaceKey !== current) {
		throw new MemoryV2Error('denied', '跨区管理视图只读，不能写入。', { reason: 'read-only-view' });
	}
	if (ctx?.entry && !entryWriteAllowed(ctx.entry)) {
		throw new MemoryV2Error('denied', '当前入口不能写入记忆。', { reason: 'entry-denied' });
	}
	return current;
}

function entryWriteAllowed(entry: NonNullable<MemoryV2Context['entry']>): boolean {
	const policy = entryPolicy(entry);
	return policy.writeScopes.length > 0 || entry === 'dialog';
}

/** 写入与读取共用的作用域判定：个人层全库共享，工作区、对话、任务都必须匹配当前可信绑定。 */
export function recordScopeAccess(
	db: import('../knowledge/sqlite').SqliteDatabase,
	ctx: MemoryV2Context | undefined,
	record: Pick<MemoryV2Record, 'scope'>,
	currentWorkspaceKey: string | null,
	mode: 'read' | 'write',
): { allowed: boolean; reason?: string } {
	const entry = ctx?.entry;
	if (entry) {
		const policy = entryPolicy(entry);
		const allowedScopes = mode === 'write'
			? (entry === 'dialog' ? [...policy.writeScopes, 'personal'] : policy.writeScopes)
			: [...policy.residentScopes, ...policy.recallScopes, ...policy.writeScopes];
		// 主任务可将工作区写入收窄到本对话。仍需通过下方工作区和对话编号的双重绑定核对。
		const narrowed = mode === 'write' && entry === 'agent' && record.scope.type === 'conversation'
			&& policy.tools.write && policy.residentScopes.includes('conversation') && ctx?.conversationId && currentWorkspaceKey;
		if (!narrowed && !allowedScopes.includes(record.scope.type)) return { allowed: false, reason: 'entry-denied' };
	}
	if (ctx?.managementViewWorkspaceKey !== undefined) {
		const viewKey = ctx.managementViewWorkspaceKey;
		if (record.scope.type === 'personal') return { allowed: true };
		if (record.scope.type === 'workspace') return record.scope.key === viewKey ? { allowed: true } : { allowed: false, reason: 'workspace-mismatch' };
		const binding = db.prepare('SELECT workspace_key, conversation_id, task_id, target_version FROM scope_bindings WHERE scope_type = ? AND scope_key = ?')
			.get(record.scope.type, record.scope.key);
		if (!binding) return { allowed: false, reason: 'scope-unbound' };
		const bound = binding.workspace_key ?? null;
		if (bound !== viewKey) return { allowed: false, reason: 'workspace-mismatch' };
		if (record.scope.type === 'conversation') {
			if (!ctx.conversationId || binding.conversation_id !== ctx.conversationId) return { allowed: false, reason: 'conversation-mismatch' };
		} else {
			if (!ctx.conversationId || binding.conversation_id !== ctx.conversationId
				|| !ctx.taskId || binding.task_id !== ctx.taskId) return { allowed: false, reason: 'task-mismatch' };
			if ((binding.target_version ?? null) !== (ctx.targetVersion ?? null)) return { allowed: false, reason: 'task-changed' };
		}
		if (mode === 'write' && viewKey !== currentWorkspaceKey) return { allowed: false, reason: 'read-only-view' };
		return { allowed: true };
	}
	const effectiveWorkspace = ctx?.conversationKind === 'dialog' ? null : currentWorkspaceKey;
	if (record.scope.type === 'personal') return { allowed: true };
	if (record.scope.type === 'workspace') {
		if (!effectiveWorkspace || record.scope.key !== effectiveWorkspace) return { allowed: false, reason: 'workspace-mismatch' };
		return { allowed: true };
	}
	const binding = db.prepare('SELECT workspace_key, conversation_id, task_id, target_version FROM scope_bindings WHERE scope_type = ? AND scope_key = ?')
		.get(record.scope.type, record.scope.key);
	if (!binding) return { allowed: false, reason: 'scope-unbound' };
	const boundWorkspace = binding.workspace_key ?? null;
	if (boundWorkspace !== effectiveWorkspace) return { allowed: false, reason: 'workspace-mismatch' };
	if (record.scope.type === 'conversation') {
		// 侧聊与子代理沿用主对话的本对话范围；任务范围仍按当前任务核对。
		if (!binding.conversation_id || binding.conversation_id !== (ctx?.scopeConversationId ?? ctx?.conversationId)) {
			return { allowed: false, reason: 'conversation-mismatch' };
		}
		return { allowed: true };
	}
	if (!binding.conversation_id || binding.conversation_id !== ctx?.conversationId
		|| !binding.task_id || binding.task_id !== ctx?.taskId) return { allowed: false, reason: 'task-mismatch' };
	if ((binding.target_version ?? null) !== (ctx?.targetVersion ?? null)) return { allowed: false, reason: 'task-changed' };
	return { allowed: true };
}

export function assertRecordAccess(
	db: import('../knowledge/sqlite').SqliteDatabase,
	ctx: MemoryV2Context | undefined,
	record: Pick<MemoryV2Record, 'scope'>,
	currentWorkspaceKey: string | null,
	mode: 'read' | 'write',
): void {
	const access = recordScopeAccess(db, ctx, record, currentWorkspaceKey, mode);
	if (access.allowed) return;
	if (access.reason === 'read-only-view') throw new MemoryV2Error('denied', '跨区管理视图只读，不能写入。', { reason: 'read-only-view' });
	if (access.reason === 'workspace-mismatch') throw new MemoryV2Error('denied', '不能修改或读取其他工作区的记忆。', { reason: 'workspace-mismatch' });
	if (access.reason === 'conversation-mismatch') throw new MemoryV2Error('denied', '只能访问当前对话范围内的记忆。', { reason: 'conversation-mismatch' });
	if (access.reason === 'task-mismatch' || access.reason === 'task-changed') throw new MemoryV2Error('denied', '只能访问当前任务范围内的记忆。', { reason: 'task-mismatch' });
	if (access.reason === 'entry-denied') throw new MemoryV2Error('denied', '当前入口不能访问该范围的记忆。', { reason: 'entry-denied' });
	throw new MemoryV2Error('denied', '记忆作用范围无法核验。', { reason: access.reason ?? 'scope' });
}

export function registerWorkspace(db: import('../knowledge/sqlite').SqliteDatabase, binding: MemoryV2WorkspaceBinding, now: number, workspace?: Workspace): void {
	const version=workspace?.mode==='directory' && workspace.path===binding.canonicalPath ? workspace.version : undefined;
	db.prepare(`INSERT INTO workspaces(key, kind, canonical_path, device_binding, library_id, created_at,directory_version)
		VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET canonical_path = excluded.canonical_path,
		kind = excluded.kind,directory_version=coalesce(excluded.directory_version,workspaces.directory_version)`)
		.run(binding.key, binding.kind, binding.canonicalPath, binding.deviceBinding, binding.libraryId, now,version??null);
}

export function registerScopeBinding(db: import('../knowledge/sqlite').SqliteDatabase, resolved: ResolvedScope, bindingWorkspaceKey: string | null, binding?: MemoryV2WorkspaceBinding | null): void {
	db.prepare(`INSERT INTO scope_bindings(scope_type, scope_key, workspace_key, conversation_id, task_id, target_version)
		VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(scope_type, scope_key) DO UPDATE SET workspace_key = excluded.workspace_key,
			conversation_id = excluded.conversation_id, task_id = excluded.task_id, target_version = excluded.target_version`)
		.run(resolved.scope.type, resolved.scope.key, bindingWorkspaceKey, resolved.conversationId ?? null, resolved.taskId ?? null, resolved.targetVersion ?? null);
	void binding;
}

export function readLibrarySettings(db: import('../knowledge/sqlite').SqliteDatabase, rt?: MemoryV2Internal): MemoryV2LibrarySettings {
	const row = db.prepare('SELECT values_json FROM settings WHERE scope_key = ?').get('library') as { values_json?: string } | undefined;
	if (!row?.values_json) return normalizeLibrarySettings(undefined);
	try {
		const settings=normalizeLibrarySettings(JSON.parse(row.values_json));
		return rt ? checkConsent(rt,db,settings) : settings;
	} catch { return normalizeLibrarySettings(undefined); }
}

export function readWorkspaceOverride(db: import('../knowledge/sqlite').SqliteDatabase, workspaceKey: string): MemoryV2WorkspaceOverride {
	const row = db.prepare('SELECT values_json FROM settings WHERE scope_key = ?').get('workspace:' + workspaceKey) as { values_json?: string } | undefined;
	if (!row?.values_json) return {};
	try { return normalizeWorkspaceOverride(JSON.parse(row.values_json)); } catch { return {}; }
}

export function settingsConfigVersion(db: import('../knowledge/sqlite').SqliteDatabase): number {
	const rows = db.prepare('SELECT config_version FROM settings').all() as { config_version?: number }[];
	return rows.reduce((max, row) => Math.max(max, Number(row.config_version ?? 0)), 0);
}

export function settingsViewFor(rt: MemoryV2Internal, db: import('../knowledge/sqlite').SqliteDatabase | null, workspaceKey: string | null) {
	const library = db ? readLibrarySettings(db, rt) : normalizeLibrarySettings(undefined);
	const overrides = db && workspaceKey ? readWorkspaceOverride(db, workspaceKey) : {};
	const version = db ? settingsConfigVersion(db) : 0;
	return settingsView(library, overrides, version, workspaceKey ?? undefined);
}

export function assertMasterEnabled(db: import('../knowledge/sqlite').SqliteDatabase): MemoryV2LibrarySettings {
	const library = readLibrarySettings(db);
	if (!library.masterEnabled) throw new MemoryV2Error('denied', '记忆总开关未开启。', { reason: 'master-off' });
	return library;
}

export function metaNumber(db: import('../knowledge/sqlite').SqliteDatabase, key: string): number {
	const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined;
	const value = Number(row?.value ?? 0);
	return Number.isFinite(value) ? value : 0;
}

export function setMetaNumber(db: import('../knowledge/sqlite').SqliteDatabase, key: string, value: number): void {
	db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
		.run(key, String(value));
}

export function normalizeSummary(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

export function titleFromContent(summary: string, body: string, title?: string): string {
	const explicit = typeof title === 'string' ? title.trim() : '';
	if (explicit) return explicit;
	const source = body.trim() || summary.trim();
	return (source.split(/\r?\n/u)[0] ?? '').trim().slice(0, 120) || summary.trim().slice(0, 120);
}

export function contentHashes(summary: string, body: string, conditions = '', title = ''): string[] {
	return [
		sha256('scribe-memory-v2-content\0' + JSON.stringify([summary.trim(), body.trim(), conditions.trim(), title.trim()])),
		sha256('scribe-memory-v2-content-short\0' + summary.trim()),
	];
}

export function isScopeVisibleInContext(record: MemoryV2Record, ctx: MemoryV2Context | undefined, info: {
	workspaceKey: string | null; entry: import('./types').MemoryV2EntryKind; binding?: { conversationId?: string; taskId?: string };
}): boolean {
	if (record.scope.type === 'personal') return true;
	const policy = entryPolicy(info.entry);
	if (record.scope.type === 'workspace') return (record.scope.key === info.workspaceKey && (policy.residentScopes.includes('workspace') || policy.recallScopes.includes('workspace')));
	if (record.scope.type === 'conversation') {
		if (info.binding?.conversationId === undefined || info.binding.conversationId !== ctx?.conversationId) return false;
		const expectedKey = conversationScopeKey(info.binding.conversationId, ctx?.conversationKind === 'dialog' ? null : info.workspaceKey ?? null);
		return record.scope.key === expectedKey;
	}
	return false;
}

export function recordIsWritableByContext(db: import('../knowledge/sqlite').SqliteDatabase, rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, record: MemoryV2Record, currentWorkspaceKey: string | null): void {
	void rt;
	assertRecordAccess(db, ctx, record, currentWorkspaceKey, 'write');
}
