import { Buffer } from 'node:buffer';
import type { Message, SavedRun } from '../types';
import { isSteeringMessage } from '../runtime/continuationText';
import { stripGoalReport } from '../orchestration/chatGoal';
import { stripPlanMarkers } from '../orchestration/chatPlan';

const heading = '# Conversation history · ';
const legacyHeading = '# 历史对话 · ';
const omitted = '… (showing only recent conversation excerpts)\n\n';
const maxBytes = 8_000;

function userText({ content, skillInputLength }: Message): string {
	return content.slice(0, skillInputLength)
		.replace(/\n\n(?:Quoted conversation excerpts \(reference only\)|聊天中选中的引文（仅供参考）)\n\[[^\r\n]*\]$/u, '')
		.replace(/\n\n(?:References for this task: |本次任务的资料引用：)\[[^\r\n]*\]$/u, '')
		.trim();
}

function* recentMessages(runs: readonly SavedRun[], vaultRoot?: string) {
	for (let index = runs.length - 1; index >= 0; index--) {
		const { request, state: { messages } } = runs[index]!;
		const instruction = request.instruction.trim();
		const workspace = request.workspace?.mode === 'directory' ? request.workspace.path : vaultRoot;
		const origin = workspace ? `Source workspace ${workspace}\n` : '';
		const firstUser = messages.findIndex((message) => message.role === 'user' && !message.subagentActivity
			&& !message.local && !isSteeringMessage(message));
		for (let position = messages.length - 1; position >= 0; position--) {
			const message = messages[position]!;
			const { role, content, incomplete, local, subagentActivity } = message;
			if (incomplete || local || subagentActivity || (role !== 'user' && role !== 'assistant')) continue;
			if (position === firstUser && request.goalContext) continue;
			const body = role === 'user' ? userText(message)
				: stripPlanMarkers(stripGoalReport(content)).trim();
			if (body && !(position === firstUser && body === instruction)) yield { role, body: origin + body };
		}
		if (instruction) yield { role: 'user' as const, body: origin + instruction };
	}
}

function tail(text: string, limit: number): string {
	if (limit <= 0) return '';
	const bytes = Buffer.from(text.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, ''));
	let start = Math.max(0, bytes.length - limit);
	// 截取点移到下一个完整字符，避免在表情或中文字符的中间切断。
	while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
	return bytes.toString('utf8', start);
}

export function conversationReference(title: string, runs: readonly SavedRun[], vaultRoot?: string): string | undefined {
	const name = title.replace(/\s+/gu, ' ').trim().slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '');
	const prefix = `${heading}${name || 'Untitled conversation'}\n\n`;
	const blocks: string[] = [];
	let remaining = maxBytes - Buffer.byteLength(prefix + omitted);
	let truncated = false;
	for (const { role, body } of recentMessages(runs, vaultRoot)) {
		const label = role === 'user' ? 'User: ' : 'Assistant: ';
		const gap = blocks.length ? 2 : 0;
		const size = Buffer.byteLength(label + body) + gap;
		if (size > remaining) {
			const end = tail(body, remaining - gap - Buffer.byteLength(label + '…'));
			if (end) blocks.push(label + '…' + end);
			truncated = true;
			break;
		}
		blocks.push(label + body);
		remaining -= size;
	}
	if (blocks.length) return prefix + (truncated ? omitted : '') + blocks.reverse().join('\n\n');
	return undefined;
}

export function conversationReferenceTitle(quote: string): string | undefined {
	const matched = quote.startsWith(heading) ? heading : quote.startsWith(legacyHeading) ? legacyHeading : undefined;
	if (!matched) return;
	const end = quote.indexOf('\n\n', matched.length);
	return end > matched.length ? quote.slice(matched.length, end) : undefined;
}
