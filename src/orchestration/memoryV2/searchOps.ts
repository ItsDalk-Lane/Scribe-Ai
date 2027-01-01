import { createWikiReader, type WikiProof } from './wikiReader';
import { topicFor, topicSignals } from './topics';

import { estimateTextTokens } from './budget';
import { findHistory, historyResults } from './history';
import { canTransferRecord, canTransferText } from './materialPolicy';
import { Buffer } from 'node:buffer';
import type { SqliteDatabase } from '../knowledge/sqlite';
import type { MemoryV2Internal } from './internal';
import { documentRecipient, documentExcerpt } from './wikiDocuments';
import { actorOf, libraryIdOf, metaNumber, recordScopeAccess, settingsViewFor, workspaceBindingFor } from './internal';
import { evaluateTaskGrant } from './grantsOps';
import { entryPolicy, normalizeRecipientBinding } from './grants';
import { getSourceRow, loadRecord, mapRelation, rowNullableNumber, rowNumber, rowString, sourceFingerprintsFor, sourceIdsForVersion } from './rows';
import { isEffectiveRecord } from './rules';
import { directSourcesReady, dependenciesReady, isSourceRowBlocked } from './dependencies';
import { createLiveSourceCheckCache, recordAndDependenciesLiveReady } from './sourcesOps';
import { verifyCommittedSource } from './sources';
import { conditionsMatch, conflictLosers, lexicalTerms, safeCardAlias, scoreRecord } from './quickSelect';
import { DEFAULT_MEMORY_V2_DEEP_LIMITS, type MemoryV2DeepLimits } from './toolTypes';
import { validCalendarDate, validateSearchInputShape } from './toolContract';
import {
	type MemoryV2Context, type MemoryV2RecipientBinding, type MemoryV2Record, type MemoryV2Relation, type MemoryV2ScopeType,
	type MemoryV2Source, type MemoryV2TaskGrant,
} from './types';
import type { MemoryV2SearchInput, MemoryV2SearchResult, MemoryV2ToolCard } from './toolTypes';

type Db = SqliteDatabase;

// 随可见回执说明核对范围。来源短摘录和聊天原话是两种不同的读取结果。
export const SOURCE_NOTE='已核实该条原文。所需各条均有 excerpt 时直接回答，不重复读取。';
export const HISTORY_NOTE='这是已核对的聊天原话。按发言人直接引用，不能用临时编号查 source。';
// 只根据本次用户要求提示核对方式。标题、查询词和材料都不触发这段说明，也不改变读取许可。
export const SUMMARY_NOTE = '本次只得到记忆摘要，尚未核实原文。如需逐字引用，下一步用 source 传同一项的 id 和 refs 中的一个 ref。只有 excerpt 可作为原文，拿不到就说明无法核实。';
export function summaryNote(instruction?: string): string | null {
	return instruction && /逐字|原句|原文|一字不差|\b(?:verbatim|exact (?:words|quote|wording)|word for word)\b/iu.test(instruction) ? SUMMARY_NOTE : null;
}
const EMPTY_RESULT: MemoryV2SearchResult = {
	status: 'empty', items: [], analysis: null, excerpt: null, job: null, gaps: [], truncated: false, detail: null,
};

export function searchResult(status: MemoryV2SearchResult['status'], extra: Partial<MemoryV2SearchResult> = {}): MemoryV2SearchResult {
	const result = { ...EMPTY_RESULT, status, ...extra };
	if (status === 'empty' && !result.truncated && !extra.gaps) {
		result.gaps = ['无匹配记录。换词仍无依据请直接回答未知。'];
	}
	return result;
}

// 缺少记录、引用不匹配和读取权限不足三者对外相同。不泄露是否存在原件。
export function unavailableSource(): MemoryV2SearchResult {
	return searchResult('unavailable', { gaps: ['此处未取得原文，不可引用摘要。没有已核实的原句时，只答未知，不加说明和编号。'] });
}

export interface SearchContextInfo {
	db: Db;
	libraryId: string;
	workspaceKey: string | null;
	entry: NonNullable<MemoryV2Context['entry']>;
	scopes: MemoryV2ScopeType[];
	writeScopes: MemoryV2ScopeType[];
	evaluation: Awaited<ReturnType<typeof evaluateTaskGrant>>;
	binding: Awaited<ReturnType<typeof workspaceBindingFor>>;
	now: number;
	recallEnabled: boolean;
	/** 面向主模型接收方的原文摘录转交许可；缺少时不返回来源原文。 */
	originalText: boolean;
	grantId?: string;
}

export interface SearchDeepBridge {
	preflight(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, options: { grant?: MemoryV2TaskGrant | null; instruction?: string; steeringTexts?: string[]; signal?: AbortSignal; parallelDeep?: boolean }): Promise<{ allowed: true; reason: string } | { allowed: false; result: MemoryV2SearchResult }>;
	run(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, options: { grant?: MemoryV2TaskGrant | null; instruction?: string; steeringTexts?: string[]; signal?: AbortSignal; parallelDeep?: boolean }): Promise<MemoryV2SearchResult>;
	receiver(): import('./types').MemoryV2RecipientBinding | undefined;
}

export interface SearchEngine {
	releaseWiki(task:string):void;
	replayWiki(ctx:MemoryV2Context,proof:WikiProof,options:SearchResolveOptions):Promise<MemoryV2SearchResult>;
	resolveInfo(ctx: MemoryV2Context | undefined, options: SearchResolveOptions): Promise<SearchContextInfo | { status: 'denied' | 'unavailable'; reason: string }>;
	visibleRecords(info: SearchContextInfo, ctx: MemoryV2Context, queryText: string,
		filters?: { scope?: MemoryV2ScopeType; after?: string; before?: string; id?: string }): Promise<MemoryV2Record[]>;
	cardFor(db: Db, record: MemoryV2Record): MemoryV2ToolCard;
	sourceFingerprints(db: Db, recordId: string, version: number): string[];
	deepEvidence(rt: MemoryV2Internal, info: SearchContextInfo, ctx: MemoryV2Context, records: readonly MemoryV2Record[],
		options?: { recipient?: MemoryV2RecipientBinding; originalAllowed?: boolean }): Promise<{ items: MemoryV2ToolCard[]; evidence: { id: string; kind: 'user' | 'verified' | 'failed'; at: string; text: string }[]; budgetReason?: string }>;
	detailFor(record: MemoryV2Record): { detail: string; truncated: boolean };
	search(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, options?: SearchResolveOptions): Promise<MemoryV2SearchResult>;
	validateItems(ctx: MemoryV2Context, items: readonly { recordId: string; version: number; scope: MemoryV2ScopeType; sourceFingerprints: string[] }[], options?: SearchResolveOptions): Promise<{ ok: boolean; records: MemoryV2Record[] }>;
	excerptFor(ctx: MemoryV2Context, recordId: string, ref: string, options?: SearchResolveOptions): Promise<{ ref: string; text: string } | undefined>;
	recordForAlias(db: Db, alias: string): MemoryV2Record | undefined;
}

export interface SearchResolveOptions {
	grant?: MemoryV2TaskGrant | null;
	instruction?: string;
	steeringTexts?: string[];
	signal?: AbortSignal;
	parallelDeep?: boolean;
	callId?: string;
	approvedDigest?: string;
	canSend?: () => boolean;
	resultBudgetTokens?: number;
	deep?: SearchDeepBridge;
}

export function pinnedSourceIds(db: Db, recordId: string, version: number): string[] {
	return sourceIdsForVersion(db, recordId, version).slice(0, 6);
}

export { sourceFingerprintsFor } from './rows';

// 查询到签发之间可能发生撤权并重授，不能在签发时用新的代次补签旧结果。
export const documentCardSources=new WeakMap<MemoryV2ToolCard,string[]>();
function cardOf(db: Db, record: MemoryV2Record): MemoryV2ToolCard {
	const card:MemoryV2ToolCard = {
		id: safeCardAlias(record.id), origin: '记忆', v: record.version, scope: record.scope.type, text: record.summary,
		when: record.conditions, at: record.eventDate ?? null, refs: pinnedSourceIds(db, record.id, record.version),
	};
	if(record.documentBound)
		documentCardSources.set(card,sourceFingerprintsFor(db,record.id,record.version));
	return card;
}

function dateOf(record: MemoryV2Record): string | null {
	return record.eventDate ?? null;
}

function dateInRange(record: MemoryV2Record, after?: string, before?: string): boolean {
	if (!after && !before) return true;
	const at = dateOf(record);
	if (at === null) return false;
	if (after && at < after) return false;
	if (before && at > before) return false;
	return true;
}

function detailOf(record: MemoryV2Record): { detail: string; truncated: boolean } {
	const parts = [record.summary];
	if (record.conditions) parts.push('条件：' + record.conditions);
	const head = parts.join('\n');
	const body = record.body.trim();
	const full = body && body !== record.summary ? head + '\n' + body : head;
	const chars = Array.from(full);
	if (chars.length <= 1200) return { detail: full, truncated: false };
	// 超额时保持结论与适用条件完整，只截取详细正文并明确标记。
	const headChars = Array.from(head);
	const hint='\n正文未读完。如需逐字引用，须在获准范围核对当前原文。';
	const room = Math.max(0, 1200 - headChars.length - 1 - Array.from(hint).length);
	const kept = headChars.length >= 1200 ? headChars.slice(0, 1200).join('') : head + '\n' + chars.slice(headChars.length + 1, headChars.length + 1 + room).join('');
	return { detail: Array.from(kept).slice(0, 1200-Array.from(hint).length).join('')+hint, truncated: true };
}

function sourceTextForRecord(db: Db, record: MemoryV2Record, sourceId: string): MemoryV2Source | undefined {
	const row = getSourceRow(db, sourceId);
	if (!row) return undefined;
	if (rowString(row, 'kind') === 'manual') {
		// 手工来源以条目结论作为短摘录，仍受当前读权限约束。
		return {
			id: sourceId, kind: 'manual', identityKey: rowString(row, 'identity_key'), blockKey: rowString(row, 'block_key'),
			independenceKey: rowString(row, 'independence_key'), fingerprint: rowString(row, 'fingerprint'),
			status: rowString(row, 'status') as MemoryV2Source['status'], createdAt: rowNumber(row, 'created_at'),
			verifiedAt: rowNumber(row, 'verified_at'), manualVersion: rowNullableNumber(row, 'manual_version'),
			manualAt: rowNullableNumber(row, 'manual_at'), ...(rowString(row, 'block_reason') ? { blockReason: rowString(row, 'block_reason') } : {}),
		};
	}
	if (rowString(row, 'conversation_id') !== record.scope.key && record.scope.type === 'workspace' && rowString(row, 'workspace_key') !== record.scope.key) return undefined;
	return undefined;
}

async function permittedExcerpt(rt: MemoryV2Internal, sourceId: string, record: MemoryV2Record,
	context: { recipient?: MemoryV2RecipientBinding; originalAllowed: boolean }): Promise<{ ref: string; text: string } | undefined> {
	if (!context.originalAllowed) return undefined;
	const db = await rt.db.readDb();
	if (!db) return undefined;
	const row = getSourceRow(db, sourceId);
	if (!row || isSourceRowBlocked(db, row) || rowString(row, 'status') !== 'active') return undefined;
	const kind = rowString(row, 'kind');
	if (!canTransferRecord(record)) return undefined;
	const sourceIds = sourceIdsForVersion(db, record.id, record.version);
	if (!sourceIds.includes(sourceId)) return undefined;
	if (kind === 'manual') {
		const text = Array.from(record.summary).slice(0, 480).join('');
		return text.trim() ? { ref: sourceId, text } : undefined;
	}
	if (kind === 'document') {
		const text = documentExcerpt(rt, db, sourceId, record, context.recipient);
		return text === undefined ? undefined : { ref: sourceId, text };
	}
	if (!rt.conversations || !rt.authorizeSource) return undefined;
	const locatorRaw = rowString(row, 'locator_json');
	let locator: import('./types').MemoryV2SourceLocator | undefined;
	try { locator = JSON.parse(locatorRaw) as import('./types').MemoryV2SourceLocator; } catch { return undefined; }
	if (!locator?.conversationId) return undefined;
	let snapshot: import('../../types').ConversationSnapshot;
	try { snapshot = await rt.conversations.load(locator.conversationId); } catch { return undefined; }
	if (!('runs' in snapshot) || !snapshot.runs.length) return undefined;
	const outcome = await verifyCommittedSource({ load: () => Promise.resolve(snapshot) }, {
		kind: kind as 'conversation' | 'task' | 'message' | 'receipt', conversationId: locator.conversationId,
		taskId: locator.taskId, messageId: locator.messageId, callId: locator.callId,
		branchKey: rowString(row, 'branch_key'), fingerprint: rowString(row, 'fingerprint'),
		identityKey: rowString(row, 'identity_key'), verification: rowString(row, 'verification') as never,
		locatorJson: locator,
	}, rt.authorizeSource, { ...(context.recipient ? { recipient: context.recipient } : {}), purpose: 'source-excerpt', recordId: record.id });
	if (outcome.status !== 'active') return undefined;
	const run = locator.taskId ? snapshot.runs.find(item => item.state.taskId === locator.taskId) : snapshot.runs[0];
	if (!run) return undefined;
	let text = '';
	if (kind === 'receipt') {
		if (rowString(row, 'verification') !== 'verified' || outcome.verification !== 'verified') return undefined;
		const result = [...run.state.messages].reverse().find(message => message.role === 'tool' && message.toolCallId === locator.callId);
		if (!result || result.isError || result.skipped || result.truncated || !result.content.trim()) return undefined;
		text = result.content;
	} else {
		const message = locator.messageId
			? run.state.messages.find(item => item.id === locator.messageId)
			: locator.ordinal !== undefined ? run.state.messages[locator.ordinal] : undefined;
		if (!message || message.role !== 'user' || message.promptSections?.length || message.taskPrompt?.notice || message.taskPrompt?.assignment) return undefined;
		text = message.content;
	}
	if (!canTransferText(text)) return undefined;
	const excerpt = Array.from(text.trim()).slice(0, 480).join('');
	return excerpt ? { ref: sourceId, text: excerpt } : undefined;
}

function sourceDate(row: Record<string, unknown> | undefined, snapshotRun: { state: { createdAt?: number }; task?: { createdAt?: number } } | undefined): string | undefined {
	const createdAt = snapshotRun?.state?.createdAt ?? snapshotRun?.task?.createdAt;
	if (typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0) {
		const value = new Date(createdAt).toISOString().slice(0, 10);
		if (validCalendarDate(value)) return value;
	}
	void row;
	return undefined;
}

async function evidencePackage(rt: MemoryV2Internal, info: SearchContextInfo, ctx: MemoryV2Context, records: readonly MemoryV2Record[],
	options: { recipient?: MemoryV2RecipientBinding; originalAllowed?: boolean } = {}) {
	const items: MemoryV2ToolCard[] = [];
	const evidence: { id: string; kind: 'user' | 'verified' | 'failed'; at: string; text: string }[] = [];
	const seen = new Set<string>();
	const originalAllowed = options.originalAllowed === true;
	for (const record of records) {
		if (items.length >= 20) break;
		const card = cardOf(info.db, record);
		items.push(card);
		if (!originalAllowed) continue;
		if (evidence.length >= 16 || !rt.conversations || !rt.authorizeSource) continue;
		for (const sourceId of card.refs) {
			if (evidence.length >= 16 || seen.has(sourceId)) continue;
			seen.add(sourceId);
			const row = getSourceRow(info.db, sourceId);
			if (!row || rowString(row, 'kind') === 'manual' || isSourceRowBlocked(info.db, row) || rowString(row, 'status') !== 'active') continue;
			const kind = rowString(row, 'kind');
			const verification = rowString(row, 'verification');
			if (kind === 'receipt' && verification !== 'verified') continue;
			const locatorRaw = rowString(row, 'locator_json');
			let locator: import('./types').MemoryV2SourceLocator | undefined;
			try { locator = JSON.parse(locatorRaw) as import('./types').MemoryV2SourceLocator; } catch { continue; }
			if (!locator?.conversationId) continue;
			let snapshot: import('../../types').ConversationSnapshot;
			try { snapshot = await rt.conversations.load(locator.conversationId); } catch { continue; }
			if (!('runs' in snapshot) || !snapshot.runs.length) continue;
			const run = locator.taskId ? snapshot.runs.find(item => item.state.taskId === locator.taskId) : snapshot.runs[0];
			if (!run) continue;
			const outcome = await verifyCommittedSource({ load: () => Promise.resolve(snapshot) }, {
				kind: kind as 'conversation' | 'task' | 'message' | 'receipt', conversationId: locator.conversationId,
				taskId: locator.taskId, messageId: locator.messageId, callId: locator.callId,
				branchKey: rowString(row, 'branch_key'), fingerprint: rowString(row, 'fingerprint'),
				identityKey: rowString(row, 'identity_key'), verification: verification as never, locatorJson: locator,
			}, rt.authorizeSource, { ...(options.recipient ? { recipient: options.recipient } : {}), purpose: 'deep-evidence', recordId: record.id });
			if (outcome.status !== 'active') continue;
			const at = sourceDate(row, run);
			if (!at) continue;
			let text = '';
			let evidenceKind: 'user' | 'verified' | 'failed' = 'user';
			if (kind === 'receipt') {
				const result = [...run.state.messages].reverse().find(message => message.role === 'tool' && message.toolCallId === locator.callId);
				if (!result || !result.content.trim()) continue;
				text = result.content;
				evidenceKind = result.isError ? 'failed' : 'verified';
			} else {
				const message = locator.messageId
					? run.state.messages.find(item => item.id === locator.messageId)
					: locator.ordinal !== undefined ? run.state.messages[locator.ordinal] : undefined;
				if (!message || message.role !== 'user' || message.promptSections?.length) continue;
				text = message.content;
				evidenceKind = 'user';
			}
			// 在裁剪前检查完整来源，标签可能落在短证据边界之外。
			if (!canTransferText(text)) continue;
			const trimmed = Array.from(text.trim()).slice(0, 480).join('');
			if (!trimmed) continue;
			evidence.push({ id: sourceId, kind: evidenceKind, at, text: trimmed });
		}
	}
	return { items, evidence };
}

export function createSearchEngine(rt: MemoryV2Internal, deep?: SearchDeepBridge, limits: MemoryV2DeepLimits = DEFAULT_MEMORY_V2_DEEP_LIMITS): SearchEngine {
	async function resolveInfo(ctx: MemoryV2Context | undefined, options: SearchResolveOptions): Promise<SearchContextInfo | { status: 'denied' | 'unavailable'; reason: string }> {
		try { actorOf(rt, ctx); } catch { return { status: 'denied', reason: 'identity' }; }
		if (!ctx) return { status: 'denied', reason: 'context-missing' };
		const db = await rt.db.readDb();
		if (!db) return { status: 'unavailable', reason: 'db-unavailable' };
		let libraryId: string;
		try { libraryId = await libraryIdOf(rt); } catch { return { status: 'unavailable', reason: 'library-unavailable' }; }
		const dialog = ctx.entry === 'dialog' || ctx.conversationKind === 'dialog';
		let workspaceKey: string | null = null;
		let binding: Awaited<ReturnType<typeof workspaceBindingFor>> = null;
		if (!dialog) {
			if (!ctx.workspace && !ctx.workspaceBinding) return { status: 'unavailable', reason: 'workspace-unavailable' };
			try {
				binding = await workspaceBindingFor(rt, ctx);
				if (!binding) return { status: 'unavailable', reason: 'workspace-unavailable' };
				workspaceKey = binding.key;
			} catch { return { status: 'unavailable', reason: 'workspace-unavailable' }; }
		}
		const entry = ctx.entry ?? (dialog ? 'dialog' : 'agent');
		const evaluation = await evaluateTaskGrant(rt, ctx, {
			grant: options.grant ?? null,
			current: { recipient: ctx.recipient, deepRecipient: deep?.receiver() },
		});
		if (evaluation.state === 'stale') return { status: 'unavailable', reason: 'stale' };
		if (!evaluation.tools.query) return { status: 'denied', reason: 'query-denied' };
		const scopes = [...new Set([...evaluation.scopes.resident, ...evaluation.scopes.recall])];
		if (!scopes.length) return { status: 'denied', reason: 'scope-denied' };
		const view = settingsViewFor(rt, db, dialog ? null : workspaceKey);
		return {
			db, libraryId, workspaceKey, entry, scopes,
			writeScopes: evaluation.scopes.write,
			evaluation, binding, now: rt.now(), recallEnabled: view.effective.recallEnabled,
			originalText: evaluation.originalText === true, grantId: options.grant?.id,
		};
	}

	async function collectEligible(info: SearchContextInfo, ctx: MemoryV2Context, queryText: string,
		filters: { scope?: MemoryV2ScopeType; after?: string; before?: string; id?: string; topic?:string } = {}): Promise<MemoryV2Record[]> {
		// 详情只取当前主题、直接邻居、索引子路径及关联冲突。筛选仍在权限和冲突裁决之后。
		const rows = filters.topic?info.db.prepare(`WITH RECURSIVE
			near(t) AS (SELECT ? UNION SELECT dst FROM wiki_links WHERE src=? UNION SELECT src FROM wiki_links WHERE dst=?),
			pages(t) AS (SELECT t FROM near UNION SELECT l.dst FROM pages p JOIN wiki_labels w ON w.topic=p.t AND w.is_index=1
				JOIN wiki_links l ON l.src=p.t AND l.kind='contains'),
			base(id) AS (SELECT record_id FROM members WHERE topic_id IN pages UNION SELECT record FROM wiki_refs WHERE topic IN pages),
			eligible(id) AS (SELECT id FROM base UNION SELECT to_id FROM relations WHERE kind='conflict' AND from_id IN base
				UNION SELECT from_id FROM relations WHERE kind='conflict' AND to_id IN base)
			SELECT id FROM records WHERE id IN eligible AND status='active' AND verification='ok' ORDER BY id`)
			.all(filters.topic,filters.topic,filters.topic):info.db.prepare("SELECT id FROM records WHERE status = 'active' AND verification = 'ok' ORDER BY id").all() as { id?: unknown }[];
		const scopes = new Set(info.scopes);
		const hasQuery = Boolean(queryText.trim());
		const candidates: MemoryV2Record[] = [];
		for (const row of rows) {
			try {
				const id = rowString(row, 'id');
				if (!id) continue;
				const record = loadRecord(info.db, id);
				if (!record || !isEffectiveRecord(record, info.now)) continue;
				if (!record.sourceIds.length) continue;
				if (!scopes.has(record.scope.type)) continue;
				if (!directSourcesReady(info.db, record.id, record.version, record.evidenceKind)) continue;
				if (!dependenciesReady(info.db, record.id, info.now)) continue;
				if (!recordScopeAccess(info.db, ctx, record, info.workspaceKey, 'read').allowed) continue;
				candidates.push(record);
			} catch { /* 单条损坏只跳过自身 */ }
		}
		const cache = createLiveSourceCheckCache();
		const allow = (item: MemoryV2Record) => documentRecipient(rt,info.db,item.id,ctx)&&recordScopeAccess(info.db, ctx, item, info.workspaceKey, 'read').allowed && scopes.has(item.scope.type);
		const passed = await Promise.all(candidates.map(async record => {
			try { return await recordAndDependenciesLiveReady(rt, info.db, record, info.now, cache, allow); } catch { return false; }
		}));
		const visible = candidates.filter((_, index) => passed[index]);
		const ids = visible.map(record => record.id);
		if (!ids.length) return [];
		let relations: MemoryV2Relation[] = [];
		try {
			const placeholders = ids.map(() => '?').join(',');
			relations = (info.db.prepare(`SELECT * FROM relations WHERE kind = 'conflict' AND (from_id IN (${placeholders}) OR to_id IN (${placeholders})) ORDER BY id`).all(...ids, ...ids)).map(mapRelation);
		} catch { relations = []; }
		// 先在已获准的有效集合上解决冲突，再施加日期、范围、编号与问题等收窄条件，避免日期先筛掉冲突另一方。
		const losers = conflictLosers(relations, new Map(visible.map(record => [record.id, record])), hasQuery ? queryText : undefined);
		let eligible = visible.filter(record => !losers.has(record.id));
		if (filters.scope) eligible = eligible.filter(record => record.scope.type === filters.scope);
		if (filters.after || filters.before) eligible = eligible.filter(record => dateInRange(record, filters.after, filters.before));
		if (hasQuery) eligible = eligible.filter(record => !record.conditions.trim() || conditionsMatch(record.conditions, queryText));
		if (filters.id) eligible = eligible.filter(record => record.id === filters.id || safeCardAlias(record.id) === filters.id);
		return eligible;
	}

	function filterByRequestedScope(records: readonly MemoryV2Record[], scope: MemoryV2ScopeType | undefined, allowed: readonly MemoryV2ScopeType[]): { records: MemoryV2Record[]; denied: boolean } {
		if (!scope) return { records: [...records], denied: false };
		if (!allowed.includes(scope)) return { records: [], denied: true };
		return { records: records.filter(record => record.scope.type === scope), denied: false };
	}

	function rank(hints:Map<string,number>,records: readonly MemoryV2Record[], query: string): MemoryV2Record[] {
		const terms = lexicalTerms(query);
		return records.map(record => ({
			record,
			score: (hints.get(record.id)??0)+scoreRecord(record, { query, queryTerms: terms }),
		})).filter(item => item.score > 0)
			.sort((a, b) => b.score - a.score || safeCardAlias(a.record.id).localeCompare(safeCardAlias(b.record.id)))
			.map(item => item.record);
	}

	const wiki=createWikiReader();
	async function search(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, options: SearchResolveOptions = {}, proof?:WikiProof): Promise<MemoryV2SearchResult> {
		const shapeError = validateSearchInputShape(input);
		if (shapeError) return searchResult('invalid');
		const mode = input.mode ?? 'fast';
		if (mode === 'deep') {
			if (!deep) return searchResult('unavailable');
			const pre = await deep.preflight(ctx, input, options);
			if (!pre.allowed) return pre.result;
			return await deep.run(ctx, input, options);
		}
		const resolved = await resolveInfo(ctx, options);
		if ('status' in resolved) return mode === 'source' && resolved.status === 'unavailable' ? unavailableSource() : searchResult(resolved.status);
		const info = resolved;
		const liveCtx = ctx!;
		const resolvedPage=wiki.resolve(info,liveCtx,input,proof);
		if(!resolvedPage) return searchResult('stale');
		input=resolvedPage.input;
		const limit = input.limit ?? 5;
		if (input.after && input.after > (input.before ?? '9999-12-31')) return searchResult('invalid');
		const scopeCheck = filterByRequestedScope([], input.scope, info.scopes);
		if (scopeCheck.denied) return searchResult('denied');
		if (mode === 'history') {
			if (options.signal?.aborted) return searchResult('cancelled');
			const hits = await findHistory(rt, info, liveCtx, input, { signal: options.signal, canSend: options.canSend }).catch(() => null);
			if (options.signal?.aborted) return searchResult('cancelled');
			if (!hits) return searchResult(hits === null ? 'unavailable' : 'denied');
			if (!hits.length) return searchResult('empty');
			const result = searchResult('ok', { items: hits.map(hit => hit.card), detail: HISTORY_NOTE });
			// 只移除完整摘录，并同步缩小回执，避免缩短原话后仍声称它是完整证据。
			const budget = options.resultBudgetTokens ?? 8_000;
			while (result.items.length && estimateTextTokens(JSON.stringify(result)) > budget) {
				result.items.pop();
				result.truncated = true;
			}
			if (!result.items.length) return searchResult('empty', { truncated: true });
			historyResults.set(result, hits.slice(0, result.items.length).map(hit => hit.ref));
			return result;
		}
		const queryText = input.query ?? '';
		const hasQuery = Boolean(queryText.trim());
		// 查询、按编号读取、关联、时间线与回执复核共用同一份有效性、条件、日期、范围与冲突判定。
		const topicRead=mode==='detail' && /^T[a-f0-9]+$/u.test(input.id!);
		const root=topicRead?topicFor(info.db,input.id!):undefined;
		if(topicRead&&(!root||!info.db.prepare("SELECT 1 FROM sqlite_master WHERE name='wiki_links'").get())) return searchResult(proof?'stale':'unavailable');
		const records = await collectEligible(info, liveCtx, queryText, {
			...(root?{topic:String(root.id)}:{}),
			...(input.scope ? { scope: input.scope } : {}), ...(input.after ? { after: input.after } : {}), ...(input.before ? { before: input.before } : {}),
		});
		const hints=topicSignals(info.db,records,queryText,root?String(root.id):undefined);
		const matchesQuery = (record: MemoryV2Record): boolean => !hasQuery || rank(hints,[record], queryText).length > 0;
		const byId = async (id: string): Promise<MemoryV2Record | undefined> => {
			const record = records.find(item => item.id === id || safeCardAlias(item.id) === id);
			if (!record) return undefined;
			return matchesQuery(record) ? record : undefined;
		};
		if (mode === 'fast') {
			const matched = rank(hints,records, queryText).filter(record => conditionsMatch(record.conditions, queryText) || !record.conditions.trim());
			const limited = matched.slice(0, limit);
			if (!limited.length) return searchResult('empty');
			return searchResult('ok', { items: limited.map(record => cardOf(info.db, record)), detail: summaryNote(options.instruction) });
		}
		if (mode === 'detail' && /^T[a-f0-9]+$/u.test(input.id!)) {
			return wiki.render(info,liveCtx,input,records,matchesQuery,r=>cardOf(info.db,r),options.instruction??'',
				proof?.budget??options.resultBudgetTokens??8000,resolvedPage.position,proof);
		}
		if (mode === 'detail') {
			const record = await byId(input.id!);
			if (!record) return searchResult('unavailable');
			const { detail, truncated } = detailOf(record);
			return searchResult('ok', { items: [cardOf(info.db, record)], detail, truncated });
		}
		if (mode === 'source') {
			const record = await byId(input.id!);
			if (!record) return unavailableSource();
			const card = cardOf(info.db, record);
			if (!input.ref || !card.refs.includes(input.ref)) return unavailableSource();
			const excerpt = await permittedExcerpt(rt, input.ref, record, { recipient: liveCtx.recipient ? normalizeRecipientBinding(liveCtx.recipient) : undefined, originalAllowed: info.originalText });
			if (!excerpt) return unavailableSource();
			return searchResult('ok', { items: [card], excerpt, detail: SOURCE_NOTE });
		}
		if (mode === 'relation') {
			let base: MemoryV2Record | undefined;
			let pool = records;
			if (input.id) {
				const rawBase = records.find(item => item.id === input.id || safeCardAlias(item.id) === input.id);
				if (!rawBase) return searchResult('unavailable');
				base = rawBase;
				if (hasQuery) {
					// 编号与问题取交集：问题与目标无关时不得返回该条或它的关联。
					if (!matchesQuery(base)) return searchResult('empty');
					pool = pool.filter(record => record.id === base!.id || matchesQuery(record));
				}
			} else {
				pool = rank(hints,records, queryText);
				base = pool[0];
			}
			if (!base) return searchResult('empty');
			const relatedIds = new Set<string>([base.id]);
			try {
				const relations = info.db.prepare('SELECT * FROM relations WHERE from_id = ? OR to_id = ? ORDER BY id').all(base.id, base.id).map(mapRelation);
				for (const relation of relations) {
					if (relation.fromId === base.id) relatedIds.add(relation.toId);
					else relatedIds.add(relation.fromId);
				}
			} catch { /* 关系读取失败按无关联处理 */ }
			const visibleMap = new Map(pool.map(record => [record.id, record]));
			visibleMap.set(base.id, base);
			const related: MemoryV2Record[] = [];
			for (const id of relatedIds) {
				const record = visibleMap.get(id);
				if (record && record.id !== base.id) related.push(record);
			}
			const items = [base, ...related].slice(0, limit);
			return searchResult(items.length ? 'ok' : 'empty', { items: items.map(record => cardOf(info.db, record)) });
		}
		// timeline：按已知事件日与编号升序，未知日期单列末尾；限定日期时排除未知日期。
		let pool: MemoryV2Record[];
		if (input.id) {
			const base = records.find(item => item.id === input.id || safeCardAlias(item.id) === input.id);
			if (!base) return searchResult('unavailable');
			if (hasQuery && !matchesQuery(base)) return searchResult('empty');
			pool = records.filter(record => record.id === base.id
				|| (base.subject && record.subject === base.subject)
				|| (base.topic && record.topic === base.topic));
			if (hasQuery) pool = pool.filter(record => matchesQuery(record));
		} else {
			pool = rank(hints,records, queryText);
		}
		const dated = pool.filter(record => record.eventDate !== null && record.eventDate !== undefined);
		const undated = input.after || input.before ? [] : pool.filter(record => !record.eventDate);
		dated.sort((a, b) => (a.eventDate ?? '').localeCompare(b.eventDate ?? '') || safeCardAlias(a.id).localeCompare(safeCardAlias(b.id)));
		undated.sort((a, b) => safeCardAlias(a.id).localeCompare(safeCardAlias(b.id)));
		const ordered = [...dated, ...undated].slice(0, limit);
		if (!ordered.length) return searchResult('empty');
		return searchResult('ok', { items: ordered.map(record => cardOf(info.db, record)) });
	}

	async function validateItems(ctx: MemoryV2Context, items: readonly { recordId: string; version: number; scope: MemoryV2ScopeType; sourceFingerprints: string[] }[], options: SearchResolveOptions = {}): Promise<{ ok: boolean; records: MemoryV2Record[] }> {
		const resolved = await resolveInfo(ctx, options);
		if ('status' in resolved) return { ok: false, records: [] };
		const info = resolved;
		const eligible = await collectEligible(info, ctx, '');
		const byId = new Map(eligible.map(record => [record.id, record]));
		const records: MemoryV2Record[] = [];
		for (const item of items) {
			try {
				const record = byId.get(item.recordId);
				if (!record || record.version !== item.version || record.scope.type !== item.scope) return { ok: false, records: [] };
				const fingerprints = sourceFingerprintsFor(info.db, record.id, record.version);
				if (JSON.stringify(fingerprints) !== JSON.stringify(item.sourceFingerprints)) return { ok: false, records: [] };
				records.push(record);
			} catch { return { ok: false, records: [] }; }
		}
		return { ok: true, records };
	}

	async function excerptFor(ctx: MemoryV2Context, recordId: string, ref: string, options: SearchResolveOptions = {}): Promise<{ ref: string; text: string } | undefined> {
		const resolved = await resolveInfo(ctx, options);
		if ('status' in resolved) return undefined;
		const info = resolved;
		if (!info.originalText) return undefined;
		const eligible = await collectEligible(info, ctx, '');
		const record = eligible.find(item => item.id === recordId);
		if (!record) return undefined;
		const card = cardOf(info.db, record);
		if (!card.refs.includes(ref)) return undefined;
		return permittedExcerpt(rt, ref, record, { recipient: ctx.recipient ? normalizeRecipientBinding(ctx.recipient) : undefined, originalAllowed: info.originalText });
	}

	function recordForAlias(db: Db, alias: string): MemoryV2Record | undefined {
		const direct = loadRecord(db, alias);
		if (direct && safeCardAlias(direct.id) === alias) return direct;
		const rows = db.prepare("SELECT id FROM records WHERE status != 'purged' ORDER BY id").all() as { id?: unknown }[];
		for (const row of rows) {
			const id = rowString(row, 'id');
			if (id && safeCardAlias(id) === alias) return loadRecord(db, id);
		}
		return undefined;
	}

	async function visibleRecords(info: SearchContextInfo, ctx: MemoryV2Context, queryText: string,
		filters: { scope?: MemoryV2ScopeType; after?: string; before?: string; id?: string } = {}): Promise<MemoryV2Record[]> {
		return collectEligible(info, ctx, queryText, filters);
	}
	return {
		releaseWiki:wiki.release, replayWiki:(ctx,proof,options)=>search(ctx,{id:proof.id,mode:'detail'},options,proof),
		resolveInfo, visibleRecords, cardFor: cardOf, sourceFingerprints: sourceFingerprintsFor,
		deepEvidence: (r, i, c, records, options) => evidencePackage(r, i, c, records, options ?? {}),
		detailFor: detailOf, search, validateItems, excerptFor, recordForAlias,
	};
}

export { DEFAULT_MEMORY_V2_DEEP_LIMITS };
export type { MemoryV2DeepLimits };
export type { MemoryV2SearchInput, MemoryV2SearchResult };
export { sourceTextForRecord, dateInRange, normalizeRecipientBinding, entryPolicy, metaNumber, Buffer };
