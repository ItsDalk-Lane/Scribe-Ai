import { conversationPreview, conversationPreviewLimit, latestConversationReply } from './conversationReply';
import type { ApprovalResult, ExecutionMode, RunEvent, RunObserver, RunState, SavedRun, TaskRequest, ToolApproval } from '../types';
import { emptyExecution, updateExecution } from '../interaction/context';
import type { ChatExecution } from '../interaction/context';

type Listener = () => void;
type ModeListener = (conversationId: string, taskId: string, mode: ExecutionMode) => void;
export interface BackgroundConversation {
	id: string;
	source: string;
	title: string;
	taskId?: string;
	request: TaskRequest;
	model: SavedRun['model'];
	execution: ChatExecution;
	approval?: ToolApproval & { id: number; createdAt: number; decide(result: ApprovalResult): void };
}
type Receipt = { id: string; title: string; status: 'accepted' | 'delivered' | 'undelivered'; reason?: string };

export function createConversationActivity() {
	const listeners = new Set<Listener>();
	const indexListeners = new Set<(id: string, sideRecords: boolean, deleted: boolean) => void>();
	const replyListeners = new Set<Listener>();
	const modeListeners = new Set<ModeListener>();
	const deletionListeners = new Set<(id: string) => void>();
	const viewers = new Map<string, number>();
	const background = new Map<string, BackgroundConversation>();
	const receipts = new Map<string, Receipt[]>();
	const replies = new Map<string, { saved?: string; draftId?: string; draft?: string }>();
	let version = 0;
	let indexVersion = 0;
	let groupVersion = 0;
	let lastChanged: string | undefined;
	let lastSideChange = 0;
	function indexChanged(id?: string, sideRecords = false, deleted = false) {
		if (sideRecords) lastSideChange = indexVersion + 1;
		lastChanged = id;
		indexVersion++;
		if (id === undefined) groupVersion++;
		else for (const listener of indexListeners) {
			try { listener(id, sideRecords, deleted); }
			catch { /* 一个窗口的刷新失败不能打断其他窗口或已经落盘的操作。 */ }
		}
		changed();
	}
	function changed() {
		version++;
		for (const listener of listeners) listener();
	}
	function route(id: string, source: string) {
		return viewers.has(id) ? id : source;
	}
	return {
		changed,
		modeChanged(id: string, taskId: string, mode: ExecutionMode) {
			for (const listener of modeListeners) listener(id, taskId, mode);
		},
		subscribeModes(listener: ModeListener) {
			modeListeners.add(listener);
			return () => { modeListeners.delete(listener); };
		},
		indexChanged,
		groupRevision: () => groupVersion,
		subscribeIndex(listener: (id: string, sideRecords: boolean, deleted: boolean) => void) {
			indexListeners.add(listener);
			return () => { indexListeners.delete(listener); };
		},
		sideRecordsChangedSince: (revision: number, id: string) => revision < lastSideChange
			&& (revision !== indexVersion - 1 || lastChanged === id),
		changedSince: (revision: number) => revision === indexVersion - 1 ? lastChanged : undefined,
		subscribeDeletions(listener: (id: string) => void) {
			deletionListeners.add(listener);
			return () => { deletionListeners.delete(listener); };
		},
		conversationDeleted(id: string) {
			for (const listener of deletionListeners) listener(id);
			receipts.delete(id);
			indexChanged(id, false, true);
		},
		indexRevision: () => indexVersion,
		reply: (id: string) => {
			const item = replies.get(id);
			return item?.draft?.trim() ? conversationPreview(item.draft) : item?.saved;
		},
		subscribeReplies(this: void, listener: Listener) {
			replyListeners.add(listener);
			return () => { replyListeners.delete(listener); };
		},
		forgetReply: (id: string) => {
			if (replies.delete(id)) for (const listener of replyListeners) listener();
		},
		observeReply(id: string, event: RunEvent) {
			const previous = replies.get(id);
			let next: typeof previous;
			if (event.type === 'state') {
				const saved = latestConversationReply(event.state.messages) ?? previous?.saved;
				next = { saved };
			} else if (event.type === 'text-delta') {
				const draft = previous?.draftId === event.messageId ? previous.draft ?? '' : '';
				next = { saved: previous?.saved, draftId: event.messageId, draft: (draft + event.text).trimStart().slice(0, conversationPreviewLimit + 1) };
			} else if (event.type === 'model-retry' && previous?.draftId === event.messageId) {
				next = { saved: previous.saved };
			} else return;
			if (next.saved !== previous?.saved || next.draft !== previous?.draft || next.draftId !== previous?.draftId) {
				replies.delete(id);
				replies.set(id, next);
				if (replies.size > 64) {
					const oldest = replies.keys().next().value;
					if (oldest) replies.delete(oldest);
				}
				for (const listener of replyListeners) listener();
			}
			if (event.type === 'state') changed();
		},
		revision: () => version,
		subscribe(this: void, listener: Listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		present(id: string) {
			viewers.set(id, (viewers.get(id) ?? 0) + 1);
			changed();
			return () => {
				const count = viewers.get(id) ?? 0;
				if (count <= 1) viewers.delete(id);
				else viewers.set(id, count - 1);
				changed();
			};
		},
		activeRun: (id: string) => background.get(id),
		visible: (id: string) => [...background.values()].filter((item) => route(item.id, item.source) === id),
		receipts: (id: string) => receipts.get(id) ?? [],
		delivery(source: string, id: string, title: string, delivered: Promise<void>) {
			const item: Receipt = { id, title, status: 'accepted' };
			receipts.set(source, [...(receipts.get(source) ?? []).slice(-19), item]);
			changed();
			void delivered.then(() => { item.status = 'delivered'; }, (error: unknown) => {
				item.status = 'undelivered';
				item.reason = error instanceof Error ? error.message : String(error);
			}).finally(changed);
		},
		start(id: string, source: string, title: string, request: TaskRequest, model: SavedRun['model'], taskId?: string) {
			const run: BackgroundConversation = { id, source, title, request, model, taskId, execution: emptyExecution };
			background.set(id, run);
			changed();
			const onEvent = (event: RunEvent) => {
				run.execution = updateExecution(run.execution, event);
				changed();
			};
			const observer: RunObserver = {
				onEvent,
				approve: (approval, signal) => {
					if (signal.aborted || run.approval) return Promise.resolve({ allow: false });
					return new Promise((resolve) => {
						const stop = () => decide({ allow: false });
						const decide = (result: ApprovalResult) => {
							if (run.approval?.decide !== decide) return;
							delete run.approval;
							signal.removeEventListener('abort', stop);
							resolve(signal.aborted ? { allow: false } : result);
							changed();
						};
						run.approval = { ...approval, id: version, createdAt: Date.now(), decide };
						signal.addEventListener('abort', stop, { once: true });
						changed();
					});
				},
			};
			return { observer, finish(state?: RunState) {
				run.approval?.decide({ allow: false });
				if (state) onEvent({ type: 'state', state });
				if (background.get(id) === run) background.delete(id);
				indexChanged(id);
			} };
		},
	};
}

export type ConversationActivity = ReturnType<typeof createConversationActivity>;
