import { approvalAllowed, approvalInstruction } from '../../tools/support/approvalDecision';
import { isModelAvailable } from '../settings/modelAvailability';
import { withPreparedModels } from '../settings/modelConnection';
import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { setTimeout, clearTimeout } from 'node:timers';
import { normalizeSubagentSettings, BUILTIN_SUBAGENT_ROLES } from '../settings/subagentSettings';
import { inheritedMessages } from '../context/memoryHistory';
import { historicalMessages, manualSummaryContext } from '../context/conversationHistory';
import { foldCompletedReceipts } from '../context/receiptProjection';
import { validGoalRef } from '../../interaction/chatGoal';
import { replayConversation } from '../storage/taskStore';
import { canResumeRun, pauseRun, wasSharedRef } from '../runResume';
import { subagentSubmissionInstruction } from '../../tools/subagentTools';
import { createTask } from '../taskManager';
import { namedReceiptBatches, receiptTotals, verifyReceiptGroups, wantsReceiptTotals } from './receiptAudit';
import type {
	ApprovalResult, ConversationSnapshot, ConversationStore, ExecutionMode, Message, ModelService, RunContext, RunEvent, RunObserver,
	RunState, SavedRun, SavedSubagentEntry, ScribeSettings, SkillMention, SubagentController, SubagentIdentity, SubagentNote,
	SubagentRecord, SubagentRequest, SubagentSnapshot, SubagentView, Task, TaskRequest,
} from '../../types';

type Model = RunContext['model'];
type OriginatingRun = Pick<RunContext, 'task' | 'model' | 'history' | 'receiptGroups' | 'manualSummary' | 'signal' | 'permissions' | 'skillRun' | 'observer' | 'checkModel' | 'constraintLedger' | 'memoryV2'>;
type StartRecord = Extract<SubagentRecord, { kind: 'create' }>;
type Submission = Extract<SubagentRecord, { kind: 'submission' }>;
type RunEntry = Extract<SubagentRecord, { kind: 'run' }>['entry'];
type Schedule = Extract<SubagentRecord, { kind: 'schedule' }>;
type ReviewRecord = Extract<SubagentRecord, { kind: 'review' }>;
type RequestDetails = SubagentRequest extends infer R ? R extends SubagentRequest ? Omit<R, 'id' | 'agentId' | 'createdAt'> : never : never;

export interface ChildRunOptions {
	agentId: string;
	instructions: string;
	readOnly: boolean;
	baseHistory?: Message[];
	append(entries: RunEntry[]): Promise<void>;
	snapshot: ConversationSnapshot;
	confirmDestination: NonNullable<RunContext['destinationCheck']>;
	restored?: SavedRun;
}

interface Agent {
	closing?: boolean;
	stopping?: boolean;
	create: StartRecord;
	view: SubagentView;
	active?: { controller: AbortController; done: Promise<void>; callerTaskId?: string; slot: boolean; started?: boolean };
	submissions: Map<string, Submission>;
	queued: Map<string, Schedule>;
	resident: boolean;
	loading?: Promise<void>;
	lastAccess: number;
	inspectors: number;
	/** 正在为一条来稿发起唤醒，避免同一条来信重复起一轮。 */
	waking?: boolean;
	/** 最近一次运行使用的执行模式；唤醒时沿用。 */
	lastMode?: ExecutionMode;
}

interface Group {
	id: string;
	agents: Map<string, Agent>;
	notes: Map<string, { agentId: string; note: SubagentNote }>;
	reviews: Map<string, ReviewRecord>;
	questions: Set<string>;
	delivered: Set<string>;
	delivering: Map<string, number>;
	requests: Map<string, { request: SubagentRequest; resolve(result: ApprovalResult): void }>;

	listeners: Set<() => void>;
	snapshot: SubagentSnapshot;
	loading?: Promise<void>;
	/** 加载完成前不发起唤醒，避免重开插件时补起旧轮。 */
	hydrated?: boolean;
	lastWake?: number;
	questionDeferred?: boolean;
	wakeTimer?: ReturnType<typeof setTimeout>;
}

const emptySnapshot: SubagentSnapshot = { agents: [], requests: [] };
const root = 'root';
const activeStatus = (status: RunState['status']) => status === 'idle' || status === 'running' || status === 'awaiting-approval';
const idleMs = 5 * 60_000;
const parentReportInterval = 60_000;
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
const success = (status: RunState['status']) => status === 'done' || status === 'file-changes-done';
const resumable = (agent: Agent) => agent.view.status === 'interrupted' && canResumeRun(agent.view.runs.at(-1));

function asksToInspectBackground(text: string): boolean {
	return /(?:查看|查阅)[^。！？\n]{0,24}后台[^。！？\n]{0,12}(?:结果|来稿|进展|故障)/u.test(text)
		&& (/(?:^|[。！？\n])\s*(?:请)?(?:只|仅)(?:查看|查阅)/u.test(text)
			|| /不(?:要)?重新运行子助手或读写文件/u.test(text));
}

export function createSubagentController(
	settings: ScribeSettings,
	store: ConversationStore,
	runChild: (task: Task, model: Model, signal: AbortSignal, observer: RunObserver, mode: ExecutionMode | undefined, options: ChildRunOptions) => Promise<RunState>,
	selectModel: (model: Model, restored?: boolean) => Model,
	models?: Pick<ModelService, 'send' | 'contextLimits' | 'modelOrigin' | 'modelType' | 'prepareModel' | 'withPreparedModels'>
		& Partial<Pick<ModelService, 'modelCapabilities' | 'modelPrice'>>,
	stopJobs?: (conversationId: string, ids: Set<string>) => Promise<void>,
	wake?: {
		/** 主聊只因需要答复的子助手提问新起一轮。 */
		root(request: TaskRequest): Promise<'started' | 'busy' | 'unavailable'>;
		workspace?(conversationId: string): Promise<TaskRequest['workspace']>;
	},
) {
	const groups = new Map<string, Group>();
	const supervisorListeners = new Set<() => void>();
	const modelOrigin = models?.modelOrigin;
	let disposed = false;
	function groupFor(id: string): Group {
		const key = id.toLowerCase();
		let group = groups.get(key);
		if (!group) {
			group = { id, agents: new Map(), notes: new Map(), reviews: new Map(), questions: new Set(),
				delivered: new Set(), delivering: new Map(),
				requests: new Map(), listeners: new Set(), snapshot: emptySnapshot };
			groups.set(key, group);
		}
		return group;
	}
	function publish(group: Group, error = group.snapshot.error) {
		group.snapshot = { agents: Array.from(group.agents.values(), ({ view }) => view),
			requests: Array.from(group.requests.values(), ({ request }) => request), error,
			submissions: Object.fromEntries(Array.from(group.notes.values()).flatMap(({ note }) =>
				note.kind === 'result' && note.path ? [[note.id, note]] : [])) };
		for (const listener of group.listeners) listener();
		for (const listener of supervisorListeners) listener();
	}
	function save(group: Group, agentId: string, ...records: SubagentRecord[]) {
		return store.subagentThreads.append(group.id, agentId, records.map((record) => ({ agentId, record })));
	}
	function linkRun(group: Group, agent: Agent, task: Task, finished?: true) {
		return store.append(group.id, [{ type: 'subagent', agentId: agent.view.id, record: {
			kind: 'run-link', taskId: task.id, ...(task.request.intent === 'plan' && { planning: true }), finished,
		} }]);
	}
	function viewOf(agent: Agent, patch: Partial<SubagentView>) {
		agent.view = { ...agent.view, ...patch };
	}
	function resultNote(agent: Agent, run: SavedRun, text: string): SubagentNote {
		const { id, name, parentId } = agent.view;
		const { taskId, status } = run.state;
		return { id: taskId, from: id, to: parentId ?? root, kind: 'result', status, text,
			agentName: name, path: `subagents/${id}/${taskId}`, review: { status: 'pending' } };
	}
	function exceptionNote(agent: Agent, id: string, text: string, status: RunState['status']): SubagentNote {
		const { id: from, parentId, name } = agent.view;
		return { id, from, to: parentId ?? root, text, kind: 'exception', status, agentName: name };
	}
	function applyReview(group: Group, record: ReviewRecord) {
		const item = group.notes.get(record.noteId);
		if (!item) return;
		group.reviews.set(record.noteId, record);
		const status = { use: 'passed', defer: 'passed', revise: 'returned', blocked: 'blocked' } as const;
		item.note = { ...item.note, inline: record.disposition === 'use',
			review: { status: status[record.disposition], reason: record.reason } };
		if (record.disposition === 'use') group.delivered.delete(record.noteId);
	}
	async function writeReview(group: Group, agentId: string, record: ReviewRecord) {
		await save(group, agentId, record);
		applyReview(group, record);
		publish(group);
	}
	function committedUserNotes(group: Group, receiver: string, messages: Message[]) {
		return messages.flatMap((message) => {
			if (message.role !== 'user' || !message.id?.startsWith('steer:')) return [];
			const id = message.id.slice('steer:'.length);
			const note = group.notes.get(id)?.note;
			return note?.kind === 'message' && note.from === 'user' && note.to === receiver
				&& note.text === message.content && !group.delivered.has(id) ? [id] : [];
		});
	}

	function newAgent(create: StartRecord): Agent {
		return { create, view: { ...create.agent, runs: [], status: 'idle' }, queued: new Map(), submissions: new Map(),
			resident: true, lastAccess: Date.now(), inspectors: 0 };
	}

	async function readRuns(group: Group, id: string, records: SavedSubagentEntry[]) {
		const { runs } = await replayConversation(group.id, records.flatMap(({ record }) => record.kind === 'run' ? [record.entry] : []));
		const agent = find(group, id);
		const create = records.find(({ record }) => record.kind === 'create')?.record;
		if (create?.kind === 'create' && create.history && !agent.create.planning) agent.create.history = create.history;
		viewOf(agent, { runs });
		agent.resident = true;
	}

	function touch(group: Group, agent: Agent) {
		agent.lastAccess = Date.now();
		if (agent.resident) return Promise.resolve();
		return agent.loading ??= store.subagentThreads.read(group.id, agent.view.id)
			.then((records) => readRuns(group, agent.view.id, records))
			.finally(() => { agent.loading = undefined; });
	}

	function unload(agent: Agent) {
		// Keep the sidebar and accounting projections, releasing the full request and transcript until needed.
		agent.resident = false;
		delete agent.create.history;
		viewOf(agent, { runs: agent.view.runs.map(({ request, model, state, step, finalized }) => ({
			request: { conversationId: request.conversationId, instruction: request.instruction, refs: [],
				subagentCallerTaskId: request.subagentCallerTaskId, selection: request.selection },
			model, step, finalized,
			state: { ...state, pendingCalls: state.pendingCalls.map(({ id, name }) => ({ id, name, input: {} })),
				messages: state.messages.flatMap(({ role, usage, estimatedUsage, reportedUsage, usageStatus, metrics, rawAssistant }) =>
					role === 'assistant' && (usage || estimatedUsage || reportedUsage || rawAssistant?.usage || metrics)
						? [{ role, content: '', usage: usage ?? rawAssistant?.usage, estimatedUsage, reportedUsage, usageStatus, metrics }] : []) },
		})) });
	}

	function evict(group: Group, capacity = false, protectedAgent?: Agent) {
		const candidates = [...group.agents.values()].filter((agent) => agent.resident && !agent.active
			&& !agent.inspectors && !agent.loading && agent !== protectedAgent).sort((a, b) => a.lastAccess - b.lastAccess);
		let excess = [...group.agents.values()].filter((agent) => agent.resident).length - normalizeSubagentSettings(settings.subagents).maxConcurrent;
		let changed = false;
		for (const agent of candidates) {
			if (Date.now() - agent.lastAccess >= idleMs || (capacity && excess > 0)) {
				unload(agent);
				excess--;
				changed = true;
			}
		}
		if (changed) publish(group);
	}
	const idleSweep = setTimeout(function sweep() {
		for (const group of groups.values()) evict(group);
		if (!disposed) idleSweep.refresh();
	}, 30_000);
	idleSweep.unref();

	async function hydrate(group: Group, snapshot: ConversationSnapshot) {
		group.hydrated = false;
		group.agents.clear();
		group.notes.clear();
		group.reviews.clear();
		group.questions.clear();
		group.delivered.clear();
		const legacy = snapshot.subagents ?? [];
		const all: SavedSubagentEntry[] = [];
		for (const { agentId, record } of legacy) {
			if (record.kind !== 'create') continue;
			const records = await store.subagentThreads.read(group.id, agentId,
				record.thread ? [] : legacy.filter((item) => item.agentId === agentId));
			if (record.thread && !records.length) throw new Error('已登记的子线程记录无法读取。');
			const full = records.find((item) => item.record.kind === 'create')?.record;
			const saved = full?.kind === 'create' ? full : record;
			const parent = saved.agent.parentId ? group.agents.get(saved.agent.parentId)?.create : undefined;
			const builtin = saved.readOnly === undefined && BUILTIN_SUBAGENT_ROLES.some((role) => role.readOnly
				&& role.name === saved.agent.role && (!saved.instructions || role.instructions === saved.instructions));
			const create = { ...saved, agent: { ...saved.agent } };
			create.agent.agentPath ??= agentPath(group, create.agent.parentId, create.agent.name, create.agent.id);
			if (parent?.readOnly || builtin) create.readOnly = true;
			if (parent?.planning) { create.planning = true; delete create.history; }
			const agent = newAgent(create);
			group.agents.set(agentId, agent);
			await readRuns(group, agentId, records);
			viewOf(agent, { status: agent.view.runs.at(-1)?.state.status ?? 'interrupted' });
			all.push(...records);
		}
		all.push(...await store.subagentThreads.read(group.id, root));
		// Each journal is ordered. The main-log checkpoint merges sources for the existing sidebar projection.
		all.sort((a, b) => (a.threadAfter ?? 0) - (b.threadAfter ?? 0));
		for (const { agentId, record } of all) {
			const agent = group.agents.get(agentId);
			if (record.kind === 'schedule') agent?.queued.set(record.task.id, record);
			else if (record.kind === 'unschedule') agent?.queued.delete(record.taskId);
			else if (record.kind === 'submission') agent?.submissions.set(record.taskId, record);
			else if (record.kind === 'visibility' && agent) viewOf(agent, { closed: record.closed });
			const note = record.kind === 'note' ? record.note : record.kind === 'visibility' ? record.notification : undefined;
			if (note && (note.from === root || note.from === 'user' || group.agents.has(note.from)) &&
				(note.to === root || group.agents.has(note.to))) group.notes.set(note.id, { agentId, note });
		}
		for (const { record } of all) {
			if (record.kind === 'review') applyReview(group, record);
			else if (record.kind === 'schedule' && record.review) applyReview(group, record.review);
			else if (record.kind === 'delivered') record.ids.forEach((id) => group.delivered.add(id));
		}
		const answered = new Set([...group.notes.values()].map(({ note }) => note.questionId));
		for (const { note } of group.notes.values()) {
			recordNote(group, note);
			if (note.kind === 'question' && !answered.has(note.id) && !group.delivered.has(note.id)) group.questions.add(note.id);
		}
		const legacyDelivered = new Set(snapshot.runs.flatMap((run) => run.subagentReport
			? run.state.messages.flatMap(({ deliveryAgents }) => deliveryAgents ?? []) : []));
		for (const [id, agent] of group.agents) {
			for (const run of agent.view.runs) {
				const recovered = committedUserNotes(group, id, run.state.messages);
				for (const { subagentActivity } of run.state.messages) {
					if (subagentActivity && subagentActivity.kind === 'instruction') recovered.push(subagentActivity.id);
				}
				await markDelivered(group, recovered);
				if (run.finalized) await reconcileResult(group, agent, run);
			}
			const latest = agent.view.runs.at(-1);
			if (latest && legacyDelivered.has(id)) {
				const item = group.notes.get(latest.state.taskId);
				if (item?.note.review?.status === 'pending') {
					applyReview(group, { kind: 'review', noteId: item.note.id, disposition: 'defer' });
					group.delivered.add(item.note.id);
				}
			}
			const withoutRun = !latest && [...group.notes.values()].reverse().find(({ note }) => note.from === id && note.kind === 'exception')?.note.status;
			viewOf(agent, { ...(withoutRun && { status: withoutRun }), awaitingReport: Boolean(latest?.finalized && success(latest.state.status)
				&& !legacyDelivered.has(id) && !group.notes.has(latest.state.taskId)), queued: !agent.view.closed && agent.queued.size > 0 });
		}
		for (const run of snapshot.runs) {
			await markDelivered(group, run.state.messages.flatMap(({ subagentActivity }) =>
				subagentActivity && subagentActivity.kind === 'instruction' ? [subagentActivity.id] : []));
		}
		group.hydrated = true;
		publish(group);
		evict(group, true);
	}
	function load(group: Group) {
		return group.loading ??= store.load(group.id).then((snapshot) => hydrate(group, snapshot)).then(() => {
			for (const agent of group.agents.values()) startQueued(group, agent);
		}).catch((error: unknown) => {
			group.loading = undefined;
			publish(group, reason(error));
			throw error;
		});
	}
	function ask(group: Group, agentId: string, details: RequestDetails, signal: AbortSignal) {
		signal.throwIfAborted();
		return new Promise<ApprovalResult>((resolve) => {
			const id = randomUUID();
			const finish = (result: ApprovalResult) => {
				signal.removeEventListener('abort', abort);
				group.requests.delete(id);
				const agent = group.agents.get(agentId);
				if (agent?.active && !signal.aborted) viewOf(agent, { status: 'running' });
				// 子助手向父级发起的请求与父级的答复都要留证，不能只活在内存里。
				publish(group);
				const value = signal.aborted ? { allow: false } : result;
				// 先落盘再兑现，调用方的 await 就能覆盖这次写入。
				void save(group, agentId, { kind: 'request-answer', requestId: id, at: Date.now(),
					allowed: approvalAllowed(result), ...(signal.aborted && { aborted: true }),
					...(approvalInstruction(result) && { instruction: approvalInstruction(result) }) })
					.then(() => {
						resolve(value);
						if (group.questionDeferred) void wakeParent(group).catch(() => undefined);
					}, () => resolve({ allow: false }));
			};
			const abort = () => finish({ allow: false });
			const request: SubagentRequest = { ...details, id, agentId, createdAt: Date.now() };
			void save(group, agentId, { kind: 'request', request }).then(() => {
				if (signal.aborted) { finish({ allow: false }); return; }
				group.requests.set(id, { request, resolve: finish });
				const agent = find(group, agentId);
				viewOf(agent, { status: 'awaiting-approval' });
				signal.addEventListener('abort', abort, { once: true });
				publish(group);
			}, () => resolve({ allow: false }));
		});
	}
	function find(group: Group, id: string): Agent {
		const agent = group.agents.get(id);
		if (!agent) throw new Error('Subagent not found.');
		return agent;
	}
	function descendant(group: Group, agent: Agent, ancestor: string): boolean {
		for (let id = agent.view.parentId; id; id = group.agents.get(id)?.view.parentId) if (id === ancestor) return true;
		return ancestor === root;
	}
	function agentPath(group: Group, parent: string | undefined, label: string, id: string) {
		const base = parent ? find(group, parent).view.agentPath! : '/root';
		const segment = label.toLowerCase().replace(/[^a-z0-9_]+/gu, '_').replace(/^_+|_+$/gu, '') || 'worker';
		const name = segment === 'root' ? 'worker' : segment;
		const paths = new Set([...group.agents.values()].map(({ view }) => view.agentPath));
		const path = `${base}/${name}`;
		return paths.has(path) ? `${path}_${id.replace(/-/gu, '_').toLowerCase()}` : path;
	}

	function resolveTarget(group: Group, actor: string, target: string) {
		if (target === root || target === '/root' || target === group.id) return root;
		if (group.agents.has(target)) return target;
		const base = actor === root ? '/root' : find(group, actor).view.agentPath!;
		const path = target.startsWith('/') ? target : `${base}/${target}`;
		const agent = [...group.agents.values()].find(({ view }) => view.agentPath === path);
		if (!agent) throw new Error('Subagent not found.');
		return agent.view.id;
	}

	function alive(group: Group, agent: Agent) {
		if (agent.view.closed) return false;
		const latest = agent.view.runs.at(-1);
		return Boolean(agent.active || agent.queued.size || resumable(agent) || agent.view.awaitingReport
			|| (latest && group.notes.get(latest.state.taskId)?.note.review?.status === 'pending'));
	}

	function recordNote(group: Group, note: SubagentNote) {
		if (note.kind === 'result') return;
		for (const id of new Set([note.from, note.to])) {
			const agent = group.agents.get(id);
			if (agent) viewOf(agent, { notes: [...agent.view.notes ?? [], note] });
		}
	}
	async function addNote(group: Group, agentId: string, note: SubagentNote, beforePublish?: () => void) {
		group.delivering.set(note.to, (group.delivering.get(note.to) ?? 0) + 1);
		try {
			await save(group, agentId, { kind: 'note', note });
			group.notes.set(note.id, { agentId, note });
			recordNote(group, note);
			beforePublish?.();
		} finally {
			const remaining = (group.delivering.get(note.to) ?? 1) - 1;
			if (remaining) group.delivering.set(note.to, remaining);
			else group.delivering.delete(note.to);
			publish(group);
		}
		// 来稿已落库，主聊可在正常发送或后台助手面板里读取。
		void wakeReceiver(group, note).catch(() => undefined);
	}

	function noticeOf(note: SubagentNote): NonNullable<TaskRequest['subagentNotice']> {
		return {
			id: note.id, agentId: note.from,
			...(note.agentName && { name: note.agentName }),
			kind: note.kind,
			...(note.review?.status === 'pending' && { review: 'pending' as const }),
			...(note.path && { path: note.path }),
			...(note.status && { status: note.status }),
		};
	}

	async function wakeReceiver(group: Group, note: SubagentNote) {
		if (disposed || !group.hydrated || note.to === note.from) return;
		// 普通来信与答复留在信箱，等接收方下次运行再读。
		if (note.kind === 'message' || note.kind === 'answer') return;
		if (note.to === root) {
			if (note.kind === 'question') await wakeParent(group);
			return;
		}
		if (!inbox(group, note.to).some(({ id }) => id === note.id)) return;
		const request: TaskRequest = { conversationId: group.id, instruction: note.text, refs: [], subagentNotice: noticeOf(note) };
		const agent = group.agents.get(note.to);
		if (!agent || agent.active || agent.queued.size > 0 || agent.view.closed || agent.closing || agent.stopping || agent.waking) return;
		agent.waking = true;
		try {
			// 重开插件后沿用最近一次的模式；没有记录时取最保守的一档，避免唤醒时放宽权限。
			await launch(group, agent, createTask(request), agent.lastMode ?? 'ask', {});
		} finally {
			agent.waking = false;
		}
	}
	async function wakeParent(group: Group) {
		if (disposed || !wake || !group.hydrated) return;
		const note = inbox(group, root).find(({ kind }) => kind === 'question');
		if (!note) { delete group.questionDeferred; return; }
		if (group.requests.size) {
			group.questionDeferred = true;
			return;
		}
		const now = Date.now();
		const due = (group.lastWake ?? -Infinity) + parentReportInterval;
		if (now < due) {
			group.wakeTimer ??= setTimeout(() => {
				group.wakeTimer = undefined;
				void wakeParent(group).catch(() => undefined);
			}, Math.max(1, due - now));
			return;
		}
		group.lastWake = now;
		delete group.questionDeferred;
		const status = await wake.root({ conversationId: group.id, instruction: note.text, refs: [], subagentNotice: noticeOf(note) });
		if (status === 'unavailable') group.lastWake = undefined;
		else if (status === 'busy') void wakeParent(group).catch(() => undefined);
	}
	function inbox(group: Group, receiver: string) {
		return Array.from(group.notes.values(), ({ note }) => note).filter((note) => {
			if (note.to !== receiver || note.kind === 'result' && group.agents.get(note.from)?.view.closed) return false;
			if (note.kind === 'question') return !group.agents.get(note.from)?.view.closed && group.questions.has(note.id);
			if (!note.review) return !group.delivered.has(note.id);
			return note.review.status === 'pending' || note.inline && !group.delivered.has(note.id);
		}).sort((a, b) => Number(b.kind === 'question') - Number(a.kind === 'question'));
	}
	function waitUntil(group: Group, ready: () => boolean, signal: AbortSignal, timeout?: number): Promise<boolean> {
		signal.throwIfAborted();
		if (ready()) return Promise.resolve(true);
		return new Promise((resolve, reject) => {
			const timer = timeout === undefined ? undefined : setTimeout(() => finish(false), timeout);
			const clean = () => {
				if (timer) clearTimeout(timer);
				group.listeners.delete(change);
				signal.removeEventListener('abort', abort);
			};
			const finish = (value: boolean) => { clean(); resolve(value); };
			const change = () => { if (ready()) finish(true); };
			const abort = () => {
				clean();
				const cause: unknown = signal.reason;
				reject(cause instanceof Error ? cause : Object.assign(new Error('Stopped waiting for subagent.'), { cause }));
			};
			group.listeners.add(change);
			signal.addEventListener('abort', abort, { once: true });
			if (signal.aborted) abort();
			else change();
		});
	}
	async function markDelivered(group: Group, ids: string[]) {
		const byOwner = new Map<string, string[]>();
		for (const id of ids) {
			const item = group.notes.get(id);
			if (item && !group.delivered.has(id)) byOwner.set(item.agentId, [...byOwner.get(item.agentId) ?? [], id]);
		}
		if (!byOwner.size) return;
		await Promise.all(Array.from(byOwner, ([agentId, ids]) => save(group, agentId, { kind: 'delivered', ids })));
		for (const ids of byOwner.values()) for (const id of ids) group.delivered.add(id);
	}
	async function visibility(group: Group, agent: Agent, closed: boolean) {
		if (Boolean(agent.view.closed) === closed) return;
		await save(group, agent.view.id, { kind: 'visibility', closed });
		const latest = agent.view.runs.at(-1);
		viewOf(agent, { closed, awaitingReport: !closed && Boolean(latest?.finalized && success(latest.state.status)
			&& !group.notes.has(latest.state.taskId)) });
		publish(group);
	}
	async function stopTargets(group: Group, targets: Agent[]) {
		for (const agent of targets) {
			agent.stopping = true;
			agent.active?.controller.abort();
		}
		try {
			await Promise.all([
				...targets.map(({ active }) => active?.done),
				stopJobs?.(group.id, new Set(targets.map(({ view }) => view.id))),
			]);
			for (const agent of targets) {
				for (const taskId of agent.queued.keys()) await save(group, agent.view.id, { kind: 'unschedule', taskId });
				agent.queued.clear();
				viewOf(agent, { queued: false });
			}
		} finally {
			for (const agent of targets) delete agent.stopping;
			publish(group);
		}
	}
	async function stop(group: Group, id?: string) {
		const targets = Array.from(group.agents.values()).filter((agent) => !id || agent.view.id === id);
		await stopTargets(group, targets);
	}

	async function close(group: Group, agent: Agent) {
		if (agent.closing) return;
		const targets = Array.from(group.agents.values()).filter((item) =>
			item === agent || descendant(group, item, agent.view.id));
		for (const item of targets) item.closing = true;
		try {
			await stopTargets(group, targets);
			for (const item of targets) {
				if (item.view.closed) continue;
				const note = exceptionNote(item, randomUUID(), 'Subagent closed.', 'cancelled');
				await save(group, item.view.id, { kind: 'visibility', closed: true, notification: note });
				viewOf(item, { closed: true, queued: false, awaitingReport: false });
				group.notes.set(note.id, { agentId: item.view.id, note });
				recordNote(group, note);
			}
			publish(group);
		} finally {
			for (const item of targets) delete item.closing;
		}
	}

	async function reconcileResult(group: Group, agent: Agent, run: SavedRun) {
		const { taskId, status, error } = run.state;
		if (group.notes.has(taskId) || status === 'interrupted') return;
		const text = agent.submissions.get(taskId)?.text;
		const failure = error || run.partial || 'Subagent did not finish this turn; open its thread record to check progress.';
		const managed = Boolean(agent.view.parentTaskId || run.request.subagentCallerTaskId);
		const marked = new Set(run.state.messages.flatMap(({ approvalId }) => approvalId ? [approvalId] : []));
		const approvals = marked.size ? (await store.subagentThreads.read(group.id, agent.view.id).catch(() => [])).flatMap(({ record }) => {
			if (record.kind !== 'run' || record.entry.type !== 'approval' || record.entry.taskId !== taskId) return [];
			const { approvalId, phase, toolName, target, decidedBy, outcome } = record.entry.approval;
			return phase === 'decision' && marked.has(approvalId) ? [{ approvalId, toolName, target, decidedBy, outcome }] : [];
		}).slice(0, 12) : [];
		const withApproval = (draft: string) => approvals.length ? 'Application approval receipts (these records are authoritative for approval facts)\n'
			+ JSON.stringify(approvals) + '\n\nSubagent draft\n' + draft : draft;
		const note = success(status) ? text && resultNote(agent, run, withApproval(text))
			: agent.view.closed ? undefined
				: managed && status !== 'cancelled' ? resultNote(agent, run, withApproval(failure))
					: exceptionNote(agent, taskId, failure, status);
		if (note) await addNote(group, agent.view.id, note);
	}

	async function acquire(group: Group, active: NonNullable<Agent['active']>, signal: AbortSignal) {
		const claim = () => {
			if (active.slot) return true;
			const { mode, maxConcurrent } = normalizeSubagentSettings(settings.subagents);
			if (mode === 'off' && !active.started) return false;
			if ([...group.agents.values()].filter((agent) => agent.active?.slot).length >= maxConcurrent) return false;
			active.slot = true;
			return true;
		};
		await waitUntil(group, claim, signal);
		signal.throwIfAborted();
	}

	async function suspend(group: Group, agent: Agent | undefined, signal: AbortSignal, wait: () => Promise<boolean>) {
		const active = agent?.active;
		if (!active?.slot) return wait();
		active.slot = false;
		publish(group);
		try { return await wait(); }
		finally { if (!signal.aborted) await acquire(group, active, signal); }
	}

	async function launch(group: Group, agent: Agent, task: Task, mode: ExecutionMode | undefined, options: {
		creating?: boolean; restored?: SavedRun; parentSignal?: AbortSignal; review?: ReviewRecord;
		model?: Model;
		onWork?: RunObserver['onWork'];
	} = {}) {
		options.parentSignal?.throwIfAborted();
		if (disposed || normalizeSubagentSettings(settings.subagents).mode === 'off') throw new Error('Subagent closed.');
		if (agent.view.closed || agent.closing) throw new Error('Reopen this subagent first.');
		if (agent.stopping) throw new Error('Subagent is stopping.');
		const { view, create } = agent;
		if (create.planning) task.request.intent = 'plan';
		if (task.request.inheritedConstraints === undefined) {
			task.request.inheritedConstraints = view.runs.at(-1)?.request.inheritedConstraints;
		}
		agent.lastMode = mode;
		const schedule: Schedule = { kind: 'schedule', task, mode, review: options.review, model: options.model, ...(options.restored && { restored: true }) };
		if (options.creating) {
			await save(group, view.id, create, schedule);
			await store.append(group.id, [{ type: 'subagent', agentId: view.id, record: {
				kind: 'create', agent: create.agent, readOnly: create.readOnly, thread: true,
			} }]);
			group.agents.set(view.id, agent);
		} else {
			await save(group, view.id, schedule);
			if (options.review) applyReview(group, options.review);
		}
		agent.queued.set(task.id, schedule);
		viewOf(agent, { queued: true });
		startQueued(group, agent, options.onWork);
		publish(group);
	}

	function startQueued(group: Group, agent: Agent, onWork?: RunObserver['onWork']) {
		if (disposed || agent.active || agent.view.closed || agent.closing || agent.stopping || normalizeSubagentSettings(settings.subagents).mode === 'off') return;
		const queued = agent.queued.values().next().value;
		if (!queued) return;
		const { task, mode } = queued;
		const controller = new AbortController();
		const signal = controller.signal;
		const agentId = agent.view.id;
		let consumed = false;
		const consume = async () => {
			if (consumed) return;
			await save(group, agentId, { kind: 'unschedule', taskId: task.id });
			consumed = true;
			agent.queued.delete(task.id);
			viewOf(agent, { queued: agent.queued.size > 0 });
		};
		const done = Promise.resolve().then(async () => {
			await acquire(group, active, signal);
			if (task.request.workspace?.mode === 'directory') await wake?.workspace?.(group.id);
			signal.throwIfAborted();
			await touch(group, agent);
			const { view, create } = agent;
			evict(group, true, agent);
			const previous = view.runs;
			const matching = previous.find(({ state }) => state.taskId === task.id);
			const restored = queued.restored && canResumeRun(matching) ? matching : undefined;
			if (matching && !restored) { await consume(); return; }
			const requested = restored?.model ?? queued.model ?? view.model;
			await withPreparedModels(models, async () => {
				if (models?.prepareModel && isModelAvailable(settings, requested, models.modelType)) await models.prepareModel(requested, signal);
				signal.throwIfAborted();
				const selected = selectModel(requested, restored !== undefined);
				let liveRun: SavedRun = restored ?? { request: task.request, model: selected,
					state: { taskId: task.id, status: 'running', turn: 0, messages: [], pendingCalls: [], createdAt: task.createdAt } };
				const prior = restored ? previous.filter((run) => run !== restored) : previous;
				let draft = '';
				let draftId: string | undefined;
				const update = (event: RunEvent) => {
					if (event.type === 'text-delta') {
						if (draftId !== event.messageId) draft = '';
						draftId = event.messageId;
						draft += event.text;
						liveRun = { ...liveRun, partial: draft };
					} else if (event.type === 'state') {
						if (event.state.messages.some(({ id }) => id === draftId)) draft = '';
						liveRun = { ...liveRun, state: event.state, partial: draft || undefined };
					} else if (event.type === 'auxiliary-usage') {
						liveRun = { ...liveRun, state: { ...liveRun.state, auxiliaryUsage: event.auxiliaryUsage } };
					} else if (event.type === 'file-change') {
						liveRun = { ...liveRun, fileChanges: [...liveRun.fileChanges ?? [], event.receipt] };
					} else return;
					viewOf(agent, { status: activeStatus(liveRun.state.status) ? liveRun.state.status : 'running', runs: [...prior, liveRun] });
					publish(group);
				};
				const options: ChildRunOptions = {
					agentId, instructions: create.instructions ?? '', readOnly: create.readOnly === true,
					baseHistory: create.history && historicalMessages(inheritedMessages(create.history)),
					async append(entries) {
						const started = entries.some(({ type }) => type === 'start');
						const finished = entries.some(({ type }) => type === 'finish');
						if (started) await linkRun(group, agent, task);
						const records: SubagentRecord[] = entries.map((entry) => ({ kind: 'run', entry }));
						const received = entries.flatMap((entry) => entry.type === 'messages' ? committedUserNotes(group, agentId, entry.messages) : []);
						if (received.length) records.push({ kind: 'delivered', ids: received });
						await save(group, agentId, ...records);
						if (started) await consume();
						if (finished) await linkRun(group, agent, task, true);
						for (const id of received) group.delivered.add(id);
						for (const entry of entries) {
							if ((entry.type === 'step' || entry.type === 'messages') && entry.step) liveRun = { ...liveRun, step: entry.step };
						}
					},
					snapshot: { id: agentId, runs: previous }, restored,
					confirmDestination: destinationGuard(group, agent, task, signal, restored !== undefined),
				};
				active.started = true;
				viewOf(agent, { status: 'running' });
				const state = await runChild(task, selected, signal, {
					onEvent: update, onWork,
					approve: (approval, pending) => ask(group, agentId, { kind: 'approval', approval }, pending),
					confirmResume: restored ? async (preview, pending) => approvalAllowed(await ask(group, agentId, { kind: 'send', preview }, pending)) : undefined,
					retryConnection: async (pending) => {
						if (!approvalAllowed(await ask(group, agentId, { kind: 'retry' }, pending))) throw new Error('Reconnection cancelled.');
					},
				}, mode, options);
				if (restored && state === restored.state) {
					viewOf(agent, { runs: previous, status: restored.state.status });
					return;
				}
				const result = { ...liveRun, state, partial: undefined, finalized: state.status !== 'interrupted' };
				viewOf(agent, { runs: [...prior, result], status: state.status,
					awaitingReport: success(state.status) && !agent.submissions.has(task.id) });
				// The final transcript is already on disk. Release the slot before exposing a draft for review.
				active.slot = false;
				try { if (result.finalized && !agent.closing) await reconcileResult(group, agent, result); }
				finally { if (agent.active === active) delete agent.active; }
			});
		}).catch(async (error: unknown) => {
			if (signal.reason === pauseRun) return;
			const canRetry = queued.restored && canResumeRun(agent.view.runs.at(-1));
			viewOf(agent, { status: signal.aborted ? 'cancelled' : canRetry ? 'interrupted' : 'failed' });
			if (!agent.closing) {
				await addNote(group, agentId, exceptionNote(agent, canRetry ? randomUUID() : task.id, reason(error), 'failed')).catch(() => {});
			}
			if (!signal.aborted) publish(group, reason(error));
		}).finally(async () => {
			onWork?.(task.id, false);
			if (signal.reason !== pauseRun) await consume().catch((error: unknown) => publish(group, reason(error)));
			if (agent.active === active) delete agent.active;
			active.slot = false;
			agent.lastAccess = Date.now();
			if (!disposed) startQueued(group, agent);
			publish(group);
		});
		const active: NonNullable<Agent['active']> = { controller, done, callerTaskId: task.request.subagentCallerTaskId, slot: false };
		agent.active = active;
	}

	function destinationGuard(group: Group, agent: Agent, task: Task, signal: AbortSignal, restored: boolean): ChildRunOptions['confirmDestination'] {
		let approved: string | undefined;
		return async (request, address) => {
			signal.throwIfAborted();
			if (approved && approved !== address) throw new Error('Subagent destination changed.');
			if (approved) return;
			const { create, view } = agent;
			const origin = new URL(address).origin;
			const configured = modelOrigin?.(view.model);
			if (!restored && (!create.allowProvider || origin !== (create.modelOrigin ?? configured))) {
				if (!await ask(group, view.id, { kind: 'send', preview: { address, request, source: task.request } }, signal)) {
					throw new Error('Unconfirmed subagent destination.');
				}
			}
			approved = address;
		};
	}

	type Input = {
		target?: string; targets?: string[]; message?: string; agent_type?: string; system_instructions?: string; nickname?: string;
		model?: string; reasoning_effort?: string; fork_turns?: 'all' | 'none'; timeout_ms?: number;
		question_id?: string; result_id?: string; decision?: ReviewRecord['disposition']; reason?: string; error_key?: string; path?: string;
		receipt_audit?: boolean; receipt_groups?: unknown;
		/** 主模型判断子代理是否需要记忆；缺省关闭。 */
		memory?: boolean;
		/** 运行时传入：恢复中的任务不启动新子任务。 */
		resuming?: boolean;
	};
	async function chooseModel(base: Model, input: Input, signal: AbortSignal, preset?: Model): Promise<Model> {
		const qualified = input.model && Object.entries(settings.providerModels).find(([providerId, ids]) =>
			ids.some((id) => `${providerId}/${id}` === input.model));
		const providerId = qualified?.[0] ?? base.providerId;
		const model = qualified ? input.model!.slice(providerId.length + 1) : input.model ?? base.model;
		const reasoning = input.reasoning_effort ?? (model === base.model && providerId === base.providerId ? base.reasoning : undefined);
		const choice = preset ?? { providerId, model, reasoning };
		if (models?.prepareModel && isModelAvailable(settings, choice, models.modelType)) await models.prepareModel(choice, signal);
		signal.throwIfAborted();
		return selectModel(choice);
	}
	function economicalModel(base: Model, input: Input): Model | undefined {
		const basePrice = models?.modelPrice?.(base);
		if (!basePrice || !input.message || Buffer.byteLength(input.message) > 3_000 || input.fork_turns === 'all') return;
		const inputBudget = 16_000, outputBudget = 2_000;
		const cost = (price: Pick<typeof basePrice, 'input' | 'output'>) => inputBudget * price.input + outputBudget * price.output;
		let ceiling = cost(basePrice) * 0.75;
		let worker: Model | undefined;
		for (const model of settings.providerModels[base.providerId] ?? []) {
			const candidate = { providerId: base.providerId, model };
			if (!isModelAvailable(settings, candidate, models?.modelType)) continue;
			const price = models?.modelPrice?.(candidate);
			const limits = models?.contextLimits?.(candidate);
			if (!price || price.endpoint !== basePrice.endpoint || !limits || limits.contextWindow < inputBudget + outputBudget
				|| limits.maxTokens < outputBudget || models?.modelCapabilities?.(candidate.providerId, model).tools !== true) continue;
			const estimated = cost(price);
			if (price.input > basePrice.input || price.output > basePrice.output || estimated >= ceiling) continue;
			worker = candidate;
			ceiling = estimated;
		}
		return worker;
	}
	function taskFor(group: Group, instruction: string, source?: Task['request'], quotes = false, caller?: OriginatingRun, allowMcp = false) {
		const target = caller?.task.request.target ?? source?.target;
		const planning = caller?.task.request.intent === 'plan' || source?.intent === 'plan';
		const refs = source?.refs ?? [];
		return createTask({ conversationId: group.id, instruction, refs: planning ? refs.filter(ref => validGoalRef(ref, source?.workspace)) : refs,
			...(planning && { intent: 'plan' as const }),
			...(source?.workspace && { workspace: source.workspace }),
			...(source?.skillScope && { skillScope: source.skillScope }),
				...(source?.skillNotePaths && { skillNotePaths: source.skillNotePaths }),
			...(source && { approvalSource: source.approvalSource ?? source.instruction,
				...caller?.skillRun?.delegation() }),
			...(quotes && source?.chatQuotes?.length ? { chatQuotes: source.chatQuotes } : {}),
			...(allowMcp && !planning && target?.kind === 'mcp' && { target: { ...target } }),
			...(caller && { subagentCallerTaskId: caller.task.id, inheritedConstraints: caller.constraintLedger?.() }) });
	}
	/** 主模型派生时启用的子代理记忆：只读，范围与授权上限沿用派生任务；授权在运行入口按子任务与其模型捕获。 */
	function enableMemory(task: Task, caller: OriginatingRun | undefined, enabled: boolean) {
		const parent = caller?.task.request;
		if (enabled && caller?.memoryV2 && parent?.memoryV2Grant) {
			task.request.subagentMemory = { conversationId: parent.conversationId, parentGrantId: parent.memoryV2Grant.id };
		}
	}
	function summarize({ id, agentPath, parentId, name, status, closed, role, model, queued, awaitingReport }: SubagentView) {
		return { id, path: agentPath, parentId, name, status, closed, queued, awaitingReport, role, provider: model.providerId, model: model.model, reasoning: model.reasoning };
	}
	async function wait(group: Group, actor: string, ids: string[] | undefined, timeout: number | undefined, signal: AbortSignal,
		incoming: () => readonly SubagentNote[], waitInMailbox: RunContext['waitInMailbox']) {
		if (ids) ids.forEach((id) => find(group, id));
		const values = () => Array.from(group.agents.values()).filter(({ view }) => ids
			? ids.includes(view.id) : view.parentId === (actor === root ? undefined : actor));
		const available = () => incoming().filter(({ from, kind }) => !ids || kind === 'question' || ids.includes(from));
		const ready = () => available().length > 0 || !values().some((agent) => alive(group, agent));
		const budget = Math.min(timeout ?? 30_000, 3_600_000);
		const deadline = performance.now() + budget;
		const receive = (waitingSignal: AbortSignal) => suspend(group, group.agents.get(actor), signal,
			() => waitUntil(group, ready, waitingSignal, Math.max(0, deadline - performance.now())));
		const received = ready() || (budget > 0 && await (waitInMailbox ? waitInMailbox(receive) : receive(signal)));
		return JSON.stringify({ timedOut: received === false, ...(received === undefined && { interruptedBySteering: true }),
			agents: values().map(({ view }) => summarize(view)),
			available: available().map(({ id, from, kind }) => ({ id, from, kind })) });
	}
	const callerOf = ({ view, active }: Agent) => active?.callerTaskId
		?? view.runs.at(-1)?.request.subagentCallerTaskId ?? view.parentTaskId;
	async function askParent(group: Group, actor: string, message: string, signal: AbortSignal) {
		const { view } = find(group, actor);
		const id = randomUUID();
		const question: SubagentNote = { id, from: actor, to: view.parentId ?? root,
			text: message, kind: 'question', agentName: view.name };
		const answer = () => Array.from(group.notes.values(), ({ note }) => note).find((note) => note.questionId === id);
		try {
			group.questions.add(id);
			await addNote(group, question.to, question);
			if (!await suspend(group, find(group, actor), signal, () => waitUntil(group, () => Boolean(answer()), signal, 300_000))) {
				throw new Error('The main chat has not answered this question yet. Keep unconfirmed items open and continue with what you can do.');
			}
			return answer()!.text;
		} finally {
			if (signal.reason !== pauseRun) {
				group.questions.delete(id);
				await markDelivered(group, [id]);
				publish(group);
			}
		}
	}
	async function answerQuestion(group: Group, actor: string, id: string, message: string) {
		const question = group.notes.get(id)?.note;
		if (!question || question.kind !== 'question' || question.to !== actor || !group.questions.has(id)) {
			throw new Error('This question was already answered, closed, or does not belong to the current chat.');
		}
		const agent = find(group, question.from);
		const name = actor === root ? 'main chat' : find(group, actor).view.name;
		await addNote(group, question.from, { id: randomUUID(), from: actor, to: question.from, kind: 'answer',
			questionId: id, text: message, agentName: name }, () => group.questions.delete(id));
		return JSON.stringify({ question_id: id, target: question.from, name: agent.view.name });
	}
	async function reviewResult(group: Group, actor: string, caller: OriginatingRun, input: Input) {
		const item = group.notes.get(input.result_id!);
		if (!item || item.note.kind !== 'result' || !item.note.path || item.note.to !== actor || item.note.review?.status !== 'pending') {
			throw new Error('No pending result found for the current chat.');
		}
		const agent = find(group, item.agentId);
		const note = item.note;
		if (input.decision === 'revise') await touch(group, agent);
		const latest = agent.view.runs.at(-1);
		if (latest?.state.taskId !== note.id || (agent.active && activeStatus(agent.view.status))) {
			await writeReview(group, item.agentId, { kind: 'review', noteId: note.id, disposition: 'blocked',
				reason: 'A newer task or submission exists; review the latest one instead.' });
			return 'A newer submission is available; review the latest one.';
		}
		const disposition = input.decision!;
		if ((disposition === 'use' || disposition === 'defer') && note.status !== 'done' && note.status !== 'file-changes-done') {
			throw new Error('The subagent task did not succeed; request a revision or mark it as blocked.');
		}
		const record: ReviewRecord = { kind: 'review', noteId: note.id, disposition, reason: input.reason };
		if (disposition === 'revise') {
			const previous = agent.view.runs.at(-2);
			const prior = previous && group.reviews.get(previous.state.taskId);
			const key = input.error_key!.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
			if (!key) throw new Error('Provide a non-empty error_key identifying the key error.');
			record.errorKey = key;
			if (prior?.disposition === 'revise' && prior.errorKey === key) {
				const stopReason = 'The same key error occurred in two consecutive drafts; automatic rework has stopped for this item.';
				await writeReview(group, item.agentId, { ...record, disposition: 'blocked', reason: `${input.reason}\n${stopReason}` });
				return `${stopReason} First check whether you can fix and verify it with available materials; if so, fix it yourself. Otherwise finish the remaining work, note this blocked item and its exact blocker in your final reply, and ask only one key question.`;
			}
			const rework = taskFor(group, input.message!, latest.request, false, caller, !agent.create.readOnly);
			enableMemory(rework, caller, agent.create.agent.memory === true);
			await launch(group, agent, rework,
				caller.permissions.executionMode, { parentSignal: caller.signal, onWork: caller.observer.onWork,
					review: record, model: latest.model.model === agent.view.model.model ? agent.view.fallbackModel : latest.model });
			return JSON.stringify({ result_id: note.id, status: 'returned', agent: summarize(agent.view), attempt: agent.view.runs.length });
		}
		const receipts = agent.submissions.get(note.id)?.receiptGroups;
		if ((disposition === 'use' || disposition === 'defer') && agent.create.receiptAudit && !receipts) {
			throw new Error('Itemized receipts were not submitted for this assignment; cannot accept.');
		}
		const checked = disposition === 'use' && receipts ? receiptTotals(receipts) : undefined;
		await writeReview(group, item.agentId, record);
		return JSON.stringify({ result_id: note.id, status: disposition === 'blocked' ? 'blocked' : 'passed',
			...(checked && { verifiedReceiptTotals: checked.map(({ group, receiptCount, receivedQuantity, unit }) =>
				({ group, receivedQuantity, unit, receiptCount })),
				guidance: 'Re-summed from the itemized original receipts in the submission. Compare receivedQuantity per batch against approved quantities and review findings, citing the original lines from the submission. receiptCount is the number of receipts.' }),
			path: note.path, ...(disposition === 'blocked' && { guidance: 'Try fixing and verifying with available materials first. If still blocked, deliver the remaining usable work, state this unverified item in your final reply, and ask only one key question.' }) });
	}
	async function connect(ctx: RunContext, current: () => RunState | undefined, agentId?: string, readOnly = false,
		direct?: { role: string; skills: readonly SkillMention[] }) {
		const caller: OriginatingRun = ctx;
		const group = groupFor(caller.task.request.conversationId);
		const planning = () => caller.task.request.intent === 'plan';
		const canExplore = (agent: Agent | undefined) => {
			if (!planning()) return true;
			while (agent?.create.readOnly) {
				if (agent.view.parentId === agentId) return callerOf(agent) === caller.task.id;
				agent = agent.view.parentId ? group.agents.get(agent.view.parentId) : undefined;
			}
			return false;
		};
		const actor = agentId ?? root;
		const self = agentId ? find(group, agentId) : undefined;
		const options = normalizeSubagentSettings(settings.subagents);
		if (direct && options.mode === 'off') throw new Error('Subagent closed.');
		if (!self && !group.agents.size && options.mode === 'off') return;
		// 唤醒轮把来稿作为本轮正文；先落收件记录，再把它从本轮收件箱里排除，避免模型读两遍。
		const noticeId = caller.task.request.subagentNotice?.id;
		if (noticeId && group.notes.has(noticeId) && !group.delivered.has(noticeId)) {
			await markDelivered(group, [noticeId]).catch(() => undefined);
		}
		const ancestry = () => {
			let depth = 0;
			for (let id = agentId; id; id = find(group, id).view.parentId) depth++;
			return depth;
		};
		let callerOrigin = modelOrigin?.(caller.model);
		const check = ctx.destinationCheck;
		ctx.destinationCheck = async (request, address, fingerprint) => {
			await check?.(request, address, fingerprint);
			callerOrigin = new URL(address).origin;
		};
		const { request } = caller.task;
		const inspection = !agentId && !direct && !ctx.sideChat && !ctx.delegatedRun && !request.intent && !request.target
			&& !request.goalRound && !noticeId && !request.refs.length && asksToInspectBackground(request.instruction);
		const savedReports = new Map<string, SubagentNote>();
		if (inspection) {
			for (const { note } of group.notes.values()) {
				if (note.to === actor && (note.kind === 'result' || note.kind === 'exception') && !group.agents.get(note.from)?.view.closed) {
					savedReports.delete(note.from);
					savedReports.set(note.from, note);
				}
			}
			const policy = ctx.permissions;
			ctx.permissions = { ...policy, get executionMode() { return policy.executionMode; },
				canCallTool: tool => (tool.name === 'read_subagent_result' || tool.name === 'contact_subagent')
				&& policy.canCallTool(tool) };
		}
		const scopedInbox = () => inbox(group, actor).filter((note) => (!inspection || note.kind === 'question' || note.from === 'user')
			&& note.id !== noticeId && (note.from === 'user'
			|| (self && (note.from === root || note.from === self.view.parentId)) || canExplore(group.agents.get(note.from))));
		ctx.inbox = () => {
			let bytes = 0;
			const incoming = [...scopedInbox(), ...[...savedReports.values()].reverse()].map((note) => note.text.length > 6_000 && note.path
				? { ...note, text: `${note.text.slice(0, 6_000)}\n(Preview; use read_subagent_result to read the full text before verifying.)` }
				: note);
			const deferred = inspection ? [] : Array.from(group.notes.values(), ({ note }) => note).filter((note) =>
				note.to === actor && canExplore(group.agents.get(note.from)) && group.reviews.get(note.id)?.disposition === 'defer').slice(-6)
				.map((note) => ({ ...note, text: '' }));
			return [...incoming, ...deferred].slice(0, 10).filter(({ text }, index) => {
				bytes += Buffer.byteLength(JSON.stringify(text)) + 128;
				return !index || bytes <= 16_000;
			});
		};
		ctx.acceptInbox = (ids) => markDelivered(group, ids.filter((id) => !group.questions.has(id)
			&& (!inspection || group.notes.get(id)?.note.from === 'user')));
		const canSpawn = ancestry() < options.maxDepth;
		const userSelectedAgent = !agentId && caller.task.request.target?.kind === 'agent';
		const canModelSpawn = !inspection && options.mode !== 'off' && canSpawn && !userSelectedAgent;
		const pending = (deliveredResults?: ReadonlySet<string>) => {
			const inbox = scopedInbox().filter(({ id, kind, review }) =>
				kind !== 'result' || review?.status !== 'passed' || !deliveredResults?.has(id));
			const questions = inbox.some((note) => note.kind === 'question');
			const actionable = inbox.length > 0;
			return { blocking: actionable || !inspection && group.delivering.has(actor), questions, actionable };
		};
		ctx.collaboration = {
			pending,
			resultStatus(id) {
				const item = group.notes.get(id);
				return item?.note.to === actor && item.note.kind === 'result' && canExplore(group.agents.get(item.agentId))
					? item.note.review : undefined;
			},
			waitForProgress: async (signal) => {
				// Steering can cancel the wait without cancelling the worker's turn.
				const turnSignal = self?.active?.controller.signal ?? signal;
				await suspend(group, self, turnSignal, () => waitUntil(group, () => {
					const progress = pending();
					return progress.actionable || !progress.blocking;
				}, signal));
			},
		};
		if (self) {
			const { task, model } = caller;
			ctx.submission = {
				textOnly: (settings.modelOverrides[model.providerId]?.[model.model]?.capabilities?.tools
					?? models?.modelCapabilities?.(model.providerId, model.model).tools) === false,
				staged: () => self.submissions.has(task.id),
				async save(text, receiptGroups) {
					if (pending().blocking) throw new Error('Resolve pending child assignments and inbox messages before submitting the final draft.');
					if (!text.trim()) throw new Error('Provide the complete final result.');
					if (self.create.receiptAudit && !receiptGroups) throw new Error('This assignment requires submitting itemized original receipts in receipt_groups.');
					if (receiptGroups) text = 'Application-verified itemized receipt lines and recalculated totals\n' + JSON.stringify(receiptTotals(receiptGroups)) + '\n\n' + text;
					const previous = self.submissions.get(task.id);
					if (previous) {
						if (previous.text !== text) throw new Error('Final draft for this turn was already recorded.');
						return;
					}
					const submission: Submission = { kind: 'submission', taskId: task.id, text, ...(receiptGroups && { receiptGroups }) };
					await save(group, self.view.id, submission);
					self.submissions.set(task.id, submission);
				},
			};
		}
		const roles = new Map([...BUILTIN_SUBAGENT_ROLES, ...options.roles].map((role) => [role.name, role.description]));
		const interrupted = Array.from(group.agents.values()).filter((agent) => agent.view.parentId === agentId
			&& callerOf(agent) === caller.task.id && agent.view.status === 'interrupted').map(({ view }) => summarize(view));
		const selected = direct && await spawn({ agent_type: direct.role, message: caller.task.request.instruction }, direct.skills);
		ctx.subagentCatalog = canModelSpawn ? [
			options.mode === 'auto' ? 'Delegation policy: delegate proactively as needed.' : 'Delegation policy: delegate only when explicitly requested by the user.',
			...Array.from(roles, ([name, description]) => JSON.stringify({ name, description })),
		].join('\n') : undefined;
		ctx.subagentPrompt = [
			self && `Current subagent ID: ${agentId}; thread path: ${self.view.agentPath}.`,
			ctx.submission && `When finished, ${subagentSubmissionInstruction(ctx.submission.textOnly)} Only explicitly submitted drafts are delivered to the direct delegator.`,
			self?.create.receiptAudit && 'Use Read to inspect the original lines of valid delivery receipts, then submit receipt_groups grouped by batch. Each entry must include receipt ID, actual received quantity, path, and line number, filtered and deduplicated per task criteria. The application verifies original lines and computes receiptCount and receivedQuantity separately; put only selection rationale in the text body.',
			self?.create.receiptBatches?.length && `Use these exact batch IDs for group: ${self.create.receiptBatches.join(', ')}.`,
			canModelSpawn && wantsReceiptTotals(caller.task.request.instruction)
				&& 'When delegating delivery receipt totals, set receipt_audit=true on the receipt task and require itemized citations per batch. Base totals on recalculated receivedQuantity from the review receipt, and verify quantities, approvals, and review findings before deciding disposition.',
			inspection && 'Inspect saved background submissions and failures only. Answer directly from actual receipts, source paths, and body lines, preserving pending-review and other statuses. Read full submissions only when previews omit required source text.',
			!inspection && (canModelSpawn || self || group.agents.size > 0) && ('You may continue independent work after delegating; if only waiting on delegated work remains, finish this turn. '
				+ (self ? 'Child submissions will continue driving this background assignment.' : 'Normal submissions and failures stay in the background inbox for the main chat’s next turn.')),
			selected && `User-selected subagent ${selected.name} (${selected.id}) has started handling this request. Your role is to answer its questions, verify its output, and synthesize the assignment.`,
			userSelectedAgent && !selected && 'This task is resuming the user-selected assignment and any pending results.',
			interrupted.length > 0 && `Assignments interrupted in the previous run of this task: ${JSON.stringify(interrupted)}`,
		].filter(Boolean).join('\n') || undefined;
		async function spawn(input: Input, directSkills?: readonly SkillMention[]) {
			const live = normalizeSubagentSettings(settings.subagents);
			if (disposed || live.mode === 'off') throw new Error('Subagents are disabled.');
			if (!canSpawn || ancestry() >= live.maxDepth) throw new Error('Maximum delegation depth reached.');
			const roleName = input.agent_type ?? 'default';
			const role = (input.system_instructions ? undefined : live.roles.find(({ name }) => name === roleName))
				?? BUILTIN_SUBAGENT_ROLES.find(({ name }) => name === roleName);
			if (!role) throw new Error('Specified subagent role not found.');
			const receiptAudit = input.receipt_audit === true
				|| (wantsReceiptTotals(caller.task.request.instruction) && wantsReceiptTotals(input.message!));
			const priced = live.mode === 'auto' && live.economicalRouting !== false && role.readOnly && !role.model && !input.model && !input.reasoning_effort
				&& !input.system_instructions && !planning() && !receiptAudit && !directSkills?.length
				&& !/(?:同一模型|相同模型|沿用.{0,6}模型|不(?:要|得)换模型|\bsame model\b)/iu.test(caller.task.request.instruction)
				&& !caller.task.request.target && !caller.task.request.refs.length && economicalModel(caller.model, input);
			const model = await chooseModel(caller.model, input, caller.signal, role.model ?? (priced || undefined))
				.catch((error: unknown) => {
					if (!priced) throw error;
					caller.signal.throwIfAborted();
					return chooseModel(caller.model, input, caller.signal);
				});
			const receiptBatches = receiptAudit ? namedReceiptBatches(caller.task.request.instruction, input.message!) : [];
			if (receiptAudit && (settings.modelOverrides[model.providerId]?.[model.model]?.capabilities?.tools
				?? models?.modelCapabilities?.(model.providerId, model.model).tools) === false) {
				throw new Error('Receipt audit evidence requires a model that supports tools.');
			}
			caller.checkModel?.();
			const sameProvider = model.providerId === caller.model.providerId;
			const identity: SubagentIdentity = { id: randomUUID(), parentId: agentId, parentTaskId: caller.task.id,
				rootTaskId: agentId ? find(group, agentId).view.rootTaskId : caller.task.id,
				name: input.nickname ?? role.name, role: input.system_instructions ? 'custom' : role.name, model,
				...(priced && model.model === priced.model && { fallbackModel: caller.model }),
				...(input.memory === true && { memory: true as const }) };
			identity.agentPath = agentPath(group, agentId, identity.name, identity.id);
			const state = current();
			// 主聊天的可折叠回执段只在放不下时才折叠；子助手继承的历史不属于主聊天的回放，沿用原来的做法一律折成计数摘要。
			const inherited = caller.receiptGroups?.length ? foldCompletedReceipts(caller.history ?? [], caller.receiptGroups)?.history ?? caller.history ?? [] : caller.history ?? [];
			const history = !planning() && input.fork_turns === 'all' ? historicalMessages(inheritedMessages([
				...(caller.manualSummary ? [{ role: 'user' as const, content: manualSummaryContext(caller.manualSummary) }] : []),
				...inherited, ...(state?.messages ?? []).filter((message) => !message.incomplete),
			])) : undefined;
			// 当前批次的工具仍在运行，分支仅带走已有配对结果的消息。
			if (history && state?.pendingCalls.length) {
				const pending = new Set(state.pendingCalls.map(({ id }) => id));
				const unfinished = history.findIndex(({ toolCalls }) => toolCalls?.some(({ id }) => pending.has(id)) === true);
				if (unfinished >= 0) history.splice(unfinished);
			}
			const create: StartRecord = { kind: 'create', agent: identity, history,
				instructions: input.system_instructions ?? role.instructions,
				readOnly: planning() || readOnly || role.readOnly === true, allowProvider: Boolean(role.model) || sameProvider,
				...(planning() && { planning: true }),
				...(receiptAudit && { receiptAudit: true }),
				...(receiptBatches.length && { receiptBatches }),
				modelOrigin: role.model ? modelOrigin?.(model) : callerOrigin, thread: true };
			const child = newAgent(create);
			const task = taskFor(group, input.message!, caller.task.request, Boolean(directSkills) || (!planning() && input.fork_turns === 'all'), caller, !create.readOnly);
			// 直接分派的技能由用户选定，无需等待主模型先收到同一份说明。
			enableMemory(task, caller, identity.memory === true);
			if (directSkills?.length) task.request.inheritedSkills = directSkills.map(({ id, name }) => ({ id, name }));
			await launch(group, child, task,
				caller.permissions.executionMode, { creating: true, parentSignal: caller.signal, onWork: caller.observer.onWork });
			return summarize(child.view);
		}
		const ownChildren = () => Array.from(group.agents.values())
			.some((agent) => agent.view.parentId === agentId && canExplore(agent));
		const ownResults = () => Array.from(group.notes.values(), ({ note }) => note)
			.some((note) => note.kind === 'result' && note.to === actor && canExplore(group.agents.get(note.from)));
		ctx.subagents = {
			canSpawn: canModelSpawn,
			canAskParent: Boolean(agentId),
			...(inspection && { inspecting: true as const }),
			receiptAudit: self?.create.receiptAudit,
			hasChildren: ownChildren,
			hasResults: ownResults,
			async execute(name, raw, signal) {
				signal.throwIfAborted();
				const input = raw as Input;
				if (disposed) throw new Error('Plugin is closed.');
				if (inspection && name !== 'read_subagent_result' && !(name === 'contact_subagent' && input.question_id !== undefined)) {
					throw new Error('This turn only inspects saved background reports.');
				}
				// 父对子只有一个固定形状的工具，按子助手状态路由到既有操作。
				if (name === 'contact_subagent') {
					if (input.question_id !== undefined) name = 'answer_subagent';
					else {
						const routed = resolveTarget(group, actor, input.target!);
						const waiting = Array.from(group.notes.values(), ({ note }) => note).find((note) =>
							note.kind === 'question' && note.from === routed && note.to === actor && group.questions.has(note.id));
						if (waiting) throw new Error(`This subagent is waiting for an answer; reply with question_id=${waiting.id}. Question: ${waiting.text}`);
						const agent = find(group, routed);
						const latest = agent.view.runs.at(-1);
						const review = latest && group.notes.get(latest.state.taskId)?.note.review;
						// 结果尚未通过时不得追加任务，沿用留言；恢复中同样不启动新一轮。
						const held = review && (review.status === 'pending' || review.status === 'returned' || review.status === 'blocked');
						const busy = agent.view.status === 'running' || agent.view.status === 'awaiting-approval';
						name = busy || held || input.resuming ? 'send_message' : 'followup_task';
					}
				}
				if (name === 'report_result' && ctx.submission && !ctx.submission.textOnly) {
					const receipts = input.receipt_groups === undefined ? undefined
						: verifyReceiptGroups(input.receipt_groups, current()?.messages ?? [], ctx.cwd, self?.create.receiptBatches);
					await ctx.submission.save(input.message!, receipts);
					return 'Final draft recorded. It will be delivered to the direct delegator for review once this turn succeeds.';
				}
				if (name === 'list_agents') return JSON.stringify(Array.from(group.agents.values()).filter(canExplore).map(({ view }) => summarize(view)));
				if (name === 'spawn_agent') {
					if (!canModelSpawn) throw new Error('This task cannot spawn additional subagents.');
					return JSON.stringify(await spawn(input));
				}
				if (name === 'wait_agent') {
					const targets = input.targets?.map((target) => resolveTarget(group, actor, target))
						?? (planning() ? [...group.agents.values()].filter((agent) => canExplore(agent) && descendant(group, agent, actor)).map(({ view }) => view.id) : undefined);
					if (targets?.some((id) => !group.agents.has(id) || !descendant(group, find(group, id), actor))) throw new Error('You may only wait on subagents you delegated.');
					if (targets?.some((id) => !canExplore(group.agents.get(id)))) throw new Error('This subagent does not belong to this read-only exploration.');
					return wait(group, actor, targets, input.timeout_ms, signal, scopedInbox, ctx.waitInMailbox);
				}
				if (name === 'ask_parent' && agentId) return askParent(group, actor, input.message!, signal);
				if (name === 'answer_subagent') {
					const question = group.notes.get(input.question_id!);
					if (!canExplore(question && group.agents.get(question.note.from))) throw new Error('This question does not belong to this read-only exploration.');
					return answerQuestion(group, actor, input.question_id!, input.message!);
				}
				if (name === 'review_subagent_result') {
					const result = group.notes.get(input.result_id!);
					if (!canExplore(result && group.agents.get(result.agentId))) throw new Error('This result does not belong to this read-only exploration.');
					return reviewResult(group, actor, caller, input);
				}
				if (name === 'read_subagent_result') {
					const note = Array.from(group.notes.values(), ({ note }) => note).find((note) => note.kind === 'result'
						&& note.path === input.path && note.to === actor);
					if (!note || !canExplore(group.agents.get(note.from))) throw new Error('This read path does not belong to the current task.');
					return note.text;
				}
				const target = resolveTarget(group, actor, input.target!);
				if (name === 'send_message') {
					const recipient = target === root ? undefined : find(group, target);
					const ancestor = self && (target === root || target === self.view.parentId);
					if (target === actor || (!ancestor && (!recipient || !descendant(group, recipient, actor)))) {
						throw new Error('Messages may only be sent to your direct parent, main chat, or subagents you delegated.');
					}
					if (!ancestor && !canExplore(recipient)) throw new Error('This subagent does not belong to this read-only exploration.');
					if (recipient?.view.closed) throw new Error('This subagent is closed.');
					if (recipient) await touch(group, recipient);
					await addNote(group, target, { id: randomUUID(), from: actor, to: target,
						text: input.message!, kind: 'message', agentName: self?.view.name ?? 'main chat' });
					evict(group, true, recipient);
					return 'Message saved.';
				}
				const agent = find(group, target);
				if (!canExplore(agent)) throw new Error('This subagent does not belong to this read-only exploration.');
				if (!descendant(group, agent, actor)) throw new Error('You may only manage subagents you delegated.');
				if (name === 'followup_task') {
					if (agent.view.parentId !== agentId) throw new Error('Only the direct delegator can assign follow-up tasks.');
					if (readOnly && !agent.create.readOnly) throw new Error('Current role cannot assign writable tasks.');
					const latest = agent.view.runs.at(-1);
					const review = latest && group.notes.get(latest.state.taskId)?.note.review;
					if (review
						&& (review.status === 'pending' || review.status === 'returned' || review.status === 'blocked')) {
						throw new Error('This result has not passed review yet. Use review_subagent_result for pending drafts; once automatic rework stops, verify and fix it directly from the main chat.');
					}
					const followup = taskFor(group, input.message!, caller.task.request, false, caller, !agent.create.readOnly);
					enableMemory(followup, caller, agent.create.agent.memory === true);
					await launch(group, agent, followup,
						caller.permissions.executionMode, { parentSignal: caller.signal, onWork: caller.observer.onWork });
				} else if (name === 'interrupt_agent') await stop(group, target);
				else if (name === 'close_agent') await close(group, agent);
				else if (name === 'resume_agent') {
					if (agent.closing) throw new Error('This subagent is closing.');
					await visibility(group, agent, false);
				}
				else throw new Error('Unknown collaboration operation.');
				return JSON.stringify(summarize(agent.view));
			},
		};
	}

	const controls: SubagentController = {
		watchSupervisor(listener) {
			supervisorListeners.add(listener);
			return () => { supervisorListeners.delete(listener); };
		},
		supervisor() {
			return [...groups.values()].flatMap(group => {
				const waiting = new Map<string, SubagentNote>();
				for (const note of inbox(group, root)) {
					if (note.kind !== 'message' && note.kind !== 'answer' && !waiting.has(note.from)) waiting.set(note.from, note);
				}
				return [...group.agents.values()].flatMap(({ view }) => {
					if (view.closed) return [];
					const notice = waiting.get(view.id);
					const attention = view.status === 'awaiting-approval' ? 'approval' : notice?.kind === 'question' ? 'question'
						: notice?.kind === 'exception' || notice?.status === 'failed' ? 'error'
						: notice?.kind === 'result' ? 'review' : (view.status === 'running' || view.queued) ? 'work' : undefined;
					return attention ? [{ conversationId: group.id, name: view.name, agentId: view.id, status: view.status, attention }] : [];
				});
			});
		},
		snapshot: (id) => groups.get(id.toLowerCase())?.snapshot ?? emptySnapshot,
		subscribe(id, listener) {
			const { listeners } = groupFor(id);
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		async load(id) {
			const group = groupFor(id);
			await load(group);
			evict(group);
		},
		settingsChanged() {
			for (const group of groups.values()) {
				for (const agent of group.agents.values()) startQueued(group, agent);
				evict(group, true);
				publish(group);
			}
		},
		inspect(id, agentId, listener) {
			const group = groupFor(id);
			let inspected: Agent | undefined;
			let closed = false;
			group.listeners.add(listener);
			void load(group).then(async () => {
				if (closed) return;
				inspected = find(group, agentId);
				inspected.inspectors++;
				await touch(group, inspected);
				publish(group);
			}).catch((error: unknown) => { if (!closed) publish(group, reason(error)); });
			return () => {
				closed = true;
				group.listeners.delete(listener);
				if (inspected) inspected.inspectors--;
			};
		},
		async addInstruction(id, agentId, text, mode) {
			const group = groupFor(id);
			await load(group);
			const agent = find(group, agentId);
			const instruction = text.trim();
			if (agent.closing || agent.view.closed) throw new Error('Reopen this subagent first.');
			if (!instruction) throw new Error('Enter a follow-up instruction.');
			await touch(group, agent);
			if (agent.active?.started) await addNote(group, agentId, { id: randomUUID(), from: 'user', to: agentId, text: instruction, kind: 'message' });
			else {
				const task = taskFor(group, instruction);
				task.request.workspace = await wake?.workspace?.(id);
				await launch(group, agent, task, mode);
			}
		},
		async stop(id, agentId) { await stop(groupFor(id), agentId); },
		async close(id, agentId) {
			const group = groupFor(id);
			await load(group);
			await close(group, find(group, agentId));
		},
		async reopen(id, agentId) {
			const group = groupFor(id);
			await load(group);
			const agent = find(group, agentId);
			if (agent.closing) throw new Error('Subagent is closing.');
			await visibility(group, agent, false);
		},
		async resume(id, agentId, mode) {
			const group = groupFor(id);
			await load(group);
			const agent = find(group, agentId);
			await touch(group, agent);
			const run = agent.view.runs.at(-1);
			if (agent.active || agent.view.status !== 'interrupted') throw new Error('Subagent cannot continue.');
			if (!canResumeRun(run)) throw new Error('Check saved subtask progress before providing additional instructions.');
			await wake?.workspace?.(id);
			const task = { ...createTask({ ...run.request, refs: run.request.refs.filter(wasSharedRef) }), id: run.state.taskId };
			await launch(group, agent, task, mode, { restored: run });
		},
		respond(id, requestId, accepted) { groups.get(id.toLowerCase())?.requests.get(requestId)?.resolve(accepted); },
	};
	return {
		controls, connect,
		async reload(id: string) {
			const group = groupFor(id);
			group.loading = undefined;
			await load(group);
		},
		busy(id?: string) {
			const group = id === undefined ? undefined : groups.get(id.toLowerCase());
			const pending = ({ agents }: Group) => [...agents.values()].some(agent => Boolean(agent.active) || agent.queued.size > 0 && !agent.view.closed);
			return id === undefined ? [...groups.values()].some(pending) : group !== undefined && pending(group);
		},
		forget(id: string) {
			const group = groups.get(id.toLowerCase());
			if (!group) return;
			clearTimeout(group.wakeTimer);
			group.agents.clear();
			group.notes.clear();
			group.reviews.clear();
			group.questions.clear();
			group.delivered.clear();
			groups.delete(id.toLowerCase());
			publish(group);
		},
		dispose() {
			disposed = true;
			supervisorListeners.clear();
			clearTimeout(idleSweep);
			for (const { agents, wakeTimer } of groups.values()) {
				clearTimeout(wakeTimer);
				for (const { active } of agents.values()) active?.controller.abort(pauseRun);
			}
		},
	};
}
