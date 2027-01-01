import { finishGoalRound, parseChatGoal, restoreChatGoal, setGoalWorkClock } from './chatGoal';
import type { ChatGoal, GoalPause, GoalWorkClock } from './chatGoal';
import type { LocalState } from './storage/localState';
import type { ConversationStore, RunState } from '../types';

export type GoalSaveAction = 'create' | 'edit' | 'clear' | 'pause' | 'resume' | 'round';

export type GoalFailure =
	| { kind: 'load' }
	| { kind: 'save'; action: GoalSaveAction };

export interface ChatGoalSnapshot {
	/** 只在定义变更时更换，进度写入不使已打开的编辑框失效。仅限当前会话使用。 */
	definition: symbol | null;
	goal?: ChatGoal;
	ready: boolean;
	working: boolean;
	workClock: GoalWorkClock;
	failure?: GoalFailure;
}

export interface ChatGoalObserverOptions {
	/** 该观察者是否处于打开状态；仅当最后一个打开观察者关闭或卸载时暂停活动目标。 */
	open: boolean;
	/** 该观察者当前是否允许启动下一轮（空闲、无草稿、无排队、模型可用等）。 */
	canContinue: boolean;
	/** 界面提供的单轮执行入口（沿用聊天的审批、流式展示与历史刷新）。 */
	start?: (goal: ChatGoal, controls: { setWorkActive: (active: boolean) => void }) => Promise<RunState | undefined>;
	/** 停止由当前观察者启动的单轮任务。 */
	stop?: (goal: ChatGoal) => void;
	/** 目标定义变化或完成旧记录迁移时的通知。 */
	onDefinitionChange?: () => void;
}

export interface ChatGoalObserverHandle {
	update(patch: Partial<ChatGoalObserverOptions>): void;
	detach(): void;
}

export interface ChatGoalEditDraft {
	objective: string;
	criteria: string[];
}

type ChangeResult = 'saved' | 'stale' | 'save-failed';
type DefinitionChange =
	| { action: 'create'; goal: ChatGoal }
	| { action: 'edit'; draft: ChatGoalEditDraft }
	| { action: 'clear' };

export interface ChatGoalScheduler {
	snapshot(conversationId: string): ChatGoalSnapshot;
	subscribe(conversationId: string, listener: () => void): () => void;
	attach(conversationId: string, options: ChatGoalObserverOptions): ChatGoalObserverHandle;
	create(conversationId: string, goal: ChatGoal, expected?: symbol | null): Promise<boolean>;
	edit(conversationId: string, draft: ChatGoalEditDraft, expected: symbol): Promise<ChangeResult>;
	clear(conversationId: string, expected: symbol): Promise<boolean>;
	pause(conversationId: string, reason: GoalPause): Promise<boolean>;
	resume(conversationId: string): Promise<boolean>;
	nudge(conversationId: string): void;
	forget(conversationId: string): void;
	dispose(): void;
}

export interface CreateChatGoalSchedulerOptions {
	store: Pick<ConversationStore, 'loadGoal' | 'saveGoal'>;
	localState?: Pick<LocalState, 'restoreGoal'>;
	canStart?: (conversationId: string) => boolean;
	onDefinitionChanged?: (conversationId: string) => void;
	now?: () => number;
}

const emptyClock: GoalWorkClock = Object.freeze({ workedMs: 0 });
const emptySnapshot: ChatGoalSnapshot = Object.freeze({
	definition: null,
	ready: false,
	working: false,
	workClock: emptyClock,
});

interface ActiveRound {
	started: ChatGoal;
	stop?: ChatGoalObserverOptions['stop'];
}

interface ConversationGoalState {
	id: string;
	key: string;
	ready: boolean;
	committed?: ChatGoal;
	goal?: ChatGoal;
	workClock: GoalWorkClock;
	failure?: GoalFailure;
	activeRound?: ActiveRound;
	/** 暂停立即作废本轮结果，必须等执行退出后才能启动新一轮。 */
	inFlight: boolean;
	queue?: Promise<void>;
	scheduleQueued: boolean;
	listeners: Set<() => void>;
	observers: Set<ChatGoalObserverOptions>;
	snapshot: ChatGoalSnapshot;
}

function pausedAfterSaveFailure(committed: ChatGoal | undefined, action: GoalSaveAction, pauseReason?: GoalPause): ChatGoal | undefined {
	if (!committed || committed.status !== 'active') return committed;
	return { ...committed, status: 'paused', reason: action === 'pause' && pauseReason ? pauseReason : 'failed' };
}

export function createChatGoalScheduler(options: CreateChatGoalSchedulerOptions): ChatGoalScheduler {
	const { store, localState, canStart, onDefinitionChanged, now = () => performance.now() } = options;
	const entries = new Map<string, ConversationGoalState>();
	let disposed = false;

	function getEntry(conversationId: string): ConversationGoalState {
		const key = conversationId.toLowerCase();
		let entry = entries.get(key);
		if (!entry) {
			entry = {
				id: conversationId,
				key,
				ready: false,
				workClock: emptyClock,
				inFlight: false,
				scheduleQueued: false,
				listeners: new Set(),
				observers: new Set(),
				snapshot: emptySnapshot,
			};
			entries.set(key, entry);
		}
		return entry;
	}

	function live(entry: ConversationGoalState): boolean {
		return !disposed && entries.get(entry.key) === entry;
	}

	function prune(entry: ConversationGoalState) {
		if (entry.observers.size > 0 || entry.listeners.size > 0) return;
		if (entry.inFlight || entry.queue) return;
		if (entries.get(entry.key) === entry) entries.delete(entry.key);
	}

	function publish(entry: ConversationGoalState, definitionChanged = false) {
		const previous = definitionChanged ? null : entry.snapshot.definition;
		entry.snapshot = {
			definition: entry.goal ? previous ?? Symbol() : null,
			...(entry.goal && { goal: entry.goal }),
			ready: entry.ready,
			working: Boolean(entry.activeRound),
			workClock: entry.workClock,
			...(entry.failure && { failure: entry.failure }),
		};
		for (const listener of [...entry.listeners]) listener();
	}

	function notifyDefinitionChanged(entry: ConversationGoalState) {
		if (!live(entry)) return;
		onDefinitionChanged?.(entry.id);
		for (const observer of [...entry.observers]) observer.onDefinitionChange?.();
	}

	function setWorkActiveFor(entry: ConversationGoalState, round: ActiveRound, active: boolean) {
		if (!live(entry) || entry.activeRound !== round || entry.failure) return;
		const nextClock = setGoalWorkClock(entry.workClock, active, now());
		if (entry.workClock.workedMs === nextClock.workedMs && entry.workClock.startedAt === nextClock.startedAt) return;
		entry.workClock = nextClock;
		publish(entry);
	}

	function sealWork(entry: ConversationGoalState, value: ChatGoal): ChatGoal {
		entry.workClock = setGoalWorkClock(entry.workClock, false, now());
		return { ...value, workedMs: entry.workClock.workedMs };
	}

	function stopActiveRound(entry: ConversationGoalState) {
		const round = entry.activeRound;
		if (!round) return;
		entry.activeRound = undefined;
		entry.workClock = setGoalWorkClock(entry.workClock, false, now());
		publish(entry);
		try { round.stop?.(round.started); }
		catch { /* 停止旧轮次失败时仍按新版本隔离其迟到结果。 */ }
	}

	function hasOpenObserver(entry: ConversationGoalState): boolean {
		for (const observer of entry.observers) {
			if (observer.open) return true;
		}
		return false;
	}

	async function enqueue<T>(entry: ConversationGoalState, task: () => Promise<T>): Promise<T> {
		// 无在途写入时立即开始恢复。先登记本次操作，让同步通知触发的写入也排到它之后。
		const previous = entry.queue;
		let release!: () => void;
		const current = new Promise<void>(resolve => { release = resolve; });
		entry.queue = current;
		try {
			if (previous) await previous;
			return await task();
		} finally {
			if (entry.queue === current) entry.queue = undefined;
			release();
			prune(entry);
			if (!entry.queue && !entry.inFlight && entry.goal?.status === 'active') schedule(entry);
		}
	}

	async function hydrate(entry: ConversationGoalState): Promise<boolean> {
		if (!live(entry)) return false;
		if (entry.ready) return true;
		try {
			const restored = localState
				? await localState.restoreGoal(store, entry.id)
				: { goal: restoreChatGoal(await store.loadGoal(entry.id)), migrated: false };
			if (!live(entry)) return false;
			entry.committed = restored.goal;
			entry.goal = restored.goal;
			entry.ready = true;
			entry.failure = undefined;
			entry.workClock = { workedMs: restored.goal?.workedMs ?? 0 };
			publish(entry);
			if (restored.migrated) notifyDefinitionChanged(entry);
			return true;
		} catch {
			if (!live(entry)) return false;
			entry.ready = false;
			entry.failure = { kind: 'load' };
			publish(entry);
			return false;
		}
	}

	async function persist(entry: ConversationGoalState, action: GoalSaveAction, next: ChatGoal | undefined, pauseReason?: GoalPause): Promise<boolean> {
		if (!live(entry)) return false;
		try {
			await store.saveGoal(entry.id, next ?? null);
			entry.committed = next;
			if (!live(entry)) return false;
			entry.goal = next;
			entry.ready = true;
			entry.failure = undefined;
			entry.workClock = { workedMs: next?.workedMs ?? 0 };
			publish(entry, action === 'create' || action === 'edit' || action === 'clear');
			return true;
		} catch {
			if (!live(entry)) return false;
			const paused = pausedAfterSaveFailure(entry.committed, action, pauseReason);
			entry.goal = paused;
			entry.workClock = { workedMs: paused?.workedMs ?? 0 };
			entry.failure = { kind: 'save', action };
			publish(entry);
			return false;
		}
	}

	function schedule(entry: ConversationGoalState) {
		if (!live(entry) || entry.scheduleQueued) return;
		entry.scheduleQueued = true;
		queueMicrotask(() => {
			entry.scheduleQueued = false;
			void runNext(entry);
		});
	}

	async function runNext(entry: ConversationGoalState) {
		if (!live(entry) || !entry.ready || entry.failure || entry.inFlight || entry.queue) return;
		const current = entry.goal;
		if (current?.status !== 'active' || canStart?.(entry.id) === false) return;
		const observer = [...entry.observers].find(item => item.open && item.canContinue && item.start);
		if (!observer?.start) return;

		// 先占用这一轮，再通知所有界面。暂停、关闭或替换目标会解除绑定，旧回调随即失效。
		const round: ActiveRound = {
			started: { ...current, usedRounds: current.usedRounds + 1, totalRounds: current.totalRounds + 1 },
			stop: observer.stop,
		};
		entry.activeRound = round;
		entry.inFlight = true;
		publish(entry);
		try {
			if (entry.activeRound !== round) return;
			let result: RunState | undefined;
			try {
				result = await observer.start(round.started, {
					setWorkActive: active => setWorkActiveFor(entry, round, active),
				});
			} catch {
				// 任务异常时暂停，具体错误保留在聊天记录。
			}
			if (!live(entry) || entry.activeRound !== round) return;
			round.stop = undefined;
			// 任务记录先写完，验收进度再按对话串行保存。两次等待后均复核同一轮。
			await enqueue(entry, async () => {
				if (!live(entry) || entry.activeRound !== round || entry.goal !== current || !hasOpenObserver(entry)) return;
				const sealed = sealWork(entry, result ? round.started : current);
				await persist(entry, 'round', finishGoalRound(sealed, result, result?.goalReview));
			});
		} finally {
			entry.inFlight = false;
			if (entry.activeRound === round) {
				entry.activeRound = undefined;
				publish(entry);
			}
			prune(entry);
			if (entry.goal?.status === 'active') schedule(entry);
		}
	}

	function pauseEntry(entry: ConversationGoalState, reason: GoalPause): Promise<boolean> {
		if (!live(entry)) return Promise.resolve(false);
		const mayBeActive = entry.goal?.status === 'active' || entry.queue;
		if (!mayBeActive) {
			prune(entry);
			return Promise.resolve(entry.goal?.status !== 'active');
		}
		stopActiveRound(entry);
		return enqueue(entry, async () => {
			if (!live(entry)) return false;
			const current = entry.goal;
			if (!current || current.status !== 'active') return true;
			return persist(entry, 'pause', { ...sealWork(entry, current), status: 'paused', reason }, reason);
		});
	}

	async function changeDefinition(id: string, expected: symbol | null, change: DefinitionChange): Promise<ChangeResult> {
		const entry = entries.get(id.toLowerCase());
		if (!entry) return 'stale';
		return enqueue(entry, async (): Promise<ChangeResult> => {
			// 在前一笔写入结束后复核。另一视图即使只改了验收条件，旧确认框也不能覆盖它。
			if (!live(entry) || !entry.ready || entry.snapshot.definition !== expected) return 'stale';
			let next: ChatGoal | undefined;
			if (change.action === 'create') {
				next = parseChatGoal(change.goal);
			} else if (change.action === 'edit') {
				const latest = entry.goal;
				if (!latest) return 'stale';
				const { draft } = change;
				const sameObjective = latest.objective === draft.objective;
				const sameCriteria = JSON.stringify(latest.criteria ?? [latest.objective]) === JSON.stringify(draft.criteria);
				next = parseChatGoal({
					...latest, ...draft, status: 'paused', reason: 'manual',
					...(!sameObjective && { skillMentions: undefined }),
					...((!sameObjective || !sameCriteria) && { evidence: undefined, progress: undefined, plan: undefined }),
				});
			}
			if (!next && change.action !== 'clear') throw new Error('目标记录格式无效。');
			stopActiveRound(entry);
			if (change.action === 'edit' && next) next = sealWork(entry, next);
			if (!await persist(entry, change.action, next)) return 'save-failed';
			notifyDefinitionChanged(entry);
			return 'saved';
		});
	}

	return {
		snapshot(conversationId) {
			return entries.get(conversationId.toLowerCase())?.snapshot ?? emptySnapshot;
		},
		subscribe(conversationId, listener) {
			const entry = getEntry(conversationId);
			entry.listeners.add(listener);
			return () => {
				entry.listeners.delete(listener);
				prune(entry);
			};
		},
		attach(conversationId, observerOptions) {
			const entry = getEntry(conversationId);
			const observer = { ...observerOptions };
			entry.observers.add(observer);
			if (!entry.ready && !entry.queue) void enqueue(entry, () => hydrate(entry));
			else if (observer.open && observer.canContinue) schedule(entry);

			let detached = false;
			return {
				update(patch) {
					if (detached || !live(entry)) return;
					const wasOpen = hasOpenObserver(entry);
					Object.assign(observer, patch);
					const isOpen = hasOpenObserver(entry);
					if (wasOpen && !isOpen) void pauseEntry(entry, 'closed');
					else if (isOpen && observer.open && observer.canContinue) schedule(entry);
				},
				detach() {
					if (detached) return;
					detached = true;
					const wasOpen = hasOpenObserver(entry);
					entry.observers.delete(observer);
					if (!live(entry)) return;
					const isOpen = hasOpenObserver(entry);
					if (wasOpen && !isOpen) void pauseEntry(entry, 'closed');
					else if (isOpen) schedule(entry);
					prune(entry);
				},
			};
		},
		async create(conversationId, goal, expected = null) {
			return await changeDefinition(conversationId, expected, { action: 'create', goal }) === 'saved';
		},
		edit(conversationId, draft, expected) {
			return changeDefinition(conversationId, expected, { action: 'edit', draft });
		},
		async clear(conversationId, expected) {
			return await changeDefinition(conversationId, expected, { action: 'clear' }) === 'saved';
		},
		pause(conversationId, reason) {
			const entry = entries.get(conversationId.toLowerCase());
			if (!entry) return Promise.resolve(!disposed);
			return pauseEntry(entry, reason);
		},
		resume(conversationId) {
			if (disposed) return Promise.resolve(false);
			const entry = getEntry(conversationId);
			if (!live(entry)) return Promise.resolve(false);
			return enqueue(entry, async () => {
				if (!live(entry)) return false;
				if (!entry.ready && entry.failure?.kind !== 'load' && !await hydrate(entry)) return false;
				const current = entry.goal;
				if (!entry.ready || !current) return false;
				if (current.status !== 'paused') return true;
				return persist(entry, 'resume', {
					...current,
					criteria: current.criteria ?? [current.objective],
					status: 'active',
					usedRounds: 0,
					reason: undefined,
				});
			});
		},
		nudge(conversationId) {
			const entry = entries.get(conversationId.toLowerCase());
			if (entry) schedule(entry);
		},
		forget(conversationId) {
			const key = conversationId.toLowerCase();
			const entry = entries.get(key);
			if (!entry) return;
			entries.delete(key);
			stopActiveRound(entry);
			entry.committed = undefined;
			entry.goal = undefined;
			entry.ready = false;
			entry.failure = undefined;
			entry.workClock = emptyClock;
			publish(entry);
			entry.listeners.clear();
			entry.observers.clear();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			for (const entry of entries.values()) {
				stopActiveRound(entry);
				const pausedNow = entry.goal?.status === 'active'
					? { ...sealWork(entry, entry.goal), status: 'paused' as const, reason: 'closed' as const }
					: undefined;
				if (pausedNow) {
					entry.goal = pausedNow;
					publish(entry);
				}
				if (pausedNow || entry.queue) {
					void (entry.queue ?? Promise.resolve()).then(async () => {
						if (entry.committed?.status !== 'active') return;
						await store.saveGoal(entry.id, { ...sealWork(entry, entry.committed), status: 'paused', reason: 'closed' });
					}).catch(() => {});
				}
				entry.listeners.clear();
				entry.observers.clear();
			}
			entries.clear();
		},
	};
}
