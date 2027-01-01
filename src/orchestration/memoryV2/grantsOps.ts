import { currentRoute, routeDigest } from './recipientConsent';
import { randomUUID } from 'node:crypto';
import { databaseVersion, inTransaction, MEMORY_V2_SCHEMA_VERSION } from './db';
import {
	actorOf, assertContextWritable, libraryIdOf, readLibrarySettings, workspaceBindingFor, workspaceKeyOf,
} from './internal';
import {
	entryPolicy, evaluateGrantPure, emptyPurposeGrants, historyRunEligibility, narrowPurposes,
	normalizeRecipientBinding, recipientMatches, type MemoryV2FeatureSwitches,
} from './grants';
import {
	clearModelAuthorizationsInDb, getGrantRow, invalidatePendingDeliveriesInDb, listGrantRows, mapGrantRow, revokeAllGrantsInDb,
} from './grantRows';
import { rowNumber, rowString } from './rows';
import { mapLimit, SOURCE_CONCURRENCY } from './sourceConcurrency';
import { markRecordVerification } from './invalidation';
import { resolveWorkspaceBinding, sha256, targetVersionOf } from './scope';
import { describeSource, legacySourceRef, runExplicitlyDeniesMemory, sourceGrantBinding } from './sources';
import { projectEvidence } from './backgroundEvidence';
import { backgroundSystemPrompt, renderBackgroundUserMessage, protocolInputBytes } from './backgroundContract';
import { entryForRequest } from './capture';
import type { MemoryV2Internal } from './internal';
import { MemoryV2Error, type MemoryV2CaptureGrantInput, type MemoryV2Context, type MemoryV2EntryKind, type MemoryV2GrantEvaluation,
	type MemoryV2GrantEvaluationInput, type MemoryV2HistoryPreview, type MemoryV2HistoryPreviewInput, type MemoryV2Purpose,
	type MemoryV2PurposeGrant, type MemoryV2RebindPreview, type MemoryV2RebindResult, type MemoryV2RecipientBinding,
	type MemoryV2TaskGrant,
} from './types';

const purposesOrder: MemoryV2Purpose[] = ['read', 'tool-write', 'auto-extract', 'consolidate', 'deep'];
const pendingRebinds = new WeakMap<MemoryV2Internal, MemoryV2RebindPreview & { fromLibraryId: string }>();

function grantRowFrom(input: MemoryV2TaskGrant): (string | number | null)[] {
	return [
		input.id, input.ownerContext, input.libraryId, input.workspaceKey, input.conversationId,
		input.conversationKind ?? null, input.entry, input.taskId ?? null, input.targetVersion,
		JSON.stringify(input.sourceVersions), JSON.stringify(input.purposes), input.recipient ? JSON.stringify(input.recipient) : null,
		input.capturedBy, input.capturedAt, input.parentGrantId ?? null,
		input.revokedAt ?? null, input.revocation ? JSON.stringify(input.revocation) : null,
		input.batch ? JSON.stringify(input.batch) : null,
		input.originalText === true ? 1 : 0, input.deepOriginal === true ? 1 : 0,
	];
}

function effectivePurposesOfGrant(grant: MemoryV2TaskGrant): Record<MemoryV2Purpose, MemoryV2PurposeGrant> {
	const result = {} as Record<MemoryV2Purpose, MemoryV2PurposeGrant>;
	const revoked = grant.revocation;
	const revokedAll = grant.revokedAt !== undefined && (!revoked || revoked.purposes === 'all');
	const revokedSet = new Set<MemoryV2Purpose>(grant.revokedAt !== undefined && revoked && revoked.purposes !== 'all' ? revoked.purposes : []);
	for (const purpose of purposesOrder) {
		const raw = grant.purposes[purpose] ?? { decision: 'missing', reason: 'grant-missing' };
		result[purpose] = revokedAll || revokedSet.has(purpose)
			? { decision: 'denied', reason: 'revoked', ...(raw.recipient ? { recipient: raw.recipient } : {}) }
			: { ...raw };
	}
	return result;
}

export interface GrantRunBinding {
	id: string;
	conversationId?: string;
	taskId?: string;
	entry: MemoryV2EntryKind;
	targetVersion: string;
	workspaceKey?: string | null;
}

function purposeDenialOf(stored: MemoryV2TaskGrant, purpose: MemoryV2Purpose): string | undefined {
	const item = stored.purposes[purpose];
	if (!item) return 'grant-missing';
	if (item.decision === 'allowed') return undefined;
	if (item.decision === 'denied') return item.reason === 'revoked' ? 'grant-revoked' : 'grant-denied';
	return 'grant-missing';
}

/** 以数据库授权记录为准核对用途决定、任务/会话/入口/目标/工作区归属与上级授权链；快照声明只能比对不能覆盖。 */
export function grantBindingDenied(db: import('../knowledge/sqlite').SqliteDatabase | null, bindings: readonly GrantRunBinding[],
	purpose: MemoryV2Purpose, ownerContext: string, libraryId: string, options: { requireReadAllowed?: boolean } = {}): string | undefined {
	if (!bindings.length) return undefined;
	if (!db) return 'grant-unavailable';
	for (const binding of bindings) {
		const denied = singleGrantBindingDenied(db, binding, purpose, ownerContext, libraryId, options);
		if (denied) return denied;
	}
	return undefined;
}

function singleGrantBindingDenied(db: import('../knowledge/sqlite').SqliteDatabase, binding: GrantRunBinding, purpose: MemoryV2Purpose,
	ownerContext: string, libraryId: string, options: { requireReadAllowed?: boolean }): string | undefined {
	let currentId: string | undefined = binding.id;
	const visited = new Set<string>();
	while (currentId) {
		if (visited.has(currentId)) return 'grant-cycle';
		visited.add(currentId);
		const row = db.prepare('SELECT * FROM grants WHERE id = ?').get(currentId);
		if (!row) return 'grant-missing';
		const stored = mapGrantRow(row);
		const historyBatch = stored.capturedBy === 'history-batch' && stored.entry === 'extract' && Boolean(stored.batch);
		if (stored.ownerContext !== ownerContext || stored.libraryId !== libraryId) return 'grant-binding-mismatch';
		if (stored.entry !== binding.entry) return 'grant-binding-mismatch';
		if (historyBatch) {
			if (!stored.batch?.items?.some(item => item.conversationId === binding.conversationId && item.taskId === binding.taskId
				&& item.versionFingerprint?.trim() && stored.sourceVersions.includes(item.versionFingerprint))) return 'grant-binding-mismatch';
		} else {
			if ((stored.conversationId ?? '') !== (binding.conversationId ?? '')) return 'grant-binding-mismatch';
			if ((stored.taskId ?? '') !== (binding.taskId ?? '')) return 'grant-binding-mismatch';
			if (stored.targetVersion !== binding.targetVersion) return 'grant-binding-mismatch';
		}
		if (binding.workspaceKey !== undefined && (stored.workspaceKey ?? null) !== (binding.workspaceKey ?? null)) return 'grant-binding-mismatch';
		const purposeDenied = purposeDenialOf(stored, purpose);
		if (purposeDenied) return purposeDenied;
		if (options.requireReadAllowed && purpose !== 'read' && !historyBatch) {
			const readDenied = purposeDenialOf(stored, 'read');
			if (readDenied) return readDenied;
		}
		currentId = stored.parentGrantId;
	}
	return undefined;
}

function historyGrantDenied(db: import('../knowledge/sqlite').SqliteDatabase, run: unknown, conversationId: string,
	workspaceKey: string, ownerContext: string, libraryId: string): string | undefined {
	const binding = sourceGrantBinding(run as Parameters<typeof sourceGrantBinding>[0], conversationId);
	if (!binding) return undefined;
	return grantBindingDenied(db, [{ ...binding, workspaceKey }], 'auto-extract', ownerContext, libraryId, { requireReadAllowed: true });
}

function recipientConstraint(purposes: Record<MemoryV2Purpose, MemoryV2PurposeGrant>, grant: MemoryV2TaskGrant,
	actualByPurpose: Partial<Record<MemoryV2Purpose, MemoryV2RecipientBinding | undefined>>, fallback: MemoryV2RecipientBinding | undefined): void {
	for (const purpose of purposesOrder) {
		if (purposes[purpose].decision !== 'allowed' || ['auto-extract','consolidate'].includes(purpose)) continue;
		const expected = purposes[purpose].recipient ?? grant.recipient;
		const actual = purpose === 'deep' ? (actualByPurpose.deep ?? fallback)
			: purpose === 'auto-extract' ? (actualByPurpose['auto-extract'] ?? fallback)
				: purpose === 'consolidate' ? (actualByPurpose.consolidate ?? fallback)
					: (actualByPurpose.read ?? fallback);
		if (!expected || !actual || !recipientMatches(expected, actual)) {
			purposes[purpose] = { decision: 'denied', reason: expected ? 'recipient-changed' : 'recipient-missing' };
		}
	}
}

/** 插话收窄父任务后把收窄结果持久作用于整条父级授权链，重启、后续插话和学习都不能再靠旧授权扩权。 */
function persistParentNarrowing(db: import('../knowledge/sqlite').SqliteDatabase, parent: MemoryV2TaskGrant,
	childPurposes: Record<MemoryV2Purpose, MemoryV2PurposeGrant>, now: number): void {
	let current: MemoryV2TaskGrant | undefined = parent;
	const visited = new Set<string>();
	while (current && !visited.has(current.id)) {
		visited.add(current.id);
		const parentEffective = effectivePurposesOfGrant(current);
		const toRevoke = purposesOrder.filter(purpose => parentEffective[purpose].decision === 'allowed'
			&& childPurposes[purpose].decision !== 'allowed');
		if (toRevoke.length) {
			const previous = current.revocation;
			let merged: MemoryV2Purpose[] | 'all' = toRevoke;
			if (previous) {
				if (previous.purposes === 'all') merged = 'all';
				else merged = [...new Set([...previous.purposes, ...toRevoke])];
			}
			const revocation = { purposes: merged, reason: previous?.reason ?? 'narrowed-by-steer', at: now };
			db.prepare('UPDATE grants SET revoked_at = COALESCE(revoked_at, ?), revocation_json = ? WHERE id = ?')
				.run(now, JSON.stringify(revocation), current.id);
		}
		current = current.parentGrantId ? getGrantRow(db, current.parentGrantId) : undefined;
	}
}

function entryRestrictiveness(entry: MemoryV2TaskGrant['entry']): number {
	const policy = entryPolicy(entry);
	return policy.residentScopes.length * 2 + policy.recallScopes.length + policy.writeScopes.length
		+ (policy.tools.query ? 2 : 0) + (policy.tools.write ? 2 : 0)
		+ (policy.deepAllowed ? 4 : 0) + (policy.autoLearnAllowed ? 4 : 0);
}

function stricterEntry(requested: MemoryV2TaskGrant['entry'], request: MemoryV2CaptureGrantInput['request']): MemoryV2TaskGrant['entry'] {
	const derived = entryForRequest(request as never);
	const requestedScore = entryRestrictiveness(requested);
	const derivedScore = entryRestrictiveness(derived);
	if (derivedScore < requestedScore) return derived;
	if (requestedScore < derivedScore) return requested;
	return requested === 'agent' && derived !== 'agent' ? derived : requested;
}

export function historyPolicy(rt: MemoryV2Internal, db: import('../knowledge/sqlite').SqliteDatabase): string | undefined {
	const settings = readLibrarySettings(db);
	if (!settings.masterEnabled || !settings.historyEnabled || !rt.authorizeSource || !rt.conversations?.list) return;
	const sources = rt.options.historyPolicy?.();
	if (rt.options.historyPolicy && !sources) return;
	const version = rowString(db.prepare("SELECT value FROM meta WHERE key='history-policy-version'").get(), 'value');
	return sha256(JSON.stringify([version, settings.historyArchived, sources]));
}

export async function captureGrant(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2CaptureGrantInput): Promise<MemoryV2TaskGrant> {
	actorOf(rt, ctx);
	const libraryId = await libraryIdOf(rt);
	const effectiveEntry = stricterEntry(input.entry, input.request);
	let binding = null;
	if (effectiveEntry !== 'dialog') {
		if (input.workspace) {
			binding = await resolveWorkspaceBinding({
				vaultRoot: rt.options.vaultRoot, ownerContext: rt.ownerContext, deviceBinding: rt.deviceBinding,
				workspace: input.workspace, libraryId, verifyWorkspace: rt.verifyWorkspace,
			});
		} else {
			binding = await workspaceBindingFor(rt, ctx);
		}
		if (input.workspaceKey && binding && input.workspaceKey !== binding.key) {
			throw new MemoryV2Error('denied', '授权工作区与当前核验结果不一致。', { reason: 'workspace-mismatch' });
		}
		if (input.workspaceKey && !binding) {
			throw new MemoryV2Error('workspace-unavailable', '工作区尚未核验，不能绑定授权。');
		}
	}
	const workspaceKey = effectiveEntry === 'dialog' ? null : (binding?.key ?? input.workspaceKey ?? null);
	const workspaceKind: 'vault-root' | 'directory' | undefined = effectiveEntry === 'dialog' ? undefined : (input.workspaceKind ?? binding?.kind);
	const conversationId = input.request.conversationId || ctx?.conversationId || '';
	const conversationKind: 'dialog' | undefined = input.request.conversationKind === 'dialog' ? 'dialog' : undefined;
	const recipient = normalizeRecipientBinding(input.recipient ?? ctx?.recipient);
	const deepRecipient = normalizeRecipientBinding(input.deepRecipient);
	const extractRecipient = normalizeRecipientBinding(input.extractRecipient) ?? recipient;
	const consolidateRecipient = normalizeRecipientBinding(input.consolidateRecipient) ?? recipient;
	const actualByPurpose: Partial<Record<MemoryV2Purpose, MemoryV2RecipientBinding | undefined>> = {
		read: recipient, 'tool-write': recipient, 'auto-extract': extractRecipient, consolidate: consolidateRecipient, deep: deepRecipient,
	};
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const settings = readLibrarySettings(db,rt);
		const policy = entryPolicy(effectiveEntry);
		const requestDisabled = input.request.memoryV2Disabled === true;
		const allow = (value?: MemoryV2RecipientBinding): MemoryV2PurposeGrant => ({ decision: 'allowed', ...(value ? { recipient: value } : {}) });
		const deny = (reason: string): MemoryV2PurposeGrant => ({ decision: 'denied', reason });
		const missing = (reason: string): MemoryV2PurposeGrant => ({ decision: 'missing', reason });
		const rejectAll = (reason: string, decision: 'denied' | 'missing' = 'denied') => {
			const purposes = {} as Record<MemoryV2Purpose, MemoryV2PurposeGrant>;
			for (const purpose of purposesOrder) purposes[purpose] = decision === 'missing' ? missing(reason) : deny(reason);
			return purposes;
		};
		const parentId = input.parentGrantId ?? input.parentGrant?.id;
		let purposes: Record<MemoryV2Purpose, MemoryV2PurposeGrant>;
		if ((input.capturedBy === 'steer'||effectiveEntry==='subagent') && !parentId) {
			purposes = rejectAll('missing-parent-grant', 'missing');
		} else if (input.capturedBy === 'steer' && input.queueGrantMissing) {
			purposes = rejectAll('missing-queue-grant');
		} else if (!settings.masterEnabled) {
			purposes = rejectAll('master-off');
		} else if (requestDisabled) {
			purposes = rejectAll('request-disabled');
		} else {
			const deepAuth = (!rt.options.lifetime && input.deepAuthorized === true) ||
				(settings.deepEnabled && settings.deepAuthorized && input.deepAuthorized !== false &&
				(!rt.options.lifetime || routeDigest(deepRecipient)===currentRoute(rt,'deep')));
			purposes = {
				read: policy.residentScopes.length || policy.recallScopes.length
					? (recipient ? allow(recipient) : deny('recipient-missing')) : deny('entry-denied'),
				'tool-write': policy.tools.write
					? (recipient ? allow(recipient) : deny('recipient-missing')) : deny('entry-denied'),
				'auto-extract': policy.autoLearnAllowed ? allow() : deny('entry-denied'),
				consolidate: policy.autoLearnAllowed ? allow() : deny('entry-denied'),
				deep: policy.deepAllowed
					? (deepAuth ? (deepRecipient ? allow(deepRecipient) : deny('recipient-missing')) : deny('not-enabled')) : deny('entry-denied'),
			};
		}
		// 等待工作区或数据库期间可能已撤权，旧界面传入的许可不得在撤权事务之后重新出现。
		actorOf(rt, ctx);
		const live = rt.authorization?.();
		// 原话检索只属于主 Agent 入口；侧聊与子代理虽可查询，也不检索聊天原话。
		let originalText = input.originalTextAuthorized === true && effectiveEntry === 'agent' && policy.tools.query
			&& (!rt.authorization || live?.originalTextAuthorized === true);
		let deepOriginal = input.deepOriginalAuthorized === true && policy.deepAllowed
			&& (!rt.authorization || live?.deepOriginalAuthorized === true);
		let taskId = input.taskId ?? ctx?.taskId;
		let targetVersion = input.targetVersion ?? targetVersionOf(input.request);
		let conversationOut = conversationId;
		let conversationKindOut = conversationKind;
		let entryOut = effectiveEntry;
		let sourceVersions = input.sourceVersions ?? [];
		let history = effectiveEntry === 'agent' && workspaceKey && originalText ? historyPolicy(rt, db) : undefined;
		let cutoff = rt.now();
		const restrictHistory = (prior: MemoryV2TaskGrant) => {
			const upper = prior.purposes.read.history;
			if (!upper || upper.policy !== history) history = undefined;
			else cutoff = Math.min(cutoff, upper.cutoff);
		};
		const extraIds = [...(input.narrowGrantIds ?? [])];
		let parentRowForNarrowing: MemoryV2TaskGrant | undefined;
		if (parentId) {
			const ancestry: MemoryV2TaskGrant[] = [];
			const seen = new Set<string>();
			let cursor: string | undefined = parentId;
			while (cursor && !seen.has(cursor)) {
				seen.add(cursor);
				const ancestor = getGrantRow(db, cursor);
				if (!ancestor) { ancestry.length = 0; break; }
				ancestry.push(ancestor);
				cursor = ancestor.parentGrantId;
			}
			if (cursor && seen.has(cursor)) ancestry.length = 0;
			if (!ancestry.length) {
				purposes = rejectAll('missing-parent-grant', 'missing');
			} else {
				parentRowForNarrowing = ancestry[0];
				if(effectiveEntry==='subagent'&&input.capturedBy!=='steer') {
					const source=input.request.subagentMemory as {parentGrantId?:unknown;conversationId?:unknown}|undefined;
					const parent=ancestry[0]!;
					if(!source||source.parentGrantId!==parent.id||source.conversationId!==parent.conversationId||
						parent.workspaceKey!==workspaceKey||parent.taskId!==input.request.subagentCallerTaskId||
						(ctx?.scopeConversationId&&ctx.scopeConversationId!==parent.conversationId)) purposes=rejectAll('parent-mismatch');
				}
				// 整条父级链只允许收窄：逐级取交集并核对绑定，不能只看直接父授权。
				for (const ancestor of ancestry) {
					const chain = effectivePurposesOfGrant(ancestor);
					purposes = narrowPurposes(chain, purposes);
					recipientConstraint(purposes, ancestor, actualByPurpose, recipient);
					restrictHistory(ancestor);
					if (ancestor.originalText !== true) originalText = false;
					if (ancestor.deepOriginal !== true) deepOriginal = false;
					if (input.capturedBy === 'steer') {
						if ((ancestor.workspaceKey ?? null) !== (workspaceKey ?? null)) purposes = rejectAll('workspace-changed');
						if (ancestor.taskId && taskId && ancestor.taskId !== taskId) purposes = rejectAll('task-changed');
						if (ancestor.entry !== entryOut) purposes = rejectAll('entry-changed');
					}
				}
				if (input.capturedBy === 'steer') {
					const parent = ancestry[0]!;
					// 子输入继承父任务的作用域与目标版本，只可能更窄。
					taskId = taskId ?? parent.taskId;
					targetVersion = parent.targetVersion || targetVersion;
					conversationOut = parent.conversationId || conversationOut;
					conversationKindOut = parent.conversationKind;
					entryOut = parent.entry;
					sourceVersions = input.sourceVersions ?? parent.sourceVersions;
				}
			}
		}
		for (const extraId of extraIds) {
			if (!extraId || extraId === parentId) continue;
			const extra = getGrantRow(db, extraId);
			if (!extra) { purposes = rejectAll('missing-parent-grant', 'missing'); break; }
			const extraPurposes = effectivePurposesOfGrant(extra);
			purposes = narrowPurposes(extraPurposes, purposes);
			recipientConstraint(purposes, extra, actualByPurpose, recipient);
			restrictHistory(extra);
			if (extra.originalText !== true) originalText = false;
			if (extra.deepOriginal !== true) deepOriginal = false;
			if ((extra.workspaceKey ?? null) !== (workspaceKey ?? null)) purposes = rejectAll('workspace-changed');
			if (extra.taskId && taskId && extra.taskId !== taskId) purposes = rejectAll('task-changed');
		}
		const now = rt.now();
		if (input.capturedBy === 'steer' && parentRowForNarrowing) {
			persistParentNarrowing(db, parentRowForNarrowing, purposes, now);
		}
		if (history && originalText && purposes.read.decision === 'allowed') {
			purposes.read = { ...purposes.read, history: { policy: history, cutoff: Math.min(now, cutoff) } };
		} else if (purposes.read.history) {
			delete purposes.read.history;
		}
		const grantCore = {
			version: 1 as const, ownerContext: rt.ownerContext, libraryId, workspaceKey,
			...(workspaceKind ? { workspaceKind } : {}), conversationId: conversationOut,
			...(conversationKindOut ? { conversationKind: conversationKindOut } : {}),
			entry: entryOut, ...(taskId ? { taskId } : {}), targetVersion, sourceVersions,
			...(recipient ? { recipient } : {}), purposes,
			...(originalText ? { originalText: true } : {}), ...(deepOriginal ? { deepOriginal: true } : {}),
		};
		// 每次独立输入生成唯一编号，相同文字重复提交不会复用上一任务的授权。
		const id = 'g_' + sha256('scribe-memory-v2-grant\0' + JSON.stringify([
			grantCore, input.capturedBy, parentId ?? null, randomUUID(),
		])).slice(0, 24);
		const grant: MemoryV2TaskGrant = {
			...grantCore, id, capturedBy: input.capturedBy, capturedAt: now,
			...(parentId ? { parentGrantId: parentId } : {}),
		};
		db.prepare(`INSERT OR IGNORE INTO grants(id, owner_context, library_id, workspace_key, conversation_id, conversation_kind,
			entry, task_id, target_version, source_versions_json, purposes_json, recipient_json, captured_by, captured_at,
			parent_grant_id, revoked_at, revocation_json, batch_json, original_text, deep_original)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(...grantRowFrom(grant));
		return getGrantRow(db, id) ?? grant;
	});
}

export async function getGrant(rt: MemoryV2Internal, id: string): Promise<MemoryV2TaskGrant | undefined> {
	const db = await rt.db.readDb();
	return db ? getGrantRow(db, id) : undefined;
}

export async function listGrants(rt: MemoryV2Internal): Promise<MemoryV2TaskGrant[]> {
	const db = await rt.db.readDb();
	return db ? listGrantRows(db) : [];
}

async function sourceIdsForRevokedGrant(rt: MemoryV2Internal, grantId: string): Promise<string[]> {
	const db = await rt.db.readDb();
	const conversations = rt.conversations;
	if (!db || !conversations) return [];
	const rows = db.prepare("SELECT id, conversation_id, task_id, kind FROM sources WHERE kind != 'manual' AND conversation_id IS NOT NULL AND status = 'active'").all() as { id?: string; conversation_id?: string; task_id?: string; kind?: string }[];
	const byConversation = new Map<string, typeof rows>();
	for (const row of rows) {
		const conversationId = typeof row.conversation_id === 'string' ? row.conversation_id : '';
		if (!conversationId) continue;
		const list = byConversation.get(conversationId) ?? [];
		list.push(row);
		byConversation.set(conversationId, list);
	}
	const affected = await mapLimit([...byConversation], SOURCE_CONCURRENCY, async ([conversationId, list]) => {
		let snapshot;
		try { snapshot = await conversations.load(conversationId); } catch { return []; }
		const revokedTasks = new Set<string>();
		for (const run of snapshot.runs as unknown as { state: { taskId: string }; request?: { memoryV2Grant?: { id?: string } } }[]) {
			if (run.request?.memoryV2Grant?.id === grantId) revokedTasks.add(run.state.taskId);
		}
		if (!revokedTasks.size) return [];
		const ids: string[] = [];
		for (const row of list) {
			const id = typeof row.id === 'string' ? row.id : '';
			if (!id) continue;
			const taskId = typeof row.task_id === 'string' ? row.task_id : '';
			if (taskId ? revokedTasks.has(taskId) : row.kind === 'conversation') ids.push(id);
		}
		return ids;
	});
	return affected.flat();
}

export async function revokeGrant(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: { grantId: string; purposes?: MemoryV2Purpose[]; reason?: string }): Promise<MemoryV2TaskGrant> {
	actorOf(rt, ctx);
	const candidates = await sourceIdsForRevokedGrant(rt, input.grantId);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const row = db.prepare('SELECT revoked_at, revocation_json FROM grants WHERE id = ?').get(input.grantId);
		if (!row) throw new MemoryV2Error('not-found', '找不到任务授权记录。');
		const now = rt.now();
		const requested = input.purposes?.length ? input.purposes : 'all';
		let previous: MemoryV2TaskGrant['revocation'];
		try {
			const parsed: unknown = JSON.parse(rowString(row, 'revocation_json') || 'null');
			if (parsed && typeof parsed === 'object') previous = parsed as MemoryV2TaskGrant['revocation'];
		} catch { previous = undefined; }
		let merged: MemoryV2Purpose[] | 'all' = requested;
		if (previous) {
			if (previous.purposes === 'all' || requested === 'all') merged = 'all';
			else merged = [...new Set([...previous.purposes, ...requested])];
		}
		const revocation = { purposes: merged, reason: input.reason ?? 'revoked', at: now };
		db.prepare('UPDATE grants SET revoked_at = COALESCE(revoked_at, ?), revocation_json = ? WHERE id = ?')
			.run(now, JSON.stringify(revocation), input.grantId);
		invalidatePendingDeliveriesInDb(db, input.reason ?? 'revoked', now);
		const affectsSources = merged === 'all' || merged.includes('read') || merged.includes('auto-extract');
		if (affectsSources && candidates.length) {
			const placeholders = candidates.map(() => '?').join(',');
			db.prepare(`UPDATE sources SET status = 'excluded', block_reason = 'grant-revoked', verified_at = ? WHERE id IN (${placeholders})`)
				.run(now, ...candidates);
			const recordRows = db.prepare(`SELECT DISTINCT rs.record_id FROM record_sources rs JOIN records r ON r.id = rs.record_id
				AND rs.version = r.current_version WHERE rs.source_id IN (${placeholders})`).all(...candidates) as { record_id?: string }[];
			for (const record of recordRows) {
				const recordId = typeof record.record_id === 'string' ? record.record_id : '';
				if (recordId) markRecordVerification(db, recordId, 'invalid', 'grant-revoked', now, true);
			}
		}
		return getGrantRow(db, input.grantId)!;
	});
}

export async function revokeAll(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, reason: string): Promise<number> {
	actorOf(rt, ctx);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const now = rt.now();
		const count = revokeAllGrantsInDb(db, reason, now);
		invalidatePendingDeliveriesInDb(db, reason, now);
		return count;
	});
}

export async function bindGrantTask(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, grantId: string, taskId: string, options: { workspaceKey?: string | null } = {}): Promise<MemoryV2TaskGrant> {
	actorOf(rt, ctx);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const existing = getGrantRow(db, grantId);
		if (!existing) throw new MemoryV2Error('not-found', '找不到任务授权记录。');
		if (existing.taskId && existing.taskId !== taskId) {
			throw new MemoryV2Error('conflict', '授权已绑定到另一个任务。', { taskId: existing.taskId });
		}
		let workspaceKey = existing.workspaceKey;
		if (options.workspaceKey) {
			if (existing.workspaceKey && existing.workspaceKey !== options.workspaceKey) {
				throw new MemoryV2Error('conflict', '授权已绑定到另一个工作区。', { workspaceKey: existing.workspaceKey });
			}
			workspaceKey = options.workspaceKey;
		}
		// 补齐任务与工作区绑定，不改变任何用途决定，保留既有拒绝与撤销。
		db.prepare('UPDATE grants SET task_id = ?, workspace_key = ? WHERE id = ?').run(taskId, workspaceKey, grantId);
		return getGrantRow(db, grantId)!;
	});
}

export async function bindGrantWorkspace(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, grantId: string, workspaceKey: string | null): Promise<MemoryV2TaskGrant> {
	actorOf(rt, ctx);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const existing = getGrantRow(db, grantId);
		if (!existing) throw new MemoryV2Error('not-found', '找不到任务授权记录。');
		if (workspaceKey !== null) {
			if (existing.workspaceKey && existing.workspaceKey !== workspaceKey) {
				throw new MemoryV2Error('conflict', '授权已绑定到另一个工作区。', { workspaceKey: existing.workspaceKey });
			}
			if (!existing.workspaceKey) db.prepare('UPDATE grants SET workspace_key = ? WHERE id = ?').run(workspaceKey, grantId);
		}
		return getGrantRow(db, grantId)!;
	});
}

export async function bindGrantSources(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, grantId: string, sourceVersions: string[]): Promise<MemoryV2TaskGrant> {
	actorOf(rt, ctx);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const result = db.prepare('UPDATE grants SET source_versions_json = ? WHERE id = ?').run(JSON.stringify(sourceVersions), grantId);
		if (!Number(result.changes)) throw new MemoryV2Error('not-found', '找不到任务授权记录。');
		return getGrantRow(db, grantId)!;
	});
}

function featureSwitchesOf(settings: ReturnType<typeof readLibrarySettings>): MemoryV2FeatureSwitches {
	return {
		deepEnabled: settings.deepEnabled, deepAuthorized: settings.deepAuthorized,
	};
}

function missingEvaluation(entry: MemoryV2GrantEvaluation['entry'], reason: string): MemoryV2GrantEvaluation {
	const purposes = {} as Record<MemoryV2Purpose, MemoryV2GrantEvaluation['purposes'][MemoryV2Purpose]>;
	for (const purpose of purposesOrder) purposes[purpose] = { allowed: false, state: 'missing', reason };
	return { state: 'missing', purposes, scopes: { resident: [], recall: [], write: [] }, tools: { query: false, write: false }, deep: false, deepOriginal: false, originalText: false, autoLearn: false, entry };
}

function finalizeEvaluation(evaluation: MemoryV2GrantEvaluation, purposes: Record<MemoryV2Purpose, MemoryV2GrantEvaluation['purposes'][MemoryV2Purpose]>, entry: MemoryV2GrantEvaluation['entry']): MemoryV2GrantEvaluation {
	const policy = entryPolicy(entry);
	const anyAllowed = purposesOrder.some(purpose => purposes[purpose]?.allowed === true);
	return {
		...evaluation,
		state: anyAllowed ? 'allowed' : (evaluation.state === 'allowed' ? 'denied' : evaluation.state),
		purposes,
		scopes: {
			resident: purposes.read?.allowed ? [...policy.residentScopes] : [],
			recall: purposes.read?.allowed ? [...policy.recallScopes] : [],
			write: purposes['tool-write']?.allowed ? [...policy.writeScopes] : [],
		},
		tools: { query: policy.tools.query && Boolean(purposes.read?.allowed), write: policy.tools.write && Boolean(purposes['tool-write']?.allowed) },
		deep: policy.deepAllowed && Boolean(purposes.deep?.allowed),
		deepOriginal: evaluation.deepOriginal && policy.deepAllowed && Boolean(purposes.deep?.allowed),
		originalText: evaluation.originalText && Boolean(purposes.read?.allowed),
		autoLearn: policy.autoLearnAllowed && Boolean(purposes['auto-extract']?.allowed),
	};
}

/** 上级授权按保存时的入口、会话、任务、工作区与各用途接收方判定；身份与库仍取当前值。 */
function storedBindingOf(grant: MemoryV2TaskGrant, defaults: Parameters<typeof evaluateStoredGrant>[3],
	current: NonNullable<MemoryV2GrantEvaluationInput['current']>) {
	const bound = (purpose: MemoryV2Purpose) => grant.purposes[purpose]?.recipient ?? grant.recipient;
	const binding = {
		entry: grant.entry, conversationId: grant.conversationId, ...(grant.taskId ? { taskId: grant.taskId } : {}),
		targetVersion: grant.targetVersion, workspaceKey: grant.workspaceKey ?? null,
	};
	return {
		defaults: { ownerContext: defaults.ownerContext, libraryId: defaults.libraryId, ...binding },
		current: {
			...binding, recipient: bound('read'), deepRecipient: bound('deep'), extractRecipient: bound('auto-extract'),
			consolidateRecipient: bound('consolidate'), masterEnabled: current.masterEnabled,
		},
	};
}

function evaluateStoredGrant(db: import('../knowledge/sqlite').SqliteDatabase, grantId: string,
	current: NonNullable<MemoryV2GrantEvaluationInput['current']>,
	defaults: { ownerContext: string; libraryId: string; entry: MemoryV2GrantEvaluation['entry']; workspaceKey: string | null; conversationId?: string; taskId?: string; targetVersion?: string },
	master: boolean, features: MemoryV2FeatureSwitches, visited: Set<string>, ancestor = false): MemoryV2GrantEvaluation {
	if (visited.has(grantId)) return missingEvaluation(defaults.entry, 'grant-cycle');
	visited.add(grantId);
	const row = db.prepare('SELECT * FROM grants WHERE id = ?').get(grantId);
	if (!row) return missingEvaluation(defaults.entry, 'grant-not-found');
	const stored = mapGrantRow(row);
	// 当前任务按实时上下文判定；上级授权按各自保存的绑定与接收方判定，只提供“是否仍允许”的上限。
	// 侧聊与子代理的授权与其主对话、派生任务不同入口和任务，不能拿当前任务的绑定核对上级。
	const own = ancestor ? storedBindingOf(stored, defaults, current) : { current, defaults };
	const evaluation = evaluateGrantPure(stored, own.current, own.defaults, master, false, features);
	if (!stored.parentGrantId) return evaluation;
	const parent = evaluateStoredGrant(db, stored.parentGrantId, current, defaults, master, features, visited, true);
	const purposes = { ...evaluation.purposes };
	for (const purpose of purposesOrder) {
		const item = purposes[purpose];
		if (!item || !item.allowed) continue;
		const parentPurpose = parent.purposes[purpose];
		if (!parentPurpose?.allowed) {
			purposes[purpose] = {
				allowed: false, state: parentPurpose?.state === 'missing' ? 'missing' : 'denied',
				reason: parentPurpose?.reason === 'revoked' ? 'parent-revoked' : 'parent-denied',
			};
		}
	}
	return finalizeEvaluation(evaluation, purposes, evaluation.entry);
}

export async function evaluateTaskGrant(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2GrantEvaluationInput): Promise<MemoryV2GrantEvaluation> {
	actorOf(rt, ctx);
	const libraryId = await libraryIdOf(rt);
	const db = await rt.db.readDb();
	// 实时工作区只能来自可信上下文绑定；调用方哈希仅用于核对，不能替代真实绑定。
	let currentWorkspaceKey: string | null = null;
	if (ctx?.conversationKind === 'dialog') currentWorkspaceKey = null;
	else if (ctx?.workspace || ctx?.workspaceBinding) {
		try { currentWorkspaceKey = await workspaceKeyOf(rt, ctx); } catch { currentWorkspaceKey = '__workspace-unavailable__'; }
	}
	const claimed = input.current ?? {};
	const claimedReasons: string[] = [];
	const trustedEntry = ctx?.entry ?? (ctx?.conversationKind === 'dialog' ? 'dialog' : undefined);
	if (trustedEntry !== undefined && claimed.entry !== undefined && claimed.entry !== trustedEntry) claimedReasons.push('entry-changed');
	if (claimed.ownerContext !== undefined && claimed.ownerContext !== rt.ownerContext) claimedReasons.push('identity-changed');
	if (claimed.libraryId !== undefined && claimed.libraryId !== libraryId) claimedReasons.push('library-changed');
	if (ctx?.conversationId !== undefined && claimed.conversationId !== undefined && claimed.conversationId !== ctx.conversationId) claimedReasons.push('conversation-changed');
	if (ctx?.taskId !== undefined && claimed.taskId !== undefined && claimed.taskId !== ctx.taskId) claimedReasons.push('task-changed');
	if (ctx?.targetVersion !== undefined && claimed.targetVersion !== undefined && claimed.targetVersion !== ctx.targetVersion) claimedReasons.push('target-changed');
	if (claimed.workspaceKey !== undefined && claimed.workspaceKey !== currentWorkspaceKey) claimedReasons.push('workspace-changed');
	const settings = db ? readLibrarySettings(db,rt) : undefined;
	const master = settings?.masterEnabled ?? false;
	const entry = trustedEntry ?? claimed.entry ?? input.grant?.entry ?? 'agent';
	const conversationId = ctx?.conversationId ?? claimed.conversationId;
	const taskId = ctx?.taskId ?? claimed.taskId;
	const targetVersion = ctx?.targetVersion ?? claimed.targetVersion;
	const defaults = {
		ownerContext: rt.ownerContext,
		libraryId,
		entry,
		workspaceKey: currentWorkspaceKey,
		conversationId,
		taskId,
		targetVersion,
	};
	const actualRecipient = ctx?.recipient ?? claimed.recipient;
	const applyClaimMismatch = (evaluation: MemoryV2GrantEvaluation, hasGrant: boolean): MemoryV2GrantEvaluation => {
		if (!claimedReasons.length || !hasGrant) return evaluation;
		const reason = claimedReasons[0]!;
		const purposes = {} as Record<MemoryV2Purpose, MemoryV2GrantEvaluation['purposes'][MemoryV2Purpose]>;
		for (const purpose of purposesOrder) purposes[purpose] = { allowed: false, state: 'stale', reason };
		return {
			...evaluation, state: 'stale', purposes,
			scopes: { resident: [], recall: [], write: [] }, tools: { query: false, write: false }, deep: false, deepOriginal: false, originalText: false, autoLearn: false,
		};
	};
	// 当前原文外发许可只收窄、不扩大：提交授权标记与实时插件级许可必须同时为真。
	const applyCurrentAuthorization = (evaluation: MemoryV2GrantEvaluation): MemoryV2GrantEvaluation => {
		let current: { originalTextAuthorized?: boolean; deepOriginalAuthorized?: boolean } | undefined;
		try { current = rt.authorization?.(); } catch { current = undefined; }
		if (!current) return evaluation;
		return {
			...evaluation,
			originalText: evaluation.originalText && current.originalTextAuthorized === true,
			deepOriginal: evaluation.deepOriginal && current.deepOriginalAuthorized === true,
		};
	};
	if (!input.grant) {
		const evaluation = evaluateGrantPure(null, {
			...defaults,
			sourceVersions: input.current?.sourceVersions,
			recipient: actualRecipient,
			deepRecipient: claimed.deepRecipient,
			extractRecipient: claimed.extractRecipient,
			consolidateRecipient: claimed.consolidateRecipient,
			masterEnabled: master,
		}, defaults, master, false, settings ? featureSwitchesOf(settings) : undefined);
		return applyCurrentAuthorization(applyClaimMismatch(evaluation, false));
	}
	if (!db) return applyCurrentAuthorization(missingEvaluation(entry, 'grant-not-found'));
	const grantId = typeof input.grant.id === 'string' ? input.grant.id : '';
	if (!grantId) return applyCurrentAuthorization(missingEvaluation(entry, 'grant-not-found'));
	const storedRow = db.prepare('SELECT * FROM grants WHERE id = ?').get(grantId);
	if (!storedRow) return applyCurrentAuthorization(missingEvaluation(entry, 'grant-not-found'));
	const stored = mapGrantRow(storedRow);
	if(stored.entry==='subagent'){
		const parent=stored.parentGrantId?getGrantRow(db,stored.parentGrantId):undefined;
		if(!parent||parent.workspaceKey!==stored.workspaceKey||
			(ctx?.scopeConversationId&&stored.capturedBy!=='steer'&&ctx.scopeConversationId!==parent.conversationId))
			return missingEvaluation(entry,'parent-mismatch');
	}
	// 目标/来源版本在调用方未提供时沿用授权记录本身；其他绑定必须来自当前可信上下文，调用方声明只用于比对。
	const effectiveDefaults = {
		...defaults,
		targetVersion: targetVersion ?? stored.targetVersion,
	};
	const current = {
		...effectiveDefaults,
		sourceVersions: claimed.sourceVersions ?? stored.sourceVersions,
		recipient: actualRecipient,
		deepRecipient: claimed.deepRecipient,
		extractRecipient: claimed.extractRecipient,
		consolidateRecipient: claimed.consolidateRecipient,
		masterEnabled: master,
	};
	const features = settings ? featureSwitchesOf(settings) : undefined;
	// 直接以数据库中的授权记录为准，并检查父任务链；快照被篡改或编号不存在时一律不授权。
	const evaluation = evaluateStoredGrant(db, grantId, current, effectiveDefaults, master, features ?? {
		deepEnabled: false, deepAuthorized: false,
	}, new Set());
	const allowed = applyCurrentAuthorization(applyClaimMismatch(evaluation, true));
	const history = stored.purposes.read.history;
	if (entry === 'agent' && allowed.tools.query && allowed.originalText && history
		&& history.policy === historyPolicy(rt, db)) return { ...allowed, historyAvailable: true };
	return allowed;
}

import { requireOpenQuestion } from './wikiQuestions';

export async function previewHistoryExtraction(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2HistoryPreviewInput): Promise<MemoryV2HistoryPreview> {
	const actor = actorOf(rt, ctx);
	if (!rt.conversations) throw new MemoryV2Error('unavailable', '没有可读取的已提交会话存储。');
	const currentWorkspaceKey = await assertContextWritable(rt, ctx);
	if (!currentWorkspaceKey) throw new MemoryV2Error('workspace-unavailable', '历史提炼需要当前已验证的工作区。');
	const libraryId = await libraryIdOf(rt);
	const db = await rt.db.writeDb();
	if(input.wiki && (ctx?.entry || ctx?.conversationKind==='dialog')) throw new MemoryV2Error('denied','仅能在记忆中心选择问题。');
	requireOpenQuestion(db,currentWorkspaceKey,input.wiki);
	const suggestions:NonNullable<MemoryV2HistoryPreview['suggestions']>=[];
	const subject=input.wiki?db.prepare('SELECT title FROM topics WHERE id=?').get(input.wiki.topic)?.title:undefined;
	const field=input.wiki?.question.split('是否')[0];
	const conversationIds = input.conversationIds ?? [];
	const taskFilter = input.taskIds?.length ? new Set(input.taskIds) : undefined;

	const maxInputBytes = input.maxInputBytes && input.maxInputBytes > 0 ? Math.floor(input.maxInputBytes) : Number.MAX_SAFE_INTEGER;
	const maxOutputTokens = 0;
	const dateStart = input.dateStart;
	const dateEnd = input.dateEnd;
	const recipient = normalizeRecipientBinding(input.recipient ?? ctx?.recipient);
	const available: MemoryV2HistoryPreview['available'] = [];
	const skipped: MemoryV2HistoryPreview['skipped'] = [];
	const seenIdentity = new Set<string>();
	let estimatedInputBytes = 0;
	const eventDays: string[] = [];
	const system = backgroundSystemPrompt('extract');
	const systemBytes = Buffer.byteLength(system, 'utf8') + 64;
	for (const conversationId of conversationIds) {
		let snapshot;
		try { snapshot = await rt.conversations.load(conversationId); } catch {
			skipped.push({ conversationId, reason: 'conversation-unavailable' });
			continue;
		}
		for (const run of snapshot.runs as unknown as { state: { taskId: string; status?: string; messages: unknown[]; createdAt?: number; finishedAt?: number }; request?: Record<string, unknown> }[]) {
			if (taskFilter && !taskFilter.has(run.state.taskId)) {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: 'not-selected' });
				continue;
			}
			const decision = historyRunEligibility(run);
			if (!decision.eligible) {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: decision.reason });
				continue;
			}
			const request = run.request ?? {};
			const workspace = request.workspace as import('../workspace').Workspace | undefined;
			if (!workspace) {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: 'workspace-unavailable' });
				continue;
			}
			let bindingKey: string;
			try {
				const binding = await resolveWorkspaceBinding({
					vaultRoot: rt.options.vaultRoot, ownerContext: rt.ownerContext, deviceBinding: rt.deviceBinding,
					workspace, libraryId, verifyWorkspace: rt.verifyWorkspace,
				});
				bindingKey = binding.key;
			} catch {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: 'workspace-unavailable' });
				continue;
			}
			if (bindingKey !== currentWorkspaceKey) {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: 'workspace-mismatch' });
				continue;
			}
			const instruction = typeof request.instruction === 'string' ? request.instruction : '';
			if (runExplicitlyDeniesMemory(run as Parameters<typeof runExplicitlyDeniesMemory>[0])) {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: 'explicitly-denied' });
				continue;
			}
			// 日期筛选：范围外任务不进入可用集合。
			const eventAt = run.state.finishedAt ?? run.state.createdAt;
			const eventDay = typeof eventAt === 'number' && Number.isFinite(eventAt) && eventAt > 0 ? new Date(eventAt).toISOString().slice(0, 10) : undefined;
			if ((dateStart && (!eventDay || eventDay < dateStart)) || (dateEnd && (!eventDay || eventDay > dateEnd))) {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: 'outside-date-range' });
				continue;
			}
			const grantDenied = historyGrantDenied(db, run, conversationId, bindingKey, rt.ownerContext, libraryId);
			if (grantDenied) {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: grantDenied });
				continue;
			}
			let versionFingerprint: string;
			let descriptor: ReturnType<typeof describeSource>;
			try {
				descriptor = describeSource(snapshot, { kind: 'task', conversationId, taskId: run.state.taskId });
				versionFingerprint = descriptor.fingerprint;
			} catch {
				versionFingerprint = sha256(JSON.stringify([conversationId, run.state.taskId, instruction.trim()]));
				descriptor = undefined as never;
			}
			// 已忘记/屏蔽的来源（含同源分叉）不得再次授权。
			if (descriptor) {
				const blocked = db.prepare('SELECT key FROM source_blocks WHERE key = ?').get(descriptor.blockKey);
				if (blocked) {
					skipped.push({ conversationId, taskId: run.state.taskId, reason: 'source-excluded' });
					continue;
				}
			}
			if (rt.authorizeSource && descriptor) {
				let decision;
				try {
					decision = await rt.authorizeSource(legacySourceRef({
						kind: descriptor.kind, conversationId: descriptor.conversationId,
						...(descriptor.taskId ? { taskId: descriptor.taskId } : {}),
						...(descriptor.branchKey ? { branchKey: descriptor.branchKey } : {}),
						fingerprint: descriptor.fingerprint, locator: descriptor.locator,
					}), snapshot);
				} catch {
					skipped.push({ conversationId, taskId: run.state.taskId, reason: 'authorization-unavailable' });
					continue;
				}
				if (!decision.allowed) {
					skipped.push({ conversationId, taskId: run.state.taskId, reason: decision.reason ?? 'source-excluded' });
					continue;
				}
			}
			// 无可用真实用户来源的任务不得仅靠工具结果启动学习。
			const projection = await projectEvidence(snapshot, run.state.taskId, {
				maxInputBytes, systemBytes,
				authorize: async query => {
					try {
						const itemDescriptor = describeSource(snapshot, query);
						const blocked = db.prepare('SELECT key FROM source_blocks WHERE key = ?').get(itemDescriptor.blockKey);
						if (blocked) return false;
						if (!rt.authorizeSource) return true;
						const verdict = await rt.authorizeSource(legacySourceRef({
							kind: itemDescriptor.kind, conversationId: itemDescriptor.conversationId,
							...(itemDescriptor.taskId ? { taskId: itemDescriptor.taskId } : {}),
							...(itemDescriptor.branchKey ? { branchKey: itemDescriptor.branchKey } : {}),
							fingerprint: itemDescriptor.fingerprint, locator: itemDescriptor.locator,
						}), snapshot);
						return verdict.allowed;
					} catch { return false; }
				},
			});
			if (!projection.usableUserPresent) {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: 'no-usable-user-source' });
				continue;
			}
			// 按原任务与原始证据身份去重：同源分叉只计一次。
			const identity = (descriptor?.independenceKey ?? conversationId) + ':' + run.state.taskId;
			if (seenIdentity.has(identity)) {
				skipped.push({ conversationId, taskId: run.state.taskId, reason: 'duplicate-source' });
				continue;
			}
			seenIdentity.add(identity);
			// 只从已过工作区、排除、抑制和分叉检查的用户原话推荐。标题匹配不能替代确认。
			if(typeof subject==='string'&&subject&&field&&projection.evidence.some(m=>
				m.kind==='user'&&m.text.includes(subject)&&m.text.includes(field))) {
				suggestions.push({conversationId,taskId:run.state.taskId,day:eventDay});
			}
			available.push({
				conversationId, taskId: run.state.taskId,
				instructionFingerprint: sha256('scribe-memory-v2-instruction\0' + instruction.trim()),
				versionFingerprint,
			});
			// 费用按真实证据投影与最终协议体积估算，而不是指令长度加固定常数。
			const user = renderBackgroundUserMessage({ evidence: projection.evidence });
			estimatedInputBytes += protocolInputBytes(system, user, recipient?.model ?? 'model', maxOutputTokens);
			if (eventDay) eventDays.push(eventDay);
		}
	}
	const token = 'hist_' + randomUUID();
	const now = rt.now();
	const sortedDays = [...new Set(eventDays)].sort();
	const dateRange = { start: sortedDays[0] ?? null, end: sortedDays[sortedDays.length - 1] ?? null };
	// 费用估算只在费率可得时给出数值；缺失时明确未知，不当作零。
	const requestCount = { extract: available.length };
	const costEstimate = { known:false, projectedExtractBytes:estimatedInputBytes, inputTokensKnown:false };
	const wiki=input.wiki&&{topic:input.wiki.topic,question:input.wiki.question,version:input.wiki.version};
	requireOpenQuestion(db,currentWorkspaceKey,wiki);
	const payload = { wiki, available, skipped, recipient: recipient ?? null, maxInputBytes, workspaceKey: currentWorkspaceKey, libraryId, dateRange, costEstimate, requestCount };
	inTransaction(db, () => {
		actorOf(rt, ctx);
		db.prepare('INSERT INTO history_previews(token, owner_context, payload_json, created_at) VALUES (?, ?, ?, ?)')
			.run(token, actor, JSON.stringify(payload), now);
	});
	return { token, available, skipped, ...(wiki?{suggestions}:{}), ...(recipient ? { recipient } : {}), estimatedInputBytes, maxInputBytes,
		workspaceKey: currentWorkspaceKey, dateRange, costEstimate, requestCount };
}

export async function cancelHistoryPreview(rt:MemoryV2Internal,ctx:MemoryV2Context|undefined,token:string) {
	const actor=actorOf(rt,ctx);
	const db=await rt.db.writeDb();
	db.prepare('DELETE FROM history_previews WHERE token=? AND owner_context=? AND consumed_at IS NULL').run(token,actor);
}

export async function authorizeHistoryExtraction(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: { token: string; recipient?: MemoryV2CaptureGrantInput['recipient']; confirm: boolean }): Promise<MemoryV2TaskGrant> {
	const actor = actorOf(rt, ctx);
	if (input.confirm !== true) throw new MemoryV2Error('confirmation-required', '历史提炼需要先预览并单次确认。');
	const libraryId = await libraryIdOf(rt);
	const currentWorkspaceKey = await assertContextWritable(rt, ctx);
	if (!currentWorkspaceKey) throw new MemoryV2Error('workspace-unavailable', '历史提炼需要当前已验证的工作区。');
	const db = await rt.db.writeDb();
	const previewRow = db.prepare('SELECT * FROM history_previews WHERE token = ?').get(input.token);
	if (!previewRow || rowString(previewRow, 'owner_context') !== actor || (previewRow.consumed_at !== null && previewRow.consumed_at !== undefined)) {
		throw new MemoryV2Error('denied', '历史提炼预览无效、已使用或已过期。', { reason: 'history-token' });
	}
	let payload: {
		available: MemoryV2HistoryPreview['available']; skipped: MemoryV2HistoryPreview['skipped']; recipient: unknown;
		wiki?:MemoryV2HistoryPreviewInput['wiki']; maxInputBytes: number; workspaceKey: string | null; libraryId?: string;
	};
	try {
		const parsed: unknown = JSON.parse(rowString(previewRow, 'payload_json'));
		if (!parsed || typeof parsed !== 'object') throw new Error('invalid');
		payload = parsed as typeof payload;
	} catch { throw new MemoryV2Error('denied', '历史提炼预览已损坏。'); }
	if(payload.wiki&&(ctx?.entry||ctx?.conversationKind==='dialog'))throw new MemoryV2Error('denied','请在记忆中心确认问题。');
	if (!payload.workspaceKey || payload.workspaceKey !== currentWorkspaceKey || (payload.libraryId && payload.libraryId !== libraryId)) {
		throw new MemoryV2Error('denied', '历史提炼预览所属工作区或笔记库已变化。', { reason: 'workspace-changed' });
	}
	const previewRecipient = normalizeRecipientBinding(payload.recipient as never);
	const inputRecipient = normalizeRecipientBinding(input.recipient);
	if (!previewRecipient) throw new MemoryV2Error('denied', '历史提炼预览缺少接收方，请重新预览。', { reason: 'recipient-missing' });
	if (inputRecipient && !recipientMatches(previewRecipient, inputRecipient)) {
		throw new MemoryV2Error('denied', '历史提炼接收方与预览不一致。', { reason: 'recipient-changed' });
	}
	const recipient = inputRecipient ?? previewRecipient;
	if (!payload.available.length) throw new MemoryV2Error('denied', '预览没有可提炼的来源。', { reason: 'no-available-sources' });
	const origins=new Map<typeof payload.available[number],string>();
	// 来源版本、事件授权、排除状态与工作区绑定必须仍与预览一致。
	if (rt.conversations) {
		for (const item of payload.available) {
			let snapshot;
			try { snapshot = await rt.conversations.load(item.conversationId); } catch {
				throw new MemoryV2Error('denied', '历史来源已不可读取。', { reason: 'source-changed' });
			}
			const run = snapshot.runs.find(entry => entry.state.taskId === item.taskId);
			if (!run) throw new MemoryV2Error('denied', '历史来源任务已变化。', { reason: 'source-changed' });
			const eligibility = historyRunEligibility(run);
			if (!eligibility.eligible) throw new MemoryV2Error('denied', '历史来源不再满足学习条件。', { reason: eligibility.reason });
			if (runExplicitlyDeniesMemory(run)) {
				throw new MemoryV2Error('denied', '历史来源任务已明确拒绝记忆。', { reason: 'explicitly-denied' });
			}
			const workspace = (run.request as { workspace?: import('../workspace').Workspace } | undefined)?.workspace;
			if (!workspace) throw new MemoryV2Error('denied', '历史来源缺少工作区绑定。', { reason: 'workspace-changed' });
			const binding = await resolveWorkspaceBinding({
				vaultRoot: rt.options.vaultRoot, ownerContext: rt.ownerContext, deviceBinding: rt.deviceBinding,
				workspace, libraryId, verifyWorkspace: rt.verifyWorkspace,
			}).catch(() => undefined);
			if (!binding || binding.key !== currentWorkspaceKey) {
				throw new MemoryV2Error('denied', '历史来源工作区与预览不一致。', { reason: 'workspace-changed' });
			}
			const storedGrantDenied = historyGrantDenied(db, run, item.conversationId, binding.key, rt.ownerContext, libraryId);
			if (storedGrantDenied) throw new MemoryV2Error('denied', '历史来源授权决定或事件绑定已变化。', { reason: storedGrantDenied });
			let descriptor: ReturnType<typeof describeSource>;
			try {
				descriptor = describeSource(snapshot, { kind: 'task', conversationId: item.conversationId, taskId: item.taskId });
			} catch {
				throw new MemoryV2Error('denied', '历史来源版本已变化。', { reason: 'source-changed' });
			}
			origins.set(item,descriptor.independenceKey);
			if(db.prepare('SELECT 1 FROM source_blocks WHERE key=?').get(descriptor.blockKey))
				throw new MemoryV2Error('denied','原来源已撤回。');
			if (descriptor.fingerprint !== item.versionFingerprint) {
				throw new MemoryV2Error('denied', '历史来源版本已变化，请重新预览。', { reason: 'source-changed' });
			}
			if (rt.authorizeSource) {
				let decision;
				try {
					decision = await rt.authorizeSource(legacySourceRef({
						kind: descriptor.kind, conversationId: descriptor.conversationId,
						...(descriptor.taskId ? { taskId: descriptor.taskId } : {}),
						...(descriptor.branchKey ? { branchKey: descriptor.branchKey } : {}),
						fingerprint: descriptor.fingerprint, locator: descriptor.locator,
					}), snapshot);
				} catch {
					throw new MemoryV2Error('denied', '历史来源授权核验不可用。', { reason: 'authorization-unavailable' });
				}
				if (!decision.allowed) {
					throw new MemoryV2Error('denied', '历史来源已明确排除或删除。', { reason: decision.reason ?? 'source-excluded' });
				}
			}
		}
	}
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const settings = readLibrarySettings(db,rt);
		if (!settings.masterEnabled) throw new MemoryV2Error('denied', '记忆总开关未开启。', { reason: 'master-off' });
		const row = db.prepare('SELECT * FROM history_previews WHERE token = ?').get(input.token);
		if (!row || rowString(row, 'owner_context') !== actor || (row.consumed_at !== null && row.consumed_at !== undefined)) {
			throw new MemoryV2Error('denied', '历史提炼预览无效、已使用或已过期。', { reason: 'history-token' });
		}
		const now = rt.now();
		requireOpenQuestion(db,currentWorkspaceKey,payload.wiki);
		db.prepare('UPDATE history_previews SET consumed_at = ? WHERE token = ?').run(now, input.token);
		const purposes = emptyPurposeGrants('denied', 'not-applicable');
		purposes['auto-extract'] = { decision: 'allowed', reason: 'history-batch', recipient };
		const workspaceKey = currentWorkspaceKey;
		const grant: MemoryV2TaskGrant = {
			version: 1,
			id: 'g_' + sha256('scribe-memory-v2-history-grant\0' + JSON.stringify([input.token, payload.available, randomUUID()])).slice(0, 24),
			ownerContext: rt.ownerContext, libraryId, workspaceKey,
			conversationId: payload.available[0]?.conversationId ?? '',
			entry: 'extract',
			targetVersion: sha256('scribe-memory-v2-history-target\0' + JSON.stringify(payload.available.map(item => [item.conversationId, item.taskId, item.versionFingerprint]))),
			sourceVersions: payload.available.map(item => item.versionFingerprint),
			recipient,
			purposes, capturedBy: 'history-batch', capturedAt: now,
			batch: {
				...(payload.wiki?{wiki:payload.wiki}:{}),
				taskIds: payload.available.map(item => item.taskId),
				conversationIds: [...new Set(payload.available.map(item => item.conversationId))],
				workspaceKey,
				maxInputBytes: payload.maxInputBytes,
				items: payload.available.map(item => ({ conversationId: item.conversationId, taskId: item.taskId, versionFingerprint: item.versionFingerprint, origin: origins.get(item) })),
			},
		};
		db.prepare(`INSERT OR IGNORE INTO grants(id, owner_context, library_id, workspace_key, conversation_id, conversation_kind,
			entry, task_id, target_version, source_versions_json, purposes_json, recipient_json, captured_by, captured_at,
			parent_grant_id, revoked_at, revocation_json, batch_json, original_text, deep_original)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(...grantRowFrom(grant));
		return getGrantRow(db, grant.id) ?? grant;
	});
}

/** 后台整理/主题专用授权：只允许指定用途，绑定真实工作区、库身份与接收方，不授予读取或写入权限。 */
export async function captureBackgroundGrant(
	rt: MemoryV2Internal, ctx: MemoryV2Context | undefined,
	input: { purpose: 'consolidate' | 'auto-extract'; recipient: MemoryV2RecipientBinding; workspaceKey: string; targetVersion: string },
): Promise<MemoryV2TaskGrant> {
	actorOf(rt, ctx);
	const libraryId = await libraryIdOf(rt);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const settings = readLibrarySettings(db,rt);
		if (!settings.masterEnabled) throw new MemoryV2Error('denied', '记忆总开关未开启。', { reason: 'master-off' });
		const purposes = emptyPurposeGrants('denied', 'not-applicable');
		purposes[input.purpose] = { decision: 'allowed', reason: 'background', recipient: input.recipient };
		const now = rt.now();
		const grant: MemoryV2TaskGrant = {
			version: 1,
			id: 'g_' + sha256('scribe-memory-v2-background-grant\0' + JSON.stringify([input.purpose, input.workspaceKey, input.targetVersion, randomUUID()])).slice(0, 24),
			ownerContext: rt.ownerContext, libraryId, workspaceKey: input.workspaceKey,
			conversationId: '', entry: 'agent', targetVersion: input.targetVersion, sourceVersions: [],
			recipient: input.recipient, purposes, capturedBy: 'background', capturedAt: now,
		};
		db.prepare(`INSERT OR IGNORE INTO grants(id, owner_context, library_id, workspace_key, conversation_id, conversation_kind,
			entry, task_id, target_version, source_versions_json, purposes_json, recipient_json, captured_by, captured_at,
			parent_grant_id, revoked_at, revocation_json, batch_json, original_text, deep_original)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(...grantRowFrom(grant));
		return getGrantRow(db, grant.id) ?? grant;
	});
}

export async function previewRebind(rt: MemoryV2Internal): Promise<MemoryV2RebindPreview> {
	const inspected = await rt.db.openInspecting();
	actorOf(rt,undefined);
	const libraryId = await libraryIdOf(rt);
	if (!inspected.db) {
		throw new MemoryV2Error('rebind-required', '当前没有可重新绑定的记忆主库。');
	}
	const entries = rowNumber(inspected.db.prepare("SELECT COUNT(*) AS c FROM records WHERE status != 'purged'").get(), 'c');
	const grantsToRevoke = rowNumber(inspected.db.prepare('SELECT COUNT(*) AS c FROM grants').get(), 'c');
	const token = 'rebind_' + randomUUID();
	const preview = {
		token, entries, grantsToRevoke,
		schemaVersion: databaseVersion(inspected.db), targetVersion: MEMORY_V2_SCHEMA_VERSION,
		fromOwnerContext: inspected.meta.ownerContext, toOwnerContext: rt.ownerContext, libraryId,
	};
	pendingRebinds.set(rt, { ...preview, fromLibraryId: inspected.meta.libraryId });
	return preview;
}

export async function confirmRebind(rt: MemoryV2Internal, token: string): Promise<MemoryV2RebindResult> {
	const pending = pendingRebinds.get(rt);
	if (!pending || pending.token !== token) throw new MemoryV2Error('denied', '重新绑定确认无效或已过期。', { reason: 'rebind-token' });
	const inspected = await rt.db.openInspecting();
	actorOf(rt,undefined);
	if (!inspected.db) throw new MemoryV2Error('denied', '没有可重新绑定的主库。');
	const result = inTransaction(inspected.db, () => {
		actorOf(rt, undefined);
		const meta = rt.db.readMeta(inspected.db!);
		if (pendingRebinds.get(rt) !== pending || meta.ownerContext !== pending.fromOwnerContext || meta.libraryId !== pending.fromLibraryId
			|| rowNumber(inspected.db!.prepare("SELECT COUNT(*) AS c FROM records WHERE status != 'purged'").get(), 'c') !== pending.entries
			|| rowNumber(inspected.db!.prepare('SELECT COUNT(*) AS c FROM grants').get(), 'c') !== pending.grantsToRevoke) {
			throw new MemoryV2Error('conflict', '记忆库在预览后已有变化，请重新预览。');
		}
		if (databaseVersion(inspected.db!) !== pending.schemaVersion) throw new MemoryV2Error('conflict','记忆库版本已变化。');
		const now = rt.now();
		dbSetMeta(inspected.db!, 'owner_context', rt.ownerContext);
		dbSetMeta(inspected.db!, 'library_id', pending.libraryId);
		const revoked = revokeAllGrantsInDb(inspected.db!, 'rebind', now);
		clearModelAuthorizationsInDb(inspected.db!, now);
		invalidatePendingDeliveriesInDb(inspected.db!, 'rebind', now);
		inspected.db!.prepare('UPDATE purge_requests SET consumed_at = ? WHERE consumed_at IS NULL').run(now);
		inspected.db!.prepare('UPDATE history_previews SET consumed_at = ? WHERE consumed_at IS NULL').run(now);
		// 重新绑定作废旧身份的待办、未消费事件与相关在途任务；只归还尚未派发的预留。
		const staleJobs = inspected.db!.prepare("SELECT id FROM background_jobs WHERE status IN ('queued', 'running', 'waiting-model')").all() as { id?: unknown }[];
		for (const job of staleJobs) {
			const jobId = typeof job.id === 'string' ? job.id : '';
			if (!jobId) continue;
			inspected.db!.prepare("UPDATE background_requests SET outcome = 'released' WHERE job_id = ? AND dispatched = 0 AND outcome='reserved'").run(jobId);
			inspected.db!.prepare("UPDATE background_jobs SET status = 'stale', error = 'rebind', claim_token = NULL, progress_json=NULL, updated_at = ? WHERE id = ?").run(now, jobId);
		}
		inspected.db!.prepare("DELETE FROM derived_inputs WHERE derived_id IN (SELECT id FROM derived_items WHERE kind='wiki-build')").run();
		inspected.db!.prepare("DELETE FROM derived_items WHERE kind='wiki-build'").run();
		inspected.db!.prepare('UPDATE background_events SET consumed_at = ? WHERE consumed_at IS NULL').run(now);
		return revoked;
	});
	pendingRebinds.delete(rt);
	await rt.db.reopenAfterRebind();
	return { rebound: true, revokedGrants: result, libraryId: pending.libraryId };
}

function dbSetMeta(db: import('../knowledge/sqlite').SqliteDatabase, key: string, value: string): void {
	db.prepare('UPDATE resident.meta SET value=? WHERE key=?').run(value,key);
	db.prepare('UPDATE meta SET value=? WHERE key=?').run(value,key);
}
