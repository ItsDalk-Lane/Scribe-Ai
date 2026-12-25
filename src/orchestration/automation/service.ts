import { automationPrompt } from "./templatePrompt";
import { isInVaultFolder, isVisibleVaultRelativePath } from '../vaultPaths';
import { noteReceipt, type NoteRule, type NoteSummaries, type SummaryNote } from './noteSummary';
import { randomUUID } from 'node:crypto';
import { runUsage } from '../../interaction/chatMetrics';
import type { SessionController } from '../../types';
import { readStoredJson, writeStoredJson } from '../storage/jsonFile';
import { inIdleWindow, localDay, minute, occurrence, ruleIssues, sameSchedule, type AutomationRule } from './rules';
import { hookDefaults, hookFileEvent, hookHourlyLimit, matchesHook, type HookEvent } from './hookRules';

export interface AutomationRun {
	id: string;
	startedAt: number;
	finishedAt?: number;
	scheduledFor?: number;
	notePath?: string;
	noteReceipt?: string;
	conversationId?: string;
	ok?: boolean;
	failure?: 'interrupted' | 'failed' | 'conversation';
	error?: string;
	tokens?: number;
	partialUsage?: boolean;
	steps?: number;
	hookTrigger?: HookEvent['trigger'];
	outputPath?: string;
	rewriteId?: string;
	draft?: boolean;
	response?: string;
	incomplete?: boolean;
}

export type HookRule = Extract<AutomationRule, { kind: 'hook' }>;
export type HookResult = Pick<AutomationRun, 'outputPath' | 'rewriteId' | 'draft' | 'response' | 'tokens' | 'partialUsage' | 'steps' | 'incomplete' | 'error'>;
export interface HookExecutor {
	validate(rule: HookRule): void;
	ownsOutput?(path: string, id: string): Promise<boolean>;
	readProperties?(path: string): Promise<Record<string, unknown> | undefined>;
	run(rule: HookRule, id: string, event: HookEvent, signal: AbortSignal): Promise<HookResult>;
}

interface HookRuntime {
	running: AutomationRun[];
	fires: number[];
	lastFire: Record<string, number>;
	failures: number;
	pausedBy?: 'loop' | 'failures';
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
	hookRuntime?: HookRuntime;
}

export function automationRunning(task: AutomationTask): boolean {
	return !!task.running || !!task.hookRuntime?.running.length;
}

type State = { status: 'loading' | 'ready' | 'error'; tasks: AutomationTask[]; now: number; lastInput: number; busy: boolean };
type Sessions = Pick<SessionController, 'isBusy' | 'listConversations' | 'createConversation' | 'submit' | 'cancel'>;
type NoteTask = AutomationTask & { rule: NoteRule };
type InFlight = { taskId?: string; note?: { path: string; controller: AbortController } };
const previousSummaryTitles = new Map([
	['笔记摘要', '生命周期钩子'], ['保存笔记时更新摘要', '生命周期钩子'], ['保存笔记时跟新摘要', '生命周期钩子'],
	['筆記摘要', '生命週期鉤子'], ['儲存筆記時更新摘要', '生命週期鉤子'],
	['Note summary', 'Lifecycle hook'], ['Update note summaries on save', 'Lifecycle hook'],
]);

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
	path, sign, sessions, notes, hooks, onAutoPause, scheduleHook, clock = Date.now,
}: { path: string; sign: (value: string) => string; sessions: Sessions; notes?: NoteSummaries; hooks?: HookExecutor;
	onAutoPause?: (task: AutomationTask) => void; scheduleHook?: (run: () => void, delay: number) => () => void; clock?: () => number }) {
	let state: State = { status: 'loading', tasks: [], now: clock(), lastInput: clock(), busy: false };
	let lastInput = state.lastInput;
	let writes = Promise.resolve();
	let disposed = false;
	const inFlight = new Map<string, InFlight>();
	const pendingNotes = new Map<string, { taskId: string; due: number }>();
	const pendingHooks = new Map<string, { taskId: string; event: HookEvent; due: number }>();
	const hookFlights = new Map<string, { taskId: string; key: string; controller: AbortController }>();
	let cancelHookTimer: (() => void) | undefined;
	const finishing = new Map<string, AutomationRun>();
	const listeners = new Set<() => void>();
	const signature = (version: number, tasks: AutomationTask[]) => sign(JSON.stringify({ version, tasks }));

	function publish(tasks = state.tasks, status = state.status) {
		state = { ...state, tasks, status, now: clock(), lastInput, busy: sessions.isBusy()
			|| tasks.some(task => !!task.hookRuntime?.running.length) };
		for (const listener of listeners) listener();
	}
	function serialize<T>(work: () => Promise<T>): Promise<T> {
		const next = writes.then(work);
		writes = next.then(() => {}, () => {});
		return next;
	}
	async function persist(tasks: AutomationTask[]) {
		await writeStoredJson(path, { version: 2, tasks, signature: signature(2, tasks) });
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
			: task.rule.kind === 'scheduled' && task.nextAt === undefined && task.status !== 'paused';
		return { ...task, running: undefined, runs: [run, ...task.runs],
			...(ended && { status: 'ended' as const, endedAt: run.finishedAt }) };
	}
	function finishHook(task: AutomationTask, run: AutomationRun): AutomationTask {
		const runtime = task.hookRuntime!;
		const failures = run.failure === 'interrupted' ? runtime.failures : run.ok ? 0 : runtime.failures + 1;
		const pausedBy = runtime.pausedBy ?? (failures >= 3 ? 'failures' : undefined);
		return { ...task, runs: [run, ...task.runs], status: pausedBy ? 'paused' : task.status,
			hookRuntime: { ...runtime, running: runtime.running.filter(item => item.id !== run.id), failures, pausedBy } };
	}
	async function flushResults() {
		if (!finishing.size) return;
		const paused: AutomationTask[] = [];
		await persist(state.tasks.map(task => {
			const run = task.running && finishing.get(task.running.id);
			let next = run ? finishTask(task, run) : task;
			for (const started of task.hookRuntime?.running ?? []) {
				const result = finishing.get(started.id);
				if (result) next = finishHook(next, result);
			}
			if (!task.hookRuntime?.pausedBy && next.hookRuntime?.pausedBy) paused.push(next);
			return next;
		}));
		finishing.clear();
		for (const task of paused) {
			dropPending(task.id);
			onAutoPause?.(task);
		}
	}
	function load() {
		return serialize(async () => {
			if (disposed || state.status === 'ready') return;
			if (finishing.size) return flushResults();
			publish(state.tasks, 'loading');
			try {
				const saved = await readStoredJson(path) as { version?: unknown; tasks?: AutomationTask[]; signature?: unknown } | undefined;
				if (saved !== undefined && ((saved?.version !== 1 && saved?.version !== 2)
					|| !Array.isArray(saved.tasks) || saved.signature !== signature(saved.version, saved.tasks))) {
					throw new Error('Invalid or unsigned automation data');
				}
				const tasks = saved?.tasks ?? [];
				if (disposed) return;
				if (saved?.version === 1 || tasks.some(automationRunning)) {
					// A process can exit after dispatch but before logging the result. Never replay that occurrence.
					const rows = tasks.some(task => task.running?.conversationId) ? await sessions.listConversations() : [];
					await persist(tasks.map(task => {
						const run = task.running;
						let next = task;
						if (saved?.version === 1 && task.rule.kind === 'note' && previousSummaryTitles.has(task.rule.title)) {
							next = { ...task, rule: { ...task.rule, title: previousSummaryTitles.get(task.rule.title)! } };
						}
						if (run) {
							const conversationId = rows.some(row => row.id === run.conversationId) ? run.conversationId : undefined;
							next = finishTask(next, { ...run, conversationId, finishedAt: clock(), ok: false, failure: 'interrupted' });
						}
						for (const started of task.hookRuntime?.running ?? []) {
							next = finishHook(next, { ...started, finishedAt: clock(), ok: false, failure: 'interrupted' });
						}
						return next;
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
			if (previous?.running || previous && previous.rule.kind !== rule.kind
				&& !(previous.rule.kind === 'note' && rule.kind === 'hook')) throw new Error('Automation task cannot be edited');
			const now = clock();
			const unchanged = sameSchedule(previous?.rule, rule);
			const [issue] = ruleIssues(rule, now, !unchanged);
			if (issue) throw new Error(issue);
			if (rule.kind === 'note' && !notes?.hasFolder(rule.folder)) throw new Error('folder');
			if (rule.kind === 'hook') hooks?.validate(rule);
			const anchor = unchanged && previous ? previous.anchor : now;
			const nextAt = rule.kind === 'scheduled' ? unchanged ? previous?.nextAt : occurrence(rule.schedule, anchor, now) : undefined;
			const task: AutomationTask = previous ? {
				...previous, rule, anchor, nextAt,
				// Editing a finished scheduled task changes its rule. It remains finished until explicitly copied.
				...(previous.rule.target !== rule.target && { reusedConversation: undefined }),
			} : { id: randomUUID(), rule, status: rule.kind === 'hook' ? 'paused' : 'active', anchor, nextAt, queuedAt: now, runs: [] };
			await persist(previous ? replace(task) : [...tasks, task]);
			if (previous) dropPending(previous.id);
			return task;
		});
	}

	function change(id: string, action: 'pause' | 'resume' | 'cancel' | 'requeue') {
		return serialize(async () => {
			const task = taskAt(id);
			if (task.running) throw new Error('Automation task is running');
			const now = clock();
			let next: AutomationTask;
			if (action === 'pause' && task.rule.kind !== 'idle' && task.status === 'active') {
				next = { ...task, status: 'paused', nextAt: undefined };
			} else if (action === 'resume' && (task.rule.kind === 'note' || task.rule.kind === 'hook') && task.status === 'paused') {
				const runtime = task.hookRuntime;
				next = { ...task, status: 'active', hookRuntime: runtime?.pausedBy
					? { ...runtime, failures: 0, fires: [], lastFire: {}, pausedBy: undefined } : runtime };
			} else if (action === 'resume' && task.rule.kind === 'scheduled' && task.status === 'paused') {
				const nextAt = occurrence(task.rule.schedule, task.anchor, now);
				next = { ...task, status: nextAt === undefined ? 'ended' : 'active', nextAt, endedAt: nextAt === undefined ? now : undefined };
			} else if (action === 'cancel' && task.rule.kind === 'idle' && task.status === 'active') {
				next = { ...task, status: 'ended', endedAt: now, cancelled: true };
			} else if (action === 'requeue' && task.rule.kind === 'idle' && task.status === 'ended') {
				next = { ...task, status: 'active', queuedAt: now, endedAt: undefined, cancelled: undefined };
			} else throw new Error('Automation task has changed');
			await persist(replace(next));
			if (action === 'pause') dropPending(id);
			return next;
		});
	}

	function remove(id: string) {
		return serialize(async () => {
			taskAt(id);
			await persist(state.tasks.filter(item => item.id !== id));
			dropPending(id);
			for (const flight of hookFlights.values()) if (flight.taskId === id) flight.controller.abort();
			inFlight.get(id)?.note?.controller.abort();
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
		const idleState = { now, lastInput, busy: inFlight.size > 0 || hookFlights.size > 0 || sessions.isBusy() };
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
			const rows = target ? await sessions.listConversations(target) : [];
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

	function dropPending(id: string) {
		for (const [path, pending] of pendingNotes) if (pending.taskId === id) pendingNotes.delete(path);
		for (const [key, pending] of pendingHooks) if (pending.taskId === id) pendingHooks.delete(key);
		armHookTimer();
	}

	function noteTask(path: string) {
		// Where folders overlap, the closest active rule owns the one shared summary property.
		return state.tasks.filter((task): task is NoteTask => task.status === 'active' && task.rule.kind === 'note'
			&& isInVaultFolder(task.rule.folder, path)).sort((a, b) => b.rule.folder.length - a.rule.folder.length)[0];
	}

	function noteChanged(path: string) {
		if (disposed || !notes || !isVisibleVaultRelativePath(path) || !/\.md$/iu.test(path)) return;
		const task = noteTask(path);
		if (task) pendingNotes.set(path, { taskId: task.id, due: clock() + 2_000 });
	}

	function forgetNote(path: string) {
		for (const key of pendingNotes.keys()) if (isInVaultFolder(path, key)) pendingNotes.delete(key);
		for (const flight of inFlight.values()) if (flight.note && isInVaultFolder(path, flight.note.path)) flight.note.controller.abort();
	}

	async function claimNotes() {
		if (!notes || disposed) return;
		for (const [path, pending] of pendingNotes) {
			if (pending.due > clock()) continue;
			const task = noteTask(path);
			if (!task || task.id !== pending.taskId) { pendingNotes.delete(path); continue; }
			if (task.running) continue;
			const rule = task.rule;
			let note: SummaryNote | undefined;
			let readError: unknown;
			try { note = await notes.read(path); } catch (error) { readError = error; }
			if (disposed || pendingNotes.get(path) !== pending) continue;
			if (!readError && (!note || !note.body.trim() && !note.summary
				|| task.runs.find(run => run.ok && run.notePath === path)?.noteReceipt === noteReceipt(note.body, note.summary, rule))) {
				pendingNotes.delete(path);
				continue;
			}
			const run: AutomationRun = { id: randomUUID(), startedAt: clock(), notePath: path };
			const controller = new AbortController();
			inFlight.set(task.id, { note: { path, controller } });
			try { await persist(replace({ ...task, running: run })); }
			catch (error) { inFlight.delete(task.id); throw error; }
			if (pendingNotes.get(path) === pending) pendingNotes.delete(path);
			void executeNote(task, run, controller.signal, note, readError);
		}
	}

	async function executeNote(task: NoteTask, started: AutomationRun,
		signal: AbortSignal, note: SummaryNote | undefined, readError: unknown) {
		const run: AutomationRun = { ...started, ok: false };
		try {
			signal.throwIfAborted();
			if (!note) throw readError;
			const result = note.body.trim() ? await notes!.generate(note.body, task.rule, signal) : { summary: '' };
			run.tokens = result.tokens;
			signal.throwIfAborted();
			await note.write(result.summary, signal);
			run.noteReceipt = noteReceipt(note.body, result.summary, task.rule);
			run.ok = true;
		} catch (error) {
			run.failure = signal.aborted ? 'interrupted' : 'failed';
			run.error = error instanceof Error ? error.message : String(error);
		}
		run.finishedAt = clock();
		await saveResult(task, run);
	}

	function armHookTimer() {
		cancelHookTimer?.();
		cancelHookTimer = undefined;
		if (!scheduleHook || disposed || state.status !== 'ready' || !pendingHooks.size) return;
		let due = Infinity;
		for (const pending of pendingHooks.values()) due = Math.min(due, pending.due);
		cancelHookTimer = scheduleHook(() => {
			void serialize(drainHooks).catch(console.error);
		}, Math.max(0, due - clock()));
	}

	function eligibleHook(task: AutomationTask): task is AutomationTask & { rule: HookRule } {
		return task.status === 'active' && task.rule.kind === 'hook' && !task.hookRuntime?.pausedBy;
	}

	function receiveHook(event: HookEvent) {
		if (disposed || state.status !== 'ready' || !hooks) return;
		if (hookFileEvent(event) && !isVisibleVaultRelativePath(event.path)) return;
		const now = clock();
		for (const task of state.tasks) {
			if (!eligibleHook(task) || !matchesHook(task.rule.hook, event, !hooks.readProperties || event.trigger === 'file-deleted')) continue;
			if (hookFileEvent(event) && event.frontmatter?.hook === task.id) continue;
			const path = hookFileEvent(event) ? event.path : ':agent-turn';
			const key = JSON.stringify([task.id, path]);
			if ([...hookFlights.values()].some(flight => flight.key === key)) continue;
			const lastFire = task.hookRuntime?.lastFire[path];
			if (lastFire !== undefined && now - lastFire < (task.rule.hook.cooldownMs ?? hookDefaults.cooldownMs)) continue;
			const previous = pendingHooks.get(key)?.event;
			const merged = !hookFileEvent(event) && previous && !hookFileEvent(previous)
				? { ...event, turnCount: previous.turnCount + event.turnCount,
					turn: { ...event.turn, toolCallCount: previous.turn.toolCallCount + event.turn.toolCallCount } } : event;
			pendingHooks.set(key, { taskId: task.id, event: merged, due: now + (task.rule.hook.debounceMs ?? hookDefaults.debounceMs) });
		}
		armHookTimer();
	}

	async function drainHooks() {
		if (disposed || state.status !== 'ready') return;
		try {
			for (const [key, pending] of pendingHooks) {
				const now = clock();
				if (pending.due > now) continue;
				const task = state.tasks.find(item => item.id === pending.taskId);
				if (!task || !eligibleHook(task)) { pendingHooks.delete(key); continue; }
				const { hook } = task.rule;
				const { event } = pending;
				if (hookFileEvent(event) && event.trigger !== 'file-deleted' && hook.action === 'agent-task' && hooks?.ownsOutput) {
					const own = await hooks.ownsOutput(event.path, task.id);
					if (disposed || pendingHooks.get(key) !== pending) continue;
					if (own) { pendingHooks.delete(key); continue; }
				}
				if (hookFileEvent(event) && event.trigger !== 'file-deleted' && hooks?.readProperties
					&& hook.frontmatterFilter && Object.keys(hook.frontmatterFilter).length) {
					const frontmatter = await hooks.readProperties(event.path);
					if (disposed || pendingHooks.get(key) !== pending) continue;
					if (frontmatter?.hook === task.id || !matchesHook(hook, { ...event, frontmatter })) { pendingHooks.delete(key); continue; }
				}
				const runtime: HookRuntime = task.hookRuntime ?? { running: [], fires: [], lastFire: {}, failures: 0 };
				const fires = runtime.fires.filter(at => now - at < 60 * minute);
				if (fires.filter(at => now - at < minute).length >= 5) {
					const paused = { ...task, status: 'paused' as const, hookRuntime: { ...runtime, pausedBy: 'loop' as const } };
					await persist(replace(paused));
					dropPending(task.id);
					onAutoPause?.(paused);
					continue;
				}
				const hourly = hookHourlyLimit(hook);
				if (hourly && fires.length >= hourly) { pendingHooks.delete(key); continue; }
				const path = hookFileEvent(event) ? event.path : undefined;
				const started: AutomationRun = { id: randomUUID(), startedAt: now, hookTrigger: event.trigger, notePath: path };
				const cooldown = hook.cooldownMs ?? hookDefaults.cooldownMs;
				const lastFire = Object.fromEntries(Object.entries(runtime.lastFire).filter(([, at]) => now - at < cooldown));
				const controller = new AbortController();
				hookFlights.set(started.id, { taskId: task.id, key, controller });
				try {
					await persist(replace({ ...task, hookRuntime: { ...runtime, running: [...runtime.running, started],
						fires: [...fires, now], lastFire: { ...lastFire, [path ?? ':agent-turn']: now } } }));
				} catch (error) {
					hookFlights.delete(started.id);
					throw error;
				}
				pendingHooks.delete(key);
				void executeHook(task, task.rule, started, event, controller.signal);
			}
		} catch (error) {
			publish(state.tasks, 'error');
			throw error;
		} finally { armHookTimer(); }
	}

	async function executeHook(task: AutomationTask, rule: HookRule, started: AutomationRun, event: HookEvent, signal: AbortSignal) {
		const run: AutomationRun = { ...started, ok: false };
		try {
			signal.throwIfAborted();
			Object.assign(run, await hooks!.run(rule, task.id, event, signal));
			signal.throwIfAborted();
			run.ok = true;
		} catch (error) {
			run.failure = signal.aborted ? 'interrupted' : 'failed';
			run.error = error instanceof Error ? error.message : String(error);
		}
		run.finishedAt = clock();
		await saveResult(task, run);
	}

	async function execute(task: AutomationTask, started: AutomationRun, flight: InFlight, requireExistingConversation: boolean) {
		const run: AutomationRun = { ...started, ok: false };
		try {
			if (!run.conversationId) {
				run.failure = 'conversation';
			} else {
				const { rule } = task;
				const request = { conversationId: run.conversationId, refs: [], instruction: automationPrompt(rule), automation: true as const };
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
			if (run.conversationId && !(await sessions.listConversations(run.conversationId)).some(row => row.id === run.conversationId)) run.conversationId = undefined;
		} catch { /* The conversation link can still be used if listing was temporarily unavailable. */ }
		await saveResult(task, run);
	}

	async function saveResult(task: AutomationTask, run: AutomationRun) {
		await serialize(async () => {
			const current = state.tasks.find(item => item.id === task.id
				&& (item.running?.id === run.id || item.hookRuntime?.running.some(started => started.id === run.id)));
			try {
				if (!disposed && current) {
					finishing.set(run.id, run);
					await flushResults();
				}
			} catch (error) {
				publish(state.tasks, 'error');
				console.error('Scribe Ai automation could not save its result', error);
			} finally {
				if (run.hookTrigger) hookFlights.delete(run.id);
				else inFlight.delete(task.id);
			}
		});
	}

	async function tick() {
		if (disposed || state.status !== 'ready') return;
		publish();
		await serialize(async () => {
			try { await claim(); await claimNotes(); await drainHooks(); }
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
		load, tick, edit, change, remove, clearEnded, noteChanged, forgetNote, receiveHook,
		run: (id: string) => serialize(() => claim(id)),
		dispose() {
			disposed = true;
			pendingNotes.clear();
			pendingHooks.clear();
			cancelHookTimer?.();
			cancelHookTimer = undefined;
			for (const flight of hookFlights.values()) flight.controller.abort();
			for (const flight of inFlight.values()) flight.note?.controller.abort();
			listeners.clear();
		},
	};
}

export type AutomationService = ReturnType<typeof createAutomationService>;
