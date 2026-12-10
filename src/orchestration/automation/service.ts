import { randomUUID } from 'node:crypto';
import { runUsage } from '../../interaction/chatMetrics';
import type { SessionController } from '../../types';
import { readStoredJson, writeStoredJson } from '../storage/jsonFile';
import { inIdleWindow, localDay, minute, occurrence, ruleIssues, sameSchedule, type AutomationRule } from './rules';

export interface AutomationRun {
	id: string;
	startedAt: number;
	finishedAt?: number;
	scheduledFor?: number;
	conversationId?: string;
	ok?: boolean;
	failure?: 'interrupted' | 'failed' | 'conversation';
	error?: string;
	tokens?: number;
	partialUsage?: boolean;
	steps?: number;
}

export interface AutomationTask {
	id: string;
	rule: AutomationRule;
	status: 'active' | 'paused' | 'ended';
	anchor: number;
	nextAt?: number;
	queuedAt: number;
	endedAt?: number;
	cancelled?: true;
	reusedConversation?: string;
	running?: AutomationRun;
	runs: AutomationRun[];
}

type State = { status: 'loading' | 'ready' | 'error'; tasks: AutomationTask[]; now: number; lastInput: number; busy: boolean; draft?: AutomationRule };
type Sessions = Pick<SessionController, 'isBusy' | 'listConversations' | 'createConversation' | 'submit' | 'cancel'>;
type InFlight = { taskId?: string };

export function idleWait(task: AutomationTask, state: Pick<State, 'now' | 'lastInput' | 'busy'>): 'tomorrow' | 'window' | 'input' | 'busy' | undefined {
	if (task.rule.kind !== 'idle') return;
	if (task.rule.idle.repeat === 'daily' && lastIdleDay(task, state.now)) return 'tomorrow';
	if (!inIdleWindow(task.rule.idle, state.now)) return 'window';
	if (state.now - state.lastInput < task.rule.idle.minutes * minute) return 'input';
	if (state.busy) return 'busy';
	return undefined;
}

function lastIdleDay(task: AutomationTask, now: number) {
	const last = task.runs.find(run => run.startedAt >= task.queuedAt);
	return last && localDay(last.startedAt) === localDay(now);
}

export function createAutomationService({
	path, sign, sessions, clock = Date.now,
}: { path: string; sign: (value: string) => string; sessions: Sessions; clock?: () => number }) {
	let state: State = { status: 'loading', tasks: [], now: clock(), lastInput: clock(), busy: false };
	let lastInput = state.lastInput;
	let writes = Promise.resolve();
	let disposed = false;
	const inFlight = new Map<string, InFlight>();
	const finishing = new Map<string, AutomationRun>();
	const listeners = new Set<() => void>();
	const signature = (tasks: AutomationTask[]) => sign(JSON.stringify({ version: 1, tasks }));

	function publish(tasks = state.tasks, status = state.status) {
		state = { ...state, tasks, status, now: clock(), lastInput, busy: sessions.isBusy() };
		for (const listener of listeners) listener();
	}
	function serialize<T>(work: () => Promise<T>): Promise<T> {
		const next = writes.then(work);
		writes = next.then(() => {}, () => {});
		return next;
	}
	async function persist(tasks: AutomationTask[]) {
		await writeStoredJson(path, { version: 1, tasks, signature: signature(tasks) });
		publish(tasks, 'ready');
	}
	function ready() {
		if (disposed || state.status !== 'ready') throw new Error('Automation storage is unavailable');
		return state.tasks;
	}
	function taskAt(id: string) {
		const task = ready().find(item => item.id === id);
		if (!task) throw new Error('Automation task has changed');
		return task;
	}
	function replace(task: AutomationTask) {
		return state.tasks.map(item => item.id === task.id ? task : item);
	}
	function finishTask(task: AutomationTask, run: AutomationRun): AutomationTask {
		const ended = task.rule.kind === 'idle' ? task.rule.idle.repeat === 'once'
			: task.nextAt === undefined && task.status !== 'paused';
		return { ...task, running: undefined, runs: [run, ...task.runs],
			...(ended && { status: 'ended' as const, endedAt: run.finishedAt }) };
	}
	async function flushResults() {
		if (!finishing.size) return;
		await persist(state.tasks.map(task => {
			const run = finishing.get(task.id);
			return run && task.running?.id === run.id ? finishTask(task, run) : task;
		}));
		finishing.clear();
	}
	function load() {
		return serialize(async () => {
			if (disposed || state.status === 'ready') return;
			if (finishing.size) return flushResults();
			publish(state.tasks, 'loading');
			try {
				const saved = await readStoredJson(path) as { version?: unknown; tasks?: AutomationTask[]; signature?: unknown } | undefined;
				if (saved !== undefined && (saved?.version !== 1 || !Array.isArray(saved.tasks) || saved.signature !== signature(saved.tasks))) {
					throw new Error('Invalid or unsigned automation data');
				}
				const tasks = saved?.tasks ?? [];
				if (disposed) return;
				if (tasks.some(task => task.running)) {
					// A process can exit after dispatch but before logging the result. Never replay that occurrence.
					const rows = await sessions.listConversations();
					await persist(tasks.map(task => {
						const run = task.running;
						if (!run) return task;
						const conversationId = rows.some(row => row.id === run.conversationId) ? run.conversationId : undefined;
						return finishTask(task, { ...run, conversationId, finishedAt: clock(), ok: false, failure: 'interrupted' });
					}));
				} else publish(tasks, 'ready');
			} catch (error) {
				publish(state.tasks, 'error');
				throw error;
			}
		});
	}

	function edit(id: string | undefined, input: AutomationRule) {
		const rule = structuredClone({ ...input, title: input.title.trim(), prompt: input.prompt.trim() });
		return serialize(async () => {
			const tasks = ready();
			const previous = id ? taskAt(id) : undefined;
			if (previous?.running || previous && previous.rule.kind !== rule.kind) throw new Error('Automation task cannot be edited');
			const now = clock();
			const unchanged = sameSchedule(previous?.rule, rule);
			const [issue] = ruleIssues(rule, now, !unchanged);
			if (issue) throw new Error(issue);
			const anchor = unchanged && previous ? previous.anchor : now;
			const nextAt = rule.kind === 'scheduled' ? unchanged ? previous?.nextAt : occurrence(rule.schedule, anchor, now) : undefined;
			const task: AutomationTask = previous ? {
				...previous, rule, anchor, nextAt,
				// Editing a finished scheduled task changes its rule. It remains finished until explicitly copied.
				...(previous.rule.target !== rule.target && { reusedConversation: undefined }),
			} : { id: randomUUID(), rule, status: 'active', anchor, nextAt, queuedAt: now, runs: [] };
			await persist(previous ? replace(task) : [...tasks, task]);
			return task;
		});
	}

	function change(id: string, action: 'pause' | 'resume' | 'cancel' | 'requeue') {
		return serialize(async () => {
			const task = taskAt(id);
			if (task.running) throw new Error('Automation task is running');
			const now = clock();
			let next: AutomationTask;
			if (action === 'pause' && task.rule.kind === 'scheduled' && task.status === 'active') {
				next = { ...task, status: 'paused', nextAt: undefined };
			} else if (action === 'resume' && task.rule.kind === 'scheduled' && task.status === 'paused') {
				const nextAt = occurrence(task.rule.schedule, task.anchor, now);
				next = { ...task, status: nextAt === undefined ? 'ended' : 'active', nextAt, endedAt: nextAt === undefined ? now : undefined };
			} else if (action === 'cancel' && task.rule.kind === 'idle' && task.status === 'active') {
				next = { ...task, status: 'ended', endedAt: now, cancelled: true };
			} else if (action === 'requeue' && task.rule.kind === 'idle' && task.status === 'ended') {
				next = { ...task, status: 'active', queuedAt: now, endedAt: undefined, cancelled: undefined };
			} else throw new Error('Automation task has changed');
			await persist(replace(next));
			return next;
		});
	}

	function remove(id: string) {
		return serialize(async () => {
			taskAt(id);
			await persist(state.tasks.filter(item => item.id !== id));
			const taskId = inFlight.get(id)?.taskId;
			if (taskId) await sessions.cancel(taskId);
		});
	}

	function clearEnded(ids: readonly string[]) {
		return serialize(async () => {
			const tasks = ready();
			await persist(tasks.filter(task => task.status !== 'ended' || !ids.includes(task.id)));
		});
	}

	async function claim(id?: string): Promise<true | undefined> {
		if (disposed || state.status !== 'ready') {
			if (id) throw new Error('Automation is busy or unavailable');
			return;
		}
		const now = clock();
		const selected = id ? taskAt(id) : undefined;
		if (selected && (selected.running || selected.rule.kind !== 'scheduled' || selected.status === 'ended')) throw new Error('Automation task cannot run');
		const scheduled = state.tasks.filter(task => task.status === 'active' && !task.running && task.rule.kind === 'scheduled'
			&& task.nextAt !== undefined && task.nextAt <= now).sort((a, b) => a.nextAt! - b.nextAt!);
		const idleState = { now, lastInput, busy: inFlight.size > 0 || sessions.isBusy() };
		const idle = state.tasks.filter(task => task.status === 'active' && !task.running && task.rule.kind === 'idle' && !idleWait(task, idleState))
			.sort((a, b) => a.queuedAt - b.queuedAt);
		const options = selected ? [selected] : [...scheduled, ...idle];
		for (const task of options) {
			const { rule } = task;
			const target = rule.target === 'reuse' ? task.reusedConversation : rule.target === 'conversation' ? rule.conversationId : undefined;
			if (target && sessions.isBusy(target)) {
				if (id) throw new Error('Target conversation is busy');
				continue;
			}
			const rows = target ? await sessions.listConversations() : [];
			if (disposed) return;
			if (rule.kind === 'idle' && idleWait(task, { now: clock(), lastInput, busy: sessions.isBusy() })) continue;
			const existing = rows.find(row => row.id === target);
			const unavailable = (rule.target === 'conversation' && !existing) || existing?.archived || existing?.kind;
			const conversationId = unavailable ? undefined : existing?.id ?? await sessions.createConversation(false);
			const startedAt = clock();
			if (disposed || rule.kind === 'idle' && idleWait(task, { now: startedAt, lastInput, busy: sessions.isBusy() })) return;
			const due = task.status === 'active' && rule.kind === 'scheduled' && task.nextAt !== undefined && task.nextAt <= startedAt;
			const scheduledFor = due && rule.kind === 'scheduled' ? Math.max(task.nextAt!, occurrence(rule.schedule, task.anchor, startedAt, true) ?? 0) : undefined;
			// A manual run before the scheduled time leaves recurring schedules intact. An active one-shot is consumed.
			const nextAt = rule.kind !== 'scheduled' ? undefined : due ? occurrence(rule.schedule, task.anchor, startedAt)
				: rule.schedule.frequency === 'once' && task.status === 'active' ? undefined : task.nextAt;
			const run = { id: randomUUID(), startedAt, scheduledFor, conversationId };
			const next = { ...task, running: run, nextAt, reusedConversation: rule.target === 'reuse' ? conversationId : task.reusedConversation };
			const flight: InFlight = {};
			inFlight.set(task.id, flight);
			try { await persist(replace(next)); }
			catch (error) { inFlight.delete(task.id); throw error; }
			if (disposed) { inFlight.delete(task.id); return; }
			if (conversationId && sessions.isBusy(conversationId) || rule.kind === 'idle'
				&& idleWait(task, { now: clock(), lastInput, busy: sessions.isBusy() })) {
				try { await persist(replace(task)); }
				finally { inFlight.delete(task.id); }
				if (id) throw new Error('Target conversation is busy');
				return;
			}
			void execute(task, run, flight, existing !== undefined);
			return true;
		}
		return undefined;
	}

	async function execute(task: AutomationTask, started: AutomationRun, flight: InFlight, requireExistingConversation: boolean) {
		const run: AutomationRun = { ...started, ok: false };
		try {
			if (!run.conversationId) {
				run.failure = 'conversation';
			} else {
				const { rule } = task;
				const request = { conversationId: run.conversationId, refs: [], instruction: rule.prompt };
				const submitted = sessions.submit(request, {}, undefined, {
					model: rule.model, executionMode: rule.mode, rememberConversation: false, requireExistingConversation,
				});
				flight.taskId = submitted.taskId;
				const result = await submitted.result;
				const usage = runUsage(result);
				run.ok = result.status === 'done' || result.status === 'file-changes-done';
				run.failure = run.ok ? undefined : result.status === 'interrupted' ? 'interrupted' : 'failed';
				run.error = result.error;
				run.steps = result.turn;
				run.tokens = usage?.total ?? usage?.partial?.total?.value;
				run.partialUsage = usage?.total === undefined && run.tokens !== undefined;
			}
		} catch (error) {
			run.failure = 'failed';
			run.error = error instanceof Error ? error.message : String(error);
		}
		run.finishedAt = clock();
		try {
			if (run.conversationId && !(await sessions.listConversations()).some(row => row.id === run.conversationId)) run.conversationId = undefined;
		} catch { /* The conversation link can still be used if listing was temporarily unavailable. */ }
		await serialize(async () => {
			const current = state.tasks.find(item => item.id === task.id && item.running?.id === run.id);
			try {
				if (!disposed && current) {
					finishing.set(task.id, run);
					await flushResults();
				}
			} catch (error) {
				publish(state.tasks, 'error');
				console.error('Scribe Ai automation could not save its result', error);
			} finally {
				inFlight.delete(task.id);
			}
		});
	}

	async function tick() {
		if (disposed || state.status !== 'ready') return;
		publish();
		await serialize(async () => {
			try { await claim(); }
			catch (error) {
				publish(state.tasks, 'error');
				throw error;
			}
		});
	}

	return {
		snapshot: () => state,
		subscribe(this: void, listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
		activity() { lastInput = clock(); },
		offerDraft(draft: AutomationRule) { state = { ...state, draft }; publish(); },
		takeDraft() { state = { ...state, draft: undefined }; publish(); },
		load, tick, edit, change, remove, clearEnded,
		run: (id: string) => serialize(() => claim(id)),
		dispose() { disposed = true; listeners.clear(); },
	};
}

export type AutomationService = ReturnType<typeof createAutomationService>;
