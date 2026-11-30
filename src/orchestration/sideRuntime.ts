import type { ConversationEntry, ConversationStore, RunContext } from '../types';
import type { PlanDraft } from '../interaction/chatPlan';
import { planRevision } from '../interaction/chatPlan';
import { ChatTaskBoard } from './storage/chatTasks';

export function createSideRuntime(id: string, parent: string, parentModel?: RunContext['model']) {
	const drafts = new Map<string, PlanDraft>();
	let board = new ChatTaskBoard(id);
	const store: Pick<ConversationStore, 'append' | 'readPlanDraft' | 'savePlanDraft'> = {
		async append(_id, entries) { entries.forEach((entry) => board.observe(entry)); },
		async readPlanDraft(_id, taskId) { return drafts.get(taskId); },
		async savePlanDraft(_id, taskId, draft, expected) {
			const old = drafts.get(taskId);
			if (expected && (!old || planRevision(old.markdown) !== expected)) throw new Error('计划已变化。');
			drafts.set(taskId, draft);
			return draft;
		},
	};
	return { parent, parentModel, store,
		board: () => board,
		change<T>(work: (draft: ChatTaskBoard) => T) {
			const copy = board.copy();
			const result = work(copy);
			board = copy;
			return result;
		},
		observe: (entry: ConversationEntry) => board.observe(entry),
		clear() { drafts.clear(); board = new ChatTaskBoard(id); },
	};
}
