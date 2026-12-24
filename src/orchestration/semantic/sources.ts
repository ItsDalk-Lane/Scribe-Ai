import { createHash } from 'node:crypto';
import type { ConversationSnapshot } from '../../types';
import type { Candidate, Corpus, Fragment } from './engine';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function redact(text: string) {
	return text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/giu, block => block.replace(/[^\n]/gu, '*'))
		.replace(/(?:(?:(?:\b(?:authorization|api[_-]?key|access[_-]?token|password|secret)\b)|密码|密钥)["']?\s*[:=]\s*["']?(?:Bearer\s+)?[^\s"',;]+|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{14,}|\bBearer\s+[\w.-]{12,})/giu, '[redacted]');
}

export interface Part extends Fragment {
	messageId?: string;
	/** 生成原话标识的稳定种子（不含会话 ID），用于兼容旧版按会话 ID 计算的摘要。 */
	messageSeed?: (string | number | null)[];
	originalId?: string;
	version?: string;
	task?: string;
	message?: number;
	line?: number;
	endLine?: number;
}
export interface Evidence {
	messageId?: string;
	version?: string;
	source: Corpus;
	id: string;
	title: string;
	key: string;
	hash: string;
	heading?: string;
	line?: number;
	endLine?: number;
	task?: string;
	message?: number;
	time?: number;
	role?: Fragment['role'];
	text: string;
	score: number;
	lexical?: number;
	matchedTerms?: number;
	cosine?: number;
	semanticFloor?: number;
	related?: Pick<Part, 'role' | 'time' | 'text' | 'task' | 'message' | 'key' | 'hash' | 'messageId' | 'version'>[];
}

// Short, conservative windows for 512-token Chinese encoders. No UTF-16 half-pairs.
function windows(text: string, size = 320): { start: number; text: string }[] {
	const result = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(text.length, start + size);
		if (end < text.length) {
			const offset = size === 320 ? 175 : Math.floor(size * 0.55);
			const tail = text.slice(start + offset, end);
			const boundary = Math.max(...['\n', '。', '！', '？', '. '].map(c => tail.lastIndexOf(c)));
			if (boundary >= 0) end = start + offset + 1 + boundary;
			if (/[\uDC00-\uDFFF]/u.test(text[end]!)) end--;
		}
		const body = text.slice(start, end).trim();
		if (body) result.push({ start, text: body });
		if (end === text.length) break;
		start = end - Math.min(32, Math.floor(size / 8));
		if (/[\uDC00-\uDFFF]/u.test(text[start]!)) start++;
	}
	return result;
}

export const embeddingText = (part: Fragment) => part.heading ? part.heading + '\n' + part.text : part.text;

export function noteParts(path: string, raw: string, aliases: string[] = [], size = 320): Part[] {
	const lines = redact(raw).split(/\r?\n/u);
	const title = path.replace(/\.md$/iu, '').split('/').pop()!;
	const parts: Part[] = [];
	const headings: string[] = [];
	let buffer: string[] = [], first = 0, fence = '';
	function flush() {
		const block = buffer.join('\n');
		const heading = redact([title, ...aliases.slice(0, 3), ...headings.filter(Boolean)].join(' › ')).slice(0, Math.min(105, Math.floor(size / 3)));
		let line = first + 1, offset = 0;
		for (const chunk of windows(block, size)) {
			line += block.slice(offset, chunk.start).split('\n').length - 1;
			offset = chunk.start;
			const body = chunk.text;
			const actual = line + (block.slice(offset, offset + size).match(/^\s*/u)?.[0].split('\n').length ?? 1) - 1;
			parts.push({ heading, text: body, workspace: '', key: String(parts.length), line: actual,
				endLine: actual + body.split('\n').length - 1, hash: digest(heading + '\n' + body) });
		}
		buffer = [];
	}
	for (const [index, line] of lines.entries()) {
		const header = !fence && /^(#{1,6})\s+(.+)$/u.exec(line);
		if (header) {
			flush();
			headings.length = header[1]!.length - 1;
			headings.push(header[2]!);
		} else if (!fence && (!line.trim() || buffer.length >= 28)) flush();
		const marker = /^ {0,3}(\x60{3,}|~{3,})/u.exec(line)?.[1];
		if (marker) fence = !fence ? marker : marker.startsWith(fence) ? '' : fence;
		if (!buffer.length && !line.trim()) continue;
		if (!buffer.length) first = index;
		buffer.push(line);
	}
	flush();
	return parts;
}

export function chatParts(snapshot: ConversationSnapshot, device: string, size = 320, texts?: Map<string, string>, allowedWorkspaces?: ReadonlySet<string>): Part[] {
	const parts: Part[] = [];
	for (const { state, request } of snapshot.runs) {
		if (request.subagentNotice || request.conversationSource) continue;
		const folder = request.workspace;
		const manualOnly = Boolean(request.selection || request.intent === 'review' || request.goalRound);
		if (folder?.mode === 'directory' && folder.device !== device) continue;
		const workspace = folder?.mode === 'directory' ? digest(folder.path) : '';
		if (allowedWorkspaces && !allowedWorkspaces.has(workspace)) continue;
		const messages: typeof state.messages = state.messages[0]?.role === 'user' ? state.messages
			: [{ role: 'user' as const, content: request.instruction }, ...state.messages];
		for (const [i, message] of messages.entries()) {
			const { role } = message;
			if ((role !== 'user' && role !== 'assistant') || message.conversationSource || message.subagentActivity
				|| message.incomplete || message.progressUpdate || message.local
				|| message.taskPrompt?.notice || message.taskPrompt?.assignment) continue;
			const original = role === 'user' && i === 0 ? request.instruction : message.taskPrompt
				? message.content.slice(0, message.taskPrompt.instruction) : message.content;
			const text = redact(original);
			const version = digest(text);
			const raw = message.rawAssistant;
			const ended = role === 'assistant' ? message.metrics?.endedAt ??
				(raw?.timestamp ? raw.timestamp + Math.max(0, raw.durationMs ?? 0) : undefined) : undefined;
			const time = message.steerAt ?? ended ?? state.createdAt;
			// 原话身份只绑定稳定任务与消息本身，不随对话分叉改变 conversationId 而失效。
			const seed: (string | number | null)[] = [state.taskId, role, message.id || i, message.steerAt ?? state.createdAt ?? null];
			const messageId = digest(JSON.stringify(seed));
			texts?.set(messageId, text);
			for (const chunk of windows(text, size)) {
				const key = JSON.stringify([state.taskId, message.id ?? i, chunk.start]);
				parts.push({ key, messageId, messageSeed: seed, originalId: message.id, version, task: state.taskId, message: i, role, workspace, manualOnly, time,
					text: chunk.text, heading: '', hash: digest(chunk.text) });
			}
		}
	}
	return parts;
}

export const currentDecision = /现在|当前|最新|最后|最终|改成|改为|决定|偏好|我的要求|latest|current|prefer|decid/iu;
export const change = /撤销|取消|不再|改为|改成|以后|从今天|决定|确认|换成|取代|改用|改回|instead|replace|no longer|from now/iu;
export function selectEvidence(hits: Candidate[], data: Map<string, { title: string; parts: Part[] }>, query: string, limit: number) {
	const results: Evidence[] = [];
	const acknowledgement = (part: Part) => part.role === 'assistant' &&
		/^(?:已记(?:下|住|录)(?:了)?|记下了|记住了|收到|好的|ok|got it|noted)[.。！!]*$/iu.test(part.text.trim())
		&& !query.toLowerCase().includes(part.text.trim().replace(/[.。！!]+$/u, '').toLowerCase());
	const seen = new Set<string>();
	const asksUser = currentDecision.test(query) || /我说|我提|我的|我的偏好|i said/iu.test(query);
	const asksAssistant = /你.{0,5}(建议|说|推荐)|your (suggestion|advice)/iu.test(query);
	for (const hit of hits) {
		const doc = data.get(hit.doc);
		if (!doc) continue;
		const index = doc.parts.findIndex(p => p.key === hit.key && p.hash === hit.hash);
		const part = doc.parts[index];
		if (!part || acknowledgement(part)) continue;
		const { key, hash, line, endLine, time, role, text, heading, task, message } = part;
		const identity = role ? [role, task, key, hash].join('/') : hit.doc + hash;
		if (seen.has(identity)) continue;
		seen.add(identity);
		const source = role ? 'chats' : 'notes';
		let score = hit.score;
		if ((asksUser && role === 'user') || (asksAssistant && role === 'assistant')) score *= 1.45;
		if (role === 'user' && currentDecision.test(query) && change.test(text)) score *= 1.45;
		if (role === 'user' && asksUser && !/我问|what did i ask/iu.test(query)) {
			if (/记住|我的偏好|我喜欢|我要求|我习惯|remember|i (?:like|prefer)/iu.test(text) && !/[?？]/u.test(text)) score *= 1.3;
			else if (/[?？]/u.test(text)) score *= 0.78;
		}
		if (text.toLowerCase().includes(query.toLowerCase())) score += 0.013;
		const adjacent = [doc.parts[index - 1], doc.parts[index + 1]];
		const related = role ? adjacent.flatMap(p => p?.workspace === part.workspace && p.task !== undefined && !acknowledgement(p)
			&& (p.task === task || (p.role !== role && (text.length < 65 || p.text.length < 65)))
			? [{ key: p.key, messageId: p.messageId, version: p.version, hash: p.hash, role: p.role, time: p.time, text: p.text, task: p.task, message: p.message }] : []) : undefined;
		results.push({ source, messageId: part.messageId, version: part.version, title: doc.title, id: hit.doc.slice(2), key, hash, line, endLine, time, role, text, heading, task,
			message, related, score, lexical: hit.lexical, matchedTerms: hit.matchedTerms, cosine: hit.cosine, semanticFloor: hit.semanticFloor });
	}
	const counts = new Map<string, number>();
	return results.sort((a, b) => b.score - a.score || (b.time ?? 0) - (a.time ?? 0)).filter(item => {
		// A Markdown heading is already in the breadcrumb of the matching body.
		if (item.source === 'notes' && /^#{1,6}\s+[^\n]+$/u.test(item.text) && results.some(other =>
			other.id === item.id && other.heading === item.heading && !/^#{1,6}\s+[^\n]+$/u.test(other.text))) return false;
		const n = counts.get(item.id) ?? 0;
		counts.set(item.id, n + 1);
		return n < 2;
	}).slice(0, limit);
}


/** 一个原话片段在旧版（带会话 ID）与新版（稳定任务身份）下的全部来源标识。 */
export function sourceMessageIds(part: Part, conversationIds: readonly string[]): string[] {
	const ids = new Set<string>();
	if (part.messageId) ids.add(part.messageId);
	if (part.messageSeed) {
		ids.add(digest(JSON.stringify(part.messageSeed)));
		for (const conversationId of conversationIds) ids.add(digest(JSON.stringify([conversationId, ...part.messageSeed])));
	}
	return [...ids];
}
