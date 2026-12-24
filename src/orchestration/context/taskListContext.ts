import { latestTaskList } from '../../tools/chatTaskTools';
import type { Message, RunContext } from '../../types';
import { checkpointAnchor } from './promptContext';
import { promptMessage, type PromptSection } from './promptXml';
import type { TaskDelivery } from './contextDelivery';

export type TaskListState = Awaited<ReturnType<typeof latestTaskList>> & { remaining?: number };
type List = TaskListState;
type Update = { after: number; section: PromptSection };
/** appended 是这次新追加的增量；restarted 表示这里开始了一条新的增量链。 */
export type PlacedTaskList = TaskDelivery & { appended?: Update; restarted?: true };
/** 增量链的上限；超过就按当前有界清单重新开始。 */
const maxUpdates = 64;

export async function boundedTaskList(store: NonNullable<RunContext['chatTasks']>): Promise<List> {
	const { batch, tasks } = await latestTaskList(store);
	const brief = tasks.slice(0, 24);
	while (brief.length && Buffer.byteLength(JSON.stringify(brief)) > 4_096) brief.pop();
	return { batch, tasks: brief, ...(brief.length < tasks.length && { remaining: tasks.length - brief.length }) };
}

export function fullTaskList(list: List): PromptSection {
	return { tag: 'reference-material', text: 'Shared task list for this conversation\n' + JSON.stringify(list) };
}

const nonEmpty = (list: List) => Boolean(list.tasks.length || list.remaining);
const updateText = (next: List, fields: Record<string, unknown>): PromptSection => ({ tag: 'reference-material',
	text: 'Shared task list update (updated by id; removed lists IDs removed from the current list)\n' + JSON.stringify({ batch: next.batch, ...fields }) });

function change(previous: List, next: List): PromptSection | undefined {
	if (previous.batch !== next.batch) {
		// 批次换了：清单非空就重新给出完整清单；已经清空时只说明移除，不注入空清单。
		return nonEmpty(next) ? fullTaskList(next)
			: previous.tasks.length || previous.remaining !== next.remaining
				? updateText(next, { removed: previous.tasks.map(({ id }) => id), ...(previous.remaining !== next.remaining && { remaining: next.remaining ?? 0 }) })
				: undefined;
	}
	const old = new Map(previous.tasks.map(task => [task.id, task]));
	const updated = [];
	for (const task of next.tasks) {
		const prior = old.get(task.id);
		old.delete(task.id);
		if (!prior) { updated.push(task); continue; }
		const fields: [string, (typeof task)[keyof typeof task]][] = Object.entries(task).filter(([key, value]) =>
			JSON.stringify(prior[key as keyof typeof prior]) !== JSON.stringify(value));
		for (const key of Object.keys(prior)) if (!(key in task)) fields.push([key, undefined]);
		if (fields.length) updated.push({ id: task.id, ...Object.fromEntries(fields.map(([k, v]) => [k, v ?? null])) });
	}
	if (!updated.length && !old.size && previous.remaining === next.remaining) return;
	return updateText(next, { ...(updated.length && { updated }), ...(old.size && { removed: [...old.keys()] }),
		...(previous.remaining !== next.remaining && { remaining: next.remaining ?? 0 }) });
}

/**
 * 空清单不注入；清单只在变化时交付，变化只追加增量，增量跟在它依据的消息与完整工具批次之后。
 * 上一段交付放不下或超出上限时，用当前有界清单重新开始；曾有任务后清空用一条移除增量说明。
 * 跨轮与重启从会话记录接续同一条增量链，不重复也不丢失本轮的更新。
 */
export function placeTaskList(previous: TaskDelivery | undefined, latest: List, outgoing: Message[], messages: Message[],
	after: number, remainingRoom: () => number, size: (message: Message) => number): PlacedTaskList {
	const current = fullTaskList(latest);
	const first = outgoing[0]!;
	const at = messages.indexOf(first);
	if (at < 0) return { latest, updates: [] };
	const delta = previous ? change(previous.latest, latest) : undefined;
	// 原生工具事件紧跟在它依据的回执之后，清单增量排在事件之后：首次发送与进入历史后的次序一致，也不拆开工具批次。
	const boundary = (index: number) => {
		for (let next = messages[index + 1]; index >= 0 && next?.role === 'system' && (next.toolsAdded?.length || next.toolsRemoved?.length);
			index++, next = messages[index + 1]);
		return index;
	};
	// 接不上上一段增量链（放不下、锚点失效或超过上限）时重新开始，并把重新开始明确记下，哪怕这一步什么都不发：
	// 旧增量这一步已不在请求里，不记下的话下一轮回放会把它们带回，发送与回放就对不上。
	// 清单非空只发当前完整清单（组装时已为它留出余量），不附带没有实际插入的增量；清空后只发一条移除说明，仍然为空则什么都不发。
	const restart = (fallback: boolean): PlacedTaskList => nonEmpty(latest)
		? { base: current, latest, updates: [], restarted: true }
		: { latest, updates: [], ...(fallback && { restarted: true as const }),
			...(fallback && delta && { updates: [{ after, section: delta }], appended: { after, section: delta } }) };
	let delivery = restart(Boolean(previous));
	if (previous) {
		const proposed = delta ? [...previous.updates, { after, section: delta }] : previous.updates;
		if (!proposed.length) delivery = { base: previous.base, updates: previous.updates, latest: previous.latest };
		else if (proposed.length <= maxUpdates) {
			const positions = new Map(messages.map((message, index) => [message, index]));
			// 被缩短的回执换成了新对象：按调用编号仍能找到它，增量接着放在缩短后的回执之后。
			const anchors = proposed.map((update) => {
				const anchor = outgoing[checkpointAnchor(outgoing, update.after) - 1]!;
				return boundary(positions.get(anchor) ?? (anchor.toolCallId
					? messages.findIndex((message) => message.role === 'tool' && message.toolCallId === anchor.toolCallId) : -1));
			});
			const required = proposed.reduce((sum, update) => sum + size(promptMessage(update.section)), previous.base ? size(promptMessage(previous.base)) : 0);
			// 锚点相同或递增都可以：倒序插入后，同一位置上的增量仍按发送顺序排列。
			if (required <= remainingRoom() && anchors.every((index, i) => index >= at && (!i || index >= anchors[i - 1]!))) {
				delivery = { base: previous.base, latest, updates: proposed, ...(delta && { appended: { after, section: delta } }) };
				for (let i = proposed.length - 1; i >= 0; i--) messages.splice(anchors[i]! + 1, 0, promptMessage(proposed[i]!.section));
			}
		}
	}
	if (delivery.base) {
		outgoing[0] = messages[at] = { ...first, promptSections: [...first.promptSections ?? [], delivery.base] };
	}
	if (delivery.restarted && delivery.appended) {
		// 清空后重新开始：移除增量跟在本轮提问（连同其后连续的工具回执与工具事件）之后；放不下就不发，只记下重新开始。
		const message = promptMessage(delivery.appended.section);
		const anchor = boundary(messages.indexOf(outgoing[checkpointAnchor(outgoing, after) - 1] ?? first));
		if (anchor >= at && size(message) <= remainingRoom()) messages.splice(anchor + 1, 0, message);
		else delivery = { latest, updates: [], restarted: true };
	}
	return delivery;
}
