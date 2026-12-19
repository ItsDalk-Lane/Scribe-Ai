import { Buffer } from 'node:buffer';
import type { Message, SavedRun, TaskRequest } from '../../types';

export interface ChatConstraint {
	key: string;
	kind: 'rule' | 'pending';
	text: string;
	taskId: string;
}

const named = /^(约定|规则|纠正|待决|已决|撤销约定|取消约定)\s*(?:\[|【)([^\]】\r\n]{1,32})(?:\]|】)\s*[：:]?\s*(.*)$/u;
const lasting = /^(?:(?:我们)?(?:先)?约定[：:]|本(?:次)?对话(?:里|中)?[，：:]|今后|以后|从现在(?:起|开始)|接下来都|(?:from now on|throughout this conversation)\b)/iu;
const sensitive = /(?:密码|密钥|验证码|访问令牌|password|secret|api[_ -]?key|bearer\s)/iu;

export function chatConstraints(runs: readonly SavedRun[], current: TaskRequest, taskId: string, messages: readonly Message[]): ChatConstraint[] {
	const active = new Map<string, ChatConstraint>();
	const add = (text: string, id: string) => {
		let fence: string | undefined;
		for (const raw of text.split(/\r?\n/u)) {
			const mark = /^ {0,3}(`{3,}|~{3,})/u.exec(raw)?.[1];
			if (mark && (!fence || mark[0] === fence[0] && mark.length >= fence.length)) {
				fence = fence ? undefined : mark;
				continue;
			}
			if (fence) continue;
			const line = raw.trim();
			if (!line || Buffer.byteLength(line) > 320 || sensitive.test(line)) continue;
			const match = named.exec(line);
			if (!match && !lasting.test(line)) continue;
			const [, action, label, body] = match ?? [];
			const kind = action === '待决' || action === '已决' ? 'pending' : 'rule';
			const key = `${kind}:${label ?? line}`;
			const remove = action === '已决' || action === '撤销约定' || action === '取消约定';
			if (remove) active.delete(key);
			else if (!match || body) {
				active.delete(key);
				active.set(key, { kind, key, text: match ? `${label}：${body}` : line, taskId: id });
			}
		}
	};
	const record = (request: TaskRequest, id: string, history: readonly Message[]) => {
		if (request.selection || request.conversationSource || request.subagentNotice) return;
		if (!request.subagentCallerTaskId) add(request.instruction, id);
		for (const message of history) {
			if (message.role === 'user' && message.steerAt !== undefined && !message.conversationSource && !message.subagentActivity) {
				add(message.taskPrompt ? message.content.slice(0, message.taskPrompt.instruction) : message.content, id);
			}
		}
	};
	for (const run of runs) record(run.request, run.state.taskId, run.state.messages);
	for (const item of current.inheritedConstraints ?? []) active.set(item.key, item);
	record(current, taskId, messages);
	// UTF-8 bytes provide a conservative ceiling for the active projection, including provenance labels.
	let room = 420;
	const selected: ChatConstraint[] = [];
	for (const item of [...active.values()].reverse()) {
		const size = Buffer.byteLength(constraintLine(item)) + 1;
		if (size > room) continue;
		room -= size;
		selected.unshift(item);
	}
	return selected;
}

function constraintLine({ kind, taskId, text }: ChatConstraint): string {
	return `${kind === 'pending' ? 'Pending' : 'Constraint'} ${text} (${taskId})`;
}

export function constraintReminder(items: readonly ChatConstraint[]): string | undefined {
	return items.length ? 'User constraints (pending items are not yet authorized)\n' + items.map(constraintLine).join('\n') : undefined;
}
