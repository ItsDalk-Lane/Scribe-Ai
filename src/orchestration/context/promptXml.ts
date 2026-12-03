import type { Message } from '../../types';

const tags = [
	'system-prompt', 'project-context', 'session-context', 'system-reminder', 'project-rules',
	'skill-instructions', 'approved-plan', 'memory-index', 'reference-material',
	'available-skills', 'available-subagents', 'mcp-context', 'session-snapshot',
	'user-request', 'selected-material', 'quoted-conversation', 'goal-context',
	'subagent-assignment', 'subagent-notice', 'subagent-state', 'collaboration-update',
] as const;

/** 注入段落的来源：哪个文件的哪个版本。指纹按正文算，可据此判断是否同一版。 */
/** kind 说明 path identify 的是什么：真实文件，还是记忆库／MCP 服务器／技能库这类非单文件来源。 */
export interface PromptSource {
	kind?: 'file' | 'memory' | 'mcp' | 'skill' | 'runtime';
	path: string;
	fingerprint: string;
	mtimeMs?: number;
	version?: string;
}

/** 一段正文可能由多个来源拼成（如同时选用多个技能）；sources 逐条列出，正文本身不变。 */
export type PromptSection = {
	tag: Exclude<(typeof tags)[number], 'system-prompt'>;
	text: string;
	scopePath?: string;
	messageIndex?: number;
	source?: PromptSource;
	sources?: PromptSource[];
};
export const matchedMemoryPrefix = '本轮匹配的记忆索引\n';
const reserved = new RegExp(`<(?=\\/?(?:${tags.join('|')})(?:[\\s/>]|$))`, 'giu');

export function xmlText(text: string): string {
	return text.replace(/\p{Cc}/gu, (character) => '\t\n\r'.includes(character) ? character : '\uFFFD')
		.replace(/[\uD800-\uDFFF\uFFFE\uFFFF]/gu, '\uFFFD')
		.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function systemXml(sections: Record<string, string>, literalSection?: string): string {
	return '<system-prompt>\n' + Object.entries(sections)
		.map(([tag, value]) => `<${tag}>\n${tag === literalSection
			? '<![CDATA[\n' + value.replaceAll(']]>', ']]]]><![CDATA[>') + '\n]]>'
			: xmlText(value)}\n</${tag}>`).join('\n') + '\n</system-prompt>';
}

export function neutralizePromptTags(text: string): string {
	return text.replace(reserved, '&lt;');
}

export function promptText(message: Message): string {
	const { content, taskPrompt } = message;
	const sections: PromptSection[] = [];
	if (taskPrompt && message.role === 'user') {
		const { instruction, references, quotes, assignment, notice, approvedPlan } = taskPrompt;
		const referenceEnd = instruction + references;
		const quoteEnd = referenceEnd + quotes;
		sections.push({ tag: notice ? 'subagent-notice' : assignment ? 'subagent-assignment' : 'user-request', text: content.slice(0, approvedPlan?.[0] ?? instruction) });
		if (references) sections.push({ tag: 'selected-material', text: content.slice(instruction, referenceEnd).trimStart() });
		if (quotes) sections.push({ tag: 'quoted-conversation', text: content.slice(referenceEnd, quoteEnd).trimStart() });
		if (quoteEnd < content.length) sections.push({ tag: 'goal-context', text: content.slice(quoteEnd).trimStart() });
		if (approvedPlan) sections.push({ tag: 'approved-plan', text: content.slice(approvedPlan[1], instruction) });
	}
	if (message.conversationSource && message.role === 'user') {
		const source = message.conversationSource;
		sections.push({ tag: 'reference-material', text: JSON.stringify({ sourceConversation: source.conversationId, title: source.title, sideChat: source.sideChat }) });
	}
	sections.push(...message.promptSections ?? []);
	const blocks = sections.filter(({ tag, text }) => typeof text === 'string' && tags.slice(1).includes(tag))
		.map(({ tag, text }) => `<${tag}>\n${xmlText(text)}\n</${tag}>`);
	return [taskPrompt && message.role === 'user' ? '' : neutralizePromptTags(content), ...blocks].filter(Boolean).join('\n\n');
}

export function promptMessage(...promptSections: PromptSection[]): Message {
	return { role: 'user', content: '', promptSections };
}
