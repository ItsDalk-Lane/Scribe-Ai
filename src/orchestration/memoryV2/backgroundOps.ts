import { PreferenceVectorIndex } from './preferenceVectors';
import { comparePreference, type Comparison } from './preferenceComparison';
import { assignedStrategy, writingVersionFor } from './wikiPresentation';
import { routeDigest } from './recipientConsent';
import { wikiContext, maintainWiki } from './wikiMaintenance';
import { effectiveMembers } from './wikiStore';
import { inputDigest, logRevision, pageKey, recordRevision, reviewState, recordSupport, rejectedKey, retire } from './wikiStore';
import { checkedPage, checkConflicts, counterKeys, support, verifiedExcerpt, wikiRule } from './wikiEvidence';
import { requireOpenQuestion } from './wikiQuestions';
import { completeMaintenance, maintenancePlan } from './maintenance';
import { refreshDirectory, repairTopics, topicByLabel } from './topics';
import { publish } from './pair';
import { branchGroup, demoteRules, noteHabit, personalChannel, reconcileObservations, scopedFeedback } from './habits';
import { organizerKey } from './recipientConsent';
import { cancelDocumentChecks } from './wikiBatchReview';
import { takeExecutor } from './executor';
import { randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout, clearInterval, setInterval } from 'node:timers';
import type { ConversationSnapshot, ModelRequest, ModelResponse, ModelUsageKind } from '../../types';
import type { SqliteDatabase } from '../knowledge/sqlite';
import { inTransaction } from './db';
import { yieldToRetrieval } from './retrievalPriority';
import {
	backgroundSystemPrompt, parseBackgroundOutput, renderBackgroundUserMessage, validateBackgroundInput,
	dreamProposalSupported, wikiOutputSupported, reconcileSupported, candidateSupported,
	type BackgroundCandidate, type BackgroundCard, type BackgroundEvidence, type BackgroundStage,
	type DreamProposal, type ReconcileOutput, type WikiOutput,
} from './backgroundContract';
import { originalStatement, admitCandidate, evidenceOverturned, transferableBatch, projectEvidence, extractionPackets, contradictsQuote, orderContradicts, type EvidenceEntry } from './backgroundEvidence';
import { canTransferRecord } from './materialPolicy';
import { groundedProposal, invocationOf, sourceCondition } from './backgroundGrounding';
import { autoLearnEligibility, evaluateGrantPure, normalizeRecipientBinding, recipientMatches, type AutoLearnRun } from './grants';
import { describeSource, queryFromLocator, isMissingConversation, legacySourceRef, runExplicitlyDeniesMemory, sourceEventWorkspace } from './sources';
import { createAutoCandidate, correctRecord, supersedeRecord, conflictVersion } from './recordWrite';
import { createDerivedItem } from './recordRead';
import { createSource, recordAndDependenciesLiveReady, createLiveSourceCheckCache } from './sourcesOps';
import { captureBackgroundGrant } from './grantsOps';
import { actorOf, assertContextWritable, libraryIdOf, readLibrarySettings, workspaceBindingFor, type MemoryV2Internal } from './internal';
import { sha256 } from './scope';
import { loadRecord, rowNumber, rowString } from './rows';
import { discardLegacyProgress, cursorFor, resolveCursor, mergeWiki, packetCursor, type ExtractCursor, type PacketCursor } from './backgroundProgress';
import { maintainLocalIndex, pruneDocumentVectors } from './backgroundIndex';
import { MemoryV2Error, type MemoryV2Context, type MemoryV2RecipientBinding, type MemoryV2ScopeType, type MemoryV2TaskGrant } from './types';

type Db = SqliteDatabase;
type Row = Record<string, unknown>;

/** 同进程核对实际运行标识，跨进程核对持有进程及数据库租约。 */
const activeExecutors = new Set<string>();
function ownerStillRunning(token: string): boolean {
	const pid = Number(token.split(':')[0]);
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return activeExecutors.has(token);
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

export interface MemoryV2BackgroundOptions {
	resolveReceiver?: () => MemoryV2RecipientBinding | undefined;
	send?: (request: ModelRequest, onUsage?: (receipt: import('../../types').ModelUsageReceipt) => void) => Promise<ModelResponse>;
	modelPrice?: (receiver: MemoryV2RecipientBinding) => { input: number; output: number; cacheRead: number; cacheWrite: number; endpoint: string } | undefined;
	paused?: () => boolean;
	contextWindow?: (receiver:MemoryV2RecipientBinding)=>number|undefined;
	skillsEnabled?: () => boolean;
	onJobChange?: () => void;
	/** 本地索引维护使用的虚构或内置本机嵌入器；缺失时只维护文本与关系索引。 */
	embedder?: import('./quickTypes').MemoryV2QuickEmbedder;
	vectorCachePath?: string;
	/** 技能建议必须经既有人工审核；未提供时不生成可执行技能。 */
	resolveSkillPort?: () => import('../memory/skillPort').MemorySkillPort | undefined;
	/** 空闲调度间隔；默认 2 秒，测试可缩短。 */
	idleDelayMs?: number;
	/** 执行者租约时长；恢复只领取租约已过期（执行者已死亡）的运行中任务。默认 120 秒，测试可缩短。 */
	leaseMs?: number;
}

export type BackgroundJobStatus = 'queued' | 'running' | 'waiting-model' | 'success' | 'failed' | 'cancelled' | 'stale';
export type BackgroundJobKind = 'extract' | 'reconcile' | 'dream' | 'wiki' | 'index';

export interface BackgroundJobInfo {
	id: string;
	kind: BackgroundJobKind;
	status: BackgroundJobStatus;
	conversationId?: string;
	taskId?: string;
	createdAt: number;
	updatedAt: number;
	retryCount: number;
	error?: string;
	indexStatus?: 'ok' | 'disabled' | 'no-embedder' | 'degraded';
	coverage?: {eligible: number; indexed: number};
}

interface JobPayload {
	topicId?:string;through?:number;periodic?:boolean;rule?:string;writing?:string;purpose?:string;
	rebuildIndex?: boolean;
	conversationId?: string;
	taskId?: string;
	workspace?: { mode: string; path: string; device?: string; version?: string };
	scopeType: MemoryV2ScopeType;
	scopeKey?: string;
	sourceVersion?: string;
	origin?:string;
	grantId?: string;
	topic?: string;
	recordIds?: { recordId: string; version: number }[];
	maxInputBytes?: number;
	historyBatch?: boolean;
	/** 记录变更自动安排的主题维护：仅一条基础记录时无需模型请求；显式重建不受此限。 */
	autoWiki?: boolean;
}

interface Claim {
	feedbackGroup?:string;
	token: string;
	generation: number;
	sourceQueries?: { query: import('./types').MemoryV2SourceQuery; fingerprint: string }[];
}

export interface BackgroundEngine {
	notifyCommitted(conversationId: string, entries: readonly unknown[]): void;
	/** 落盘内等待登记：在会话存储写入前持久化事件意图，进程退出也不丢任务。 */
	persistIntent(conversationId: string, entries: readonly unknown[]): Promise<void>;
	notifyConversationDeleted(conversationId: string): void;
	notifyRecordsChanged(ctx: MemoryV2Context | undefined, topics?: readonly string[]): void;
	/** 来源撤回或本地语义设置变化：只安排本地索引维护，不产生整理/主题模型待办。 */
	notifyIndexChanged(ctx: MemoryV2Context | undefined): void;
	flush(): Promise<void>;
	enqueueHistory(ctx: MemoryV2Context | undefined, grant: MemoryV2TaskGrant): Promise<number>;
	rebuildIndex(ctx: MemoryV2Context): Promise<number>;
	pruneDocuments(): Promise<void>;
	enqueueConsolidation(ctx: MemoryV2Context | undefined, input: { scopeType?: MemoryV2ScopeType; topic?: string; topicId?:string }): Promise<number>;
	drain(): Promise<{ processed: number; succeeded: number; failed: number }>;
	recover(): Promise<{ recovered: number }>;
	isPaused(): boolean;
	pause(): void;
	resume(): void;
	cancel(jobId: string, ctx: MemoryV2Context): Promise<boolean>;
	retry(jobId: string, ctx: MemoryV2Context): Promise<boolean>;
	listJobs(ctx: MemoryV2Context | undefined): Promise<BackgroundJobInfo[]>;
	invalidateConversation(conversationId: string): Promise<number>;
	dispose(): Promise<void>;
}

function isPreferenceStage(stage: BackgroundStage): boolean {
	return stage === 'rephrase' || stage === 'screen' || stage === 'equivalence';
}

/** 输入已通过对应阶段的结构校验。按实际证据和判断对象给出最低需要的档位。
 * 不为降档删减证据或拆包。通信层另行核对连接支持的档位和用户配置。 */
export function backgroundReasoningPreference(stage: BackgroundStage, payload: unknown): ModelRequest['reasoningPreference'] {
	if (isPreferenceStage(stage)) return 'off';
	if (stage === 'wiki') return;
	const { evidence, candidate, current, items, skills } = payload as {
		evidence: BackgroundEvidence[]; candidate?: BackgroundCandidate; current?: BackgroundCard[]; items?: BackgroundCard[]; skills?: boolean;
	};
	if (!evidence?.length || evidence.some(e => e.kind !== 'user' || Array.from(e.text).length > 80)) return;
	const shortRecord = (card: BackgroundCard) => card.scope === 'workspace' && Array.from(card.text).length <= 80;
	if (stage === 'extract' && evidence.length === 1) {
		const text = evidence[0]!.text;
		// 范围限定、引文和例外需要额外判断归属。这里只提高推理要求，不据此决定是否准入。
		return scopedFeedback(text) || /[“”「」『』"\n]|例外|除外|除非|但|如果|否则|\b(?:unless|except|but|if|otherwise)\b/iu.test(text) ? 'medium' : 'low';
	}
	if (stage === 'reconcile' && evidence.length === 1 && candidate?.kind === 'belief'
		&& candidate.quote === evidence[0]?.text && candidate.summary === candidate.quote
		&& current?.length && current.length <= 2 && current.every(shortRecord)) {
		// 否定词可能只出现在旧档案中，两个方向都要检查。
		return current.length === 2 || current.some(c => contradictsQuote(candidate.quote, c.text)
			|| contradictsQuote(c.text, candidate.quote) || orderContradicts(candidate.quote, c.text)) ? 'medium' : 'low';
	}
	if (stage === 'dream' && skills === false && items?.length === 2 && evidence.length <= 2
		&& items.every(c => shortRecord(c) && c.refs.length === 1 && evidence.some(e => e.id === c.refs[0]))) {
		// 同条件下的细节差异既可能是冲突，也可能有可归纳的共同步骤。为这类判断保留原档。
		const [a, b] = [items[0]!, items[1]!];
		if (a.text === b.text && a.when === b.when && a.at === b.at) return 'low';
		const left = factLabel(a.when), right = factLabel(b.when);
		if (left && right && left !== right) return 'medium';
	}
	return undefined;
}

function usageKindOf(stage: BackgroundStage): ModelUsageKind {
	if (stage === 'extract') return 'memory-extract';
	if (stage === 'reconcile' || isPreferenceStage(stage)) return 'memory-reconcile';
	if (stage === 'dream') return 'memory-consolidate';
	return 'memory-wiki';
}

function isTerminal(status: string): boolean {
	return ['success', 'failed', 'cancelled', 'stale'].includes(status);
}

function indexOutcome(row: Row): Pick<BackgroundJobInfo,'indexStatus'|'coverage'> {
	if (rowString(row,'kind') !== 'index' || rowString(row,'status') !== 'success') return {};
	try {
		const {status,coverage} = JSON.parse(rowString(row,'result_json')) as {
			status:string; coverage?: {eligible:number;indexed:number};
		};
		if (status !== 'ok' && status !== 'disabled' && status !== 'no-embedder' && status !== 'degraded') return {};
		const valid = status === 'ok' && coverage && Number.isSafeInteger(coverage.eligible) && Number.isSafeInteger(coverage.indexed)
			&& coverage.indexed >= 0 && coverage.eligible >= coverage.indexed;
		return {indexStatus:status,...(valid && coverage ? {coverage:{eligible:coverage.eligible,indexed:coverage.indexed}} : {})};
	} catch { return {}; }
}

function mapJob(row: Row): BackgroundJobInfo {
	return {
		...indexOutcome(row),
		id: rowString(row, 'id'), kind: rowString(row, 'kind') as BackgroundJobKind, status: rowString(row, 'status') as BackgroundJobStatus,
		...(rowString(row, 'conversation_id') ? { conversationId: rowString(row, 'conversation_id') } : {}),
		...(rowString(row, 'task_id') ? { taskId: rowString(row, 'task_id') } : {}),
		createdAt: rowNumber(row, 'created_at'), updatedAt: rowNumber(row, 'updated_at'), retryCount: rowNumber(row, 'retry_count'),
		...(rowString(row, 'error') ? { error: rowString(row, 'error') } : {}),
	};
}

/** 卡片投影：使用真实来源编号与事件日期，无法在上限内表达时跳过，不伪造引用。 */
function cardOf(record: { id: string; version: number; scope: { type: MemoryV2ScopeType }; summary: string; conditions: string; eventDate?: string | null; sourceIds: string[] }): BackgroundCard | undefined {
	const refs = record.sourceIds.slice(0, 6);
	if (!refs.length) return undefined;
	if (Array.from(record.summary).length > 240 || Array.from(record.conditions).length > 100) return undefined;
	return {
		id: record.id, v: record.version, scope: record.scope.type, text: record.summary, when: record.conditions,
		at: record.eventDate ?? null, refs,
	};
}

// 日期相同也可能先后改过默认顺序。只比较同一场景、明确相反的两条完整原话。
// 以成功任务的完成时间为准，重放、历史补录和裁决先后都不能证明新旧。
function defaultOrderChange(db:Db, old:Row, next:BackgroundCandidate, source:string, sourceId:string) {
	const id=String(old.id);
	const rule=db.prepare('SELECT locked,deleted,channel,text FROM resident.rules WHERE record_id=?').get(id);
	if (!rule) return;
	if (rule.locked || rule.deleted) return 'review';
	const prior=rowString(old,'summary');
	const statement=next.quote;
	if (rule.channel!=='direct' || !rowString(rule,'text').startsWith(prior) || old.status!=='active'
		|| next.kind!=='belief' || source.trim()!==statement || next.summary!==statement
		|| personalChannel(statement,source)!=='direct' || next.subject!==old.subject || !next.when || next.when!==old.conditions
		|| !/默认/u.test(statement) || /(?:除非|例外|仅|如果|但|否则|除了|条件|前提)/u.test(prior+statement)
		|| !orderContradicts(statement,prior)) return;
	const events=db.prepare(`SELECT s.id,MAX(e.finished_at) AS at FROM sources s
		LEFT JOIN background_events e ON e.conversation_id=s.conversation_id AND e.task_id=s.task_id AND e.status='done'
		WHERE s.id=? OR s.id IN (SELECT source_id FROM record_sources WHERE record_id=? AND version=?)
		GROUP BY s.id`).all(sourceId,id,Number(old.current_version));
	const time=events.find(row=>row.id===sourceId)?.at;
	const earlier=events.filter(row=>row.id!==sourceId);
	return typeof time==='number' && earlier.length && earlier.every(row=>typeof row.at==='number' && row.at<time)
		? 'supersede' : 'review';
}

function factLabel(value: string): string {
	return value.normalize('NFKC').toLowerCase().replace(/^(?:(?:请)?记住[：:]|请记住|以后|今后|从现在起)[：:，, ]*/u,'')
		.replace(/[\s，,。；;：:、.]/gu,'');
}

function sameFact(row: Row, candidate: BackgroundCandidate): boolean {
	if (factLabel(rowString(row,'summary')) !== factLabel(candidate.summary)) return false;
	const condition = factLabel(rowString(row,'conditions')), when = factLabel(candidate.when);
	if (condition === when) return true;
	const object = factLabel(candidate.subject);
	const text = factLabel(candidate.summary);
	// 手写正文已完整写出限定时，同文候选把限定单列出来并没有增加事实。
	return (!condition || condition === object || text.includes(condition)) &&
		(!when || when === object || text.includes(when));
}

// 只有明确互斥的限定才分开。缺少限定的一般规则仍可覆盖带限定的规则。
function differentAudience(subject: string, condition: string, body: string, when: string, source: string): boolean {
	const audience = (label: string, text: string) => {
		// “周报只列外部进度”中的“外部”修饰进度，不限定周报。只读条件、对象前缀及明确后置范围。
		const at = subject ? text.indexOf(subject) : -1;
		const after = at < 0 ? '' : text.slice(at + subject.length);
		const scope = after.match(/^(?:面向|专供|仅供|针对|用于|供|发给|发送给|在|的)?(?:对内|对外|内部|外部|公开|外发|内用)(?:使用|发送|版|时|的|场景|版本|情况|条件下)/u);
		const value = label + (at < 0 ? '' : text.slice(0,at)) + (scope?.[0] ?? '');
		const internal = /内部|内用|内发|对内|仅限团队|internal/u.test(value);
		const external = /外部|外发|外传|对外|公开|external|public/u.test(value);
		if (internal === external || /不能|禁止|不许|不得|例外|除了|除外/u.test(value)) return undefined;
		return internal ? 'internal' : 'external';
	};
	const a = audience(condition,body), b = audience(when,source);
	return Boolean(a && b && a !== b);
}

// 人工记录的对象和条件都可缺省。候选的完整对象必须在获准原句里出现，
// 再在人工正文、主题或条件的任意位置核对，不能依赖对象在句首，也不截取相同短片段。
function relatedFact(row: Row, candidate: BackgroundCandidate): boolean {
	const subject = factLabel(candidate.subject), topic = factLabel(candidate.topic);
	const manualSubject = factLabel(rowString(row,'subject'));
	const sameSubject = Boolean(subject) && manualSubject === subject;
	if (!rowNumber(row,'manual_locked') && !rowNumber(row,'explicit_write')) return sameSubject;
	if (sameFact(row,candidate)) return true;
	const body = factLabel(rowString(row,'summary')), condition = factLabel(rowString(row,'conditions'));
	const when = factLabel(candidate.when), source = factLabel(candidate.quote || candidate.summary);
	if (differentAudience(subject,condition,body,when,source)) return false;
	if (sameSubject) return true;
	const labels = [manualSubject, factLabel(rowString(row,'topic')), condition, body];
	const anchors = [subject,topic,when].filter(s => s.length >= 2 && source.includes(s));
	return anchors.some(object => labels.some(label => {
		// 英文等连续单词按完整词核对，不能把短单词计作另一个标识符。
		if (/^[a-z0-9_]+$/u.test(object)) return label === object || [rowString(row,'summary'),rowString(row,'conditions')]
			.some(value => value.normalize('NFKC').toLowerCase().split(/[^a-z0-9_]+/u).includes(object));
		return label.includes(object);
	}));
}

function versionFingerprint(records: { id: string; version: number }[]): string {
	const ordered = records.slice().sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	return sha256(JSON.stringify(ordered.map(r => [r.id,r.version])));
}


export function createBackgroundEngine(rt: MemoryV2Internal, options: MemoryV2BackgroundOptions = {}): BackgroundEngine {
	const sceneCache = new Map<string,boolean>();
	const preferenceIndex = new PreferenceVectorIndex();
	let paused = false;
	let executor: ReturnType<typeof takeExecutor>;
	async function exclusive<T>(stage:string, fallback:T, run:()=>Promise<T>):Promise<T> {
		const db = await rt.db.readDb();
		if (!db || disposed) return fallback;
		const lease = takeExecutor(db,stage,rt.now,leaseDuration,()=>{
			for (const controller of activeControllers.values()) controller.abort();
		});
		if (!lease) { schedule(); return fallback; }
		executor=lease;
		try {
			const expected=db.prepare("SELECT value FROM meta WHERE key='organizer'").get()?.value;
			if(expected && expected!==organizerKey(organizer(),options.paused?.(),options.skillsEnabled?.())) return fallback;
			return await run();
		}
		finally { executor=undefined; lease.release(); }
	}
	let disposed = false;
	let scheduled: ReturnType<typeof setTimeout> | undefined;
	let editsOnly = false;
	let wakeTimer:ReturnType<typeof setTimeout>|undefined;
	const leaseDuration = options.leaseMs && options.leaseMs > 0 ? options.leaseMs : 120_000;
	const activeControllers = new Map<string, AbortController>();
	const notify = () => { try { options.onJobChange?.(); } catch { /* 界面刷新失败不影响任务 */ } };
	const registrations = new Set<Promise<void>>();
	const pendingConsolidation = new Map<string, { ctx: MemoryV2Context | undefined; scopeType: MemoryV2ScopeType; topics: Set<string> }>();
	const pendingIndex = new Map<string, { ctx: MemoryV2Context | undefined; scopeType: MemoryV2ScopeType }>();
	const idleDelay = options.idleDelayMs ?? 2_000;

	function organizer(): MemoryV2RecipientBinding | undefined {
		try { return normalizeRecipientBinding(options.resolveReceiver?.()); } catch { return undefined; }
	}


	/** 非阻塞空闲调度：落盘事件与记录变更只安排一次延迟处理，不等待模型。 */
	function schedule(edit = false): void {
		if (disposed) return;
		if (scheduled) {
			// 连续编辑以最后一次保存为准。若队列里还有完成事件，不得以持续编辑推迟提取。
			if (edit && editsOnly) scheduled.refresh();
			if (!edit) editsOnly = false;
			return;
		}
		editsOnly = edit;
		scheduled = setTimeout(() => {
			scheduled = undefined;
			void runDrain(true).catch(() => undefined);
		}, idleDelay);
		(scheduled as { unref?: () => void }).unref?.();
	}

	function reserveRequestTx(db:Db,jobId:string,stage:BackgroundStage|'wiki-review'|'wiki-supplement',requestId:string,now:number) {
		db.prepare('INSERT INTO background_requests(id,job_id,stage,request_id,created_at) VALUES(?,?,?,?,?)').run(requestId,jobId,stage,requestId,now);
		return {ok:true as const};
	}

	function releaseRequestTx(db:Db,jobId:string,requestId:string) {
		db.prepare("UPDATE background_requests SET outcome='released' WHERE id=? AND job_id=? AND outcome='reserved' AND dispatched=0").run(requestId,jobId);
	}

	function releaseJobUndispatchedTx(db: Db, jobId: string): void {
		const rows = db.prepare("SELECT request_id FROM background_requests WHERE job_id = ? AND dispatched = 0 AND outcome='reserved'").all(jobId) as Row[];
		for (const row of rows) releaseRequestTx(db, jobId, rowString(row, 'request_id'));
	}

	/** 领取代次守卫：只有当前领取者仍持有运行中任务时才接受派发/提交标记。 */
	function claimHolds(db: Db, jobId: string, claim: Claim): boolean {
		if (!executor?.valid()) return false;
		const job = db.prepare('SELECT claim_token, claim_generation, status FROM background_jobs WHERE id = ? AND actor = ? AND lease_expires_at > ?').get(jobId, rt.ownerContext, rt.now());
		return Boolean(job) && rowString(job, 'claim_token') === claim.token
			&& rowNumber(job, 'claim_generation') === claim.generation && rowString(job, 'status') === 'running';
	}

	/** 标记本次请求已派发（不重复计次）；返回是否仍由当前领取者持有。 */
	function confirmRequestDispatchedTx(db: Db, jobId: string, requestId: string, claim: Claim, now: number): boolean {
		if (!claimHolds(db, jobId, claim)) return false;
		const changed = db.prepare("UPDATE background_requests SET dispatched=1,outcome='dispatched' WHERE id=? AND job_id=? AND outcome='reserved' AND dispatched=0")
			.run(requestId, jobId);
		if (Number(changed.changes) !== 1) return false;
		db.prepare("UPDATE background_jobs SET dispatched = 1, request_id = ?, dispatch_outcome = 'unknown', updated_at = ? WHERE id = ? AND claim_token = ? AND claim_generation = ? AND status = 'running'")
			.run(requestId, now, jobId, claim.token, claim.generation);
		return true;
	}

	// 版本集合可能在停用或忘记一项后再次出现。只在当前有效成果仍覆盖该集合时复用成功任务。
	function needsMaintenance(db: Db, job: Row, payload: JobPayload): boolean {
		const status = rowString(job,'status');
		if (!payload.scopeKey || !maintenanceCurrent(db,job)) return false;
		if (status === 'stale') {
			// 保留发送结果不明的保护，也不借排程恢复已撤销或暂停的授权。
			return rowString(job,'error') === 'version-changed' && (!rowNumber(job,'dispatched') ||
				['checkpoint','committed','received'].includes(rowString(job,'dispatch_outcome')));
		}
		if (status !== 'success') return false;
		const target = rowString(job,'target_version');
		const result = JSON.parse(rowString(job,'result_json') || '{}') as { outputIds?: string[]; summary?: number; covered?: number };
		const outputs = (id: string) => db.prepare(
			"SELECT 1 FROM derived_items WHERE id=? AND scope_type=? AND scope_key=? AND status='valid' AND content IS NOT NULL"
		).get(id,payload.scopeType,payload.scopeKey!);
		const deps = db.prepare('SELECT record_id,version FROM derived_inputs WHERE derived_id=?');
		if (rowString(job,'kind') === 'wiki' && payload.topic) {
			// 空主题及自动单卡无须发送。显式重建单卡时应核对实际主题页。
			if (target === versionFingerprint([]) || (payload.autoWiki && !rowNumber(job,'dispatched'))) return false;
			const id = pageKey(payload.topicId ?? '');
			const last=db.prepare('SELECT strategy,rule FROM wiki_policy WHERE topic=?').get(payload.topicId??'');
			if(last&&(last.strategy!==payload.purpose||last.rule!==wikiRule)) return true;
			// 收到合规空结论也算完成。它与自动单卡未派发、曾有内容但后来失效的页面不同。
			if (result.summary === 0 && !result.covered && rowNumber(job,'dispatched')) return false;
			if (!outputs(id)) return true;
			const inputs = deps.all(id).map(r => ({id:rowString(r,'record_id'),version:rowNumber(r,'version')}));
			return versionFingerprint(inputs) !== target;
		}
		// 整理允许合法空建议。相同范围有新的版本集合已成功处理时，先前的空结果也不能代表当前一轮。
		if (db.prepare(`SELECT 1 FROM background_jobs WHERE kind='dream' AND status='success'
			AND actor=? AND library_id=? AND scope_type=? AND scope_key=? AND rowid>? AND target_version<>? LIMIT 1`)
			.get(rt.ownerContext,rowString(job,'library_id'),payload.scopeType,payload.scopeKey,rowNumber(job,'sequence'),target)) return true;
		return (result.outputIds ?? []).some(id => !outputs(id) || !deps.get(id) ||
			Boolean(db.prepare(`SELECT 1 FROM derived_inputs d LEFT JOIN records r ON r.id=d.record_id
				WHERE d.derived_id=? AND (r.id IS NULL OR r.current_version<>d.version OR r.status<>'active'
				OR r.verification<>'ok' OR r.scope_type<>? OR r.scope_key<>?) LIMIT 1`).get(id,payload.scopeType,payload.scopeKey!)));
	}

	function insertJob(db: Db, kind: BackgroundJobKind, payload: JobPayload, dedupeKey: string, receiver: MemoryV2RecipientBinding | undefined, grantId: string | undefined, now: number, binding: { libraryId: string; workspaceKey: string | null; targetVersion: string | null }): string | undefined {
		// 同一任务被分叉后会话编号不同。以已核对的原始谱系、任务版本及工作区合并跨批次请求。
		const sameSource=kind==='extract'&&payload.origin&&payload.sourceVersion?db.prepare(`SELECT rowid AS sequence,* FROM background_jobs
			WHERE kind='extract' AND actor=? AND library_id=? AND workspace_key=? AND source_version=? AND task_id=?
			AND json_extract(payload_json,'$.origin')=? LIMIT 1`)
			.get(rt.ownerContext,binding.libraryId,binding.workspaceKey,payload.sourceVersion,payload.taskId!,payload.origin):undefined;
		const existing = sameSource??db.prepare('SELECT rowid AS sequence,* FROM background_jobs WHERE dedupe_key = ?').get(dedupeKey);
		if (existing && (kind === 'wiki' || kind === 'dream') && rowString(existing,'kind') === kind
			&& rowString(existing,'actor') === rt.ownerContext && rowString(existing,'library_id') === binding.libraryId
			&& needsMaintenance(db,existing,payload)) {
			// 归档旧键与创建新任务属于同一个写事务，保留全部旧任务、派发记录和计费。
			db.prepare("UPDATE background_jobs SET dedupe_key='retired:'||id WHERE id=? AND dedupe_key=?")
				.run(rowString(existing,'id'),dedupeKey);
		} else if (existing) {
			// 自动单卡任务尚未领取时，合并同身份、同版本的明确重建要求，不新增派发或重置额度。
			if (kind === 'wiki' && !payload.autoWiki && receiver && grantId) {
				db.prepare(`UPDATE background_jobs SET payload_json=?,receiver_json=?,grant_id=?,updated_at=?
					WHERE id=? AND kind='wiki' AND actor=? AND library_id=? AND target_version=? AND dispatched=0
					AND status IN ('queued') AND json_extract(payload_json,'$.autoWiki')=1`)
					.run(JSON.stringify(payload),JSON.stringify(receiver),grantId,now,rowString(existing,'id'),
						rt.ownerContext,binding.libraryId,binding.targetVersion);
				return undefined;
			}
			// 新预览已重新逐项核实。仅重新绑定同一身份、未发送的暂时读取失败，保留原任务和尝试记录。
			if (kind !== 'extract' || !payload.historyBatch || !receiver || !grantId) return undefined;
			const resumed = db.prepare(`UPDATE background_jobs SET status='queued', error=NULL, claim_token=NULL,
				conversation_id=?, target_version=?, grant_id=?, receiver_json=?, payload_json=?, retry_count=retry_count+1, updated_at=?
				WHERE id=? AND actor=? AND library_id=? AND workspace_key=? AND source_version=? AND kind='extract'
				AND status IN ('failed','stale') AND error='source-unreadable' AND dispatched=0 AND progress_json IS NULL
				AND NOT EXISTS(SELECT 1 FROM background_requests WHERE job_id=background_jobs.id AND dispatched=1) RETURNING id`)
				.get(payload.conversationId!, binding.targetVersion, grantId, JSON.stringify(receiver), JSON.stringify(payload), now, rowString(existing,'id'),
					rt.ownerContext, binding.libraryId, binding.workspaceKey, payload.sourceVersion ?? null);
			return resumed ? rowString(resumed, 'id') : undefined;
		}
		const id = 'bj_' + randomUUID().replace(/-/gu, '').slice(0, 24);
		db.prepare(`INSERT INTO background_jobs(id, kind, actor, library_id, workspace_key, conversation_id, task_id, target_version,
			grant_id, receiver_json, status, source_version, dedupe_key, payload_json, created_at, updated_at, dispatched, retry_count, scope_type, scope_key)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, 0, 0, ?, ?)`)
			.run(id, kind, rt.ownerContext, binding.libraryId, binding.workspaceKey,
				payload.conversationId ?? null, payload.taskId ?? null, binding.targetVersion, grantId ?? null,
				receiver ? JSON.stringify(receiver) : null, payload.sourceVersion ?? null, dedupeKey, JSON.stringify(payload), now, now,
				payload.scopeType, payload.scopeKey ?? null);
		return id;
	}

	async function settingsAllowed():Promise<boolean> {
		const db=await rt.db.readDb();
		return !!db && readLibrarySettings(db,rt).masterEnabled;
	}

	async function backgroundContext(payload: JobPayload): Promise<MemoryV2Context | undefined> {
		const workspace = payload.workspace as import('../workspace').Workspace | undefined;
		return {
			actor: rt.ownerContext,
			...(workspace ? { workspace } : {}),
			...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
			...(payload.taskId ? { taskId: payload.taskId } : {}),
		};
	}

	// 授权和待办均以相同的实际版本集为准。新增成员不会改变已有记录的版本，必须重算完整集合。
	function memberOf(db:Db,record:{id:string;subject?:string;topic?:string},topic:string,topicId?:string) {
		if(topicId) return !!db.prepare('SELECT 1 FROM wiki_members WHERE record_id=? AND topic_id=?').get(record.id,topicId);
		return record.topic===topic || record.subject===topic ||
			!!db.prepare('SELECT 1 FROM members m JOIN topics t ON t.id=m.topic_id WHERE m.record_id=? AND t.title=?').get(record.id,topic);
	}

	function maintenanceVersion(db: Db, scopeType: MemoryV2ScopeType, key: string, topic?: string,topicId?:string): string {
		const now = rt.now();
		const rows = db.prepare(`SELECT r.id,r.current_version,r.subject,r.topic,v.title,v.summary,v.body,v.conditions
			FROM records r JOIN record_versions v ON v.record_id=r.id AND v.version=r.current_version
			WHERE r.scope_type=? AND r.scope_key=? AND r.status='active' AND r.verification='ok'
			AND r.kind NOT IN ('topic','task') AND (v.valid_from IS NULL OR v.valid_from<=?) AND (v.valid_until IS NULL OR v.valid_until>?)
			AND (? IS NULL OR EXISTS(SELECT 1 FROM wiki_members WHERE record_id=r.id AND topic_id=?))
			AND (? IS NULL OR r.subject=? OR r.topic=? OR EXISTS(SELECT 1 FROM members m JOIN topics t ON t.id=m.topic_id WHERE m.record_id=r.id AND t.title=?))`).all(scopeType,key,now,now,topicId??null,topicId??null,topicId?null:topic??null,topic??null,topic??null,topic??null);
		return versionFingerprint(rows.filter(r => canTransferRecord({
			title:rowString(r,'title'), summary:rowString(r,'summary'), body:rowString(r,'body'),
			conditions:rowString(r,'conditions'), subject:rowString(r,'subject'), topic:rowString(r,'topic'),
		})).map(r => ({ id:rowString(r,'id'), version:rowNumber(r,'current_version') })));
	}

	function writingPurpose(db:Db,id:string,title:string) {
		return assignedStrategy(db.prepare('SELECT category FROM wiki_labels WHERE topic=?').get(id)?.category,title);
	}

	function maintenanceCurrent(db: Db, job: Row): boolean {
		const kind = rowString(job,'kind');
		if (kind !== 'dream' && kind !== 'wiki') return true;
		const payload = JSON.parse(rowString(job,'payload_json')) as JobPayload;
		if (!payload.scopeKey || (kind === 'wiki' && (!payload.topic || !payload.topicId || payload.rule!==wikiRule ||
			payload.writing!==writingVersionFor(payload.purpose) || payload.purpose!==writingPurpose(db,payload.topicId,payload.topic)))) return false;
		return rowString(job,'target_version') === maintenanceVersion(db,payload.scopeType,payload.scopeKey,payload.topic,payload.topicId);
	}

	function assertMaintenanceCurrent(db: Db, jobId: string): void {
		const job = db.prepare('SELECT kind,payload_json,target_version FROM background_jobs WHERE id=?').get(jobId);
		if (!job || !maintenanceCurrent(db,job)) throw new MemoryV2Error('conflict','后台基础记录已变化。',{reason:'version-changed'});
	}

	/** 数据库内条件领取：跨服务实例与进程保证单次执行；额度在每次实际请求前独立预留，不在领取时占用。 */
	async function claim(jobId: string, automatic = false): Promise<{ ok: true; claim: Claim } | { ok: false; reason: string }> {
		if (automatic) await yieldToRetrieval();
		if (disposed || (automatic && (paused || options.paused?.()))) return { ok: false, reason: 'paused' };
		const db = await rt.db.writeDb();
		const now = rt.now();
		return inTransaction(db, () => {
			if (!executor?.valid()) return {ok:false as const,reason:'claim-lost'};
			const token = process.pid + ':' + randomUUID();
			const leaseMs = leaseDuration;
			const updated = db.prepare(`UPDATE background_jobs SET status = 'running', claim_token = ?, claim_generation = claim_generation + 1,
				started_at = ?, lease_expires_at = ?, updated_at = ?, error = NULL
				WHERE id = ? AND actor = ? AND status IN ('queued')`)
				.run(token, now, now + leaseMs, now, jobId, rt.ownerContext);
			if (Number(updated.changes) !== 1) {
				return { ok: false as const, reason: 'already-claimed' };
			}
			const row = db.prepare('SELECT claim_generation,kind,target_version,payload_json FROM background_jobs WHERE id = ?').get(jobId)!;
			if (!maintenanceCurrent(db,row)) {
				db.prepare("UPDATE background_jobs SET status='stale', error='version-changed', progress_json=NULL WHERE id=?").run(jobId);
				removeWikiBuild(db,jobId);
				return {ok:false as const,reason:'version-changed'};
			}
			return { ok: true as const, claim: { token, generation: rowNumber(row, 'claim_generation') } };
		});
	}

	/** 提交前复核：领取代次、当前状态、总开关、用途授权、接收方、来源与目标版本必须仍匹配。
	 *  接收方在提交时重新解析当前绑定，不复用本轮开始时保存的旧对象完成自比较。 */
	async function verifyClaim(job: Row, claim: Claim, stage: BackgroundStage, receiver: MemoryV2RecipientBinding): Promise<{ ok: true; grant?: MemoryV2TaskGrant } | { ok: false; reason: string }> {
		const db = await rt.db.readDb();
		if (!db) return { ok: false, reason: 'unavailable' };
		const jobId = rowString(job, 'id');
		const row = db.prepare('SELECT * FROM background_jobs WHERE id = ?').get(jobId);
		if (!row) return { ok: false, reason: 'missing-job' };
		if (disposed || !claimHolds(db, jobId, claim) || rowString(row, 'library_id') !== await libraryIdOf(rt)) return { ok: false, reason: 'claim-lost' };
		if (rowString(row, 'status') !== 'running') return { ok: false, reason: 'not-running' };
		if (paused || options.paused?.()) return { ok: false, reason: 'paused' };
		const payload = JSON.parse(rowString(row, 'payload_json')) as JobPayload;
		const settings = readLibrarySettings(db,rt);
		if (!settings.masterEnabled) return { ok: false, reason: 'master-off' };
		if (!maintenanceCurrent(db,row)) return { ok:false, reason:'version-changed' };
		const historyBatch = payload.historyBatch === true;
		// 重新解析当前接收方；与入队时保存的绑定不一致即失效。
		const current = organizer();
		const storedReceiver = normalizeRecipientBinding(rowString(row, 'receiver_json') ? JSON.parse(rowString(row, 'receiver_json')) as never : undefined);
		if (storedReceiver && !recipientMatches(storedReceiver, current)) return { ok: false, reason: 'receiver-changed' };
		if (!recipientMatches(current, receiver)) return { ok: false, reason: 'receiver-changed' };
		const grantId = rowString(row, 'grant_id') || undefined;
		const { getGrant } = await import('./grantsOps');
		const grant = grantId ? await getGrant(rt, grantId) : undefined;
		const learning=stage==='extract' || stage==='reconcile' || isPreferenceStage(stage);
		if ((!grant && learning) || grant?.revokedAt !== undefined) return { ok: false, reason: 'grant-missing' };
		const ctx = await backgroundContext(payload);
		if (!ctx) return { ok: false, reason: 'no-context' };
		if (payload.scopeType !== 'personal') {
			if (!ctx.workspace || (rt.verifyWorkspace && !(await rt.verifyWorkspace(ctx.workspace)))) return { ok:false, reason:'workspace-changed' };
			const binding = await workspaceBindingFor(rt, ctx).catch(() => null);
			if (!binding || binding.key !== rowString(row, 'workspace_key') || binding.key !== payload.scopeKey) return { ok: false, reason: 'workspace-changed' };
		}
		if (learning) {
			if (!payload.sourceVersion || !payload.conversationId || !payload.taskId || !rt.conversations) return { ok: false, reason: 'missing-source' };
			if (historyBatch && !grant?.batch?.items?.some(item => item.conversationId === payload.conversationId && item.taskId === payload.taskId
				&& item.versionFingerprint === payload.sourceVersion)) return { ok: false, reason: 'source-changed' };
			let fresh: ConversationSnapshot;
			try { fresh = await rt.conversations.load(payload.conversationId); }
			catch (error) { return { ok: false, reason: isMissingConversation(error) ? 'missing-source' : 'source-unreadable' }; }
			try {
				const task = { kind: 'task' as const, conversationId: payload.conversationId, taskId: payload.taskId };
				const run = fresh.runs.find(r => r.state.taskId === payload.taskId);
				if (!run) return { ok:false, reason:'missing-source' };
				if (runExplicitlyDeniesMemory(run)) return { ok:false, reason:'explicitly-denied' };
				if (!['done','file-changes-done'].includes(run.state.status)) return {ok:false, reason:'source-changed'};
				const workspace = sourceEventWorkspace(fresh, task);
				if (!workspace || (await workspaceBindingFor(rt, { ...ctx, workspace }))?.key !== payload.scopeKey) return { ok: false, reason: 'workspace-changed' };
				for (const source of [{ query: task, fingerprint: payload.sourceVersion }, ...claim.sourceQueries ?? []]) {
					const descriptor = describeSource(fresh, source.query);
					if (descriptor.fingerprint !== source.fingerprint) return { ok: false, reason: 'source-changed' };
					if (!await sourceAuthorized(fresh, descriptor) || db.prepare('SELECT key FROM source_blocks WHERE key=?').get(descriptor.blockKey)) {
						return { ok: false, reason: 'source-blocked' };
					}
				}
			} catch { return { ok: false, reason: 'source-changed' }; }
		}
		if (grant) {
			const purpose = learning ? 'auto-extract' : 'consolidate';
			const evaluation = evaluateGrantPure(grant, {
				ownerContext: rt.ownerContext, libraryId: rowString(row, 'library_id'),
				entry: grant.entry, workspaceKey: payload.scopeType === 'personal' ? 'personal' : rowString(row, 'workspace_key') || null,
				conversationId: payload.conversationId ?? '', taskId: payload.taskId,
				targetVersion: rowString(row, 'target_version') || grant.targetVersion,
				...(learning ? { extractRecipient: current } : { consolidateRecipient: current }),
			}, {
				ownerContext: rt.ownerContext, libraryId: rowString(row, 'library_id'), entry: grant.entry,
				workspaceKey: payload.scopeType === 'personal' ? 'personal' : rowString(row, 'workspace_key') || null, conversationId: payload.conversationId ?? '',
				taskId: payload.taskId, targetVersion: rowString(row, 'target_version') || grant.targetVersion,
			}, settings.masterEnabled, false, {
				deepEnabled: settings.deepEnabled, deepAuthorized: settings.deepAuthorized,
			});
			if (!evaluation.purposes[purpose].allowed) return { ok: false, reason: evaluation.purposes[purpose].reason || 'grant-denied' };
		}
		return { ok: true, ...(grant ? { grant } : {}) };
	}

	/** 终态写入只在领取仍有效且任务仍运行时生效；迟到结果不得覆盖取消、失效或撤权。 */
	async function guardedStatus(jobId: string, claim: Claim, status: BackgroundJobStatus, error?: string, result?: unknown): Promise<boolean> {
		// 未能读取不是撤权。保留无正文进度供人工重新核验，绝不自动重发结果未知的请求。
		if (error === 'source-unreadable') status = 'failed';
		if (error === 'explicitly-denied') status = 'cancelled';
		if (['source-changed','missing-source','version-changed','source-blocked'].includes(error ?? '')) status = 'stale';
		try {
			const db = await rt.db.writeDb();
			const updated = inTransaction(db, () => {
				if (!claimHolds(db, jobId, claim)) return { changes: 0 };
				const job=db.prepare('SELECT kind,payload_json,target_version,dispatch_outcome FROM background_jobs WHERE id=?').get(jobId);
				const wiki=job?.kind==='wiki';
				// 旧请求即便以失败告终也要清除已过期的草稿。已原子提交的补查可以合法改变成员。
				if ((status==='success' || (wiki && status==='failed')) && !(wiki && job.dispatch_outcome==='committed') &&
					(!job || !maintenanceCurrent(db,job) || (wiki && error==='conflict'))) {
					status='stale';error='version-changed';result=undefined;
				}
				if (status==='failed' && job?.dispatch_outcome==='unknown' && error==='network') error='unknown-dispatch';
				if (status==='success') completeMaintenance(db,jobId,rt.now());
				const clearProgress = ['success','cancelled','stale'].includes(status)
					|| (wiki && job.dispatch_outcome==='unknown' && status==='failed')
					|| ['restricted-batch','candidate-unrecoverable','wiki-packet-missing','wiki-packet-invalid','wiki-draft-invalid','wiki-rejected'].includes(error??'');
				if (clearProgress) {
					db.prepare('UPDATE background_jobs SET progress_json=NULL WHERE id=?').run(jobId);
					removeWikiBuild(db,jobId);
				}
				const outcome = status === 'success' ? 'committed' : status;
				if (wiki && status==='stale') {
					db.prepare("UPDATE background_requests SET outcome='stale' WHERE job_id=? AND outcome='received'").run(jobId);
				}
				if (status === 'success' || status === 'failed') {
					db.prepare("UPDATE background_jobs SET dispatch_outcome=? WHERE id=? AND dispatch_outcome IS NOT 'unknown'").run(outcome, jobId);
					db.prepare("UPDATE background_requests SET outcome=? WHERE job_id=? AND outcome='received'").run(outcome, jobId);
				}
				return db.prepare(`UPDATE background_jobs SET status = ?, error = ?, result_json = ?,
				committed_at = CASE WHEN ? = 'success' THEN ? ELSE committed_at END, updated_at = ?
				WHERE id = ? AND claim_token = ? AND claim_generation = ? AND status = 'running'`)
				.run(status, error ?? null, result !== undefined ? JSON.stringify(result) : null, status, rt.now(), rt.now(), jobId, claim.token, claim.generation);
			});
			notify();
			return Number(updated.changes) === 1;
		} catch {
			return false;
		}
	}

	/** 两段消息，不附工具。每次派发使用独立标识并校验执行代次。 */
	async function sendStage(jobId: string, stage: BackgroundStage, payload: unknown, receiver: MemoryV2RecipientBinding, signal: AbortSignal,
		maxInputBytes: number|undefined, claim: Claim, { checkPreferences, partial, current, supplement }: { supplement?:boolean; current?:()=>boolean; checkPreferences?:()=>Promise<boolean>; partial?:boolean } = {}
	): Promise<{ ok: true; content: string; stopReason: string } | { ok: false; reason: string; dispatched: boolean }> {
		if (!options.send) return { ok: false, reason: 'no-send-channel', dispatched: false };
		if (!transferableBatch(payload)) return { ok: false, reason: 'restricted-batch', dispatched: false };
		const inputCheck = validateBackgroundInput(stage, payload);
		if (!inputCheck.ok) return { ok: false, reason: inputCheck.reason, dispatched: false };
		const category=stage!=='wiki'?stage:(payload as {verify?:unknown}).verify?'wiki-review':supplement?'wiki-supplement':'wiki';
		const system = backgroundSystemPrompt(stage);
		const user = renderBackgroundUserMessage(payload);
		const finalBytes=Buffer.byteLength(system)+Buffer.byteLength(user);
		if (maxInputBytes!==undefined && finalBytes>maxInputBytes) return {ok:false,reason:'input-budget',dispatched:false};
		const requestId = randomUUID();
		const writeDb = await rt.db.writeDb();
		const reserved = inTransaction(writeDb, () => {
			if (!claimHolds(writeDb, jobId, claim)) return { ok: false as const, reason: 'claim-lost' };
			return reserveRequestTx(writeDb, jobId, category, requestId, rt.now());
		});
		if (!reserved.ok) return { ok: false, reason: reserved.reason, dispatched: false };
		let dispatched = false;
		let prepared = 0;
		let rejection: string | undefined;
		let currentId = requestId;
		const verifyTransport = async (address: string) => {
			signal.throwIfAborted();
			let actual: URL; let expected: URL;
			try { actual = new URL(address); expected = new URL(receiver.baseUrl); }
			catch { throw new MemoryV2Error('denied', '后台接收方地址无效。'); }
			const base = expected.pathname.replace(/\/+$/u, '');
			if (actual.origin !== expected.origin || actual.username || actual.password || actual.hash
				|| !(actual.pathname === base || actual.pathname.startsWith(base + '/'))
				|| (expected.search && expected.search !== actual.search)) throw new MemoryV2Error('denied', '后台接收地址已变化。');
			const check = await verifyClaim({ id: jobId }, claim, stage, receiver);
			if (!check.ok) {
				rejection = check.reason;
				throw new MemoryV2Error('denied', '任务范围或接收方已变化。');
			}
			if(isPreferenceStage(stage) && !await checkPreferences?.()) {
				rejection='source-changed';
				throw new MemoryV2Error('denied','偏好证据已失效。');
			}
			const batch = payload as { current?: BackgroundCard[]; items?: BackgroundCard[]; candidates?:{id:string;version:number}[] };
			const cache = createLiveSourceCheckCache();
			if(stage==='wiki') for(const other of batch.candidates??[]) {
				if(!writeDb.prepare('SELECT 1 FROM topics WHERE id=? AND version=? AND cold=0 AND merged_into IS NULL').get(other.id,other.version)) throw new MemoryV2Error('denied','主题已更新。');
				for(const m of effectiveMembers(writeDb,other.id,rt.now())) {
					const r=loadRecord(writeDb,String(m.record_id));
					if(!r||r.version!==m.version||!canTransferRecord(r)||!await recordAndDependenciesLiveReady(rt,writeDb,r,rt.now(),cache)) throw new MemoryV2Error('denied','关联主题已失效。');
				}
			}
			for (const card of batch.current ?? batch.items ?? []) {
				const record = loadRecord(writeDb, card.id);
				if (!record || record.version !== card.v || record.scope.type !== card.scope
					|| !await recordAndDependenciesLiveReady(rt, writeDb, record, rt.now(), cache)) {
					throw new MemoryV2Error('denied', '后台材料已经失效。');
				}
			}
			signal.throwIfAborted();
		};
		// 最后一道派发许可位于协议序列化之后。每次真实尝试都在同一事务内核对执行权并登记。
		const permit = async (address: string, bytes: number) => {
			if (maxInputBytes!==undefined && bytes>maxInputBytes) {
				rejection = 'input-budget';
				throw new MemoryV2Error('denied', '手动历史批次超出已确认范围。');
			}
			await verifyTransport(address);
			const id = dispatched ? randomUUID() : requestId;
			const reason = inTransaction(writeDb, () => {
				if (!claimHolds(writeDb, jobId, claim) || paused || disposed || options.paused?.() || signal.aborted) return 'claim-lost';
				const now = rt.now();
				if (stage === 'wiki' || stage === 'dream') {
					const live = writeDb.prepare('SELECT kind,payload_json,target_version FROM background_jobs WHERE id=?').get(jobId);
					if (!live || !maintenanceCurrent(writeDb,live) || (current&&!current())) return 'version-changed';
				}
				if (dispatched) {
					reserveRequestTx(writeDb,jobId,category,id,now);
					writeDb.prepare("UPDATE background_requests SET outcome='attempted' WHERE id=? AND job_id=? AND outcome='dispatched'")
						.run(currentId, jobId);
				}
				if (!confirmRequestDispatchedTx(writeDb, jobId, id, claim, now)) throw new MemoryV2Error('denied','任务领取已失效。');
				return undefined;
			});
			if (reason) { rejection = reason; throw new MemoryV2Error('denied', '后台派发许可已失效。'); }
			currentId = id;
			dispatched = true;
		};
		const request: ModelRequest = {
			providerId: receiver.providerId, model: receiver.model, system,
			messages: [{ role: 'user', content: user }], tools: [],
			signal, containsLocalEvidence: true, usageKind: usageKindOf(stage),
			// 长任务的最后一包也可能只剩一句话。按完整任务判断，不能因分包而降档。
			reasoningPreference: partial ? undefined : backgroundReasoningPreference(stage, payload),
			requestCapture: { taskId: jobId, requestId, attempt: 0, containsLocalEvidence: true, record: async () => {} },
			beforeSend: verifyTransport,
			onTransmission: verifyTransport,
			authorizeWire: async (address, bytes) => { await permit(address, bytes); prepared++; },
			onDispatch: async address => {
				// 实际协议已预先核准。内嵌本地发送通道在派发边界走相同核验。
				if (prepared > 0) { prepared--; return; }
				await permit(address, finalBytes);
			},
		};
		try {
			await verifyTransport(receiver.baseUrl);
			const response = await options.send(request);
			if (!dispatched) await permit(receiver.baseUrl, finalBytes);
			inTransaction(writeDb, () => {
				if (!claimHolds(writeDb, jobId, claim)) throw new MemoryV2Error('denied', '任务已失效。');
				writeDb.prepare("UPDATE background_requests SET outcome='received' WHERE id=?").run(currentId);
				writeDb.prepare("UPDATE background_jobs SET dispatch_outcome='received' WHERE id=?").run(jobId);
			});
			return { ok: true, content: response.content, stopReason: response.stopReason ?? 'end' };
		} catch (error) {
			const reason = rejection ?? (error instanceof MemoryV2Error ? error.code : 'network');
			inTransaction(writeDb, () => {
				if (!dispatched) { releaseRequestTx(writeDb, jobId, requestId); return; }
				if (!claimHolds(writeDb, jobId, claim)) return;
				const unknown = signal.aborted || Boolean(rejection) || (error instanceof Error &&
					/timeout|timed out|abort|超时|ECONNRESET|socket hang up|premature close/iu.test(error.name+' '+error.message+' '+((error as NodeJS.ErrnoException).code??'')));
				writeDb.prepare('UPDATE background_requests SET outcome=? WHERE id=?').run(unknown ? 'unknown' : 'failed', currentId);
				writeDb.prepare('UPDATE background_jobs SET dispatch_outcome=? WHERE id=?').run(unknown ? 'unknown' : 'failed', jobId);
			});
			return { ok: false, reason, dispatched };
		}
	}

	async function loadGrant(grantId: string | undefined): Promise<MemoryV2TaskGrant | undefined> {
		if (!grantId) return undefined;
		const { getGrant } = await import('./grantsOps');
		return getGrant(rt, grantId);
	}

	/** 来源核验：排除、删除、撤回与版本变化都必须在发送前阻断。 */
	async function sourceAuthorized(snapshot: ConversationSnapshot, descriptor: ReturnType<typeof describeSource>): Promise<boolean> {
		if (!rt.authorizeSource) return true;
		try {
			const decision = await rt.authorizeSource(legacySourceRef({
				kind: descriptor.kind, conversationId: descriptor.conversationId,
				...(descriptor.taskId ? { taskId: descriptor.taskId } : {}),
				...(descriptor.branchKey ? { branchKey: descriptor.branchKey } : {}),
				fingerprint: descriptor.fingerprint, locator: descriptor.locator,
			}), snapshot);
			return decision.allowed;
		} catch {
			return false;
		}
	}

	function checkpoint(db: Db, jobId: string, claim: Claim, cursor: ExtractCursor | PacketCursor): void {
		if (!claimHolds(db, jobId, claim) || paused || disposed || options.paused?.() || activeControllers.get(jobId)?.signal.aborted) {
			throw new MemoryV2Error('denied', '任务领取已失效。');
		}
		if (cursor.stage !== 'extract') assertMaintenanceCurrent(db,jobId);
		db.prepare("UPDATE background_jobs SET progress_json=?, dispatch_outcome='checkpoint' WHERE id=?")
			.run(JSON.stringify(cursor), jobId);
		db.prepare("UPDATE background_requests SET outcome='committed' WHERE job_id=? AND outcome='received'").run(jobId);
	}

	/** 提取候选写入：先本地确定性去重/新增，不确定才调用裁决；冲突隔离待审，不覆盖人工。 */
	async function applyCandidate(job: Row, claim: Claim, ctx: MemoryV2Context, candidate: BackgroundCandidate, evidence: BackgroundEvidence[],
		map: Map<string, EvidenceEntry>, scopeType: MemoryV2ScopeType, receiver: MemoryV2RecipientBinding, signal: AbortSignal,
		commit: (db: Db) => void, reviewOnly: boolean, cursor: ExtractCursor, index: number): Promise<{ applied: boolean; action: string }> {
		const jobId = rowString(job, 'id');
		const admission = admitCandidate(candidate, evidence, map);
		if (!admission.ok) return { applied: false, action: admission.reason };
		reviewOnly ||= admission.review === true;
		const refs = candidate.refs;
		const sourceIds: string[] = [];
		for (const id of refs) {
			const entry = map.get(id);
			if (!entry) return { applied: false, action: 'invalid-refs' };
			try {
				const source = await createSource(rt, ctx, entry.query);
				sourceIds.push(source.id);
			} catch (error) {
				if (error instanceof MemoryV2Error && error.details?.reason === 'source-unreadable') return { applied:false, action:'source-unreadable' };
				return { applied: false, action: 'unlocatable' };
			}
		}
		if (!sourceIds.length) return { applied: false, action: 'unlocatable' };
		const kind: import('./types').MemoryV2Kind = candidate.kind === 'event' ? 'episode' : candidate.kind === 'method' ? 'experience' : 'cognition';
		const hasVerified = refs.some(id => map.get(id)?.verification === 'verified');
		const provenAction = candidate.kind === 'method' || (candidate.kind === 'event' && !candidate.quote);
		const evidenceKind: import('./types').MemoryV2EvidenceKind = provenAction && hasVerified ? 'verified' : 'unverified';
		const db = await rt.db.readDb();
		const scopeKey = scopeType === 'personal' ? 'personal' : (await workspaceBindingFor(rt, ctx))?.key ?? '';
		const relatedQuery = `SELECT r.id, r.current_version, r.subject, r.topic, r.manual_locked, r.status, v.summary, v.conditions, v.event_date,
			EXISTS(SELECT 1 FROM write_undo_tokens w JOIN operations o ON w.operation_id=o.id, json_each(w.record_ids_json) ids
				WHERE w.actor=? AND w.conversation_id=? AND w.task_id=? AND o.undone_by IS NULL AND ids.value=r.id) AS explicit_write
			FROM records r JOIN record_versions v ON v.record_id = r.id AND v.version = r.current_version
			WHERE r.scope_type = ? AND r.scope_key = ? AND r.status IN ('active','disabled')
			AND (r.subject = ? OR r.manual_locked=1 OR explicit_write=1)`;
		const findRelated = (connection: Db) => connection.prepare(relatedQuery)
			.all(rt.ownerContext,ctx.conversationId ?? null,ctx.taskId ?? null,scopeType,scopeKey,candidate.subject)
			.filter(row => relatedFact(row,candidate));
		const related = db ? findRelated(db) : [];
		const signatureOf = (rows: Row[]) => JSON.stringify(rows.map(row => [rowString(row, 'id'), rowNumber(row, 'current_version')]).sort());
		const relatedSignature = sha256(signatureOf(related));
		const previous = cursor.decision;
		if (previous && (previous.index !== index || previous.related !== relatedSignature)) return { applied:false, action:'stale-target' };
		const exact = related.find(row => sameFact(row,candidate));
		const userRefs=sourceIds.filter((_,i)=>map.get(refs[i]!)?.evidence.kind==='user' && map.get(refs[i]!)!.evidence.text.includes(candidate.quote));
		const userText=evidence.find(e=>e.kind==='user' && refs.includes(e.id) && e.text.includes(candidate.quote))?.text ?? '';
		// 范围可能写在同一任务的另一条消息里。提取器只引用肯定句也不能消除这个限定。
		const scoped = candidate.kind==='belief' && evidence.some(e=>e.kind==='user' && scopedFeedback(e.text));
		let comparison:Comparison|undefined;
		const assessPreference=async()=>{
			if(!db || !candidate.preference || scoped || scopeType!=='workspace' || userRefs.length!==1 || refs.length!==1
				|| userText.trim()!==candidate.quote || candidate.summary!==candidate.quote || evidence.filter(e=>e.kind==='user').length!==1
				|| (JSON.parse(rowString(job,'payload_json')) as JobPayload).historyBatch) return;
			comparison=await comparePreference(rt,db,candidate.quote,candidate.preference,userRefs[0]!,ctx.workspace?.path,options.contextWindow?.(receiver),
				{cache:sceneCache,organizer:organizerKey(receiver)},{
					index:preferenceIndex,library:rowString(job,'library_id'),embedder:options.embedder,signal,
					enabled:()=>{
						if(disposed || paused || signal.aborted) return false;
						const settings=readLibrarySettings(db,rt);
						return settings.masterEnabled && settings.localSemantic && claimHolds(db,jobId,claim);
					},
				},async(stage,packet,authorized)=>{
					const result=await sendStage(jobId,stage,packet,receiver,signal,undefined,claim,{ checkPreferences: authorized });
					if(!result.ok) return;
					if((stage==='screen' || stage==='rephrase') && result.stopReason==='limit') return '';
					return result.stopReason==='end' ? result.content : undefined;
				});
		};
		const remember=(tx:Db,id:string)=>{
			if(scoped && !/(?:全局|跨任务|所有任务|任何任务|每个任务)/u.test(candidate.quote)) return;
			if(comparison && !comparison.current(tx)) return;
			noteHabit(tx,id,candidate,userRefs,userText,rt.now(),claim.feedbackGroup,comparison?.match);
		};
		// 同一任务里用户已确认的同文结论也不应再生成一份待核实副本。
		if (exact && (exact.manual_locked || exact.explicit_write || exact.status!=='active')) return {applied:false,action:'ignore'};
		if (db && exact && !reviewOnly) {
			await assessPreference();
			if(candidate.preference && !(await verifyClaim(job,claim,'extract',receiver)).ok) return {applied:false,action:'stale-target'};
			return inTransaction(db,()=>{
				const id=String(exact.id),v=Number(exact.current_version);
				const record=loadRecord(db,id);
				if (!record || record.version!==v || !claimHolds(db,jobId,claim)) return {applied:false,action:'stale-target'};
				const added=sourceIds.filter(sid=>!record.sourceIds.includes(sid));
				if(!added.length) return {applied:false,action:'ignore'};
				for (const [offset,sid] of added.entries()) {
					db.prepare('INSERT INTO record_sources VALUES(?,?,?,?)').run(id,v,sid,record.sourceIds.length+offset);
				}
				remember(db,id);
				const op='op_'+randomUUID();
				db.prepare("INSERT INTO operations(id,dedupe_key,action,actor,targets_json,result_json,applied_at,undoable,job_id) VALUES(?,?,'support',?,?,?,?,0,?)")
					.run(op,sha256(JSON.stringify([id,v,added])),rt.ownerContext,JSON.stringify([{id,version:v}]),JSON.stringify({recordId:id}),rt.now(),jobId);
				commit(db);
				return {applied:true,action:'support'};
			});
		}
		const protectedRow = (row: Row) => rowNumber(row,'manual_locked') === 1 || rowNumber(row,'explicit_write') === 1;
		const manualTarget = related.find(protectedRow);
		if (admission.conflictOnly && !manualTarget) return { applied:false, action:'unsupported-summary' };
		const protectedVersions = signatureOf(related.filter(protectedRow));
		const finish = commit;
		commit = tx => {
			// 另一个会话可在来源复核期间提交手工操作。把最后一次检查放进同一个写事务。
			if (signatureOf(findRelated(tx).filter(protectedRow)) !== protectedVersions) {
				throw new MemoryV2Error('conflict','手工记录已改变。');
			}
			finish(tx);
		};
		let action = 'add';
		let target: { id: string; v: number } | null = null;
		const body = candidate.kind === 'event' && candidate.quote ? (/^用户(?:自述|报告)/u.test(candidate.summary) ? candidate.summary : '用户报告：' + candidate.summary) : [candidate.steps.length ? '步骤：' + candidate.steps.join('；') : '', candidate.result ? '结果：' + candidate.result : '', candidate.limit ? '失败边界：' + candidate.limit : '']
			.filter(Boolean).join('\n') || candidate.summary;
		// 自述的发生时间取自核验过的原始陈述，不能把报告日期当作事件日期。
		const eventDate = candidate.kind === 'event' && candidate.quote ? admission.eventDate
			: evidence.filter(item => refs.includes(item.id)).map(item => item.at).sort()[0];
		const createInput = {
			kind, scopeType, summary: candidate.summary, conditions: candidate.when, subject: candidate.subject, topic: candidate.topic,
			sourceIds, evidenceKind, body, ...(eventDate ? { eventDate } : {}), backgroundJobId: jobId,
		};
		// 相关集合不完整（超过八项）时转待核实，不截取前八项裁决，也不改写人工内容。
		if (reviewOnly || related.length > 8) {
			await createAutoCandidate(rt, ctx, { ...createInput, autoStatus: 'pending', autoVerification: 'pending' }, commit);
			return { applied: true, action: 'review' };
		}
		if (manualTarget) {
			await createAutoCandidate(rt, ctx, { ...createInput, autoStatus: 'conflict', autoVerification: 'pending' }, commit);
			return { applied: true, action: 'conflict-isolated' };
		}
		if (related.length > 0) {
			const current: BackgroundCard[] = [];
			for (const row of related) {
				const sourceRows = db ? db.prepare('SELECT source_id FROM record_sources WHERE record_id = ? AND version = ? ORDER BY position').all(rowString(row, 'id'), rowNumber(row, 'current_version')) as Row[] : [];
				const card = cardOf({
					id: rowString(row, 'id'), version: rowNumber(row, 'current_version'), scope: { type: scopeType },
					summary: rowString(row, 'summary'), conditions: rowString(row, 'conditions'),
					eventDate: rowString(row, 'event_date') || null, sourceIds: sourceRows.map(item => rowString(item, 'source_id')),
				});
				if (card) current.push(card);
			}
			if (!current.length) {
				await createAutoCandidate(rt, ctx, { ...createInput, autoStatus: 'pending', autoVerification: 'pending' }, commit);
				return { applied: true, action: 'review' };
			}
			if (previous) {
				action = previous.action;
				target = previous.target;
			} else {
				// 长来源在本地用全文核验。裁决只接收同一批中能支撑本条引用的片段。
				const cited = evidence.filter(item => refs.includes(item.id));
				const windowSize = options.contextWindow?.(receiver);
				const batch = extractionPackets(cited,windowSize).find(page=>candidateSupported(candidate,page));
				const reconcilePayload = { candidate, evidence: batch ?? cited, current };
				if (windowSize && Buffer.byteLength(backgroundSystemPrompt('reconcile')) +
					Buffer.byteLength(renderBackgroundUserMessage(reconcilePayload)) + 64 > windowSize*2) {
					// 不截掉相关旧项或把拿不准的冲突当作新增。
					await createAutoCandidate(rt,ctx,{...createInput,autoStatus:'pending',autoVerification:'pending'},commit);
					return {applied:true,action:'review'};
				}
				const sent = await sendStage(jobId, 'reconcile', reconcilePayload, receiver, signal, undefined, claim,
					{ partial: evidence.length !== 1 || evidence[0]?.text !== reconcilePayload.evidence[0]?.text });
				if (!sent.ok) {
					return { applied: false, action: ['input-budget','restricted-batch','source-unreadable','source-changed','source-blocked','missing-source'].includes(sent.reason) ? sent.reason : 'reconcile-failed' };
				}
				if (signal.aborted) return { applied: false, action: 'cancelled' };
				if (sent.stopReason === 'limit') return { applied: false, action: 'output-truncated' };
				if (sent.stopReason !== 'end') return { applied: false, action: 'abnormal-stop' };
				const parsed = parseBackgroundOutput('reconcile', sent.content);
				if (!parsed.ok) return { applied: false, action: 'invalid-output' };
				if (!transferableBatch(parsed.value)) return { applied: false, action: 'restricted-batch' };
				const decision = parsed.value as ReconcileOutput;
				if (!reconcileSupported(decision, candidate, current)) return { applied: false, action: 'invalid-decision' };
				action = decision.action;
				target = decision.target;
				cursor.decision = { index, related: relatedSignature, action: decision.action, target };
				if (!db) return { applied:false, action:'unavailable' };
				inTransaction(db, () => checkpoint(db,jobId,claim,cursor));
			}
			// 裁决等待期间相关集合变化（忘记、取代、版本更新）时丢弃该次建议，包括无目标新增。
			const freshRelated = db ? findRelated(db) : [];
			if (sha256(signatureOf(freshRelated)) !== relatedSignature) return { applied: false, action: 'stale-target' };
			const userQuote = candidate.quote || evidence.filter(item => refs.includes(item.id) && item.kind === 'user').map(item => item.text).join('\n');
			// 更正必须有明确说明原记录错误的原话；取代必须有明确改用新规则的原话。
			if (action === 'correct' && !/(?:之前|原来|先前|上次|旧).{0,12}(?:错|不对|有误|不准)|(?:更正|纠正|改正|说错|写错|记错)|不是.{1,12}而是/u.test(userQuote)) {
				action = 'review'; target = null;
			}
			const orderChange = db && target && related.length===1 && userRefs.length===1
				&& (action==='conflict' || action==='supersede')
				? defaultOrderChange(db,related[0]!,candidate,userText,userRefs[0]!) : undefined;
			if (orderChange) {
				action=orderChange;
				if(action==='review') target=null;
			} else if (action === 'supersede' && !/(?:从现在起|今后|以后|自此).{0,16}(?:改用|改为|改成|换成|不再|废止|取代)|改用|改为|改成|换成/u.test(userQuote)) {
				action = 'review'; target = null;
			}
			// 补充不得覆盖同条件下相反的旧结论；方向冲突时按冲突隔离。
			if (action === 'enrich' && target) {
				const targetRow = related.find(row => rowString(row, 'id') === target!.id);
				const targetSummary = targetRow ? rowString(targetRow, 'summary') : '';
				const compact = (value: string) => value.normalize('NFKC').replace(/[，,。；;、\s.]/gu, '');
				const oldCondition = rowString(targetRow, 'conditions');
				const preserves = compact(candidate.summary).includes(compact(targetSummary))
					&& (!oldCondition || compact(candidate.when).includes(compact(oldCondition)));
				if (!preserves || contradictsQuote(candidate.summary, targetSummary) || orderContradicts(candidate.summary, targetSummary)) {
					action = 'conflict';
				}
			}
			// 提交前再次比较目标当前状态与版本；被改动、忘记或撤权时丢弃该次建议。
			if (target) {
				const fresh = db ? db.prepare('SELECT current_version, status, manual_locked FROM records WHERE id = ?').get(target.id) : undefined;
				if (!fresh || rowNumber(fresh, 'current_version') !== target.v || rowString(fresh, 'status') !== 'active') {
					return { applied: false, action: 'stale-target' };
				}
				if (rowNumber(fresh, 'manual_locked') === 1) {
					await createAutoCandidate(rt, ctx, { ...createInput, autoStatus: 'conflict', autoVerification: 'pending' }, commit);
					return { applied: true, action: 'conflict-isolated' };
				}
			}
		}
		if(!['ignore','review','conflict'].includes(action)) await assessPreference();
		const recheck = await verifyClaim(job, claim, 'extract', receiver);
		if (!recheck.ok) return { applied: false, action: recheck.reason };
		if (signal.aborted) return { applied: false, action: 'cancelled' };
		if (action === 'ignore') return { applied: false, action: 'ignore' };
		if (action === 'review') {
			await createAutoCandidate(rt, ctx, { ...createInput, autoStatus: 'pending', autoVerification: 'pending' }, commit);
			return { applied: true, action: 'review' };
		}
		if (action === 'conflict') {
			// 冲突候选、旧版本状态与关系在同一事务完成；关系写入失败则候选不落库。
			const conflictTarget = target;
			await createAutoCandidate(rt, ctx, { ...createInput, autoStatus: 'conflict', autoVerification: 'pending' }, (txDb, result) => {
				commit(txDb);
				if (!conflictTarget) return;
				const next = conflictVersion(txDb, conflictTarget, result.operationId, rt.now());
				txDb.prepare('INSERT INTO relations(id, kind, from_id, from_version, to_id, to_version, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
					.run('rel_' + sha256('conflict\0' + jobId + conflictTarget.id).slice(0, 24), 'conflict', result.record.id, 1, conflictTarget.id, next, rt.now(), rt.ownerContext);
			});
			return { applied: true, action: 'conflict' };
		}
		if ((action === 'correct' || action === 'enrich') && target) {
			const existing = action === 'enrich' && db ? loadRecord(db, target.id)?.sourceIds ?? [] : [];
			const result = await correctRecord(rt, ctx, {
				id: target.id, expectedVersion: target.v, summary: candidate.summary, conditions: candidate.when,
				subject: candidate.subject, topic: candidate.topic, body, ...(eventDate ? { eventDate } : {}),
			}, (tx, updated) => {
				commit(tx);
				remember(tx,updated.record.id);
				if (action === 'enrich' && !updated.duplicate) {
					tx.prepare('INSERT INTO relations(id, kind, from_id, from_version, to_id, to_version, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
						.run('rel_' + sha256('supplement\0' + updated.operationId).slice(0, 24), 'supplement',
							updated.record.id, updated.record.version, updated.record.id, updated.record.version - 1, rt.now(), rt.ownerContext);
				}
			}, { jobId, sourceIds: [...new Set([...existing, ...sourceIds])] });
			return { applied: !result.duplicate, action };
		}
		if (action === 'supersede' && target) {
			const result = await supersedeRecord(rt, ctx, {
				id: target.id, expectedVersion: target.v, kind, scopeType, summary: candidate.summary, conditions: candidate.when,
				subject: candidate.subject, topic: candidate.topic, sourceIds, evidenceKind, body,
			}, (tx,updated)=>{commit(tx);remember(tx,updated.record.id);}, { jobId });
			return { applied: !result.duplicate, action };
		}
		const result = await createAutoCandidate(rt, ctx, createInput, (tx,created)=>{commit(tx);remember(tx,created.record.id);});
		return { applied: !result.duplicate, action };
	}

	async function processExtract(job: Row, claim: Claim): Promise<void> {
		const jobId = rowString(job, 'id');
		const payload = JSON.parse(rowString(job, 'payload_json')) as JobPayload;
		const historyBatch = payload.historyBatch === true;
		if (!(await settingsAllowed())) { await guardedStatus(jobId, claim, 'waiting-model', 'feature-disabled'); return; }
		if (paused || options.paused?.()) { await guardedStatus(jobId, claim, 'queued', 'paused'); return; }
		const receiver = organizer();
		if (!receiver || !options.send) { await guardedStatus(jobId, claim, 'waiting-model', 'receiver-unavailable'); return; }
		if (!rt.conversations || !payload.conversationId || !payload.taskId) { await guardedStatus(jobId, claim, 'stale', 'missing-source'); return; }
		let snapshot: ConversationSnapshot;
		try { snapshot = await rt.conversations.load(payload.conversationId); }
		catch (error) {
			await guardedStatus(jobId, claim, 'stale', isMissingConversation(error) ? 'missing-source' : 'source-unreadable');
			return;
		}
		const run = snapshot.runs.find(item => item.state.taskId === payload.taskId) as AutoLearnRun | undefined;
		if (!run) { await guardedStatus(jobId,claim,'stale','missing-source'); return; }
		const grant = await loadGrant(rowString(job, 'grant_id') || undefined);
		if (!historyBatch) {
			const eligibility = autoLearnEligibility(run, grant);
			if (!eligibility.eligible) {
				await guardedStatus(jobId, claim, eligibility.reason === 'explicitly-denied' ? 'cancelled' : 'stale', eligibility.reason);
				return;
			}
		}
		if (run && runExplicitlyDeniesMemory(run as Parameters<typeof runExplicitlyDeniesMemory>[0])) {
			await guardedStatus(jobId, claim, 'cancelled', 'explicitly-denied'); return;
		}
		let descriptor: ReturnType<typeof describeSource>;
		try { descriptor = describeSource(snapshot, { kind: 'task', conversationId: payload.conversationId, taskId: payload.taskId }); }
		catch { await guardedStatus(jobId, claim, 'stale', 'source-changed'); return; }
		if ((payload.sourceVersion && descriptor.fingerprint !== payload.sourceVersion)||(payload.origin && descriptor.independenceKey!==payload.origin)) {
			await guardedStatus(jobId, claim, 'stale', 'source-changed'); return;
		}
		const db = await rt.db.readDb();
		if (db) {
			const blocked = db.prepare('SELECT key FROM source_blocks WHERE key = ?').get(descriptor.blockKey);
			if (blocked) { await guardedStatus(jobId, claim, 'cancelled', 'source-blocked'); return; }
		}
		if (!(await sourceAuthorized(snapshot, descriptor))) {
			await guardedStatus(jobId, claim, 'cancelled', 'source-excluded'); return;
		}
		const ctx = await backgroundContext(payload);
		if (!ctx) { await guardedStatus(jobId, claim, 'stale', 'no-context'); return; }
		try { await workspaceBindingFor(rt, ctx); } catch { await guardedStatus(jobId, claim, 'stale', 'workspace-changed'); return; }
		const verified = await verifyClaim(job, claim, 'extract', receiver);
		if (!verified.ok) { await guardedStatus(jobId, claim, 'stale', verified.reason); return; }
		const systemBytes = Buffer.byteLength(backgroundSystemPrompt('extract'), 'utf8') + 64;
		// 逐条消息/回执来源核验：屏蔽、排除与材料限制在发送前生效。
		const authorizeQuery = async (query: import('./types').MemoryV2SourceQuery): Promise<boolean> => {
			try {
				const itemDescriptor = describeSource(snapshot, query);
				if (db) {
					const blocked = db.prepare('SELECT key FROM source_blocks WHERE key = ?').get(itemDescriptor.blockKey);
					if (blocked) return false;
				}
				return await sourceAuthorized(snapshot, itemDescriptor);
			} catch { return false; }
		};
		const task=snapshot.runs.find(item=>item.state.taskId===payload.taskId);
		const root=snapshot.forkRoot??snapshot.forkedFrom;
		const files=[...new Set(task?.request?.refs?.map(ref=>JSON.stringify({path:ref.path})))].sort();
		if(root) claim.feedbackGroup=branchGroup(root);
		else if(files.length) claim.feedbackGroup=sha256(JSON.stringify(files));
		const projection = await projectEvidence(snapshot, payload.taskId, { maxInputBytes: payload.maxInputBytes ?? Infinity, systemBytes, authorize: authorizeQuery });
		claim.sourceQueries = [...projection.map.values()].map(({ query }) => ({ query, fingerprint: describeSource(snapshot, query).fingerprint }));
		if (!db) { await guardedStatus(jobId, claim, 'stale', 'unavailable'); return; }
		const serialized = rowString(job,'progress_json');
		const controller = new AbortController();
		activeControllers.set(jobId, controller);
		try {
			let candidates: BackgroundCandidate[];
			let cursor: ExtractCursor;
			let review = new Set<string>();
			let unavailable = new Set<number>();
			if (serialized) {
				cursor = JSON.parse(serialized) as ExtractCursor;
				const resumed = cursor.stage === 'extract' ? resolveCursor(cursor, projection.evidence) : undefined;
				if (!resumed) { await guardedStatus(jobId, claim, 'stale', 'source-changed'); return; }
				candidates = resumed.candidates;
				review = resumed.review;
				unavailable = resumed.unavailable;
				if (cursor.decision && unavailable.has(cursor.decision.index)) cursor.decision = undefined;
			} else {
				if (!projection.evidence.some(item => item.kind === 'user') && !projection.usableUserPresent) {
					// 从未有可用真实用户来源（如转发-only）：不得仅靠工具结果启动学习。
					await guardedStatus(jobId, claim, 'success', undefined, { candidates: 0, applied: 0, uncovered: projection.uncovered, reason: 'no-usable-user-source' });
					return;
				}
				if (!projection.evidence.length) {
					// 有获准材料但因超长/预算放不下任何证据：明确报告输入预算不足。
					await guardedStatus(jobId, claim, 'failed', 'input-budget'); return;
				}
				candidates = [];
				cursor = cursorFor([],projection.evidence);
			}
			// 手动历史批次遵守用户确认的集合与请求范围。自动学习按所选模型的上下文分批。
			const packets = extractionPackets(projection.evidence, payload.historyBatch ? undefined : options.contextWindow?.(receiver));
			if (!packets.length) { await guardedStatus(jobId,claim,'failed','model-window'); return; }
			const layout = packets.length > 1 ? sha256(JSON.stringify(packets.map(page=>page.map(e=>[e.id,e.text.length])))) : '';
			if (cursor.remaining && cursor.remaining.layout !== layout) {
				await guardedStatus(jobId,claim,'stale','window-changed'); return;
			}
			const first = serialized ? cursor.remaining?.next ?? packets.length : 0;
			for (let page=first;page<packets.length;page++) {
				const packet = packets[page]!;
				const sent = await sendStage(jobId, 'extract', { evidence: packet }, receiver, controller.signal, payload.maxInputBytes, claim,
					{ partial: packets.length !== 1 });
				if (!sent.ok) {
					await guardedStatus(jobId, claim, 'failed', sent.reason);
					return;
				}
				if (controller.signal.aborted) { await guardedStatus(jobId, claim, 'cancelled', 'cancelled'); return; }
				// 先验证响应并保存不可逆的定位进度。下方逐项和终态复核均重新读取来源，
				// 读取暂时失败后仍能以获准原文恢复，不再请求已收到的这一批。
				if (sent.stopReason === 'limit') { await guardedStatus(jobId, claim, 'failed', 'output-truncated'); return; }
				if (sent.stopReason !== 'end') { await guardedStatus(jobId, claim, 'failed', 'abnormal-stop'); return; }
				const parsed = parseBackgroundOutput('extract', sent.content);
				if (!parsed.ok) { await guardedStatus(jobId, claim, 'failed', 'invalid-output'); return; }
				if (!transferableBatch(parsed.value)) { await guardedStatus(jobId, claim, 'failed', 'restricted-batch'); return; }
				const base = cursor.locators.length;
				const added = (parsed.value as { candidates: BackgroundCandidate[] }).candidates
					.map((c,i) => originalStatement({...c,cid:'C'+(base+i+1),when:sourceCondition(c)},packet));
				cursor.locators.push(...cursorFor(added, projection.evidence).locators);
				for (const [i,candidate] of added.entries()) {
					const index = base+i;
					candidates[index] = candidate;
					// 同时检查本包可见编号与完整上下文，禁止跨包借证或遗漏后文的否定和例外。
					if (!candidateSupported(candidate,packet) || !admitCandidate(candidate,projection.evidence,projection.map).ok) {
						cursor.done.push(index);
						cursor.rejected++;
					}
				}
				cursor.remaining = page+1<packets.length ? {next:page+1,layout} : undefined;
				inTransaction(db, () => checkpoint(db,jobId,claim,cursor));
			}
			// 敏感或越权材料导致整包阻断：合法候选也不得提交。
			if (!transferableBatch(candidates)) { await guardedStatus(jobId, claim, 'failed', 'restricted-batch'); return; }
			let failedCandidates = cursor.rejected ?? 0;
			let retryReason: string | undefined;
			for (const [index,candidate] of candidates.entries()) {
				if (cursor.done.includes(index) || unavailable.has(index)) continue;
				if (controller.signal.aborted) break;
				const stillValid = await verifyClaim(job, claim, 'extract', receiver);
				if (!stillValid.ok) { await guardedStatus(jobId, claim, 'stale', stillValid.reason); return; }
				const completed = { ...cursor, decision: undefined, done: [...cursor.done,index] };
				try {
					const commit = (tx: Db) => {
						completed.applied = cursor.applied + 1;
						checkpoint(tx,jobId,claim,completed);
					};
					const result = await applyCandidate(job, claim, ctx, candidate, projection.evidence, projection.map,
						payload.scopeType, receiver, controller.signal, commit, review.has(candidate.cid), cursor, index);
					if (['source-unreadable','source-changed','source-blocked','missing-source','stale-target'].includes(result.action)) {
						await guardedStatus(jobId,claim,'stale',result.action);
						return;
					}
					if (result.action === 'restricted-batch') { await guardedStatus(jobId, claim, 'failed', 'restricted-batch'); return; }
					if (['reconcile-failed','invalid-output','invalid-decision','output-truncated','input-budget','abnormal-stop'].includes(result.action)) {
						retryReason = result.action;
						break;
					}
					if (!result.applied) {
						if (result.action !== 'ignore') completed.rejected = ++failedCandidates;
						inTransaction(db, () => checkpoint(db,jobId,claim,completed));
					}
					cursor = completed;
				} catch (error) {
					retryReason = error instanceof MemoryV2Error && error.details?.reason === 'unreadable' ? 'source-unreadable' : 'candidate-failed';
					break;
				}
			}
			if (controller.signal.aborted) { await guardedStatus(jobId, claim, 'cancelled', 'cancelled'); return; }
			const finalCheck = await verifyClaim(job, claim, 'extract', receiver);
			if (!finalCheck.ok) { await guardedStatus(jobId, claim, 'stale', finalCheck.reason); return; }
			// 模型归纳的步骤可能无法从获准原文逐字还原。只报告缺失数量，不拼接残缺结论，也不重发。
			const status = retryReason || ((failedCandidates > 0 || unavailable.size > 0) && cursor.applied === 0) ? 'failed' : 'success';
			const error = retryReason ?? (unavailable.size ? 'candidate-unrecoverable' : status === 'failed' ? 'candidate-failed' : undefined);
			await guardedStatus(jobId, claim, status, error,
				{ candidates: cursor.locators.length, applied: cursor.applied, uncovered: projection.uncovered,
					...(unavailable.size ? { unrecoverable: unavailable.size } : {}) });
			if (cursor.applied > 0) {
				const topics = db.prepare(`SELECT DISTINCT COALESCE(r.topic,r.subject) AS topic FROM operations o
					JOIN records r ON r.id=json_extract(o.result_json,'$.recordId') WHERE o.job_id=? AND r.status='active'`).all(jobId);
				scheduleConsolidationFor(payload, [...candidates.map(item => item.topic), ...topics.map(row => rowString(row,'topic'))]);
			}
		} finally {
			activeControllers.delete(jobId);
		}
	}

	/** 记录变更后安排整理与主题重建；合并到空闲调度，按真实范围与基础版本集合去重。 */
	function scheduleConsolidationFor(payload: JobPayload, topics: readonly string[]): void {
		const ctx: MemoryV2Context = {
			actor: rt.ownerContext,
			...(payload.workspace ? { workspace: payload.workspace as import('../workspace').Workspace } : {}),
		};
		const key = payload.scopeType + ':' + (payload.workspace?.path ?? 'personal');
		const entry = pendingConsolidation.get(key) ?? { ctx, scopeType: payload.scopeType, topics: new Set<string>() };
		for (const topic of topics) if (topic) entry.topics.add(topic);
		pendingConsolidation.set(key, entry);
		pendingIndex.set(key,{ctx,scopeType:payload.scopeType});
		schedule();
	}

	function removeWikiBuild(db: Db, jobId: string): void {
		const id = 'wiki-build-' + jobId;
		db.prepare('DELETE FROM derived_inputs WHERE derived_id=?').run(id);
		db.prepare("DELETE FROM derived_items WHERE id=? AND kind='wiki-build'").run(id);
	}

	async function processDream(job: Row, claim: Claim): Promise<void> {
		const jobId = rowString(job, 'id');
		const payload = JSON.parse(rowString(job, 'payload_json')) as JobPayload;
		if (!(await settingsAllowed())) { await guardedStatus(jobId, claim, 'waiting-model', 'feature-disabled'); return; }
		if (paused || options.paused?.()) { await guardedStatus(jobId, claim, 'queued', 'paused'); return; }
		const receiver = organizer();
		if (!receiver || !options.send) { await guardedStatus(jobId, claim, 'waiting-model', 'receiver-unavailable'); return; }
		const ctx = await backgroundContext(payload);
		if (!ctx) { await guardedStatus(jobId, claim, 'stale', 'no-context'); return; }
		const db = await rt.db.readDb();
		if (!db) { await guardedStatus(jobId, claim, 'stale', 'unavailable'); return; }
		const verified = await verifyClaim(job, claim, 'dream', receiver);
		if (!verified.ok) { await guardedStatus(jobId, claim, 'stale', verified.reason); return; }
		const { listRecords } = await import('./recordRead');
		const now = rt.now();
		const records = (await listRecords(rt, ctx, { status: 'active', scopeType: payload.scopeType }))
			.filter(record => record.kind !== 'topic' && record.kind !== 'task' && record.verification === 'ok'
				&& (!payload.topic || memberOf(db,record,payload.topic,payload.topicId))
				&& (record.validity.from === undefined || record.validity.from <= now)
				&& (record.validity.until === undefined || record.validity.until > now)
				// 受限或禁止外发的卡片不得进入任何整理派发。
				&& canTransferRecord(record));
		if (versionFingerprint(records) !== rowString(job,'target_version')) {
			await guardedStatus(jobId,claim,'stale','version-changed'); return;
		}
		const items = records.map(cardOf).filter((card): card is BackgroundCard => Boolean(card));
		const ordered = items.sort((a,b) => a.id.localeCompare(b.id));
		const cursor = packetCursor('dream', ordered, rowString(job, 'progress_json'));
		if (!cursor) { await guardedStatus(jobId,claim,'stale','version-changed'); return; }
		if (items.length < 2) { await guardedStatus(jobId, claim, 'success', undefined, { proposals: 0, accepted: 0, uncovered: records.length - items.length }); return; }
		const skillsOn = options.skillsEnabled?.() === true;
		const controller = new AbortController();
		activeControllers.set(jobId, controller);
		try {
			// 先取本包可用卡片，再读取这些卡片的短证据。任一上限达到都从下一张卡继续。
			while (cursor.next < ordered.length) {
				if (controller.signal.aborted) break;
				const packetItems: BackgroundCard[] = [];
				const packetEvidence: BackgroundEvidence[] = [];
				const independenceByEvidence = new Map<string,string>();
				// 调用参数只用于本地证明操作，既不交给整理模型，也不写入任务进度。
				const invocations = new Map<string,string>();
				for (const card of ordered.slice(cursor.next, cursor.next + 20)) {
					const additional: BackgroundEvidence[] = [];
					let missed = 0;
					for (const id of card.refs) {
						if (independenceByEvidence.has(id)) continue;
						const row = db.prepare('SELECT kind,status,verification,independence_key,created_at FROM sources WHERE id=?').get(id);
						if (rowString(row,'kind') === 'manual') continue;
						const material = row && rowString(row,'status') === 'active' ? await sourceShortText(rt, ctx, id, card.text, sourceAuthorized) : undefined;
						if (!material) { missed++; continue; }
						const { text, invocation } = material;
						if (invocation) invocations.set(id,invocation);
						const kind = rowString(row,'kind') === 'receipt' && rowString(row,'verification') === 'verified' ? 'verified' : 'user';
						const at = card.at ?? new Date(rowNumber(row,'created_at') || now).toISOString().slice(0,10);
						additional.push({ id, kind, at, text });
						independenceByEvidence.set(id,rowString(row,'independence_key'));
					}
					const nextBatch = { items: [...packetItems,card], evidence: [...packetEvidence,...additional], skills: skillsOn };
					const windowSize=options.contextWindow?.(receiver);
					if (packetItems.length && windowSize && Buffer.byteLength(renderBackgroundUserMessage(nextBatch))>windowSize*2) break;
					cursor.uncovered += missed;
					packetItems.push(card);
					packetEvidence.push(...additional);
				}
				if (!packetItems.length) {await guardedStatus(jobId,claim,'failed','no-progress');return;}
				if (!packetEvidence.length) {
					cursor.next+=packetItems.length;
					inTransaction(db,()=>checkpoint(db,jobId,claim,cursor));
					continue;
				}
				const sent = await sendStage(jobId, 'dream', { items: packetItems, evidence: packetEvidence, skills: skillsOn }, receiver, controller.signal, undefined, claim,
					{ partial: packetItems.length !== records.length });
				if (!sent.ok) {
					await guardedStatus(jobId, claim, 'failed', sent.reason);
					return;
				}
				if (controller.signal.aborted) { await guardedStatus(jobId, claim, 'cancelled', 'cancelled'); return; }
				if (sent.stopReason === 'limit') { await guardedStatus(jobId, claim, 'failed', 'output-truncated'); return; }
				if (sent.stopReason !== 'end') { await guardedStatus(jobId, claim, 'failed', 'abnormal-stop'); return; }
				const parsed = parseBackgroundOutput('dream', sent.content);
				if (!parsed.ok) { await guardedStatus(jobId, claim, 'failed', 'invalid-output'); return; }
				if (!transferableBatch(parsed.value)) { await guardedStatus(jobId, claim, 'failed', 'restricted-batch'); return; }
				const proposals = (parsed.value as { proposals: DreamProposal[] }).proposals;
				cursor.proposals += proposals.length;
				for (const proposal of proposals) {
					if (!dreamProposalSupported(proposal, packetItems, packetEvidence, skillsOn, independenceByEvidence)) continue;
					if (!groundedProposal(proposal,packetItems,packetEvidence,independenceByEvidence,invocations)) continue;
					if (proposal.type === 'merge') {
						const keys = new Set(records.filter(r => proposal.ids.includes(r.id)).map(r =>
							JSON.stringify([r.scope, r.kind, r.subject, r.topic, r.eventDate, r.validity, r.conditions, r.summary, r.body])));
						if (keys.size !== 1) continue;
					}
					const stillValid = await verifyClaim(job, claim, 'dream', receiver);
					if (!stillValid.ok) { await guardedStatus(jobId, claim, 'stale', stillValid.reason); return; }
					if (controller.signal.aborted) { await guardedStatus(jobId, claim, 'cancelled', 'cancelled'); return; }
					const inputs = proposal.ids.slice().sort().map(id => ({recordId:id,version:records.find(item=>item.id===id)!.version}));
					const id = 'proposal-' + sha256(JSON.stringify([payload.scopeType,payload.scopeKey,inputs,proposal.type,
						proposal.text.normalize('NFKC').trim(),proposal.when.normalize('NFKC').trim()])).slice(0,24);
					if (db.prepare("SELECT 1 FROM derived_items WHERE id=? AND status='valid'").get(id)) continue;
					try {
						if (proposal.type === 'skill') {
							const port = options.resolveSkillPort?.();
							if (!port || !options.skillsEnabled?.()) continue;
							const name = 'memory-' + id;
							const content = ['---','name: ' + name,'description: ' + JSON.stringify(proposal.when),'---','',
								'适用条件为' + proposal.when,'',proposal.text].join('\n');
							const saved = await port.reviewAndSave({
								mode:'create', name, content, destination:'',
								validateBeforeSave: async final => {
									const access = await verifyClaim(job,claim,'dream',receiver);
									if (!access.ok || final.destination || !transferableBatch(final.content)) throw new MemoryV2Error('denied','技能建议已失效。');
									const cache = createLiveSourceCheckCache();
									for (const input of inputs) {
										const record = loadRecord(db,input.recordId);
										if (!record || record.version !== input.version || !await recordAndDependenciesLiveReady(rt,db,record,rt.now(),cache)) {
											throw new MemoryV2Error('denied','技能建议依据已失效。');
										}
									}
									assertMaintenanceCurrent(db,jobId);
									if (!options.skillsEnabled?.() || !claimHolds(db,jobId,claim) || controller.signal.aborted || paused) {
										throw new MemoryV2Error('denied','技能建议已取消。');
									}
								},
							}, controller.signal);
							if (!saved.saved || !options.skillsEnabled?.()) continue;
						}
						await createDerivedItem(rt, ctx, {
							id,
							kind: 'consolidation-' + proposal.type, scopeType: payload.scopeType,
							inputs,
							// 建议完整保留结论、适用条件、类型与对应证据。
							content: JSON.stringify({ type: proposal.type, ids: proposal.ids, refs: proposal.refs, text: proposal.text, when: proposal.when }),
						}, tx => {
							assertMaintenanceCurrent(tx,jobId);
							if (!claimHolds(tx,jobId,claim) || controller.signal.aborted || paused) throw new MemoryV2Error('denied','整理已取消。');
						});
						(cursor.outputIds ??= []).push(id);
						cursor.accepted++;
					} catch { /* 输入版本变化或越权的建议丢弃 */ }
				}
				cursor.next += packetItems.length;
				inTransaction(db, () => checkpoint(db,jobId,claim,cursor));
			}
			if (controller.signal.aborted) { await guardedStatus(jobId, claim, 'cancelled', 'cancelled'); return; }
			await guardedStatus(jobId, claim, 'success', undefined, { proposals: cursor.proposals, accepted: cursor.accepted, outputIds: cursor.outputIds, covered: cursor.next, uncovered: cursor.uncovered + records.length - items.length });
		} finally { activeControllers.delete(jobId); }
	}

	async function processWiki(job: Row, claim: Claim): Promise<void> {
		const jobId = rowString(job, 'id');
		const payload = JSON.parse(rowString(job, 'payload_json')) as JobPayload;
		if (!(await settingsAllowed())) { await guardedStatus(jobId, claim, 'waiting-model', 'feature-disabled'); return; }
		if (paused || options.paused?.()) { await guardedStatus(jobId, claim, 'queued', 'paused'); return; }
		const receiver = organizer();
		if (!receiver || !options.send) { await guardedStatus(jobId, claim, 'waiting-model', 'receiver-unavailable'); return; }
		const ctx = await backgroundContext(payload);
		if (!ctx || !payload.topic) { await guardedStatus(jobId, claim, 'stale', 'no-context'); return; }
		const db = await rt.db.readDb();
		if (!db) { await guardedStatus(jobId, claim, 'stale', 'unavailable'); return; }
		const verified = await verifyClaim(job, claim, 'wiki', receiver);
		if (!verified.ok) { await guardedStatus(jobId, claim, 'stale', verified.reason); return; }
		const { listRecords } = await import('./recordRead');
		const now = rt.now();
		const scopeKey = payload.scopeType === 'personal' ? 'personal' : (await workspaceBindingFor(rt, ctx))?.key ?? '';
		const topicFilter = (record: import('./types').MemoryV2Record) => record.kind !== 'topic' && record.kind !== 'task' && record.verification === 'ok'
			&& memberOf(db,record,payload.topic!,payload.topicId)
				&& (record.validity.from === undefined || record.validity.from <= now)
			&& (record.validity.until === undefined || record.validity.until > now)
			&& canTransferRecord(record);
		const candidates=(await listRecords(rt, ctx, { status: 'active', scopeType: payload.scopeType })).filter(r=>
			r.scope.key===scopeKey && r.kind!=='topic' && r.kind!=='task' && r.verification==='ok' && canTransferRecord(r)
			&& (r.validity.from??0)<=now && (r.validity.until??Infinity)>now);
		const available:typeof candidates=[];
		const sourceCache=createLiveSourceCheckCache();
		for(const r of candidates) if(await recordAndDependenciesLiveReady(rt,db,r,now,sourceCache)) available.push(r);
		const records = available.filter(topicFilter);
		if (versionFingerprint(records) !== rowString(job,'target_version')) {
			await guardedStatus(jobId,claim,'stale','version-changed'); return;
		}
		const tid=payload.topicId;
		if (!tid || !db.prepare('SELECT 1 FROM topics WHERE id=? AND scope_key=? AND scope_type=? AND merged_into IS NULL').get(tid,scopeKey,payload.scopeType)) {
			await guardedStatus(jobId,claim,'stale','version-changed'); return;
		}
		const derivedId = pageKey(tid);
		const fields=new Set(records.flatMap(r=>counterKeys(r.summary,r.conditions)));
		const counters=available.filter(r=>!topicFilter(r)&&counterKeys(r.summary,r.conditions).some(k=>fields.has(k)));
		const keysForBody=new Set(records.filter(r=>r.body!==r.summary && !r.summary.includes(r.body) &&
			/(?:仅限|除外|不适用|不得|禁止|例外|除非|except|unless)/iu.test(r.body)).map(r=>r.id));
		const context=wikiContext(db,tid,available);
		const extra=!!db.prepare("SELECT 1 FROM wiki_review WHERE topic=? AND key='supplement'").get(tid);
		const originalVersion = Number(db.prepare('SELECT version FROM topics WHERE id=?').get(tid)?.version);
		// 资料版本不变时，另一窗口也可能已完成复核、撤页或重授了相同的文档。
		// 提交和派发都比对本批开始时的状态。分包恢复也使用同一个基准。
		const publication=()=>db.prepare('SELECT * FROM wiki_policy WHERE topic=?').get(tid);
		const generation=db.prepare('SELECT generation FROM wiki_sources WHERE record=?');
		// 候选只带标题和版本。登记过的旧成员不参与发送；准备后若成员生效或到期，原请求也不能继续。
		const revision=()=>sha256(JSON.stringify([publication(),[...records,...counters].map(r=>[r.id,generation.get(r.id)?.generation??null]).sort(),
			...context.candidates.map(c=>[c.id,inputDigest(db,c.id)])]));
		const base=revision();
		const current = () => !!db.prepare('SELECT 1 FROM topics WHERE id=? AND version=? AND merged_into IS NULL').get(tid,originalVersion)&&revision()===base;
		const assertCurrent=()=>{
			if(!current()||!claimHolds(db,jobId,claim)||!maintenanceCurrent(db,job))
				throw new MemoryV2Error('conflict','主题或执行资格已变化。',{reason:'version-changed'});
		};
		const withdraw = (reason:string) => {
			if (!claimHolds(db, jobId, claim) || !maintenanceCurrent(db, job)) return;
			if (!current()) return;
			retire(db,tid,rt.now(),reason);
			db.prepare('DELETE FROM wiki_outline WHERE topic=?').run(tid);
			logRevision(db,tid,reason,rt.now());
			reviewState(db,tid,context.purpose,payload.through??0,rt.now(),reason);
			removeWikiBuild(db,jobId);
			if (!payload.topicId) return;
			db.prepare('UPDATE topics SET body=NULL, states=NULL, version=version+1 WHERE id=?').run(payload.topicId);
			refreshDirectory(db,payload.topicId,rt.now());
			publish(db);
		};
		if (!records.length) {
			// 空集合只撤下本范围的派生页。
			inTransaction(db, () => {
				assertMaintenanceCurrent(db,jobId);
				withdraw('empty-topic');
			});
			await guardedStatus(jobId, claim, 'success', undefined, { summary: 0 });
			return;
		}
		// 超过单包上限时按稳定子主题分组，完整覆盖全部基础记录。
		const groups: typeof records[] = [];
		const sorted = [...records].sort((a,b) => (a.subject ?? '').localeCompare(b.subject ?? '') || a.conditions.localeCompare(b.conditions) || a.id.localeCompare(b.id));
		const windowSize=options.contextWindow?.(receiver);
		const overhead=Buffer.byteLength(backgroundSystemPrompt('wiki'))+Buffer.byteLength(JSON.stringify(context));
		for(const record of sorted) {
			const previous=groups.at(-1);
			const exceeds=previous && windowSize && overhead+Buffer.byteLength(renderBackgroundUserMessage({
				topic:payload.topic,items:[...previous,record].map(cardOf),
			}))>windowSize*2;
			if(!previous || previous.length>=20 || exceeds) groups.push([record]);
			else previous.push(record);
		}
		// 自动维护且仅一条基础记录时无需模型请求；显式重建即使单条也生成主题页。
		const waiting=db.prepare("SELECT 1 FROM wiki_review WHERE topic=? AND key='evidence'").get(tid);
		if (records.length < 2 && payload.autoWiki && !extra && !waiting) { await guardedStatus(jobId, claim, 'success', undefined, { summary: 0 }); return; }
		const controller = new AbortController();
		activeControllers.set(jobId, controller);
		try {
			const packetInputs=groups.map(group=>group.map(r=>[r.id,r.version]));
			const recipe=[tid,originalVersion,wikiRule,writingVersionFor(context.purpose),context,extra,routeDigest(receiver),packetInputs,
				counters.map(r=>[r.id,r.version]).sort(),base];
			const cursor = packetCursor('wiki',recipe,rowString(job,'progress_json'));
			if (!cursor || cursor.next>groups.length) { await guardedStatus(jobId,claim,'stale','version-changed'); return; }
			const packetHash=(i:number)=>sha256(JSON.stringify([cursor.input,i,packetInputs[i]]));
			const validCoverage=()=>{
				const done=db.prepare('SELECT packet,identity,outcome FROM wiki_attempt WHERE job=? AND position=-1 ORDER BY packet').all(jobId);
				return done.length===cursor.next && done.every((p,i)=>p.packet===i && p.identity===packetHash(i)
					&& (cursor.invalid || p.outcome==='covered'));
			};
			const draftHash=(packet:number,raw:string)=>sha256(JSON.stringify([packetHash(packet),raw]));
			const matchesDraft=(raw:string)=>db.prepare('SELECT identity FROM wiki_attempt WHERE job=? AND packet=? AND position=-2')
				.get(jobId,cursor.next-1)?.identity===draftHash(cursor.next-1,raw);
			if(!validCoverage()) {
				await guardedStatus(jobId,claim,'failed','wiki-packet-missing');return;
			}
			const inputs = sorted.map(record => ({ recordId: record.id, version: record.version }));
			const buildId = 'wiki-build-' + jobId;
			const reviewed=new Set<string>();
			let page: WikiOutput = { summary: [], timeline: [], links: [], gaps: [] };
			if (cursor.next && !cursor.invalid) {
				const staged = db.prepare("SELECT content FROM derived_items WHERE id=? AND kind='wiki-build' AND status='building'").get(buildId);
				if (!staged || !matchesDraft(rowString(staged,'content'))) {
					await guardedStatus(jobId,claim,'failed','wiki-draft-invalid'); return;
				}
				page = JSON.parse(rowString(staged,'content')) as WikiOutput;
				if (!transferableBatch(page)) { await guardedStatus(jobId,claim,'failed','restricted-batch'); return; }
				if(groups.length===1) {
					const cards=groups[0]!.map(cardOf).filter((c):c is BackgroundCard=>!!c);
					for(const c of page.summary) if(support(c,cards)==='review') reviewed.add(c.text);
				}
			}
			for (const group of groups.slice(cursor.next)) {
				if (controller.signal.aborted) break;
				const items = group.map(cardOf).filter((card): card is BackgroundCard => Boolean(card));
				if (items.length !== group.length) { await guardedStatus(jobId,claim,'failed','uncovered-card',{ uncovered: group.length - items.length }); return; }
				const previous=context.previous.filter(ids=>ids.length<=6 && ids.every(id=>items.some(i=>i.id===id)));
				const documents=items.flatMap(item=>{
					const doc=db.prepare('SELECT location FROM wiki_documents WHERE record=?').get(item.id);
					return doc?[{id:item.id,location:String(doc.location)}]:[];
				});
				let raw:string;
				const pending=cursor.review;
				if(pending) {
					const staged=db.prepare("SELECT content FROM derived_items WHERE id=? AND kind='wiki-build' AND status='building'").get(buildId);
					raw=rowString(staged,'content');
					const marker=db.prepare('SELECT identity FROM wiki_attempt WHERE job=? AND packet=0 AND position=-3').get(jobId);
					if(groups.length!==1 || cursor.next || !raw || pending.digest!==draftHash(0,raw) ||
						!Array.isArray(pending.checked)||pending.checked.some(c=>typeof c!=='boolean')||
						marker?.identity!==sha256(JSON.stringify(pending))) {
						await guardedStatus(jobId,claim,'failed','wiki-draft-invalid');return;
					}
				} else {
					const sent = await sendStage(jobId, 'wiki', { topic: payload.topic, items, ...context, previous,...(documents.length?{documents}:{}) }, receiver, controller.signal, windowSize?windowSize*2:undefined, claim,{current,supplement:extra});
					if (!sent.ok) {
						await guardedStatus(jobId, claim, 'failed', sent.reason);
						return;
					}
					if (controller.signal.aborted) { await guardedStatus(jobId, claim, 'cancelled', 'cancelled'); return; }
					if (sent.stopReason === 'limit') { await guardedStatus(jobId, claim, 'failed', 'output-truncated'); return; }
					if (sent.stopReason !== 'end') { await guardedStatus(jobId, claim, 'failed', 'abnormal-stop'); return; }
					if(!current()) { await guardedStatus(jobId,claim,'stale','version-changed');return; }
					raw=sent.content;
				}
				const parsed = parseBackgroundOutput('wiki',raw);
				if (!parsed.ok) { await guardedStatus(jobId, claim, 'failed', 'invalid-output'); return; }
				if (!transferableBatch(parsed.value)) { await guardedStatus(jobId, claim, 'failed', 'restricted-batch'); return; }
				const wiki = parsed.value as WikiOutput;
				// 任一分包引用越界或日期不被支持：整页最终按失效处理；其余分包仍完整发送以覆盖全部基础记录。
				const packet=cursor.next;
				const approved: WikiOutput['summary']=[];
				const savePacket=(tx:Db)=>{
					assertCurrent();
					const note=tx.prepare('INSERT INTO wiki_attempt VALUES(?,?,?,?,?,?,?)');
					note.run(tid,jobId,packet,-1,packetHash(packet),cursor.invalid?'invalid':'covered',null);
					if (!cursor.invalid) note.run(tid,jobId,packet,-2,draftHash(packet,JSON.stringify(page)),'draft',null);
					[...wiki.summary,...wiki.timeline].forEach((c,i)=>{
						const local=checkedPage({summary:[c],timeline:[],links:[],gaps:[]},items,'at' in c?[]:approved);
						const accepted=!cursor.invalid&&local.summary.length>0;
						const reason=cursor.invalid?'packet-invalid':support(c,items)==='review'?
							(groups.length>1?'needs-joint-evidence':'unverified-rewrite'):'unsupported';
						note.run(tid,jobId,packet,i,sha256(JSON.stringify(c)),accepted?'verified':'rejected',accepted?null:reason);
					});
				};
				if (!wikiOutputSupported(wiki, items) || wiki.topics?.some(id=>!context.candidates.some(c=>c.id===id))) cursor.invalid = true;
				if (cursor.invalid) {
					cursor.next++;
					inTransaction(db, () => {savePacket(db);checkpoint(db,jobId,claim,cursor);});
					continue;
				}
				// 只有能同包核对全部材料的改写才进入复核。多包时仅接纳保留限定词的原句。
				const checks=groups.length===1?wiki.summary.filter(c=>support(c,items)==='review'&&c.ids.length<=4):[];
				if(checks.length) {
					const checked=pending?.checked??[];
					if(checked.length>checks.length){await guardedStatus(jobId,claim,'failed','wiki-draft-invalid');return;}
					const saveReview=async()=>{
						const content=JSON.stringify(wiki);
						cursor.review={digest:draftHash(0,content),checked};
						await createDerivedItem(rt,ctx,{id:buildId,kind:'wiki-build',scopeType:payload.scopeType,inputs,content},tx=>{
							assertCurrent();
							tx.prepare("UPDATE derived_items SET status='building' WHERE id=?").run(buildId);
							tx.prepare("INSERT OR REPLACE INTO wiki_attempt VALUES(?,?,0,-3,?,'review',NULL)")
								.run(tid,jobId,sha256(JSON.stringify(cursor.review)));
							checkpoint(tx,jobId,claim,cursor);
						});
					};
					// 编写与每条独立核对分别确认。恢复时只发送尚未完成的核对，不重发原始编写。
					if(!pending) await saveReview();
					for(const [index,verify] of checks.entries()) {
						if(index>=checked.length) {
							const review=await sendStage(jobId,'wiki',{topic:payload.topic,items,verify},receiver,controller.signal,windowSize?windowSize*2:undefined,claim,{current});
							if (!review.ok || review.stopReason!=='end') {
								await guardedStatus(jobId,claim,'failed',review.ok?'incomplete-review':review.reason);return;
							}
							checked.push(verifiedExcerpt(verify,review.content,items));
							if(checked.length<checks.length) await saveReview();
						}
						if(checked[index]){approved.push(verify);reviewed.add(verify.text);}
					}
					delete cursor.review;
				}
				cursor.next++;
				cursor.proposals+=wiki.summary.length+wiki.timeline.length;
				page = mergeWiki([page, checkedPage(wiki, items, approved)]);
				// 单包和补缺同样先保存不可展示的待提交结果，以便提交前退出后续办。
				await createDerivedItem(rt, ctx, { id: buildId, kind:'wiki-build', scopeType: payload.scopeType,
					inputs: inputs.slice(0,groups.slice(0,cursor.next).reduce((n,g)=>n+g.length,0)), content: JSON.stringify(page) }, tx => {
					savePacket(tx);
					tx.prepare("UPDATE derived_items SET status='building' WHERE id=?").run(buildId);
					checkpoint(tx,jobId,claim,cursor);
				});
			}
			if (controller.signal.aborted) { await guardedStatus(jobId, claim, 'cancelled', 'cancelled'); return; }
			if (cursor.invalid || cursor.next!==groups.length || !validCoverage() || !matchesDraft(JSON.stringify(page))) {
				inTransaction(db, () => {
					assertMaintenanceCurrent(db,jobId);
					withdraw('packet-invalid');
				});
				await guardedStatus(jobId, claim, 'failed', 'wiki-packet-invalid');
				return;
			}
			const stillValid = await verifyClaim(job, claim, 'wiki', receiver);
			if (!stillValid.ok) { await guardedStatus(jobId, claim, 'stale', stillValid.reason); return; }
			const stageContent=JSON.stringify(page);
			const versions=new Map(inputs.map(i=>[i.recordId,i.version]));
			// 分包核验与整页交付分两步登记。只留摘要指纹，不在日志保存已拒绝的正文。
			const candidates=[...page.summary,...page.timeline];
			const withheld=new Map<string,string>();
			const permitted=(c:{text:string;ids:string[]})=>{
				const reason=c.ids.some(id=>keysForBody.has(id))?'body-exception':
					db.prepare('SELECT 1 FROM wiki_rejected WHERE topic=? AND digest=?').get(tid,rejectedKey(c.text,c.ids,versions))?'user-rejected':undefined;
				if(reason) withheld.set(sha256(JSON.stringify(c)),reason);
				return !reason;
			};
			page.summary=page.summary.filter(permitted);
			page.timeline=page.timeline.filter(permitted);
			const blocked=checkConflicts(db,page,[...sorted,...counters].map(cardOf).filter((c):c is BackgroundCard=>!!c));
			const recordFinal=(tx:Db)=>{
				const note=tx.prepare('INSERT OR REPLACE INTO wiki_attempt VALUES(?,?,?,?,?,?,?)');
				const kept=new Set([...page.summary,...page.timeline]);
				candidates.forEach((c,n)=>{
					const digest=sha256(JSON.stringify(c));
					note.run(tid,jobId,-1,n,digest,kept.has(c)?'kept':'withheld',kept.has(c)?null:withheld.get(digest)??'conflict-or-missing-exception');
				});
			};
			if (!page.summary.length && !page.timeline.length) {
				const rejected=cursor.proposals>0;
				const reason=rejected?'wiki-rejected':'empty-topic';
				inTransaction(db, () => {
					checkpoint(db,jobId,claim,cursor);
					assertCurrent();
					removeWikiBuild(db,jobId);
					recordFinal(db);
					maintainWiki(db,tid,page,available,context,rt.now(),extra,blocked);
					withdraw(reason);
					db.prepare("UPDATE background_jobs SET dispatch_outcome=? WHERE id=?").run(rejected?'failed':'committed',jobId);
					if(!rejected) completeMaintenance(db,jobId,rt.now());
				});
				await guardedStatus(jobId, claim, rejected?'failed':'success', rejected?reason:undefined, { summary: 0,rejected:cursor.proposals });
				return;
			}
			// 提交同时检查集合新增、删除与版本变化：请求期间集合改变则旧输入不得成为有效页。
			const freshRecords = (await listRecords(rt, ctx, { status: 'active', scopeType: payload.scopeType })).filter(topicFilter);
			const freshSet = JSON.stringify(freshRecords.map(record => [record.id, record.version]).sort());
			const inputSet = JSON.stringify(inputs.map(item => [item.recordId, item.version]).sort());
			if (freshSet !== inputSet) {
				inTransaction(db, () => {
					// 过期领取者不能清空别的任务已经提交的新版主题页。
					if (!claimHolds(db,jobId,claim) || !maintenanceCurrent(db,job)) return;
					withdraw('version-changed');
				});
				await guardedStatus(jobId, claim, 'stale', 'version-changed');
				return;
			}
			const content = JSON.stringify({ topic: payload.topic, wikiRule, ...page });
			const cache = createLiveSourceCheckCache();
			for (const record of [...freshRecords,...counters]) {
				if (!await recordAndDependenciesLiveReady(rt,db,record,rt.now(),cache)) {
					await guardedStatus(jobId,claim,'stale','source-changed'); return;
				}
			}
			try {
				await createDerivedItem(rt, ctx, { id: derivedId, kind: 'wiki', scopeType: payload.scopeType, inputs, content }, tx => {
					checkpoint(tx,jobId,claim,cursor);
					removeWikiBuild(tx,jobId);
					if(!validCoverage() || !matchesDraft(stageContent) || !current() || inputDigest(tx,tid)!==sha256(JSON.stringify(inputs.map(i=>[i.recordId,i.version]).sort()))) {
						throw new MemoryV2Error('conflict','主题依据已变化。');
					}
					recordRevision(tx,tid,content,page,versions,rt.now(),context.purpose,reviewed);
					for(const r of counters) recordSupport(tx,tid,-1,r.id,r.version,'counter');
					recordFinal(tx);
					const partial=tx.prepare("SELECT 1 FROM wiki_attempt WHERE job=? AND outcome IN ('rejected','withheld') LIMIT 1").get(jobId);
					reviewState(tx,tid,context.purpose,payload.through??0,rt.now(),partial?'partial':'published');
					completeMaintenance(tx,jobId,rt.now());
					if (maintainWiki(tx,tid,page,available,context,rt.now(),extra,blocked)) retire(tx,tid,rt.now(),'supplement');
					tx.prepare('UPDATE topics SET body=NULL, states=NULL, version=version+1,updated=? WHERE id=?').run(rt.now(),tid);
					refreshDirectory(tx,tid,rt.now());
					publish(tx);
					tx.prepare("UPDATE background_jobs SET dispatch_outcome='committed',result_json=? WHERE id=?")
						.run(JSON.stringify({summary:page.summary.length,covered:inputs.length}),jobId);
				});
			} catch {
				inTransaction(db, () => {
					// 过期领取者不能清空别的任务已经提交的新版主题页。
					if (!claimHolds(db,jobId,claim) || !maintenanceCurrent(db,job)) return;
					withdraw('version-changed');
				});
				await guardedStatus(jobId, claim, 'stale', 'version-changed');
				return;
			}
			await guardedStatus(jobId, claim, 'success', undefined, { summary: page.summary.length, covered: inputs.length });
		} finally { activeControllers.delete(jobId); }
	}

	async function processIndex(job: Row, claim: Claim): Promise<void> {
		const jobId = rowString(job, 'id');
		const payload = JSON.parse(rowString(job, 'payload_json')) as JobPayload;
		const ctx = await backgroundContext(payload);
		if (!ctx) { await guardedStatus(jobId, claim, 'stale', 'no-context'); return; }
		const controller = new AbortController();
		activeControllers.set(jobId,controller);
		try {
			const db = await rt.db.writeDb();
			// 仅记本机计算次数及行数。进程退出后保留投入，不混入生成请求或服务端账单。
			const usage=()=>db.prepare(`SELECT coalesce(json_extract(result_json,'$.localRuns'),0) AS localRuns,
				coalesce(json_extract(result_json,'$.localInputs'),0) AS localInputs FROM background_jobs WHERE id=?`).get(jobId);
			const result = await maintainLocalIndex(rt, ctx, {
				publication: jobId,
				computing: size=>inTransaction(db,()=>{
					if(!claimHolds(db,jobId,claim))throw new MemoryV2Error('denied','索引执行权已变化。');
					const last=usage();
					db.prepare('UPDATE background_jobs SET result_json=? WHERE id=?')
						.run(JSON.stringify({localRuns:Number(last?.localRuns)+1,localInputs:Number(last?.localInputs)+size}),jobId);
				}),
				scopeType: payload.scopeType, scopeKey: payload.scopeKey, rebuild: payload.rebuildIndex, embedder: options.embedder, vectorCachePath: options.vectorCachePath,
				signal: controller.signal,
				claimValid: () => !disposed && !paused && !options.paused?.() && claimHolds(db,jobId,claim),
			});
			controller.signal.throwIfAborted();
			await guardedStatus(jobId, claim, 'success', undefined, {...result,...usage()});
		} catch (error) {
			// 索引异常只降级，不阻断其他后台任务与文本检索。
			if (controller.signal.aborted) await guardedStatus(jobId,claim,paused ? 'queued' : 'cancelled',paused ? 'paused' : 'cancelled');
			else await guardedStatus(jobId, claim, 'failed', error instanceof MemoryV2Error ? error.code : 'index-error');
		} finally { activeControllers.delete(jobId); }
	}

	async function processJob(job: Row, claim: Claim): Promise<void> {
		const kind = rowString(job, 'kind') as BackgroundJobKind;
		const jobId = rowString(job, 'id');
		if (!executor?.stage(kind)) return;
		activeExecutors.add(claim.token);
		// 续租不复活过期代次，避免被暂停的进程醒来后覆盖新持有者。
		const heartbeat = setInterval(() => {
			void rt.db.writeDb().then(db => {
				const now = rt.now();
				if (!disposed) db.prepare("UPDATE background_jobs SET lease_expires_at=? WHERE id=? AND claim_token=? AND claim_generation=? AND status='running' AND lease_expires_at>?")
					.run(now + leaseDuration, jobId, claim.token, claim.generation, now);
			}).catch(() => undefined);
		}, Math.max(5, Math.floor(leaseDuration / 3)));
		(heartbeat as { unref?: () => void }).unref?.();
		try {
			if (kind === 'extract') await processExtract(job, claim);
			else if (kind === 'dream') await processDream(job, claim);
			else if (kind === 'wiki') await processWiki(job, claim);
			else if (kind === 'index') await processIndex(job, claim);
			else await guardedStatus(jobId, claim, 'stale', 'unknown-kind');
		} catch (error) {
			const reason = error instanceof MemoryV2Error ? (error.details?.reason === 'version-changed' ? 'version-changed' : error.code) : 'error';
			await guardedStatus(jobId, claim, 'failed', reason);
		} finally {
			clearInterval(heartbeat);
			activeExecutors.delete(claim.token);
		}
	}

	// 预登记与提交共用同一事件键。先到的恢复进程只能用已落盘的完成记录确认意图。
	function registerEvents(db: Db, conversationId: string, entries: readonly unknown[], committed: boolean): void {
		if (!readLibrarySettings(db,rt).masterEnabled) return;
		const insert = db.prepare(`INSERT INTO background_events(id, conversation_id, task_id, status, finished_at, dedupe_key, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(dedupe_key) DO UPDATE SET status = excluded.status
			WHERE background_events.consumed_at IS NULL AND excluded.status IN ('done', 'file-changes-done')`);
		inTransaction(db, () => {
			for (const entry of entries as { type?: string; taskId?: string; status?: string; finishedAt?: number }[]) {
				if (entry?.type !== 'finish' || !entry.taskId || (entry.status !== 'done' && entry.status !== 'file-changes-done')) continue;
				const { taskId, status, finishedAt } = entry;
				const key = sha256('scribe-memory-v2-bg-event\0' + JSON.stringify([conversationId, taskId, status, finishedAt ?? 0]));
				insert.run('be_' + sha256(key).slice(0, 24), conversationId, taskId,
					committed ? status : 'intent:' + status, finishedAt ?? null, key, rt.now());
			}
		});
	}

	function hasCompletion(entries: readonly unknown[]): boolean {
		return entries.some(value => {
			const e = value as { type?: string; taskId?: string; status?: string } | undefined;
			return e?.type === 'finish' && !!e.taskId && (e.status === 'done' || e.status === 'file-changes-done');
		});
	}

	async function processEvent(event: Row): Promise<void> {
		const conversationId = rowString(event, 'conversation_id');
		const taskId = rowString(event, 'task_id');
		const eventId = rowString(event, 'id');
		const status = rowString(event, 'status');
		const pending = status.startsWith('intent:');
		// 消费仅在成功登记或明确判定无需处理后完成；临时读取失败保留可恢复状态。
		const consume = async () => {
			if (!eventId) return;
			try {
				const db = await rt.db.writeDb();
				db.prepare('UPDATE background_events SET consumed_at = ? WHERE id = ?').run(rt.now(), eventId);
			} catch { /* 忽略 */ }
		};
		try {
			if (!(await settingsAllowed())) return;
			if (!rt.conversations) return;
			let snapshot: ConversationSnapshot;
			try { snapshot = await rt.conversations.load(conversationId); }
			catch (error) {
				if (!pending && isMissingConversation(error)) await consume();
				return;
			}
			const run = snapshot.runs.find(item => item.state.taskId === taskId);
			if ((!run || run.state.status !== (pending ? status.slice(7) : status)
				|| (event.finished_at != null && run.state.finishedAt !== Number(event.finished_at)))) return;
			const grantId = (run?.request as { memoryV2Grant?: { id?: string } } | undefined)?.memoryV2Grant?.id;
			const grant = await loadGrant(grantId);
			const eligibility = autoLearnEligibility(run, grant);
			if (!eligibility.eligible) { await consume(); return; }
			const receiver = organizer();
			// 未选择整理模型时仍可登记待办，等模型可用后再运行。
			const workspace = sourceEventWorkspace(snapshot, { kind: 'task', conversationId, taskId });
			if (!workspace) { await consume(); return; }
			let descriptor: ReturnType<typeof describeSource>;
			try { descriptor = describeSource(snapshot, { kind: 'task', conversationId, taskId }); }
			catch { await consume(); return; }
			const libraryId = await libraryIdOf(rt);
			const binding = await workspaceBindingFor(rt, { actor: rt.ownerContext, workspace });
			const db = await rt.db.writeDb();
			const blocked = db.prepare('SELECT key FROM source_blocks WHERE key = ?').get(descriptor.blockKey);
			if (blocked) { await consume(); return; }
			const dedupeKey = sha256('scribe-memory-v2-bg-extract\0' + JSON.stringify([conversationId, taskId, descriptor.fingerprint]));
			inTransaction(db, () => {
				insertJob(db, 'extract', {
					conversationId, taskId, workspace, scopeType: 'workspace', scopeKey: binding?.key,
					sourceVersion: descriptor.fingerprint, origin:descriptor.independenceKey, grantId,
				}, dedupeKey, receiver, grantId, rt.now(), { libraryId, workspaceKey: binding?.key ?? null, targetVersion: grant?.targetVersion ?? null });
			});
			await consume();
			notify();
		} catch { /* 事件登记失败保留可恢复状态，不阻断对话落盘 */ }
	}

	async function processInbox(automatic = false): Promise<void> {
		let db: Db | null = null;
		try { db = await rt.db.readDb(); } catch { return; }
		if (!db) return;
		const rows = db.prepare('SELECT id, conversation_id, task_id, status, finished_at FROM background_events WHERE consumed_at IS NULL ORDER BY created_at, id').all() as Row[];
		for (const row of rows) {
			if (automatic) await yieldToRetrieval();
			if (disposed || !executor?.valid()) return;
			await processEvent(row);
		}
	}

	// 只对完全没有会话或区域的内部所有者上下文开放全库队列。
	async function jobScope(ctx: MemoryV2Context | undefined, write: boolean): Promise<string | null | undefined> {
		actorOf(rt, ctx);
		if (!ctx || disposed) throw new MemoryV2Error('denied', '缺少任务管理上下文或服务已关闭。');
		const key = write ? await assertContextWritable(rt, ctx) : (await workspaceBindingFor(rt, ctx))?.key;
		const dialog = ctx.entry === 'dialog' || ctx.conversationKind === 'dialog';
		if (dialog) return null;
		if (ctx.actor === rt.ownerContext && !ctx.entry && !ctx.conversationId && !ctx.taskId && !ctx.workspace &&
			!ctx.workspaceBinding && ctx.managementViewWorkspaceKey === undefined) return undefined;
		return ctx.managementViewWorkspaceKey ?? key ?? null;
	}
	function jobVisible(row: Row, key: string | null | undefined) {
		return key === undefined || rowString(row, 'scope_type') === 'personal'
			|| Boolean(key && rowString(row, 'workspace_key') === key);
	}
	async function writableJob(ctx: MemoryV2Context, jobId: string) {
		const key = await jobScope(ctx, true);
		const db = await rt.db.writeDb();
		actorOf(rt, ctx);
		const row = db.prepare('SELECT * FROM background_jobs WHERE id = ? AND actor = ?').get(jobId, rt.ownerContext);
		if (!row || !jobVisible(row, key)) throw new MemoryV2Error('denied', '当前范围无法管理该任务。');
		return { db, row };
	}

	async function enqueueConsolidation(ctx: MemoryV2Context | undefined, input: { scopeType?: MemoryV2ScopeType; topic?: string; wikiOnly?:boolean; indexOnly?: boolean; rebuildIndex?: boolean; autoWiki?: boolean; topicId?:string; through?:number;periodic?:boolean }, automatic = false): Promise<number> {
		await assertContextWritable(rt, ctx);
		const scopeType = input.scopeType ?? 'workspace';
		if ((scopeType !== 'personal' && scopeType !== 'workspace') ||
			(scopeType !== 'personal' && (ctx?.entry === 'dialog' || ctx?.conversationKind === 'dialog'))) {
			throw new MemoryV2Error('denied', '当前入口不能整理此范围。');
		}
		const binding = await workspaceBindingFor(rt, ctx);
		if (scopeType !== 'personal' && !binding) throw new MemoryV2Error('workspace-unavailable', '整理需要已核验的工作区。');
		// 目录工作区排程必须保留设备与签名版本，启用真实凭证核验后仍可执行。
		const workspace = ctx?.workspace
			? { ...ctx.workspace }
			: binding
				? { mode: binding.kind === 'vault-root' ? 'vault' : 'directory', path: binding.canonicalPath, ...(binding.kind === 'directory' ? { device: rt.deviceBinding } : {}) }
				: undefined;
		const libraryId = await libraryIdOf(rt);
		if (automatic) await yieldToRetrieval();
		if (disposed) return 0;
		const receiver = input.indexOnly ? undefined : organizer();
		const db = await rt.db.writeDb();
		actorOf(rt, ctx);
		const now = rt.now();
		const scopeKey = scopeType === 'personal' ? 'personal' : binding!.key;
		// 基础版本集合决定是否需要重建；内容无变化时不产生新待办。
		// 自动主题任务之前已按整个范围安排一次整理与索引。每个主题只取得其自身版本的授权。
		const topicId=input.topicId ?? (input.topic ? inTransaction(db,()=>topicByLabel(db,scopeType,scopeKey,input.topic!)) : undefined);
		if(input.topic && !topicId) {
			// 此范围没有这种页时，无需创建一张空白页。重名必须由用户指定目标。
			if(!db.prepare("SELECT 1 FROM topics WHERE scope_type=? AND scope_key=? AND title=? AND merged_into IS NULL").get(scopeType,scopeKey,input.topic)) return 0;
			throw new MemoryV2Error('conflict','请从目录选择唯一的主题后重试。');
		}
		if(topicId && !db.prepare('SELECT 1 FROM topics WHERE id=? AND scope_type=? AND scope_key=? AND title=? AND merged_into IS NULL')
			.get(topicId,scopeType,scopeKey,input.topic??'')) throw new MemoryV2Error('conflict','主题已更改。');
		const through=input.through??Number(db.prepare('SELECT max(seq) AS n FROM maintenance_changes WHERE topic_id=?').get(topicId??null)?.n);
		const purpose=topicId&&input.topic?writingPurpose(db,topicId,input.topic):undefined;
		const batch={topic:input.topic,topicId,through,periodic:input.periodic,rule:wikiRule};
		const baseKey = maintenanceVersion(db,scopeType,scopeKey,input.topic,topicId);
		let grantId: string | undefined;
		if (receiver) {
			const grant = await captureBackgroundGrant(rt, ctx, { purpose: 'consolidate', recipient: receiver, workspaceKey: scopeKey, targetVersion: baseKey });
			grantId = grant.id;
		}
		let count = 0;
		// 同一范围的整理/索引待办只保留最新基础版本集合：替换尚未执行的旧待办，避免反复处理已经过时的中间状态。
		const supersedeQueued = (kind: BackgroundJobKind, topic?: string, autoWiki?: boolean, nextBase = baseKey) => {
			const rows = db.prepare("SELECT id, payload_json, target_version FROM background_jobs WHERE actor = ? AND library_id = ? AND kind = ? AND scope_type = ? AND workspace_key IS ? AND status IN ('queued')")
				.all(rt.ownerContext, libraryId, kind, scopeType, binding?.key ?? null) as Row[];
			for (const row of rows) {
				const payload = JSON.parse(rowString(row, 'payload_json')) as JobPayload;
				if (topic !== undefined && (payload.topic !== topic || (topicId && payload.topicId !== topicId))) continue;
				if (kind === 'index' && payload.rebuildIndex) continue;
				// 自动主题维护不得替换用户显式安排的重建待办。
				if (autoWiki && !payload.autoWiki) continue;
				if (kind !== 'index' && rowString(row,'target_version') === nextBase) continue;
				const id = rowString(row,'id');
				if (kind === 'index') db.prepare("DELETE FROM background_jobs WHERE id=? AND status='queued'").run(id);
				else if (db.prepare("UPDATE background_jobs SET status='stale',error='version-changed',progress_json=NULL WHERE id=? AND status IN ('queued')").run(id).changes) removeWikiBuild(db,id);
			}
		};
		if (!input.indexOnly) {
			if (!input.autoWiki && !input.wikiOnly) {
				supersedeQueued('dream',input.topic);
				const dreamKey = sha256('scribe-memory-v2-bg-dream\0' + JSON.stringify([scopeType, scopeKey,input.topic,baseKey,through,!!input.periodic]));
				if (inTransaction(db, () => insertJob(db, 'dream', { workspace, scopeType, scopeKey,...batch }, dreamKey, receiver, grantId, now, { libraryId, workspaceKey: binding?.key ?? null, targetVersion: baseKey }))) count++;
			}
			if (input.topic) {
				const topicBase = input.autoWiki ? baseKey : maintenanceVersion(db,scopeType,scopeKey,input.topic,topicId);
				// 主题授权与待办绑定同一范围、主题及完整版本集合，不复用整范围整理授权。
				supersedeQueued('wiki', input.topic, input.autoWiki, topicBase);
				let wikiGrantId = grantId;
				if (receiver && !input.autoWiki) {
					const wikiGrant = await captureBackgroundGrant(rt, ctx, { purpose: 'consolidate', recipient: receiver, workspaceKey: scopeKey, targetVersion: topicBase });
					wikiGrantId = wikiGrant.id;
				}
				const wikiKey = sha256('scribe-memory-v2-bg-wiki\0' + JSON.stringify([libraryId,wikiRule,writingVersionFor(purpose),purpose,routeDigest(receiver),scopeType, scopeKey, topicId, input.topic,topicBase,through,!!input.periodic]));
				if (inTransaction(db, () => insertJob(db, 'wiki', { workspace, scopeType, scopeKey, ...batch, purpose,writing:writingVersionFor(purpose),autoWiki: input.autoWiki }, wikiKey, receiver, wikiGrantId, now, { libraryId, workspaceKey: binding?.key ?? null, targetVersion: topicBase }))) count++;
			}
		}
		// 索引待办按基础版本、模型身份、维度、开关与当前索引文件状态去重；损坏或禁用后仍可安排重建/清理。
		if (input.autoWiki || input.wikiOnly) return count;
		if (!input.topic && !input.indexOnly) {
			// 范围级整理必须能比较不同主题的证据。独立的编写请求只获准一个主题。
			const topics=db.prepare(`SELECT id,title FROM topics WHERE scope_type=? AND scope_key=? AND cold=0 AND merged_into IS NULL
				AND EXISTS(SELECT 1 FROM wiki_members WHERE topic_id=topics.id)`).all(scopeType,scopeKey);
			for(const topic of topics) count+=await enqueueConsolidation(ctx,{...input,topic:String(topic.title),topicId:String(topic.id),wikiOnly:true},automatic);
		}
		const vectorPath = options.vectorCachePath ?? (await import('./quickVectors')).memoryV2VectorCachePath(rt.options.vaultRoot);
		let indexState = 'missing';
		try {
			const text = await (await import('node:fs/promises')).readFile(vectorPath, 'utf8');
			try {
				const parsed = JSON.parse(text) as { identity?: string; dimensions?: number; rows?: unknown[] };
				indexState = parsed.identity && Array.isArray(parsed.rows) ? `${parsed.identity}:${parsed.dimensions}:${parsed.rows.length}` : 'corrupt';
			} catch { indexState = 'corrupt'; }
		} catch (error) { indexState = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'; }
		if (automatic) await yieldToRetrieval();
		if (disposed) return count;
		actorOf(rt,ctx);
		const settings = readLibrarySettings(db,rt);
		// 关闭时只清理实际存在的向量。空库关闭和普通会话通知不应凭空创建作业。
		// 读失败仍安排维护，显式确认的重建不受此优化影响。
		if (input.indexOnly && !input.rebuildIndex && indexState === 'missing' &&
			(!settings.masterEnabled || !settings.localSemantic)) return count;
		// 自动维护不能覆盖已确认的重建。未结束的同范围重建已经会读取执行时的最新版本。
		const rebuilding = db.prepare("SELECT payload_json,status FROM background_jobs WHERE actor=? AND library_id=? AND kind='index' AND scope_type=? AND workspace_key IS ? AND status IN ('queued','running')")
			.all(rt.ownerContext,libraryId,scopeType,binding?.key ?? null);
		if (rebuilding.some(row => (row.status==='queued'||input.rebuildIndex) &&
			(JSON.parse(rowString(row,'payload_json')) as JobPayload).rebuildIndex)) return count;
		supersedeQueued('index');
		const allVersions = db.prepare("SELECT id,current_version,verification,status FROM records ORDER BY id").all();
		const indexKey = input.rebuildIndex ? 'index-rebuild:' + randomUUID() : sha256('scribe-memory-v2-bg-index\0' + JSON.stringify([scopeType, scopeKey, baseKey, options.embedder?.identity() ?? 'none', options.embedder?.dimensions?.() ?? 0, settings.localSemantic, settings.masterEnabled, indexState, allVersions]));
		if (inTransaction(db, () => insertJob(db, 'index', { workspace, scopeType, scopeKey, ...(input.rebuildIndex ? {rebuildIndex:true} : {}) }, indexKey, undefined, undefined, now, { libraryId, workspaceKey: binding?.key ?? null, targetVersion: baseKey }))) count++;
		notify();
		schedule();
		return count;
	}

	type ParametersForMaintenance = {ctx:MemoryV2Context|undefined;input:Parameters<typeof enqueueConsolidation>[1]};
	async function queueManual(ctx:MemoryV2Context|undefined,input:ParametersForMaintenance['input']) {
		await assertContextWritable(rt,ctx);
		const db=await rt.db.writeDb();
		const payload=JSON.stringify({ctx:ctx && {actor:ctx.actor,workspace:ctx.workspace,workspaceBinding:ctx.workspaceBinding,entry:ctx.entry,conversationKind:ctx.conversationKind},input});
		const id=sha256(payload);
		const added=Number(db.prepare('INSERT OR IGNORE INTO maintenance_requests VALUES(?,?)').run(id,payload).changes);
		return exclusive('manual',added,async()=>{
			if (!db.prepare('SELECT 1 FROM maintenance_requests WHERE id=?').get(id)) return 0;
			try { return await enqueueConsolidation(ctx,input); }
			finally { db.prepare('DELETE FROM maintenance_requests WHERE id=?').run(id); }
		});
	}

	// 串行排空链：重叠调度排队在当前轮之后执行，显式调用方等到本轮处理完成（含处理期间新增任务）。
	let drainChain: Promise<unknown> = Promise.resolve();
	function runDrain(automatic = false): Promise<{ processed: number; succeeded: number; failed: number }> {
		const next = drainChain.then(async () => {
			await Promise.allSettled([...registrations]);
			return exclusive('pending',{processed:0,succeeded:0,failed:0},()=>doDrain(automatic));
		});
		drainChain = next.then(() => undefined, () => undefined);
		return next;
	}

	const prune=()=>pruneDocumentVectors(rt,options.vectorCachePath,()=>!disposed&&!!executor?.valid());

	async function doDrain(automatic: boolean): Promise<{ processed: number; succeeded: number; failed: number }> {
		if (disposed) return { processed: 0, succeeded: 0, failed: 0 };
		let processed = 0; let succeeded = 0; let failed = 0;
		// 自动维护在任务之间让出主线程，绝不持有事务或领取租约等检索结束。显式排空仍按原约定执行。
		if (automatic) await yieldToRetrieval();
		if (disposed) return { processed, succeeded, failed };
		const queue = await rt.db.readDb();
		if (!queue || !executor?.valid()) return {processed,succeeded,failed};
		await prune();
		for (const request of queue.prepare('SELECT * FROM maintenance_requests ORDER BY rowid').all()) {
			if (!executor?.valid()) break;
			const {ctx,input}=JSON.parse(String(request.payload)) as ParametersForMaintenance;
			await enqueueConsolidation(ctx,input,automatic);
			queue.prepare('DELETE FROM maintenance_requests WHERE id=?').run(String(request.id));
		}
		await processInbox(automatic);
		const settings=readLibrarySettings(queue,rt);
		if(settings.masterEnabled && executor.valid()) {
			const now=rt.now();
			const plan=inTransaction(queue,()=>{
				repairTopics(queue,now);
				if(reconcileObservations(queue,now)) publish(queue);
				demoteRules(queue,now,settings.residentLines,settings.residentBytes);
				return maintenancePlan(queue,now);
			});
			for(const b of plan.batches) {
				if(!executor.valid()) break;
				const ws=queue.prepare('SELECT * FROM workspaces WHERE key=?').get(b.key);
				const active=pendingConsolidation.get(b.scopeType+':'+(rowString(ws,'canonical_path')||'personal'));
				const ctx:MemoryV2Context=active?.ctx??{actor:rt.ownerContext,...(ws?{workspace:{mode:ws.kind==='vault-root'?'vault':'directory',path:String(ws.canonical_path),device:rt.deviceBinding,version:rowString(ws,'directory_version')||undefined}}:{})};
				try {
					await enqueueConsolidation(ctx,{scopeType:b.scopeType,topic:b.topic,topicId:b.id,through:b.through,autoWiki:!b.periodic,periodic:b.periodic},automatic);
					pendingIndex.set(b.key,{ctx,scopeType:b.scopeType});
				} catch { /* 保留未通过工作区核验的进度 */ }
			}
			if(wakeTimer) clearTimeout(wakeTimer);
			if(Number.isFinite(plan.wake)) {
				wakeTimer=setTimeout(()=>{void runDrain(true).catch(()=>undefined);},Math.max(1,plan.wake-now));
				wakeTimer.unref();
			}
		}
		// 来源/设置变化只安排本地索引维护，跨范围联合刷新。
		const indexPending = [...pendingIndex.values()];
		pendingIndex.clear();
		for (const item of indexPending) {
			if (disposed) return { processed, succeeded, failed };
			try { await enqueueConsolidation(item.ctx, { scopeType: item.scopeType, indexOnly: true }, automatic); } catch { /* 索引安排失败不阻断 */ }
		}
		const db = await rt.db.readDb();
		if (!db) return { processed, succeeded, failed };
		const jobs = db.prepare("SELECT * FROM background_jobs WHERE actor = ? AND status IN ('queued','waiting-model') ORDER BY CASE WHEN kind='extract' THEN 0 ELSE 1 END, created_at, id").all(rt.ownerContext) as Row[];
		for (const job of jobs) {
			if (disposed || paused || options.paused?.() || !executor?.valid()) break;
			const jobId = rowString(job, 'id');
			const receiver=organizer();
			if (job.kind!=='index' && receiver && !(JSON.parse(String(job.payload_json)) as JobPayload).historyBatch) {
				db.prepare("UPDATE background_jobs SET receiver_json=?,status='queued' WHERE id=? AND status IN ('queued','waiting-model')").run(JSON.stringify(receiver),jobId);
			}
			const claimed = await claim(jobId, automatic);
			if (!claimed.ok) continue;
			processed++;
			const fresh = db.prepare('SELECT * FROM background_jobs WHERE id = ?').get(jobId);
			await processJob(fresh ?? job, claimed.claim);
			const after = db.prepare('SELECT status FROM background_jobs WHERE id = ? AND actor = ?').get(jobId, rt.ownerContext);
			if (rowString(after, 'status') === 'success') { succeeded++; if(job.kind==='wiki') schedule(); }
			else if (['failed', 'stale', 'cancelled'].includes(rowString(after, 'status'))) failed++;
		}
		notify();
		return { processed, succeeded, failed };
	}

	return {
		async persistIntent(conversationId, entries) {
			if (disposed || !hasCompletion(entries)) return;
			// 已捕获授权的任务一定有本地库。冷启动时只打开现有库，不为普通聊天建库。
			if (!await rt.db.readDb() || disposed) return;
			const db = await rt.db.writeDb();
			if (!disposed) registerEvents(db, conversationId, entries, false);
		},
		notifyCommitted(conversationId, entries) {
			if (disposed || !hasCompletion(entries)) return;
			const registration = (async () => {
				try {
					const db = await rt.db.readDb();
					if (!db || disposed) return;
					registerEvents(db, conversationId, entries, true);
					await exclusive('events',undefined,()=>processInbox());
				} catch { /* 会话已落盘，保留未消费的意图供恢复。 */ }
			})();
			registrations.add(registration);
			void registration.finally(() => registrations.delete(registration));
			schedule();
		},
		notifyConversationDeleted(conversationId) {
			if (disposed) return;
			void this.invalidateConversation(conversationId).catch(() => undefined);
		},
		notifyRecordsChanged(ctx, topics) {
			if (disposed) return;
			// 记录变更只登记待整理范围，由空闲调度合并成一次入队，避免每次写入都产生模型待办。
			const scopeType: MemoryV2ScopeType = ctx?.workspace || ctx?.workspaceBinding ? 'workspace' : 'personal';
			const key = scopeType + ':' + (ctx?.workspace?.path ?? ctx?.workspaceBinding?.canonicalPath ?? 'personal');
			const entry = pendingConsolidation.get(key) ?? { ctx, scopeType, topics: new Set<string>() };
			for (const topic of topics ?? []) if (topic) entry.topics.add(topic);
			pendingConsolidation.set(key, entry);
			pendingIndex.set(key,{ctx,scopeType});
			schedule(true);
		},
		notifyIndexChanged(ctx) {
			preferenceIndex.clear();
			if (disposed) return;
			const scopeType: MemoryV2ScopeType = ctx?.workspace || ctx?.workspaceBinding ? 'workspace' : 'personal';
			const key = scopeType + ':' + (ctx?.workspace?.path ?? ctx?.workspaceBinding?.canonicalPath ?? 'personal');
			pendingIndex.set(key, { ctx, scopeType });
			schedule();
		},
		async flush() {
			await Promise.allSettled([...registrations]);
		},
		async enqueueHistory(ctx, grant) {
			await assertContextWritable(rt, ctx);
			if (ctx?.entry === 'dialog' || ctx?.conversationKind === 'dialog') throw new MemoryV2Error('denied', '普通对话不能发起历史提炼。');
			// 只接受数据库中保存的授权，禁止调用方组合扩大确认时的集合。
			const stored = await loadGrant(grant.id);
			if (!stored || stored.revokedAt !== undefined || stored.capturedBy !== 'history-batch' || !stored.batch) throw new MemoryV2Error('denied', '历史提炼需要单次明示授权批次。');
			// 调用方传入的批次必须与数据库保存的确认集合完全一致，禁止组合扩大或版本替换。
			if (JSON.stringify(grant.batch) !== JSON.stringify(stored.batch)) {
				throw new MemoryV2Error('denied', '历史提炼授权集合与确认时不一致。', { reason: 'batch-changed' });
			}
			if (!rt.conversations) throw new MemoryV2Error('unavailable', '没有可读取的已提交会话存储。');
			const db = await rt.db.writeDb();
			const libraryId = await libraryIdOf(rt);
			let count = 0;
			// 只按确认时的完整“会话+任务+版本”组合入队，禁止拆成独立集合后交叉扩大。
			const items = stored.batch.items;
			const binding = await workspaceBindingFor(rt, ctx);
			if (stored.ownerContext !== rt.ownerContext || stored.libraryId !== libraryId || !binding || binding.key !== stored.workspaceKey
				|| !items?.length || items.some(item => !item.conversationId || !item.taskId || !item.versionFingerprint?.trim()
					|| !stored.sourceVersions.includes(item.versionFingerprint))
				|| stored.targetVersion !== sha256('scribe-memory-v2-history-target\0' + JSON.stringify(items.map(item => [item.conversationId, item.taskId, item.versionFingerprint])))) {
				throw new MemoryV2Error('denied', '历史授权不完整或范围已变化，请重新预览确认。');
			}
			// 此时只登记用户已核对的定位信息。取材和逐项重验留到领取同一执行位置之后。
			const workspace = ctx?.workspace ?? { mode:binding.kind==='vault-root'?'vault':'directory',
				path:binding.canonicalPath,...(binding.kind==='directory'?{device:rt.deviceBinding}:{}) };
			inTransaction(db,()=>{
				const target=stored.batch!.wiki;
				requireOpenQuestion(db,binding.key,target);
				for(const {conversationId,taskId,versionFingerprint,origin} of items) {
					const dedupeKey=sha256('scribe-memory-v2-bg-extract\0'+JSON.stringify([conversationId,taskId,versionFingerprint]));
					if(insertJob(db,'extract',{
						conversationId,taskId,workspace,scopeType:'workspace',scopeKey:binding.key,
						sourceVersion:versionFingerprint,origin,grantId:stored.id,maxInputBytes:stored.batch!.maxInputBytes,historyBatch:true,
					},dedupeKey,stored.recipient,stored.id,rt.now(),{libraryId,workspaceKey:binding.key,targetVersion:stored.targetVersion})) count++;
				}
				if(count&&target) db.prepare('INSERT OR IGNORE INTO wiki_history VALUES(?,?,?,?,?)')
					.run(stored.id,target.topic,target.question,stored.id,stored.targetVersion);
			});
			notify();
			schedule();
			return count;
		},
		enqueueConsolidation:queueManual,
		async pruneDocuments() {
			const db=await rt.db.readDb();
			if(!disposed&&db?.prepare("SELECT 1 FROM meta WHERE key='prune_document_vectors'").get())
				await exclusive('document-cleanup',undefined,prune);
		},
		async rebuildIndex(ctx) {
			if (disposed) throw new MemoryV2Error('denied','记忆服务已关闭。');
			const key = await assertContextWritable(rt,ctx);
			return queueManual(ctx,{scopeType:key ? 'workspace':'personal',indexOnly:true,rebuildIndex:true});
		},
		drain: runDrain,
		async recover() {
			if (disposed) return { recovered: 0 };
			let read: Db | null = null;
			try { read = await rt.db.readDb(); } catch { return { recovered: 0 }; }
			if (!read) return { recovered: 0 };
			return exclusive('recover',{recovered:0},async()=>{
			await prune();
			const db = await rt.db.writeDb();
			let recovered = 0;
			const resumeIds: string[] = [];
			inTransaction(db, () => {
				discardLegacyProgress(db, rt.ownerContext);
				// 读取领取代次、持有进程、租约与转移必须在同一个写事务里，不能使用加锁前的快照。
				const running = db.prepare("SELECT * FROM background_jobs WHERE status='running' AND actor=?").all(rt.ownerContext) as Row[];
				for (const job of running) {
					const id = rowString(job,'id');
					const token = rowString(job,'claim_token');
					const forceLocalExpiry = options.leaseMs === 0 && token.startsWith(process.pid + ':');
					if (!forceLocalExpiry && rowNumber(job,'lease_expires_at') > rt.now() && ownerStillRunning(token)) continue;
					const outcome = rowString(job, 'dispatch_outcome');
					const progress = rowString(job,'progress_json');
					releaseJobUndispatchedTx(db,id);
					let state:ExtractCursor|PacketCursor|undefined;
					let broken=false;
					if (progress) {
						try {
							state=JSON.parse(progress) as ExtractCursor|PacketCursor;
							broken=!state || state.stage!==job.kind || (state.stage==='extract' && (!Array.isArray(state.done)||!Array.isArray(state.locators)));
						} catch { broken=true; }
					}
					// 已发出且未核实结果时，优先停止；不能根据上次提取的进度重发本次裁决。
					if (outcome === 'unknown' || outcome === 'received' || (rowNumber(job,'dispatched') && !outcome)) {
						removeWikiBuild(db, id);
						db.prepare("UPDATE background_requests SET outcome='unknown' WHERE job_id=? AND outcome='dispatched'").run(id);
						db.prepare("UPDATE background_jobs SET status='failed', error='unknown-dispatch', dispatch_outcome='unknown', progress_json=NULL, claim_token=NULL, updated_at=? WHERE id=?").run(rt.now(),id);
					} else if (outcome!=='committed' && (broken || rowString(job,'error')==='obsolete-progress' || (state && !['extract','wiki','dream'].includes(state.stage)))) {
						removeWikiBuild(db,id);
						db.prepare("UPDATE background_jobs SET status='stale',error='obsolete-progress',progress_json=NULL,claim_token=NULL WHERE id=?").run(id);
					} else if (outcome === 'failed') {
						db.prepare("UPDATE background_jobs SET status='failed',error='request-failed',claim_token=NULL WHERE id=?").run(id);
					} else if (state?.stage === 'extract' && !state.remaining && state.done.length === state.locators.length &&
						((!state.applied && state.rejected) || rowNumber(db.prepare('SELECT count(*) AS n FROM operations WHERE job_id=?').get(id), 'n') < state.applied)) {
						db.prepare("UPDATE background_jobs SET status='failed',error='candidate-failed',dispatch_outcome='failed',progress_json=NULL,claim_token=NULL WHERE id=?").run(id);
					} else if (outcome === 'committed' || (state?.stage === 'extract' && !state.remaining && state.done.length === state.locators.length)) {
						db.prepare("UPDATE background_jobs SET status='success',dispatch_outcome='committed',progress_json=NULL,committed_at=?,updated_at=? WHERE id=?").run(rt.now(),rt.now(),id);
					} else {
						db.prepare("UPDATE background_jobs SET status='queued', claim_token=NULL, updated_at=? WHERE id=?").run(rt.now(),id);
						recovered++;
						if (state) resumeIds.push(id);
					}
				}
			});
			// 重启后继续处理已提交但未消费的落盘事件；不扫描旧会话。
			await processInbox();
			for (const id of resumeIds) {
				if (disposed) break;
				const claimed = await claim(id);
				if (!claimed.ok) continue;
				const fresh = db.prepare('SELECT * FROM background_jobs WHERE id = ?').get(id);
				if (fresh) await processJob(fresh, claimed.claim);
			}
			notify();
			schedule();
			return { recovered };
			});
		},
		isPaused: () => paused || Boolean(options.paused?.()),
		pause() { cancelDocumentChecks(rt);paused = true; for (const controller of activeControllers.values()) controller.abort(); notify(); },
		resume() { paused = false; schedule(); notify(); },
		async cancel(jobId, ctx) {
			const { db, row } = await writableJob(ctx, jobId);
			actorOf(rt, ctx);
			if (!row || isTerminal(rowString(row, 'status'))) return false;
			activeControllers.get(jobId)?.abort();
			inTransaction(db, () => {
				const updated = db.prepare("UPDATE background_jobs SET status = 'cancelled', error = 'cancelled', progress_json=NULL, claim_token = NULL, updated_at = ? WHERE id = ? AND status NOT IN ('success', 'failed', 'cancelled', 'stale')")
					.run(rt.now(), jobId);
				// 只归还确实存在且尚未派发的预留；不影响其他请求的占用。
				if (Number(updated.changes) === 1) {
					releaseJobUndispatchedTx(db, jobId);removeWikiBuild(db,jobId);
					db.prepare("UPDATE background_requests SET outcome='unknown' WHERE job_id=? AND outcome='dispatched'").run(jobId);
				}
			});
			notify();
			return true;
		},
		async retry(jobId, ctx) {
			const { db, row } = await writableJob(ctx, jobId);
			actorOf(rt, ctx);
			if (!row) return false;
			const status = rowString(row, 'status');
			// 授权撤回、来源过期、任务取消不可自动重试。
			if (status === 'cancelled' || status === 'stale') return false;
			if (status === 'waiting-model') {
				db.prepare("UPDATE background_jobs SET status = 'queued', error = NULL, claim_token = NULL, retry_count = ?, updated_at = ? WHERE id = ?")
					.run(rowNumber(row, 'retry_count') + 1, rt.now(), jobId);
				notify();
				schedule();
				return true;
			}
			if (status !== 'failed' || rowString(row, 'error') === 'candidate-unrecoverable') return false;
			// 已派发且结果未知不盲目重试；已知派发失败提供人工重试路径。
			if (rowNumber(row, 'dispatched') && rowString(row, 'dispatch_outcome') !== 'failed') return false;
			const attempt=rowNumber(row,'retry_count');
			const queued=inTransaction(db,()=>{
				const takeover=db.prepare("UPDATE background_jobs SET status='queued',error=NULL,claim_token=NULL,retry_count=?,updated_at=? WHERE id=? AND status='failed' AND retry_count=? AND (dispatched=0 OR dispatch_outcome='failed')")
					.run(attempt+1,rt.now(),jobId,attempt);
				if (!takeover.changes) return false;
				if (row.kind==='wiki' && !row.progress_json) {
					db.prepare('UPDATE wiki_attempt SET job=? WHERE job=?').run(jobId+'/attempt-'+attempt,jobId);
				}
				return true;
			});
			if (!queued) return false;
			notify();
			schedule();
			return true;
		},
		async listJobs(ctx) {
			actorOf(rt, ctx);
			let db: Db | null = null;
			try { db = await rt.db.readDb(); } catch { return []; }
			if (!db) return [];
			const viewKey = await jobScope(ctx, false);
			const rows = db.prepare('SELECT * FROM background_jobs WHERE actor = ? ORDER BY created_at DESC, id DESC').all(rt.ownerContext) as Row[];
			return rows.filter(row => jobVisible(row, viewKey)).map(mapJob);
		},
		async invalidateConversation(conversationId) {
			const db = await rt.db.writeDb();
			const rows = db.prepare("SELECT id, status, dispatched FROM background_jobs WHERE conversation_id = ? AND status IN ('queued', 'running', 'waiting-model')").all(conversationId) as Row[];
			let count = 0;
			for (const row of rows) {
				const id = rowString(row, 'id');
				activeControllers.get(id)?.abort();
				inTransaction(db, () => {
					const updated = db.prepare("UPDATE background_jobs SET status = 'stale', error = 'source-deleted', progress_json=NULL, claim_token = NULL, updated_at = ? WHERE id = ? AND status NOT IN ('success', 'failed', 'cancelled', 'stale')")
						.run(rt.now(), id);
					if (Number(updated.changes) === 1) { releaseJobUndispatchedTx(db, id); removeWikiBuild(db, id); }
				});
				count++;
			}
			db.prepare('UPDATE background_events SET consumed_at = ? WHERE conversation_id = ? AND consumed_at IS NULL').run(rt.now(), conversationId);
			notify();
			return count;
		},
		async dispose() {
			disposed = true;
			if(wakeTimer) clearTimeout(wakeTimer);
			if (scheduled) { clearTimeout(scheduled); scheduled = undefined; }
			for (const controller of activeControllers.values()) controller.abort();
			activeControllers.clear();
			sceneCache.clear();
			preferenceIndex.clear();
		},
	};
}

/** 读取来源的获准短证据文本；无法定位、受限或超限时跳过，不伪造正文。 */
async function sourceShortText(rt: MemoryV2Internal, ctx: MemoryV2Context, sourceId: string, claim: string,
	authorized: (snapshot: ConversationSnapshot, descriptor: ReturnType<typeof describeSource>) => Promise<boolean>): Promise<{text:string; invocation?:string} | undefined> {
	try {
		const { getSource } = await import('./sourcesOps');
		const source = await getSource(rt, sourceId, ctx);
		if (!source || source.status !== 'active') return undefined;
		const db = await rt.db.readDb();
		if (!db || db.prepare('SELECT 1 FROM source_blocks b JOIN sources s ON s.block_key=b.key WHERE s.id=?').get(sourceId)) return undefined;
		const { canTransferText, restrictedMemoryText } = await import('./materialPolicy');
		const locator = source.locator;
		if (!locator || !rt.conversations) return undefined;
		const snapshot = await rt.conversations.load(locator.conversationId);
		const messages = snapshot.runs.find(run => run.state.taskId === locator.taskId)?.state.messages ?? [];
		let text: string | undefined;
		let invocation: string | undefined;
		if (source.kind !== 'message' && source.kind !== 'receipt') return undefined;
		const current = describeSource(snapshot,queryFromLocator(source.kind,locator));
		if (current.fingerprint !== source.fingerprint) return undefined;
		if (source.kind === 'message' && locator.ordinal !== undefined) {
			const msg = messages[locator.ordinal];
			if (msg?.role === 'user') text = msg.content;
		} else if (source.kind === 'receipt' && locator.callId && current.verification === 'verified') {
			const calls = messages.flatMap((m,index)=>(m.toolCalls ?? []).filter(c=>c.id===locator.callId).map(call=>({index,call})));
			const targets = messages.flatMap((m,index)=>m.role==='tool' && m.toolCallId===locator.callId ? [index] : []);
			if (calls.length!==1 || targets.length!==1) return undefined;
			const {index,call} = calls[0]!, at = targets[0]!;
			if (messages[index]?.role!=='assistant' || at<=index || (messages[at]?.toolName && messages[at]?.toolName!==call.name)) return undefined;
			invocation = invocationOf(call);
			text = messages[at]?.content;
		}
		if (!text) return undefined;
		const trimmed = text.trim();
		if (!trimmed || Array.from(trimmed).length > 480) return undefined;
		if (restrictedMemoryText(trimmed) || !canTransferText(trimmed)) return undefined;
		// 整理已有卡片时也核对原任务。后续获准的反证只在本地使用，不能随原文送给整理模型。
		const ordinal = source.kind==='receipt'?messages.findIndex(m=>m.role==='tool' && m.toolCallId===locator.callId):locator.ordinal;
		if (ordinal===undefined || ordinal<0 || !locator.taskId) return undefined;
		if (messages.slice(ordinal+1).some(m=>m.role==='user'||m.role==='tool')) {
			const timeline=await projectEvidence(snapshot,locator.taskId,{
				maxInputBytes:Number.MAX_SAFE_INTEGER,systemBytes:0,
				authorize:async query=>{
					const descriptor=describeSource(snapshot,query);
					return !db.prepare('SELECT 1 FROM source_blocks WHERE key=?').get(descriptor.blockKey) && await authorized(snapshot,descriptor);
				},
			});
			const entry=[...timeline.map.values()].find(e=>e.ordinal===ordinal);
			if (!entry || evidenceOverturned(claim,entry.following?.()??[],source.kind==='message'?trimmed:'')) return undefined;
		}
		return {text:trimmed,invocation};
	} catch {
		return undefined;
	}
}

/** 包装会话存储：落盘前持久化事件意图，落盘后确认后台事件，删除后传播失效；事件失败不阻断对话落盘。 */
export function withBackgroundCommitObserver(
	store: import('../../types').ConversationStore,
	observer: Pick<BackgroundEngine, 'notifyCommitted' | 'notifyConversationDeleted'> & { flush?: () => Promise<void>; persistIntent?: BackgroundEngine['persistIntent'] },
): import('../../types').ConversationStore {
	return {
		...store,
		async append(id, entries, consumption) {
			// 落盘内等待登记：先持久化事件意图，再写入会话；两个独立写入之间退出也不永久漏掉任务。
			try { await observer.persistIntent?.(id, entries); } catch { /* 意图登记失败不阻断落盘 */ }
			await store.append(id, entries, consumption);
			try {
				observer.notifyCommitted(id, entries);
				// 登记必须在本轮落盘内完成，进程退出时不丢事件；不等待模型。
				await observer.flush?.();
			} catch { /* 后台事件不能影响对话落盘 */ }
		},
		async delete(id, expected, signal, check, removed) {
			await store.delete(id, expected, signal, check, removed);
			try { observer.notifyConversationDeleted(id); } catch { /* 删除后的后台失效不阻断删除 */ }
		},
	};
}
