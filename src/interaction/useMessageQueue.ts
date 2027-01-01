import { randomUUID } from 'node:crypto';
import { useRef, useState } from 'react';
import type { ConversationStore, QueuedMessage, QueuedModelDestination, SessionController, TaskRequest } from '../types';
import { uiText } from './uiText';
import type { SkillDraft } from './components/skillMentionText';

type QueueRow = QueuedMessage & { pending?: boolean; failed?: boolean };
type QueueView = { rows: QueueRow[]; saving: Promise<void> };
const acceptedSideQuestions = new WeakMap<ConversationStore, Set<string>>();

export function useMessageQueue(
	store: ConversationStore,
	sessions: Pick<SessionController, 'enqueue'>,
	onSaveError: () => void,
	saved: QueuedMessage[] = [],
) {
	const view = useRef<QueueView>({ rows: saved, saving: Promise.resolve() });
	const [rows, setRows] = useState<QueueRow[]>(saved);
	const [paused, setPaused] = useState(Boolean(saved.length));
	const updates = useRef(0);
	const [updating, setUpdating] = useState(false);
	function beginUpdate() {
		updates.current++;
		setUpdating(true);
	}
	function endUpdate() {
		updates.current--;
		if (!updates.current) setUpdating(false);
	}
	function update(owner: QueueView, rows: QueueRow[]) {
		owner.rows = rows;
		if (view.current === owner) setRows(rows);
	}

	function persist(owner: QueueView, row: QueueRow, conversation: Promise<string>) {
		const operation = owner.saving.then(async () => {
			const conversationId = await conversation;
			const message = { id: row.id, request: { ...row.request, conversationId }, destination: row.destination,
				...(row.pdfDestination && { pdfDestination: row.pdfDestination }),
				...(row.fileDestination && { fileDestination: row.fileDestination }) };
			const enqueued = await sessions.enqueue(conversationId, message);
			const saved = await store.getQueued(conversationId).catch(() => [enqueued]);
			update(owner, owner.rows.flatMap((item) => item.id !== row.id ? [item]
				: saved.filter(({ id }) => id === row.id)));
		});
		owner.saving = operation;
		void operation.catch(() => {
			update(owner, owner.rows.map((item) => item.id === row.id ? { ...item, pending: false, failed: true } : item));
			if (view.current === owner) {
				setPaused(true);
				onSaveError();
			}
		});
	}

	return {
		rows,
		paused,
		updating,
		isUpdating: () => updates.current > 0,
		sentToSide: (id: string) => acceptedSideQuestions.get(store)?.has(id) === true,
		pause() { setPaused(true); },
		add(request: TaskRequest, conversation: Promise<string>, destination: QueuedModelDestination, pdfDestination?: QueuedModelDestination,
			fileDestination?: QueuedModelDestination) {
			const owner = view.current;
			const row = { id: randomUUID(), request, destination, ...(pdfDestination && { pdfDestination }),
				...(fileDestination && { fileDestination }), pending: true };
			update(owner, [...owner.rows, row]);
			persist(owner, row, conversation);
		},
		resume(conversation: Promise<string>) {
			const owner = view.current;
			const failed = owner.rows.filter((row) => row.failed);
			if (failed.length) {
				owner.saving = Promise.resolve();
				update(owner, owner.rows.map((row) => row.failed ? { ...row, failed: false, pending: true } : row));
				for (const row of failed) persist(owner, row, conversation);
			}
			setPaused(false);
		},
		remove(messageId: string) {
			const owner = view.current;
			update(owner, owner.rows.filter(({ id }) => id !== messageId));
		},
		async steer(message: QueuedMessage, deliver: () => Promise<void>) {
			const owner = view.current;
			const original = owner.rows;
			beginUpdate();
			update(owner, original.filter(({ id }) => id !== message.id));
			try {
				await deliver();
			} catch (error) {
				// 只有出队未写入时，才让界面重新显示这条仍在磁盘上的消息。
				const saved = await store.getQueued(message.request.conversationId).catch(() => undefined);
				const retained = saved?.find(({ id }) => id === message.id);
				if (retained || !saved) {
					const index = original.findIndex(({ id }) => id === message.id);
					update(owner, [...owner.rows.slice(0, index), retained ?? message, ...owner.rows.slice(index)]);
					if (view.current === owner) setPaused(true);
				}
				throw error;
			} finally {
				endUpdate();
			}
		},
		async reorder(messageIds: string[]) {
			const owner = view.current;
			if (messageIds.length !== owner.rows.length || new Set(messageIds).size !== messageIds.length || messageIds.length < 2) {
				throw new Error(uiText().queueReorderFailed);
			}
			const ordered = messageIds.flatMap((id) => owner.rows.filter((row) => row.id === id));
			if (ordered.length !== owner.rows.length) throw new Error(uiText().queueReorderFailed);
			const conversationId = ordered[0]?.request.conversationId;
			if (!conversationId) throw new Error(uiText().queueReorderFailed);
			const previous = owner.rows;
			update(owner, ordered);
			const operation = owner.saving.catch(() => undefined).then(() => store.reorderQueued(conversationId, messageIds));
			owner.saving = operation.catch(() => undefined);
			try {
				await operation;
			} catch (error) {
				if (view.current === owner) {
					const previousOrder = new Map(previous.map((row, index) => [row.id, index]));
					update(owner, owner.rows.slice().sort((first, second) =>
						(previousOrder.get(first.id) ?? previousOrder.size) - (previousOrder.get(second.id) ?? previousOrder.size)));
				}
				throw error;
			}
		},
		async edit(message: QueuedMessage, { instruction, skillMentions = [] }: SkillDraft) {
			const owner = view.current;
			beginUpdate();
			try {
				await store.editQueued(message.request.conversationId, message.id, instruction, skillMentions);
				update(owner, owner.rows.map((row) => row.id === message.id
					? { ...row, request: { ...row.request, instruction, skillMentions,
						...(row.request.knowledgeLookup ? { knowledgeLookup: { ...row.request.knowledgeLookup, query: instruction.trim() } } : {}) } } : row));
			} finally {
				endUpdate();
			}
		},
		async delete(message: QueuedMessage, transfer?: { ask: () => Promise<void>; beforeRemove: () => void }) {
			const owner = view.current;
			beginUpdate();
			try {
				let accepted = acceptedSideQuestions.get(store);
				if (transfer && !accepted?.has(message.id)) {
					const conversationId = message.request.conversationId;
					await store.append(conversationId, [{ type: 'audit', taskId: message.id,
						audit: { kind: 'side-queue', phase: 'transferred', messageId: message.id, at: Date.now() } }]);
					try { await transfer.ask(); } catch (error) {
						await store.append(conversationId, [{ type: 'audit', taskId: message.id,
							audit: { kind: 'side-queue', phase: 'failed', messageId: message.id, at: Date.now(), reason: String(error) } }]);
						throw error;
					}
					// 侧聊已接收时，保存队列失败后的重试只移除原消息。
					accepted = acceptedSideQuestions.get(store) ?? new Set();
					accepted.add(message.id);
					acceptedSideQuestions.set(store, accepted);
				}
				try {
					if (!transfer || !store.consumeSideQueue) await store.deleteQueued(message.request.conversationId, message.id);
				} catch (cause) {
					if (transfer) throw new Error(uiText().saveFailed);
					throw cause;
				}
				accepted?.delete(message.id);
				if (view.current === owner) transfer?.beforeRemove();
				update(owner, owner.rows.filter(({ id }) => id !== message.id));
			} finally {
				endUpdate();
			}
		},
	};
}
