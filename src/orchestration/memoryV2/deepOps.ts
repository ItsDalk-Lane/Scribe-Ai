import { findHistory, readHistoryRefs, type HistoryRef } from './history';
import { canTransferText } from './materialPolicy';
import { randomUUID } from 'node:crypto';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { Buffer } from 'node:buffer';
import type { SqliteDatabase } from '../knowledge/sqlite';
import { isLocalPreSendRejected } from '../../communication/modelRequestConfirmation';
import type { MemoryV2Internal } from './internal';
import { actorOf, libraryIdOf, recordScopeAccess, settingsViewFor, workspaceBindingFor, workspaceKeyOf } from './internal';
import { evaluateTaskGrant, getGrant } from './grantsOps';
import { entryPolicy, isRoundMemoryDisabled, normalizeRecipientBinding, recipientMatches } from './grants';
import { loadRecord, rowNumber, rowString } from './rows';
import { isEffectiveRecord } from './rules';
import { createLiveSourceCheckCache, directSourcesLiveReady, recordAndDependenciesLiveReady } from './sourcesOps';
import { conditionsMatch, lexicalTerms, safeCardAlias, scoreRecord } from './quickSelect';
import { estimateTextTokens } from './budget';
import type { MemoryV2QuickCard } from './quickTypes';
import {
	MemoryV2Error, type MemoryV2Context, type MemoryV2RecipientBinding, type MemoryV2Record, type MemoryV2TaskGrant,
} from './types';
import {
	DEFAULT_MEMORY_V2_DEEP_LIMITS, type MemoryV2DeepAnalysis, type MemoryV2DeepJobInfo, type MemoryV2DeepLimits,
	type MemoryV2DeepOptions, type MemoryV2SearchInput, type MemoryV2SearchResult, type MemoryV2ToolCard,
} from './toolTypes';
import {
	DEEP_SYSTEM_PROMPT, isHistoryAlias, parseDeepOutputRaw, renderDeepUserMessage, validDeepAnalysisShape, validateSearchInputShape,
} from './toolContract';
import { searchResult, type SearchContextInfo, type SearchEngine } from './searchOps';
import { sha256 } from './scope';
import { memoryV2ProtocolFixedQuery } from '../../communication/memoryWire';

type Db = SqliteDatabase;
type Row = Record<string, unknown>;

export interface DeepRunOptions {
	grant?: MemoryV2TaskGrant | null;
	instruction?: string;
	steeringTexts?: string[];
	signal?: AbortSignal;
	parallelDeep?: boolean;
	/** 审批包摘要：材料、问题、上下文或接收方变化后必须重新审批。 */
	approvedDigest?: string;
	/** 真实工具执行器提供的最新出站网络权限复核。 */
	canSend?: () => boolean;
	/** 当前工具回执可用剩余空间换算出的结果预算上限。 */
	resultBudgetTokens?: number;
}

export interface DeepApprovalInfo {
	digest: string;
	target: string;
	summary: string;
	reason: string;
}

export interface DeepPreflightResult {
	allowed: true;
	reason: string;
	approval: DeepApprovalInfo;
}

export interface DeepPanelResult {
	status: 'ok' | 'stale' | 'unavailable';
	analysis: MemoryV2DeepAnalysis | null;
	cards: MemoryV2QuickCard[];
}

/** 原任务面板只提供任务标识，由服务从在途原任务上下文恢复完整绑定。 */
export interface DeepPanelTaskInput {
	jobId: string;
	conversationId: string;
	taskId: string;
	actor?: string;
	dialog?: boolean;
	workspace?: import('../workspace').Workspace;
}

/** 裁减后真正发送给深度模型的无正文材料快照：仅存编号、版本、范围、来源定位与指纹，绝不持久化原文证据或查询文字。 */
export interface DeepSentEvidenceRef {
	id: string;
	kind: 'user' | 'verified' | 'failed';
	at: string;
	textHash: string;
}

export interface DeepSentSnapshot {
	/** 历史定位只在本次任务内存中保留。 */
	history?: HistoryRef[];
	records: { recordId: string; version: number; scope: string; fingerprints: string[] }[];
	evidence: DeepSentEvidenceRef[];
	evidenceDigest: string;
	queryHash?: string;
}

export interface DeepEngine {
	quotaSnapshot(db: Db, ctx: MemoryV2Context, at: number): import('./types').MemoryV2QuotaSnapshot;
	preflight(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, options?: DeepRunOptions): Promise<DeepPreflightResult | { allowed: false; result: MemoryV2SearchResult }>;
	run(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, options?: DeepRunOptions): Promise<MemoryV2SearchResult>;
	receiver(): MemoryV2RecipientBinding | undefined;
	getJob(ctx: MemoryV2Context | undefined, jobId: string): Promise<MemoryV2DeepJobInfo | undefined>;
	listJobs(ctx: MemoryV2Context | undefined): Promise<MemoryV2DeepJobInfo[]>;
	collectDelivery(ctx: MemoryV2Context | undefined, grant?: MemoryV2TaskGrant | null): Promise<{ jobs: { id: string; cards: MemoryV2QuickCard[] }[] }>;
	markDelivered(ctx: MemoryV2Context | undefined, jobIds: readonly string[]): Promise<void>;
	cancelJobs(filter: { grantId?: string; taskId?: string; conversationId?: string; all?: boolean; reason: string }): number;
	releaseTask(ctx: MemoryV2Context | undefined): void;
	canProject(ctx: MemoryV2Context, binding?: { grantId?: string; job?: string }): Promise<boolean>;
	getJobResult(ctx: MemoryV2Context | undefined, jobId: string): Promise<DeepPanelResult | undefined>;
	getJobResultForTask(input: DeepPanelTaskInput): Promise<DeepPanelResult | undefined>;
	snapshotOf(result: MemoryV2SearchResult): DeepSentSnapshot | undefined;
	recheckSnapshot(ctx: MemoryV2Context, snapshot: DeepSentSnapshot, options: DeepRunOptions): Promise<boolean>;
	dispose(): Promise<void>;
}

interface DeepJobRuntime {
	id: string;
	controller: AbortController;
	result?: MemoryV2SearchResult;
	analysis?: MemoryV2DeepAnalysis | null;
	cards?: MemoryV2QuickCard[];
	snapshot?: DeepSentSnapshot;
	query?: string;
	destination: MemoryV2RecipientBinding;
	grantId?: string;
	conversationId: string;
	taskId: string;
	targetVersion: string;
	context: MemoryV2Context;
	done: boolean;
	sent: boolean;
	released: boolean;
	timer?: ReturnType<typeof setTimeout>;
	poll?: ReturnType<typeof setInterval>;
}

interface PackageItem {
	card: MemoryV2ToolCard;
	record: Pick<MemoryV2Record, 'id' | 'version' | 'scope' | 'title'>;
	history?: HistoryRef;
	fingerprints: string[];
}

interface DeepPackage {
	items: MemoryV2ToolCard[];
	evidence: { id: string; kind: 'user' | 'verified' | 'failed'; at: string; text: string }[];
	meta: Map<string, PackageItem>;
}

interface DeepPayload {
	goal: 'answer' | 'apply';
	question: string;
	context: string;
	maxSelected: number;
	items: MemoryV2ToolCard[];
	evidence: { id: string; kind: 'user' | 'verified' | 'failed'; at: string; text: string }[];
}

function pad(value: number): string {
	return value < 10 ? '0' + value : String(value);
}

function localDay(ms: number): string {
	const date = new Date(ms);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localMonth(ms: number): string {
	const date = new Date(ms);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

function receiverKey(recipient: MemoryV2RecipientBinding | undefined): string {
	return recipient ? JSON.stringify([recipient.providerId, recipient.model, recipient.protocol, recipient.baseUrl, recipient.fingerprint]) : '';
}

function sameReceiver(a: MemoryV2RecipientBinding | undefined, b: MemoryV2RecipientBinding | undefined): boolean {
	return recipientMatches(a, b);
}

function chooseGoal(question: string): 'answer' | 'apply' {
	return /(?:历史|过去|当时|曾经|发生(?:了)?什么|为什么|为何|是否|是谁|什么时候|哪一天|\bwhat happened\b|\bwhen did\b|\bwhy did\b|\bdid .*(?:happen|do)\b)/iu.test(question)
		? 'answer' : 'apply';
}

function maxSelectedOf(input: MemoryV2SearchInput): number {
	return Math.min(input.limit ?? 5, 6);
}

function deepError(name: string, message: string) {
	return Object.assign(new Error(message), { name });
}

export function createDeepEngine(rt: MemoryV2Internal, options: MemoryV2DeepOptions = {}, getSearch: () => SearchEngine): DeepEngine {
	const defaults = { ...DEFAULT_MEMORY_V2_DEEP_LIMITS, ...options.limits };
	function limitsNow(): MemoryV2DeepLimits {
		const live = options.resolveLimits?.();
		return {
			taskLimit: live?.taskLimit ?? defaults.taskLimit,
			dailyLimit: live?.dailyLimit ?? defaults.dailyLimit,
			monthlyLimit: live?.monthlyLimit ?? defaults.monthlyLimit,
			maxInputBytes: live?.maxInputBytes ?? defaults.maxInputBytes,
			maxOutputTokens: live?.maxOutputTokens ?? defaults.maxOutputTokens,
			timeoutMs: live?.timeoutMs ?? defaults.timeoutMs,
		};
	}
	const active = new Map<string, DeepJobRuntime>();
	const notify = () => {
		try { (options as { onJobChange?: () => void }).onJobChange?.(); } catch { /* 界面刷新失败不影响任务 */ }
	};

	function evidenceRefOf(item: DeepPayload['evidence'][number]): DeepSentEvidenceRef {
		return {
			id: item.id, kind: item.kind, at: item.at,
			textHash: sha256('scribe-memory-v2-deep-evidence\0' + item.text),
		};
	}

	function evidenceDigestOf(refs: readonly DeepSentEvidenceRef[]): string {
		return sha256('scribe-memory-v2-deep-evidence-set\0' + JSON.stringify(refs));
	}

	function queryHashOf(query: string | undefined): string | undefined {
		const trimmed = query?.trim();
		return trimmed ? sha256('scribe-memory-v2-deep-query\0' + trimmed) : undefined;
	}

	function persistedSentOf(snapshot: DeepSentSnapshot): DeepSentSnapshot {
		return {
			records: snapshot.records.map(item => ({
				recordId: item.recordId, version: item.version, scope: item.scope, fingerprints: [...item.fingerprints],
			})),
			evidence: snapshot.evidence.map(item => ({
				id: item.id, kind: item.kind, at: item.at, textHash: item.textHash,
			})),
			evidenceDigest: snapshot.evidenceDigest,
			...(snapshot.queryHash ? { queryHash: snapshot.queryHash } : {}),
		};
	}
	const parallelDefault = () => typeof options.parallel === 'function' ? options.parallel() : options.parallel === true;

	function receiver(): MemoryV2RecipientBinding | undefined {
		try { return normalizeRecipientBinding(options.resolveReceiver?.()); } catch { return undefined; }
	}

	function metaGet(db: Db, key: string): number {
		const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: unknown } | undefined;
		const value = Number(row?.value ?? 0);
		return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
	}

	function metaSet(db: Db, key: string, value: number): void {
		db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(Math.max(0, Math.floor(value))));
	}

	function quotaKeys(ctx: MemoryV2Context, at: number) {
		return {
			task: `deep_calls:task:${ctx.conversationId ?? ''}:${ctx.taskId ?? ''}`,
			day: `deep_calls:day:${localDay(at)}`,
			month: `deep_calls:month:${localMonth(at)}`,
		};
	}

	function quotaSnapshot(db: Db, ctx: MemoryV2Context, at: number) {
		const keys = quotaKeys(ctx, at);
		const limits = limitsNow();
		return {day:metaGet(db,keys.day),month:metaGet(db,keys.month),dayLimit:limits.dailyLimit,monthLimit:limits.monthlyLimit};
	}

	function quotaReason(db: Db, ctx: MemoryV2Context, at: number): string | undefined {
		const keys = quotaKeys(ctx, at);
		const limits = limitsNow();
		if (metaGet(db, keys.task) >= limits.taskLimit) return 'task-limit';
		if (metaGet(db, keys.day) >= limits.dailyLimit) return 'daily-limit';
		if (metaGet(db, keys.month) >= limits.monthlyLimit) return 'monthly-limit';
		return undefined;
	}

	async function resolveDeepContext(ctx: MemoryV2Context | undefined, run: DeepRunOptions) {
		try { actorOf(rt, ctx); } catch { return { error: searchResult('denied') }; }
		if (!ctx) return { error: searchResult('denied') };
		const db = await rt.db.readDb();
		if (!db) return { error: searchResult('unavailable') };
		const dialog = ctx.entry === 'dialog' || ctx.conversationKind === 'dialog';
		const entry = ctx.entry ?? (dialog ? 'dialog' : 'agent');
		const policy = entryPolicy(entry);
		if (!policy.deepAllowed) return { error: searchResult('denied') };
		if (isRoundMemoryDisabled(run.instruction) || (run.steeringTexts ?? []).some(text => isRoundMemoryDisabled(text))) {
			return { error: searchResult('denied') };
		}
		const destination = receiver();
		if (!destination || !options.send) return { error: searchResult('unavailable') };
		let workspaceKey: string | null = null;
		if (!dialog) {
			if (!ctx.workspace && !ctx.workspaceBinding) return { error: searchResult('unavailable') };
			try {
				const binding = await workspaceBindingFor(rt, ctx);
				if (!binding) return { error: searchResult('unavailable') };
				workspaceKey = binding.key;
			} catch { return { error: searchResult('unavailable') }; }
		}
		const evaluation = await evaluateTaskGrant(rt, ctx, {
			grant: run.grant ?? null,
			current: { recipient: ctx.recipient, deepRecipient: destination },
		});
		if (evaluation.state === 'stale' || evaluation.state === 'missing') return { error: searchResult('unavailable') };
		if (!evaluation.deep) return { error: searchResult('denied') };
		if (!evaluation.tools.query) return { error: searchResult('denied') };
		if (options.paused?.()) return { error: searchResult('unavailable', { gaps: ['深度回忆已暂停。'] }) };
		if (run.canSend?.() === false) return { error: searchResult('denied') };
		const view = settingsViewFor(rt, db, dialog ? null : workspaceKey);
		if (!view.effective.deepEnabled || !view.effective.deepAuthorized) return { error: searchResult('denied') };
		const libraryId = await libraryIdOf(rt);
		return {
			db, ctx, entry, workspaceKey, destination, evaluation, recallEnabled: view.effective.recallEnabled, libraryId,
			deepOriginal: evaluation.deepOriginal === true,
		};
	}

	function transferableRequest(query: string | undefined, run: DeepRunOptions | undefined): boolean {
		return [query ?? '', run?.instruction ?? '', ...(run?.steeringTexts ?? [])].every(canTransferText);
	}

	async function buildPackage(ctx: MemoryV2Context, resolved: Awaited<ReturnType<typeof resolveDeepContext>> & { db: Db; workspaceKey: string | null }, input: MemoryV2SearchInput, run: DeepRunOptions): Promise<DeepPackage | { error: MemoryV2SearchResult }> {
		// 预审与执行都必须在截取上下文、展示审批和预留额度前核对完整输入。
		if (!transferableRequest(input.query, run)) return { error: searchResult('denied') };
		const search = getSearch();
		const info = await search.resolveInfo(ctx, {
			grant: run.grant ?? null, instruction: run.instruction, steeringTexts: run.steeringTexts, signal: run.signal,
		});
		if ('status' in info) return { error: searchResult(info.status === 'denied' ? 'denied' : 'unavailable') };
		const query = input.query!.trim();
		const visible = await search.visibleRecords(info, ctx, query, {
			...(input.scope ? { scope: input.scope } : {}),
			...(input.after ? { after: input.after } : {}),
			...(input.before ? { before: input.before } : {}),
			...(input.id ? { id: input.id } : {}),
		});
		const terms = lexicalTerms(query);
		const ranked = visible.map(record => ({
			record, score: scoreRecord(record, { query, queryTerms: terms }),
		})).filter(item => item.score > 0 && (conditionsMatch(item.record.conditions, query) || !item.record.conditions.trim()))
			.sort((a, b) => b.score - a.score || safeCardAlias(a.record.id).localeCompare(safeCardAlias(b.record.id)))
			.slice(0, 20)
			.map(item => item.record);
		const originalAllowed = resolved.deepOriginal === true;
		// 只有两个接收方都可接收原话时才补查。结果会交给主模型，不能借深度分析扩大权限。
		const history = originalAllowed && info.originalText && !input.id && (!input.scope || input.scope === 'workspace')
			? await findHistory(rt, info, ctx, { ...input, limit: 6 }, {
				deep: resolved.destination, signal: run.signal, canSend: run.canSend,
				hints: ranked.slice(0, 3).flatMap(record => [record.subject, record.topic, record.title, record.summary].filter((s): s is string => !!s)),
			}).catch(() => null) : undefined;
		if (run.signal?.aborted) return { error: searchResult('cancelled') };
		if (!ranked.length && !history?.length) return { error: history === null ? searchResult('unavailable')
			: searchResult('empty', { gaps: ['没有可核对的记忆候选。'] }) };
		const pkg = await search.deepEvidence(rt, info, ctx, ranked, {
			recipient: resolved.destination, originalAllowed,
		});
		const meta = new Map<string, PackageItem>();
		for (const card of pkg.items) {
			const record = ranked.find(item => safeCardAlias(item.id) === card.id);
			if (!record) continue;
			meta.set(card.id, { card, record, fingerprints: search.sourceFingerprints(resolved.db, record.id, record.version) });
		}
		// 把前两条相关原话放在靠前位置，避免预算裁剪完全丢掉另一类证据。
		const items = [...pkg.items];
		for (const [index, hit] of (history ?? []).entries()) {
			const { card, ref } = hit;
			items.splice(Math.min(items.length, 1 + index * 2), 0, card);
			meta.set(card.id, { card, history: ref, fingerprints: [ref.fingerprint],
				record: { id: card.id, version: 1, scope: { type: 'workspace', key: info.workspaceKey! }, title: card.when } });
		}
		return { items: items.slice(0, 20), evidence: pkg.evidence, meta };
	}

	function trimPayload(payload: DeepPayload, maxInputBytes: number): DeepPayload | undefined {
		const current: DeepPayload = { ...payload, items: [...payload.items], evidence: [...payload.evidence] };
		const bytes = () => Buffer.byteLength(DEEP_SYSTEM_PROMPT, 'utf8') + Buffer.byteLength(renderDeepUserMessage(current), 'utf8');
		while (bytes() > maxInputBytes && current.evidence.length) current.evidence.pop();
		while (bytes() > maxInputBytes && current.items.length) current.items.pop();
		// 禁止零卡片外发：裁到没有候选时直接跳过，不预留额度也不调用模型。
		if (!current.items.length || bytes() > maxInputBytes) return undefined;
		const keptIds = new Set(current.items.map(card => card.id));
		const keptRefs = new Set(current.items.flatMap(card => card.refs));
		current.evidence = current.evidence.filter(item => keptRefs.has(item.id) && current.items.some(card => card.refs.includes(item.id)));
		void keptIds;
		if (bytes() > maxInputBytes) return undefined;
		return current;
	}

	/** 以裁减后的真实发送载荷建立唯一核验快照，禁止引用未发送的卡片或证据。 */
	function restrictPackage(pkg: DeepPackage, payload: DeepPayload): DeepPackage {
		const meta = new Map<string, PackageItem>();
		for (const card of payload.items) {
			const item = pkg.meta.get(card.id);
			if (item) meta.set(card.id, item);
		}
		return { items: [...payload.items], evidence: [...payload.evidence], meta };
	}

	function digestOf(payload: DeepPayload, destination: MemoryV2RecipientBinding, originalAllowed: boolean): string {
		return sha256('scribe-memory-v2-deep-approval\0' + JSON.stringify({
			payload, receiver: receiverKey(destination), originalAllowed, limits: limitsNow(),
		}));
	}

	function approvalReason(resolved: Awaited<ReturnType<typeof resolveDeepContext>> & { destination: MemoryV2RecipientBinding }, payload: DeepPayload, contextChars: number): string {
		const limits = limitsNow();
		const price = options.modelPrice?.(resolved.destination);
		const feeText = price
			? `当前费率：输入 ${price.input} / 输出 ${price.output} / 缓存读 ${price.cacheRead} / 缓存写 ${price.cacheWrite}（每百万 Token，${price.endpoint}）；按服务商实际报告计量。`
			: '当前未取得费率，不虚报费用；按服务商实际报告计量。';
		const quotes = payload.items.filter(card => isHistoryAlias(card.id)).length;
		const originalText = quotes ? '跨会话聊天原话 ' + quotes + ' 条，来源短证据 ' + payload.evidence.length + ' 条，本次同步返回'
			: payload.evidence.length
			? `已获原文转交许可，随包发送来源短证据 ${payload.evidence.length} 条`
			: '未获原文转交许可，只发送记忆卡片，不发送原始记录或工具原文';
		return `本次将发送给 ${resolved.destination.providerId} / ${resolved.destination.model}（${resolved.destination.protocol || '未知协议'}，${resolved.destination.baseUrl}）：问题 1 条（${Array.from(payload.question).length} 字）、用户上下文 ${contextChars} 字、筛选后的记忆卡片 ${payload.items.length - quotes} 条；${originalText}。单次输入上限 ${limits.maxInputBytes} 字节、输出上限 ${limits.maxOutputTokens} Token；任务上限 ${limits.taskLimit} 次、每日 ${limits.dailyLimit} 次、每月 ${limits.monthlyLimit} 次；${feeText}`;
	}

	function approvalSummary(payload: DeepPayload, contextChars: number): string {
		const quotes = payload.items.filter(card => isHistoryAlias(card.id)).length;
		const originalText = quotes ? '跨会话聊天原话 ' + quotes + ' 条，来源短证据 ' + payload.evidence.length + ' 条，本次同步返回'
			: payload.evidence.length
			? `原文短证据 ${payload.evidence.length} 条`
			: '无原文（未获原文许可）';
		return `材料：问题 ${Array.from(payload.question).length} 字 · 上下文 ${contextChars} 字 · 记忆卡片 ${payload.items.length - quotes} 条 · ${originalText}`;
	}

	async function preflight(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, run: DeepRunOptions = {}): Promise<DeepPreflightResult | { allowed: false; result: MemoryV2SearchResult }> {
		const shapeError = validateSearchInputShape(input);
		if (shapeError || (input.mode ?? 'fast') !== 'deep') return { allowed: false, result: searchResult('invalid') };
		const resolved = await resolveDeepContext(ctx, run);
		if ('error' in resolved) return { allowed: false, result: resolved.error! };
		const pkg = await buildPackage(resolved.ctx, resolved, input, run);
		if ('error' in pkg) return { allowed: false, result: pkg.error };
		const maxSelected = maxSelectedOf(input);
		const question = input.query!.trim();
		if (Array.from(question).length > 500) return { allowed: false, result: searchResult('invalid') };
		const contextText = Array.from((run.instruction ?? '').trim()).slice(0, 400).join('');
		const payload = trimPayload({ goal: chooseGoal(question), question, context: contextText, maxSelected, items: pkg.items, evidence: pkg.evidence }, limitsNow().maxInputBytes);
		if (!payload) return { allowed: false, result: searchResult('budget') };
		const reason = quotaReason(resolved.db, resolved.ctx, rt.now());
		if (reason) return { allowed: false, result: searchResult('budget') };
		const digest = digestOf(payload, resolved.destination, resolved.deepOriginal);
		const summary = approvalSummary(payload, Array.from(contextText).length);
		const reasonText = approvalReason(resolved, payload, Array.from(contextText).length);
		return {
			allowed: true,
			reason: reasonText,
			approval: {
				digest, target: `${resolved.destination.providerId} / ${resolved.destination.model} @ ${resolved.destination.baseUrl}`,
				summary, reason: reasonText,
			},
		};
	}

	/** 核对完整发送快照：所有已发卡片（含未选中项）及来源原文均从原来源按当前授权重读并核对指纹，不依赖持久副本。 */
	async function sentSnapshotLive(ctx: MemoryV2Context, db: Db, info: SearchContextInfo, destination: MemoryV2RecipientBinding,
		snapshot: DeepSentSnapshot, originalAllowed: boolean, queryOverride?: string): Promise<boolean> {
		if (!Array.isArray(snapshot.records) || !Array.isArray(snapshot.evidence)) return false;
		if (snapshot.evidenceDigest !== evidenceDigestOf(snapshot.evidence)) return false;
		const liveQuery = queryOverride ?? '';
		if (queryHashOf(liveQuery) !== snapshot.queryHash) return false;
		if (snapshot.history?.length) {
			if (!originalAllowed || !await readHistoryRefs(rt, info, ctx, snapshot.history, destination).catch(() => undefined)) return false;
		}
		const visible = new Set((await getSearch().visibleRecords(info, ctx, liveQuery)).map(record => record.id));
		const scopes = new Set(info.scopes);
		const cache = createLiveSourceCheckCache();
		const liveRecords: MemoryV2Record[] = [];
		for (const item of snapshot.records) {
			try {
				const latest = loadRecord(db, item.recordId);
				if (!latest || latest.version !== item.version || latest.scope.type !== item.scope) return false;
				if (!isEffectiveRecord(latest, rt.now()) || !scopes.has(latest.scope.type)) return false;
				if (!recordScopeAccess(db, ctx, latest, info.workspaceKey, 'read').allowed) return false;
				if (!await directSourcesLiveReady(rt, db, latest.id, latest.version, latest.evidenceKind, cache)) return false;
				const allow = (record: MemoryV2Record) => recordScopeAccess(db, ctx, record, info.workspaceKey, 'read').allowed && scopes.has(record.scope.type);
				if (!await recordAndDependenciesLiveReady(rt, db, latest, rt.now(), cache, allow)) return false;
				const fingerprints = getSearch().sourceFingerprints(db, latest.id, latest.version);
				if (JSON.stringify(fingerprints) !== JSON.stringify(item.fingerprints)) return false;
				if (!visible.has(latest.id)) return false;
				liveRecords.push(latest);
			} catch { return false; }
		}
		if (snapshot.evidence.length > 0) {
			if (!originalAllowed) return false;
			const livePkg = await getSearch().deepEvidence(rt, info, ctx, liveRecords, { recipient: destination, originalAllowed: true }).catch(() => undefined);
			if (!livePkg) return false;
			const liveById = new Map(livePkg.evidence.map(item => [item.id, evidenceRefOf(item)]));
			for (const sentItem of snapshot.evidence) {
				const liveItem = liveById.get(sentItem.id);
				if (!liveItem || liveItem.kind !== sentItem.kind || liveItem.at !== sentItem.at || liveItem.textHash !== sentItem.textHash) {
					return false;
				}
			}
		}
		return true;
	}

	function metaSnapshot(meta: readonly PackageItem[], evidence: readonly DeepPayload['evidence'][number][], query?: string): DeepSentSnapshot {
		const evidenceRefs = evidence.map(evidenceRefOf);
		const hash = queryHashOf(query);
		const snapshot: DeepSentSnapshot = {
			...(meta.some(item => item.history) ? { history: meta.flatMap(item => item.history ? [item.history] : []) } : {}),
			records: meta.filter(item => !item.history).map(item => ({ recordId: item.record.id, version: item.record.version, scope: item.record.scope.type, fingerprints: [...item.fingerprints] })),
			evidence: evidenceRefs,
			evidenceDigest: evidenceDigestOf(evidenceRefs),
			...(hash ? { queryHash: hash } : {}),
		};
		return snapshot;
	}

	async function checkLive(ctx: MemoryV2Context, run: DeepRunOptions | undefined, destination: MemoryV2RecipientBinding,
		meta?: readonly PackageItem[], evidenceCount = 0, evidenceExpected?: readonly DeepPayload['evidence'][number][], query?: string): Promise<boolean> {
		if (run?.signal?.aborted || run?.canSend?.() === false || !transferableRequest(query, run)) return false;
		if (options.paused?.()) return false;
		const current = receiver();
		if (!sameReceiver(current, destination)) return false;
		const db = await rt.db.readDb();
		if (!db) return false;
		const evaluation = await evaluateTaskGrant(rt, ctx, {
			grant: run?.grant ?? null, current: { recipient: ctx.recipient, deepRecipient: current },
		});
		if (!evaluation.deep || !evaluation.tools.query) return false;
		const expectedEvidence = evidenceExpected ?? [];
		if ((evidenceCount > 0 || expectedEvidence.length > 0) && !evaluation.deepOriginal) return false;
		if (!meta?.length) return true;
		const info = await getSearch().resolveInfo(ctx, {
			grant: run?.grant ?? null, instruction: run?.instruction, steeringTexts: run?.steeringTexts, signal: run?.signal,
		});
		if ('status' in info) return false;
		return sentSnapshotLive(ctx, db, info, destination, metaSnapshot(meta, expectedEvidence, query), evaluation.deepOriginal, query);
	}

	async function collectionLive(ctx: MemoryV2Context, db: Db, info: SearchContextInfo, destination: MemoryV2RecipientBinding,
		snapshot: DeepSentSnapshot, evaluation: Awaited<ReturnType<typeof evaluateTaskGrant>>, queryOverride?: string): Promise<boolean> {
		if (!evaluation.deep || !evaluation.tools.query) return false;
		if (snapshot.evidence.length > 0 && !evaluation.deepOriginal) return false;
		return sentSnapshotLive(ctx, db, info, destination, snapshot, evaluation.deepOriginal, queryOverride);
	}

	async function reserve(ctx: MemoryV2Context, destination: MemoryV2RecipientBinding, goal: 'answer' | 'apply', grantId: string | undefined,
		now: number, workspaceKey: string | null, delivery: 'sync' | 'parallel'): Promise<{ ok: true; jobId: string } | { ok: false; result: MemoryV2SearchResult }> {
		const db = await rt.db.writeDb();
		db.exec('BEGIN IMMEDIATE');
		try {
			const reason = quotaReason(db, ctx, now);
			if (reason) {
				db.exec('ROLLBACK');
				return { ok: false, result: searchResult('budget') };
			}
			const keys = quotaKeys(ctx, now);
			metaSet(db, keys.task, metaGet(db, keys.task) + 1);
			metaSet(db, keys.day, metaGet(db, keys.day) + 1);
			metaSet(db, keys.month, metaGet(db, keys.month) + 1);
			const jobId = 'dj_' + randomUUID().replace(/-/gu, '').slice(0, 24);
			db.prepare(`INSERT INTO deep_jobs(id, actor, library_id, workspace_key, conversation_id, task_id, target_version, grant_id,
				receiver_json, goal, status, created_at, updated_at, dispatched, quota_day, quota_month, delivery)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, 0, ?, ?, ?)`)
				.run(jobId, rt.ownerContext, await libraryIdOf(rt), workspaceKey, ctx.conversationId ?? '',
					ctx.taskId ?? '', ctx.targetVersion ?? '', grantId ?? null, JSON.stringify(destination), goal, now, now,
					localDay(now), localMonth(now), delivery);
			db.exec('COMMIT');
			return { ok: true, jobId };
		} catch {
			try { db.exec('ROLLBACK'); } catch { /* ignore */ }
			throw new MemoryV2Error('unavailable', '无法预留深度回忆额度。');
		}
	}

	/** 原子核销未派发任务：按任务预留时的日期/月键释放，避免跨日释放到错误日期。 */
	async function release(jobId: string, status: 'cancelled' | 'failed' | 'stale', error?: string): Promise<void> {
		try {
			const db = await rt.db.writeDb();
			db.exec('BEGIN IMMEDIATE');
			try {
				const row = db.prepare('SELECT dispatched, quota_day, quota_month, task_id, conversation_id, status FROM deep_jobs WHERE id = ?').get(jobId);
				if (!row) { db.exec('COMMIT'); return; }
				const terminal = ['cancelled', 'failed', 'stale', 'done', 'delivered'].includes(rowString(row, 'status'));
				const updated = db.prepare(`UPDATE deep_jobs SET status = ?, error = ?, updated_at = ? WHERE id = ? AND dispatched = 0 AND status IN ('running', 'pending')`)
					.run(status, error ?? null, rt.now(), jobId);
				if (!terminal && Number(updated.changes) === 1 && !rowNumber(row, 'dispatched')) {
					const taskKey = `deep_calls:task:${rowString(row, 'conversation_id')}:${rowString(row, 'task_id')}`;
					const dayKey = `deep_calls:day:${rowString(row, 'quota_day') || localDay(rt.now())}`;
					const monthKey = `deep_calls:month:${rowString(row, 'quota_month') || localMonth(rt.now())}`;
					metaSet(db, taskKey, Math.max(0, metaGet(db, taskKey) - 1));
					metaSet(db, dayKey, Math.max(0, metaGet(db, dayKey) - 1));
					metaSet(db, monthKey, Math.max(0, metaGet(db, monthKey) - 1));
				}
				db.exec('COMMIT');
			} catch { try { db.exec('ROLLBACK'); } catch { /* ignore */ } }
		} catch { /* 释放失败保留占用，不虚报成功 */ }
	}

	async function retainReservedQuota(jobId: string, status: string, error?: string): Promise<void> {
		try {
			const db = await rt.db.writeDb();
			db.prepare('UPDATE deep_jobs SET status = ?, error = ?, updated_at = ? WHERE id = ?').run(status, error ?? null, rt.now(), jobId);
		} catch { /* 保留占用 */ }
	}

	async function markDone(jobId: string, result: MemoryV2SearchResult, selectedMeta: readonly PackageItem[], sent?: DeepSentSnapshot): Promise<void> {
		try {
			const db = await rt.db.writeDb();
			const meta = JSON.stringify({
				status: result.status,
				selected: selectedMeta.map(item => ({
					recordId: item.record.id, alias: item.card.id, version: item.record.version,
					scope: item.record.scope.type, sourceFingerprints: item.fingerprints,
				})),
				...(sent ? { sent: persistedSentOf(sent) } : {}),
			});
			db.prepare("UPDATE deep_jobs SET status = 'done', result_meta_json = ?, error = NULL, updated_at = ? WHERE id = ?").run(meta, rt.now(), jobId);
		} catch { /* 元数据写入失败时结果仍在内存；不得伪造持久结果 */ }
	}

	function validateOutput(raw: string, goal: 'answer' | 'apply', maxSelected: number, pkg: DeepPackage): { ok: true; analysis: MemoryV2DeepAnalysis | null; selected: PackageItem[]; gaps: string[] } | { ok: false } {
		const parsed = parseDeepOutputRaw(raw);
		if (!parsed.ok || !validDeepAnalysisShape(parsed.value)) return { ok: false };
		const value = parsed.value as MemoryV2DeepAnalysis;
		if (![...value.gaps, value.advice].every(canTransferText)) return { ok: false };
		// 深度模型可逐字引用已核验且实际发出的业务规则。新增文字、推断或无依据的引用仍按原始资料核验。
		for (const claim of [...value.facts, ...value.inferences]) {
			if (!canTransferText(claim.text) && !claim.ids.some(id => pkg.meta.get(id)?.card.text === claim.text)) return { ok: false };
		}
		if (goal === 'answer' && value.advice !== '') return { ok: false };
		if (value.selected.length > maxSelected) return { ok: false };
		// 选入未知编号属于伪造引用；部分结论引用错误时按规则删除错误结论及依赖判断。
		if (value.selected.some(id => !pkg.meta.has(id))) return { ok: false };
		if (new Set(value.selected).size !== value.selected.length) return { ok: false };
		const selectedSet = new Set(value.selected);
		const validClaims = (claims: MemoryV2DeepAnalysis['facts']) => claims.filter(claim => claim.ids.every(id => selectedSet.has(id)));
		const facts = validClaims(value.facts);
		const inferences = validClaims(value.inferences);
		const originalClaims = value.facts.length + value.inferences.length;
		const removedAny = facts.length !== value.facts.length || inferences.length !== value.inferences.length;
		if (originalClaims > 0 && facts.length + inferences.length === 0) return { ok: false };
		if (selectedSet.size === 0) {
			if (value.advice !== '' || value.gaps.length === 0) return { ok: false };
			return { ok: true, analysis: null, selected: [], gaps: [...value.gaps] };
		}
		let finalFacts = facts;
		let finalInferences = removedAny ? [] : inferences;
		let finalAdvice = removedAny ? '' : value.advice;
		let selectedIds = value.selected;
		if (removedAny) {
			// 删除失据的推断、建议与不再有任何剩余结论支持的卡片。
			const supported = new Set<string>();
			for (const claim of [...finalFacts, ...finalInferences]) for (const id of claim.ids) supported.add(id);
			selectedIds = value.selected.filter(id => supported.has(id));
			finalFacts = finalFacts.filter(claim => claim.ids.every(id => selectedIds.includes(id)));
			finalInferences = [];
			finalAdvice = '';
			if (!selectedIds.length) return { ok: false };
		}
		const analysis: MemoryV2DeepAnalysis = {
			selected: selectedIds, facts: finalFacts, inferences: finalInferences, gaps: [...value.gaps], advice: finalAdvice,
		};
		const selected = selectedIds.map(id => pkg.meta.get(id)!);
		return { ok: true, analysis, selected, gaps: [...value.gaps] };
	}

	function truncateToBudget(result: MemoryV2SearchResult, selectedMeta: readonly PackageItem[], budgetTokens: number): { result: MemoryV2SearchResult; selectedMeta: PackageItem[] } {
		if (!result.analysis) return { result, selectedMeta: [...selectedMeta] };
		let analysis: MemoryV2DeepAnalysis = { ...result.analysis, facts: [...result.analysis.facts], inferences: [...result.analysis.inferences] };
		let items = [...result.items];
		let meta = [...selectedMeta];
		let truncated = result.truncated;
		const tokens = (candidate: MemoryV2SearchResult) => estimateTextTokens(JSON.stringify(candidate));
		const compose = () => searchResult('ok', {
			items: [...items], analysis, excerpt: null, job: null, gaps: result.gaps, truncated, detail: null,
		});
		let current = compose();
		if (tokens(current) > budgetTokens && analysis.inferences.length) {
			analysis = { ...analysis, inferences: [] };
			truncated = true;
			current = compose();
		}
		if (tokens(current) > budgetTokens && analysis.advice) {
			analysis = { ...analysis, advice: '' };
			truncated = true;
			current = compose();
		}
		while (tokens(current) > budgetTokens && items.length) {
			const removedId = items.at(-1)!.id;
			items = items.slice(0, -1);
			meta = meta.slice(0, -1);
			const selected = analysis.selected.filter(id => id !== removedId);
			const keepClaims = (claims: MemoryV2DeepAnalysis['facts']) => claims.filter(claim => claim.ids.every(id => selected.includes(id)));
			const nextFacts = keepClaims(analysis.facts);
			const nextInferences = keepClaims(analysis.inferences);
			// 裁去卡片后同步删除失据推断与依赖该证据的使用建议，不能保留无依据断言。
			const removedEvidence = factsDropped(analysis.facts, nextFacts) || analysis.inferences.length !== nextInferences.length || selected.length !== analysis.selected.length;
			analysis = {
				...analysis, selected, facts: nextFacts, inferences: nextInferences,
				advice: removedEvidence ? '' : analysis.advice,
			};
			truncated = true;
			current = compose();
		}
		if (!items.length || !analysis.selected.length) {
			return { result: searchResult('empty', { gaps: result.gaps, truncated: true }), selectedMeta: [] };
		}
		return { result: current, selectedMeta: meta };
	}

	function factsDropped(before: MemoryV2DeepAnalysis['facts'], after: MemoryV2DeepAnalysis['facts']): boolean {
		return before.length !== after.length;
	}

	async function executeJob(jobId: string, runtime: DeepJobRuntime, ctx: MemoryV2Context, resolved: Awaited<ReturnType<typeof resolveDeepContext>> & { db: Db; workspaceKey: string | null },
		input: MemoryV2SearchInput, run: DeepRunOptions, payload: DeepPayload, pkg: DeepPackage, budget: number): Promise<MemoryV2SearchResult> {
		let sent = false;
		let timedOut = false;
		let sendStarted = false;
		let settled = false;
		const controller = runtime.controller;
		const limits = limitsNow();
		const timer = setTimeout(() => { timedOut = true; controller.abort(deepError('DeepTimeout', 'timeout')); }, limits.timeoutMs);
		runtime.timer = timer;
		const tag = (name: string) => deepError(name, name);
		const query = input.query?.trim() ?? '';
		const metaList = [...pkg.meta.values()];
		const expectedEvidence = pkg.evidence;
		// 仅本地发送前明确复核拒绝（beforeSend / onTransmission / 本地地址校验）才证明未进入网络传输并归还额度；取消/超时/迟到派发仍按未知保留占用。
		let preSendRejected = false;
		const failPreSend = () => { preSendRejected = true; throw tag('DeepStale'); };
		const isPreSendRejection = (error?: unknown) =>
			preSendRejected || (!sent && !timedOut && !run.signal?.aborted && isLocalPreSendRejected(error));
		const retainUnknownQuota = (error?: unknown) => sendStarted && !sent && !isPreSendRejection(error);
		const abortPromise = new Promise<never>((_resolve, reject) => {
			if (controller.signal.aborted) { reject(controller.signal.reason instanceof Error ? controller.signal.reason : tag('DeepCancel')); return; }
			controller.signal.addEventListener('abort', () => {
				reject(controller.signal.reason instanceof Error ? controller.signal.reason : tag('DeepCancel'));
			}, { once: true });
		});
		abortPromise.catch(() => undefined);
		const finishStatus = (error: unknown): { status: 'timeout' | 'cancelled' | 'stale' | 'failed'; name: string } => {
			if (timedOut) return { status: 'timeout', name: 'DeepTimeout' };
			if (isPreSendRejection(error)) return { status: 'stale', name: 'DeepStale' };
			const name = error instanceof Error ? error.name : '';
			if (name === 'DeepStale' || name === 'DeepTimeout') return { status: name === 'DeepTimeout' ? 'timeout' : 'stale', name };
			if (run.signal?.aborted || name === 'DeepCancel' || name === 'AbortError') return { status: 'cancelled', name };
			if (controller.signal.aborted) return { status: 'stale', name: 'DeepStale' };
			return { status: 'failed', name };
		};
		try {
			(timer as { unref?: () => void }).unref?.();
			const request: import('../../types').ModelRequest = {
				providerId: resolved.destination.providerId,
				model: resolved.destination.model,
				system: DEEP_SYSTEM_PROMPT,
				messages: [{ role: 'user', content: renderDeepUserMessage(payload) }],
				tools: [],
				maxTokens: limits.maxOutputTokens,
				temperature: 0,
				signal: controller.signal,
				maxRetries: 0,
				containsLocalEvidence: true,
				usageKind: 'memory-deep',
				requestCapture: {
					taskId: jobId, requestId: jobId, attempt: 0, containsLocalEvidence: true,
					record: async () => {},
				},
				beforeSend: async (address: string, destinationFingerprint?: string, routeFingerprint?: string, search?: string) => {
					let actual: URL;
					let expected: URL;
					try { actual = new URL(address); expected = new URL(resolved.destination.baseUrl); } catch { failPreSend(); }
					const expectedPath = expected!.pathname.replace(/\/+$/u, '') || '/';
					const pathOk = expectedPath === '/' ? actual!.pathname.startsWith('/')
						: actual!.pathname === expectedPath || actual!.pathname.startsWith(expectedPath + '/');
					// 完整路径边界与允许参数：/v1 不能放行 /v1-other，也不接受未声明的查询参数。
					if (actual!.protocol !== expected!.protocol || actual!.origin !== expected!.origin || !pathOk) failPreSend();
					const searchText = search ?? '';
					for (const [key, value] of new URLSearchParams(searchText)) {
						if (!memoryV2ProtocolFixedQuery(resolved.destination.protocol, key, value)) failPreSend();
					}
					// 地址摘要与路由摘要必须与真实发送地址一致，错误证明不能派发。
					if (destinationFingerprint !== undefined && destinationFingerprint !== sha256(address + searchText)) failPreSend();
					if (routeFingerprint !== undefined && routeFingerprint !== sha256(address)) failPreSend();
					if (JSON.stringify(limitsNow()) !== JSON.stringify(limits)) failPreSend();
					const currentReceiver = receiver();
					if (!sameReceiver(currentReceiver, resolved.destination)) failPreSend();
					if (!await checkLive(ctx, run, resolved.destination, metaList, expectedEvidence.length, expectedEvidence, query)) failPreSend();
				},
				onTransmission: async () => {
					if (JSON.stringify(limitsNow()) !== JSON.stringify(limits) || !await checkLive(ctx, run, resolved.destination, metaList, expectedEvidence.length, expectedEvidence, query)) {
						if (!sent) failPreSend();
						throw tag('DeepStale');
					}
				},
				onDispatch: async () => {
					if (settled) {
						try {
							const db = await rt.db.writeDb();
							db.prepare('UPDATE deep_jobs SET dispatched = 1, updated_at = ? WHERE id = ?').run(rt.now(), jobId);
						} catch { /* 迟到派发仍保留额度占用 */ }
						return;
					}
					sent = true;
					runtime.sent = true;
					try {
						const db = await rt.db.writeDb();
						db.prepare('UPDATE deep_jobs SET dispatched = 1, updated_at = ? WHERE id = ?').run(rt.now(), jobId);
					} catch { /* 标记失败仍按已派发保留额度 */ }
				},
			};
			await request.beforeSend?.(resolved.destination.baseUrl);
			if (controller.signal.aborted) {
				throw controller.signal.reason instanceof Error ? controller.signal.reason : tag('DeepCancel');
			}
			sendStarted = true;
			const sendPromise = Promise.resolve().then(() => options.send!(request));
			sendPromise.catch(() => undefined);
			const response = await Promise.race([sendPromise, abortPromise]);
			if (timedOut) {
				settled = true;
				await finalizeFailure(jobId, runtime, ctx, 'timeout', sent, 'timeout', undefined, undefined, retainUnknownQuota());
				return searchResult('timeout');
			}
			if (run.signal?.aborted || controller.signal.aborted) {
				settled = true;
				const info = finishStatus(controller.signal.reason ?? run.signal?.reason);
				if (info.status === 'failed') {
					await finalizeFailure(jobId, runtime, ctx, 'failed', sent, 'aborted', undefined, undefined, retainUnknownQuota());
					return searchResult('unavailable');
				}
				await finalizeFailure(jobId, runtime, ctx, info.status, sent, info.status, undefined, undefined, retainUnknownQuota());
				return searchResult(info.status);
			}
			if (runtime.released || !active.has(jobId)) {
				settled = true;
				await finalizeFailure(jobId, runtime, ctx, 'stale', sent, 'task-ended', undefined, undefined, retainUnknownQuota());
				return searchResult('stale');
			}
			const validation = validateOutput(response.content, payload.goal, payload.maxSelected, pkg);
			if (!validation.ok) {
				settled = true;
				await finalizeFailure(jobId, runtime, ctx, 'failed', sent, 'invalid-output', undefined, undefined, retainUnknownQuota());
				return searchResult('invalid');
			}
			// 结束后核对实际发出的完整卡片与证据快照、原文许可与来源；等待期间任何已发包内容失效都整包丢弃。
			if (!await checkLive(ctx, run, resolved.destination, metaList, expectedEvidence.length, expectedEvidence, query)) {
				settled = true;
				await finalizeFailure(jobId, runtime, ctx, 'stale', sent, 'stale', undefined, undefined, retainUnknownQuota());
				return searchResult('stale');
			}
			if (runtime.released || !active.has(jobId) || controller.signal.aborted) {
				settled = true;
				await finalizeFailure(jobId, runtime, ctx, 'stale', sent, 'task-ended', undefined, undefined, retainUnknownQuota());
				return searchResult('stale');
			}
			const snapshot = metaSnapshot(metaList, expectedEvidence, query);
			runtime.snapshot = snapshot;
			runtime.query = query;
			let result: MemoryV2SearchResult;
			let selectedMeta = validation.selected;
			if (validation.analysis === null) {
				result = searchResult('empty', { gaps: validation.gaps });
			} else {
				result = searchResult('ok', {
					items: validation.selected.map(item => item.card), analysis: validation.analysis,
					gaps: validation.gaps, truncated: false,
				});
			}
			({ result, selectedMeta } = truncateToBudget(result, selectedMeta, budget));
			if (result.status === 'empty') {
				await finalizeFailure(jobId, runtime, ctx, 'done', sent, undefined, result, selectedMeta);
			} else {
				await markDone(jobId, result, selectedMeta, snapshot);
				await updateJobStatus(jobId, 'done');
			}
			if (runtime.released || !active.has(jobId) || controller.signal.aborted) {
				await updateJobStatus(jobId, 'stale');
				return searchResult('stale');
			}
			runtime.result = result;
			runtime.analysis = result.analysis;
			runtime.cards = selectedMeta.map(item => ({
				id: item.card.id, recordId: item.record.id, version: item.record.version, scope: item.card.scope,
				text: item.card.text, when: item.card.when, at: item.card.at, refs: [...item.card.refs], title: item.record.title,
				order: 0, sourceFingerprints: [...item.fingerprints],
			}));
			runtime.done = true;
			settled = true;
			notify();
			return result;
		} catch (error) {
			settled = true;
			const info = finishStatus(error);
			const retain = retainUnknownQuota(error);
			if (info.status === 'timeout') {
				// 超时且发送通道未报告派发：结果未知，保留已预留额度，拒绝迟到结果。
				await finalizeFailure(jobId, runtime, ctx, 'timeout', sent, 'timeout', undefined, undefined, retain);
				return searchResult('timeout');
			}
			if (info.status === 'stale') {
				await finalizeFailure(jobId, runtime, ctx, 'stale', sent, 'stale', undefined, undefined, retain);
				return searchResult('stale');
			}
			if (info.status === 'cancelled') {
				await finalizeFailure(jobId, runtime, ctx, 'cancelled', sent, 'cancelled', undefined, undefined, retain);
				return searchResult('cancelled');
			}
			const name = error instanceof Error ? error.name : '';
			if (name === 'DeepStale' || (error instanceof Error && /changed|changed\./u.test(error.message))) {
				await finalizeFailure(jobId, runtime, ctx, 'stale', sent, 'stale', undefined, undefined, retain);
				return searchResult('stale');
			}
			await finalizeFailure(jobId, runtime, ctx, 'failed', sent, 'network', undefined, undefined, retain);
			return searchResult('unavailable');
		} finally {
			clearTimeout(timer);
			if (runtime.timer) runtime.timer = undefined;
			if (runtime.poll) { clearInterval(runtime.poll); runtime.poll = undefined; }
			notify();
		}
	}

	async function updateJobStatus(jobId: string, status: string): Promise<void> {
		try {
			const db = await rt.db.writeDb();
			db.prepare('UPDATE deep_jobs SET status = ?, updated_at = ? WHERE id = ?').run(status, rt.now(), jobId);
		} catch { /* ignore */ }
	}

	async function finalizeFailure(jobId: string, runtime: DeepJobRuntime, ctx: MemoryV2Context, status: string, sent: boolean, error?: string,
		result?: MemoryV2SearchResult, selectedMeta?: readonly PackageItem[], retainQuota = false): Promise<void> {
		if (!sent && !retainQuota) {
			runtime.released = true;
			await release(jobId, status === 'cancelled' ? 'cancelled' : status === 'stale' ? 'stale' : 'failed', error);
		} else if (!sent && retainQuota) {
			await retainReservedQuota(jobId, 'failed', 'unknown-dispatch');
		} else {
			try {
				const db = await rt.db.writeDb();
				db.prepare('UPDATE deep_jobs SET status = ?, error = ?, updated_at = ? WHERE id = ?').run(status === 'done' ? 'done' : status === 'cancelled' ? 'cancelled' : status === 'stale' ? 'stale' : status === 'timeout' ? 'failed' : 'failed', error ?? null, rt.now(), jobId);
			} catch { /* ignore */ }
		}
		runtime.done = true;
		if (result) { runtime.result = result; runtime.analysis = result.analysis; }
		if (selectedMeta) {
			runtime.cards = selectedMeta.map(item => ({
				id: item.card.id, recordId: item.record.id, version: item.record.version, scope: item.card.scope,
				text: item.card.text, when: item.card.when, at: item.card.at, refs: [...item.card.refs], title: item.record.title,
				order: 0, sourceFingerprints: [...item.fingerprints],
			}));
		}
	}

	async function run(ctx: MemoryV2Context | undefined, input: MemoryV2SearchInput, runOptions: DeepRunOptions = {}): Promise<MemoryV2SearchResult> {
		const shapeError = validateSearchInputShape(input);
		if (shapeError || (input.mode ?? 'fast') !== 'deep') return searchResult('invalid');
		if (runOptions.signal?.aborted) return searchResult('cancelled');
		const resolved = await resolveDeepContext(ctx, runOptions);
		if ('error' in resolved) return resolved.error!;
		const pkg = await buildPackage(resolved.ctx, resolved, input, runOptions);
		if ('error' in pkg) return pkg.error;
		const question = input.query!.trim();
		if (Array.from(question).length > 500) return searchResult('invalid');
		const goal = chooseGoal(question);
		const maxSelected = maxSelectedOf(input);
		const contextText = Array.from((runOptions.instruction ?? '').trim()).slice(0, 400).join('');
		const payload = trimPayload({ goal, question, context: contextText, maxSelected, items: pkg.items, evidence: pkg.evidence }, limitsNow().maxInputBytes);
		if (!payload) return searchResult('budget');
		// 以裁减后真正发送的卡片与证据建立唯一核验快照。
		const sentPkg = restrictPackage(pkg, payload);
		// 审批后材料或接收方发生变化必须重新审批，不能把新增卡片直接带入发送包。
		if (runOptions.approvedDigest !== undefined) {
			const digest = digestOf(payload, resolved.destination, resolved.deepOriginal);
			if (digest !== runOptions.approvedDigest) return searchResult('stale');
		}
		const at = rt.now();
		const quotaReasonValue = quotaReason(resolved.db, resolved.ctx, at);
		if (quotaReasonValue) return searchResult('budget');
		const parallelRequested = runOptions.parallelDeep === true || (runOptions.parallelDeep === undefined && parallelDefault());
		// 原话只能经本次工具回执返回，不能转成下一轮常驻或动态记忆卡片。
		const useParallel = parallelRequested && resolved.recallEnabled && !payload.items.some(card => isHistoryAlias(card.id));
		const delivery: 'sync' | 'parallel' = useParallel ? 'parallel' : 'sync';
		const reserved = await reserve(resolved.ctx, resolved.destination, goal, runOptions.grant?.id, at, resolved.workspaceKey, delivery);
		if (!reserved.ok) return reserved.result;
		const jobId = reserved.jobId;
		const initialQuery = input.query?.trim() ?? '';
		const runtime: DeepJobRuntime = {
			id: jobId, controller: new AbortController(), done: false, sent: false, released: false,
			destination: resolved.destination, grantId: runOptions.grant?.id, conversationId: resolved.ctx.conversationId ?? '',
			taskId: resolved.ctx.taskId ?? '', targetVersion: resolved.ctx.targetVersion ?? '', context: resolved.ctx,
			snapshot: metaSnapshot([...sentPkg.meta.values()], payload.evidence, initialQuery),
			query: initialQuery,
		};
		const cancel = () => runtime.controller.abort(deepError('DeepCancel', 'cancelled'));
		if (runOptions.signal?.aborted) cancel();
		else runOptions.signal?.addEventListener('abort', cancel, { once: true });
		// 暂停、撤权、出站权限收回、读取许可变化或接收方变化时中止已派发等待，不等到模拟通道返回。
		let pollingLive = false;
		runtime.poll = setInterval(() => {
			if (runtime.done) return;
			if (options.paused?.() || runOptions.canSend?.() === false) {
				runtime.controller.abort(deepError('DeepStale', 'stale'));
				return;
			}
			const current = receiver();
			if (!sameReceiver(current, resolved.destination)) { runtime.controller.abort(deepError('DeepStale', 'stale')); return; }
			if (pollingLive) return;
			pollingLive = true;
			void evaluateTaskGrant(rt, resolved.ctx, {
				grant: runOptions.grant ?? null, current: { recipient: resolved.ctx.recipient, deepRecipient: current },
			}).then(evaluation => {
				if (!runtime.done && (!evaluation.deep || !evaluation.tools.query)) runtime.controller.abort(deepError('DeepStale', 'stale'));
			}).catch(() => undefined).finally(() => { pollingLive = false; });
		}, 15);
		(runtime.poll as { unref?: () => void }).unref?.();
		active.set(jobId, runtime);
		const configuredBudget = options.resolveLimits?.()?.resultBudgetTokens ?? options.resultBudgetTokens ?? 1_600;
		const rawBudget = runOptions.resultBudgetTokens !== undefined
			? Math.min(configuredBudget, runOptions.resultBudgetTokens) : configuredBudget;
		const budget = Math.max(200, Math.min(8_000, Number.isFinite(rawBudget) ? Math.floor(rawBudget) : 1_600));
		const promise = executeJob(jobId, runtime, resolved.ctx, resolved, input, runOptions, payload, sentPkg, budget)
			.finally(() => runOptions.signal?.removeEventListener('abort', cancel));
		promise.catch(() => undefined);
		notify();
		if (useParallel) {
			return searchResult('pending', { job: jobId });
		}
		return await promise;
	}

	async function getJob(ctx: MemoryV2Context | undefined, jobId: string): Promise<MemoryV2DeepJobInfo | undefined> {
		let actor: string;
		try { actor = actorOf(rt, ctx); } catch { return undefined; }
		const db = await rt.db.readDb();
		if (!db) return undefined;
		const row = db.prepare('SELECT * FROM deep_jobs WHERE id = ? AND actor = ?').get(jobId, actor);
		if (!row) return undefined;
		let status = rowString(row, 'status') as MemoryV2DeepJobInfo['status'];
		if ((status === 'pending' || status === 'running') && !active.has(jobId)) status = 'stale';
		return {
			id: rowString(row, 'id'), status, goal: rowString(row, 'goal') === 'answer' ? 'answer' : 'apply',
			createdAt: rowNumber(row, 'created_at'), updatedAt: rowNumber(row, 'updated_at'),
			conversationId: rowString(row, 'conversation_id'), taskId: rowString(row, 'task_id'),
			...(rowNumber(row, 'delivered_at') ? { deliveredAt: rowNumber(row, 'delivered_at') } : {}),
			...(rowString(row, 'error') ? { error: rowString(row, 'error') } : {}),
		};
	}

	async function listJobs(ctx: MemoryV2Context | undefined): Promise<MemoryV2DeepJobInfo[]> {
		let actor: string;
		try { actor = actorOf(rt, ctx); } catch { return []; }
		const db = await rt.db.readDb();
		if (!db) return [];
		const rows = db.prepare('SELECT id FROM deep_jobs WHERE actor = ? ORDER BY created_at DESC LIMIT 64').all(actor) as Row[];
		const jobs: MemoryV2DeepJobInfo[] = [];
		for (const row of rows) {
			const info = await getJob(ctx, rowString(row, 'id'));
			if (info) jobs.push(info);
		}
		return jobs;
	}

	async function collectDelivery(ctx: MemoryV2Context | undefined, grantArg?: MemoryV2TaskGrant | null): Promise<{ jobs: { id: string; cards: MemoryV2QuickCard[] }[] }> {
		if (!ctx) return { jobs: [] };
		try { actorOf(rt, ctx); } catch { return { jobs: [] }; }
		const db = await rt.db.readDb();
		if (!db) return { jobs: [] };
		const dialog = ctx.entry === 'dialog' || ctx.conversationKind === 'dialog';
		if (dialog) return { jobs: [] };
		if (options.paused?.()) return { jobs: [] };
		const destination = receiver();
		if (!destination) return { jobs: [] };
		let grant = grantArg ?? null;
		if (!grant) {
			const stored = db.prepare('SELECT id FROM grants WHERE owner_context = ? AND conversation_id = ? AND task_id = ? AND target_version = ? ORDER BY captured_at DESC LIMIT 1')
				.get(rt.ownerContext, ctx.conversationId ?? '', ctx.taskId ?? '', ctx.targetVersion ?? '') as { id?: string } | undefined;
			if (stored?.id) grant = await getGrant(rt, stored.id).catch(() => undefined) ?? null;
		}
		const evaluation = await evaluateTaskGrant(rt, ctx, { grant, current: { recipient: ctx.recipient, deepRecipient: destination } });
		if (!evaluation.deep || !evaluation.tools.query) return { jobs: [] };
		const grantIdForCheck = grant?.id ?? '';
		const workspace = await workspaceBindingFor(rt, ctx).catch(() => null);
		if (!workspace) return { jobs: [] };
		const view = settingsViewFor(rt, db, workspace.key);
		if (!view.effective.recallEnabled || !view.effective.deepEnabled || !view.effective.deepAuthorized) return { jobs: [] };
		// 只有并行通道完成且尚未确认交付的任务进入尾块；同步回执不得重复投影。
		const rows = db.prepare(`SELECT * FROM deep_jobs WHERE actor = ? AND conversation_id = ? AND task_id = ? AND target_version = ?
			AND status = 'done' AND delivered_at IS NULL AND delivery = 'parallel' ORDER BY created_at`).all(rt.ownerContext, ctx.conversationId ?? '', ctx.taskId ?? '', ctx.targetVersion ?? '') as Row[];
		const info = await getSearch().resolveInfo(ctx, { grant });
		if ('status' in info) return { jobs: [] };
		const scopes = new Set(info.scopes);
		const cache = createLiveSourceCheckCache();
		const result: { id: string; cards: MemoryV2QuickCard[] }[] = [];
		for (const row of rows) {
			const jobId = rowString(row, 'id');
			const grantId = rowString(row, 'grant_id');
			if (grantId && grantId !== grantIdForCheck) continue;
			let storedReceiver: unknown = null;
			try { storedReceiver = JSON.parse(rowString(row, 'receiver_json') || 'null'); } catch { continue; }
			if (receiverKey(normalizeRecipientBinding(storedReceiver as import('./types').MemoryV2RecipientInput | undefined)) !== receiverKey(destination)) continue;
			let meta: { selected?: { recordId: string; alias: string; version: number; scope: string; sourceFingerprints: string[] }[]; sent?: DeepSentSnapshot };
			try { meta = JSON.parse(rowString(row, 'result_meta_json') || '{}') as typeof meta; } catch { continue; }
			const selected = meta.selected ?? [];
			if (!selected.length) continue;
			const runtime = active.get(jobId);
			if (!runtime || runtime.released || !runtime.done) continue;
			const sent = meta.sent;
			if (!sent || !Array.isArray(sent.records) || !Array.isArray(sent.evidence)
				|| typeof sent.evidenceDigest !== 'string'
				|| !runtime.snapshot
				|| JSON.stringify(persistedSentOf(runtime.snapshot)) !== JSON.stringify(sent)) {
				try {
					const writeDb = await rt.db.writeDb();
					writeDb.prepare("UPDATE deep_jobs SET status = 'stale', error = 'snapshot-missing', updated_at = ? WHERE id = ? AND status = 'done'").run(rt.now(), jobId);
				} catch { /* ignore */ }
				continue;
			}
			const sentKeys = new Set(sent.records.map(item => `${item.recordId}:${item.version}`));
			if (!selected.every(item => sentKeys.has(`${item.recordId}:${item.version}`))) continue;
			if (!await collectionLive(ctx, db, info, destination, runtime.snapshot, evaluation, runtime.query)) {
				try {
					const writeDb = await rt.db.writeDb();
					writeDb.prepare("UPDATE deep_jobs SET status = 'stale', error = 'source-invalid', updated_at = ? WHERE id = ? AND status = 'done'").run(rt.now(), jobId);
				} catch { /* ignore */ }
				continue;
			}
			let valid = true;
			const cards: MemoryV2QuickCard[] = [];
			for (const item of selected) {
				try {
					const record = loadRecord(db, item.recordId);
					if (!record || record.version !== item.version || record.scope.type !== item.scope) { valid = false; break; }
					if (!isEffectiveRecord(record, rt.now()) || !scopes.has(record.scope.type)) { valid = false; break; }
					if (!recordScopeAccess(db, ctx, record, workspace.key, 'read').allowed) { valid = false; break; }
					if (!await directSourcesLiveReady(rt, db, record.id, record.version, record.evidenceKind, cache)) { valid = false; break; }
					const allow = (value: MemoryV2Record) => recordScopeAccess(db, ctx, value, workspace.key, 'read').allowed && scopes.has(value.scope.type);
					if (!await recordAndDependenciesLiveReady(rt, db, record, rt.now(), cache, allow)) { valid = false; break; }
					const fingerprints = getSearch().sourceFingerprints(db, record.id, record.version);
					if (JSON.stringify(fingerprints) !== JSON.stringify(item.sourceFingerprints)) { valid = false; break; }
					const card = getSearch().cardFor(db, record);
					cards.push({
						id: item.alias || card.id, recordId: record.id, version: record.version, scope: record.scope.type,
						text: card.text, when: card.when, at: card.at, refs: [...card.refs], title: record.title,
						order: cards.length, sourceFingerprints: fingerprints,
					});
				} catch { valid = false; break; }
			}
			if (!valid) {
				try {
					const writeDb = await rt.db.writeDb();
					writeDb.prepare("UPDATE deep_jobs SET status = 'stale', error = 'source-invalid', updated_at = ? WHERE id = ? AND status = 'done'").run(rt.now(), jobId);
				} catch { /* ignore */ }
				continue;
			}
			result.push({ id: jobId, cards });
		}
		return { jobs: result };
	}

	async function markDelivered(ctx: MemoryV2Context | undefined, jobIds: readonly string[]): Promise<void> {
		if (!ctx || !jobIds.length) return;
		try { actorOf(rt, ctx); } catch { return; }
		try {
			const db = await rt.db.writeDb();
			const now = rt.now();
			for (const id of jobIds) {
				db.prepare("UPDATE deep_jobs SET status = 'delivered', delivered_at = ?, updated_at = ? WHERE id = ? AND actor = ? AND task_id = ? AND status = 'done' AND delivery = 'parallel'")
					.run(now, now, id, rt.ownerContext, ctx.taskId ?? '');
			}
		} catch { /* 交付标记失败不补发 */ }
	}

	function cancelJobs(filter: { grantId?: string; taskId?: string; conversationId?: string; all?: boolean; reason: string }): number {
		let count = 0;
		const reasonName = filter.reason === 'task-end' || filter.reason === 'dispose' ? 'DeepCancel' : 'DeepStale';
		for (const job of active.values()) {
			if (job.done) continue;
			if (!filter.all) {
				if (filter.grantId && job.grantId !== filter.grantId) continue;
				if (filter.taskId && job.taskId !== filter.taskId) continue;
				if (filter.conversationId && job.conversationId !== filter.conversationId) continue;
				if (!filter.grantId && !filter.taskId && !filter.conversationId) continue;
			}
			job.controller.abort(deepError(reasonName, reasonName));
			count += 1;
		}
		notify();
		return count;
	}

	function releaseTask(ctx: MemoryV2Context | undefined): void {
		if (!ctx) return;
		const conversationId = ctx.conversationId ?? '';
		const taskId = ctx.taskId ?? '';
		for (const [id, job] of active.entries()) {
			if (job.conversationId === conversationId && job.taskId === taskId) {
				job.controller.abort(deepError('DeepCancel', 'task-end'));
				job.released = true;
				if (job.poll) clearInterval(job.poll);
				if (job.timer) clearTimeout(job.timer);
				// 任务结束后同时释放分析、证据与查询内存引用，避免调用方继续取得完整分析或原文材料。
				job.analysis = undefined;
				job.result = undefined;
				job.cards = undefined;
				job.snapshot = undefined;
				job.query = undefined;
				active.delete(id);
			}
		}
		notify();
	}

	async function canProject(ctx: MemoryV2Context, binding?: { grantId?: string; job?: string }): Promise<boolean> {
		if (options.paused?.()) return false;
		const destination = receiver();
		if (!destination) return false;
		const db = await rt.db.readDb();
		if (!db) return false;
		let grant: MemoryV2TaskGrant | null | undefined;
		if (binding?.grantId) grant = await getGrant(rt, binding.grantId);
		if (!grant) {
			const stored = db.prepare(`SELECT id FROM grants WHERE owner_context = ? AND conversation_id = ? AND task_id = ? AND target_version = ?
				ORDER BY captured_at DESC LIMIT 1`).get(rt.ownerContext, ctx.conversationId ?? '', ctx.taskId ?? '', ctx.targetVersion ?? '') as { id?: string } | undefined;
			if (stored?.id) grant = await getGrant(rt, stored.id);
		}
		if (binding?.grantId && grant?.id !== binding.grantId) return false;
		const evaluation = await evaluateTaskGrant(rt, ctx, { grant: grant ?? null, current: { recipient: ctx.recipient, deepRecipient: destination } });
		if (!evaluation.deep || !evaluation.tools.query) return false;
		const dialog = ctx.entry === 'dialog' || ctx.conversationKind === 'dialog';
		const workspaceKey = dialog ? null : await workspaceBindingFor(rt, ctx).then(bindingValue => bindingValue?.key ?? null).catch(() => null);
		const view = settingsViewFor(rt, db, workspaceKey);
		if (!view.effective.deepEnabled || !view.effective.deepAuthorized) return false;
		if (binding?.job) {
			if (!active.has(binding.job)) return false;
			const row = db.prepare('SELECT actor, task_id, conversation_id, target_version, receiver_json FROM deep_jobs WHERE id = ?').get(binding.job);
			if (!row || rowString(row, 'actor') !== rt.ownerContext || rowString(row, 'task_id') !== (ctx.taskId ?? '')
				|| rowString(row, 'conversation_id') !== (ctx.conversationId ?? '') || rowString(row, 'target_version') !== (ctx.targetVersion ?? '')) return false;
			let storedReceiver: unknown = null;
			try { storedReceiver = JSON.parse(rowString(row, 'receiver_json') || 'null'); } catch { return false; }
			if (receiverKey(normalizeRecipientBinding(storedReceiver as import('./types').MemoryV2RecipientInput | undefined)) !== receiverKey(destination)) return false;
		}
		return true;
	}

	async function getJobResult(ctx: MemoryV2Context | undefined, jobId: string): Promise<DeepPanelResult | undefined> {
		if (!ctx) return undefined;
		try { actorOf(rt, ctx); } catch { return undefined; }
		const db = await rt.db.readDb();
		if (!db) return undefined;
		const row = db.prepare('SELECT * FROM deep_jobs WHERE id = ? AND actor = ?').get(jobId, rt.ownerContext);
		if (!row) return undefined;
		if (rowString(row, 'task_id') !== (ctx.taskId ?? '') || rowString(row, 'conversation_id') !== (ctx.conversationId ?? '')
			|| rowString(row, 'target_version') !== (ctx.targetVersion ?? '')) return { status: 'stale', analysis: null, cards: [] };
		const runtime = active.get(jobId);
		if (!runtime || runtime.released) return { status: 'stale', analysis: null, cards: [] };
		if (!await canProject(ctx, { ...(runtime.grantId ? { grantId: runtime.grantId } : {}), job: jobId })) {
			return { status: 'stale', analysis: null, cards: [] };
		}
		let panelGrant: MemoryV2TaskGrant | undefined;
		if (runtime.grantId) panelGrant = await getGrant(rt, runtime.grantId);
		if (!panelGrant) {
			const stored = db.prepare(`SELECT id FROM grants WHERE owner_context = ? AND conversation_id = ? AND task_id = ? AND target_version = ?
				ORDER BY captured_at DESC LIMIT 1`).get(rt.ownerContext, ctx.conversationId ?? '', ctx.taskId ?? '', ctx.targetVersion ?? '') as { id?: string } | undefined;
			if (stored?.id) panelGrant = await getGrant(rt, stored.id);
		}
		const snapshot = runtime.snapshot;
		if (!panelGrant || !snapshot) return { status: 'stale', analysis: null, cards: [] };
		const info = await getSearch().resolveInfo(ctx, { grant: panelGrant });
		if ('status' in info) return { status: 'stale', analysis: null, cards: [] };
		const currentReceiver = receiver();
		if (!sameReceiver(currentReceiver, runtime.destination)) return { status: 'stale', analysis: null, cards: [] };
		const evaluation = await evaluateTaskGrant(rt, ctx, { grant: panelGrant, current: { recipient: ctx.recipient, deepRecipient: currentReceiver } });
		if (!await collectionLive(ctx, db, info, runtime.destination, snapshot, evaluation, runtime.query)) {
			return { status: 'stale', analysis: null, cards: [] };
		}
		if (runtime.released || active.get(jobId) !== runtime) return { status: 'stale', analysis: null, cards: [] };
		return { status: 'ok', analysis: runtime.analysis ?? runtime.result?.analysis ?? null, cards: runtime.cards ? [...runtime.cards] : [] };
	}

	async function getJobResultForTask(input: DeepPanelTaskInput): Promise<DeepPanelResult | undefined> {
		try { actorOf(rt, input.actor ? { actor: input.actor } : undefined); } catch { return undefined; }
		const runtime = active.get(input.jobId);
		if (!runtime || runtime.released) return { status: 'stale', analysis: null, cards: [] };
		if (runtime.conversationId !== input.conversationId || runtime.taskId !== input.taskId) {
			return { status: 'stale', analysis: null, cards: [] };
		}
		const original = runtime.context;
		const runtimeDialog = original.entry === 'dialog' || original.conversationKind === 'dialog';
		if (input.dialog !== undefined && input.dialog !== runtimeDialog) return { status: 'stale', analysis: null, cards: [] };
		if (input.workspace) {
			const panelKey = await workspaceKeyOf(rt, { workspace: input.workspace }).catch(() => undefined);
			const originalKey = await workspaceKeyOf(rt, original).catch(() => undefined);
			if (panelKey === undefined || originalKey === undefined || panelKey !== originalKey) {
				return { status: 'stale', analysis: null, cards: [] };
			}
		}
		return await getJobResult(original, input.jobId);
	}

	function snapshotOf(result: MemoryV2SearchResult): DeepSentSnapshot | undefined {
		// 旧的返回对象即使仍在调用方手里，也不能延长任务授权或重新签发有效的分析回执。
		for (const job of active.values()) {
			if (job.result === result && job.done && !job.released) return job.snapshot;
		}
		return undefined;
	}

	async function recheckSnapshot(ctx: MemoryV2Context, snapshot: DeepSentSnapshot, runOptions: DeepRunOptions = {}): Promise<boolean> {
		const destination = receiver();
		if (!destination) return false;
		const db = await rt.db.readDb();
		if (!db) return false;
		const evaluation = await evaluateTaskGrant(rt, ctx, {
			grant: runOptions.grant ?? null, current: { recipient: ctx.recipient, deepRecipient: destination },
		});
		if (!evaluation.deep || !evaluation.tools.query) return false;
		if (snapshot.evidence.length > 0 && !evaluation.deepOriginal) return false;
		const dialog = ctx.entry === 'dialog' || ctx.conversationKind === 'dialog';
		const workspaceKey = dialog ? null : await workspaceBindingFor(rt, ctx).then(binding => binding?.key ?? null).catch(() => null);
		const view = settingsViewFor(rt, db, workspaceKey);
		if (!view.effective.deepEnabled || !view.effective.deepAuthorized) return false;
		if (options.paused?.()) return false;
		const info = await getSearch().resolveInfo(ctx, {
			grant: runOptions.grant ?? null, instruction: runOptions.instruction, steeringTexts: runOptions.steeringTexts,
		});
		if ('status' in info) return false;
		const job = [...active.values()].find(item => item.snapshot === snapshot && !item.released && item.done);
		if (!job || job.conversationId !== ctx.conversationId || job.taskId !== ctx.taskId
			|| job.targetVersion !== ctx.targetVersion || !sameReceiver(destination, job.destination)) return false;
		const valid = await sentSnapshotLive(ctx, db, info, destination, snapshot, evaluation.deepOriginal, job.query);
		return valid && !job.released && active.get(job.id) === job;
	}

	async function dispose(): Promise<void> {
		for (const job of active.values()) {
			if (!job.done) job.controller.abort(deepError('DeepCancel', 'dispose'));
			if (job.timer) clearTimeout(job.timer);
			if (job.poll) clearInterval(job.poll);
		}
		active.clear();
	}

	return {
		quotaSnapshot,
		preflight, run, receiver, getJob, listJobs, collectDelivery, markDelivered,
		cancelJobs, releaseTask, canProject, getJobResult, getJobResultForTask, snapshotOf, recheckSnapshot, dispose,
	};
}

export { sha256 };
export type { MemoryV2Context };
