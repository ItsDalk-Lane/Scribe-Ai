import { latestTaskList } from '../../tools/chatTaskTools';
import type { Message, RunContext } from '../../types';
import { checkpointAnchor } from './promptContext';
import { promptMessage, type PromptSection } from './promptXml';

type List = Awaited<ReturnType<typeof latestTaskList>> & { remaining?: number };
type Update = { after: number; message: Message };
type Delivery = { base: PromptSection; latest: List; updates: Update[] };

export async function boundedTaskList(store: NonNullable<RunContext['chatTasks']>): Promise<List> {
	const { batch, tasks } = await latestTaskList(store);
	const brief = tasks.slice(0, 24);
	while (brief.length && Buffer.byteLength(JSON.stringify(brief)) > 4_096) brief.pop();
	return { batch, tasks: brief, ...(brief.length < tasks.length && { remaining: tasks.length - brief.length }) };
}

export function fullTaskList(list: List): PromptSection {
	return { tag: 'reference-material', text: 'Shared task list for this conversation\n' + JSON.stringify(list) };
}

function change(previous: List, next: List): PromptSection | undefined {
	if (previous.batch !== next.batch) return fullTaskList(next);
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
	return { tag: 'reference-material', text: 'Shared task list update (updated by id; removed lists IDs removed from the current list)\n'
		+ JSON.stringify({ batch: next.batch, ...(updated.length && { updated }), ...(old.size && { removed: [...old.keys()] }),
			...(previous.remaining !== next.remaining && { remaining: next.remaining ?? 0 }) }) };
}

/** 只在一次运行内重放。重开、压缩或放不下完整增量链时，用当前有界清单重新开始。 */
export function placeTaskList(previous: Delivery | undefined, latest: List, outgoing: Message[], messages: Message[],
	after: number, remainingRoom: () => number, size: (message: Message) => number): Delivery {
	const current = fullTaskList(latest);
	const first = outgoing[0]!;
	const at = messages.indexOf(first);
	let base = current;
	let updates: Update[] = [];
	if (previous && at >= 0) {
		const delta = change(previous.latest, latest);
		const proposed = delta ? [...previous.updates, { after, message: promptMessage(delta) }] : previous.updates;
		if (proposed.length) {
			const positions = new Map(messages.map((message, index) => [message, index]));
			const anchors = proposed.map(update => positions.get(outgoing[checkpointAnchor(outgoing, update.after) - 1]!) ?? -1);
			const required = proposed.reduce((sum, update) => sum + size(update.message), size(promptMessage(previous.base)));
			if (required <= remainingRoom() && anchors.every((index, i) => index >= at && (!i || index > anchors[i - 1]!))) {
				base = previous.base;
				updates = proposed;
				for (let i = proposed.length - 1; i >= 0; i--) messages.splice(anchors[i]! + 1, 0, proposed[i]!.message);
			}
		}
	}
	if (at >= 0) {
		outgoing[0] = messages[at] = { ...first, promptSections: [...first.promptSections ?? [], base] };
	}
	return { base, latest, updates };
}
