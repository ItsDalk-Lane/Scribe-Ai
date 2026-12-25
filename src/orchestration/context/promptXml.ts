import { Buffer } from 'node:buffer';
import type { Message } from '../../types';

const tags = [
	'system-prompt', 'project-context', 'session-context', 'system-reminder', 'project-rules',
	'skill-instructions', 'approved-plan', 'memory-index', 'reference-material',
	'available-skills', 'available-subagents', 'mcp-context', 'session-snapshot',
	'user-request', 'selected-material', 'quoted-conversation', 'goal-context',
	'subagent-assignment', 'subagent-notice', 'subagent-state', 'collaboration-update',
	'resident_memory', 'recalled_memory',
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
	/** 作为子标签内嵌的受控段落（目前只有 <memories>），正文统一转义后渲染。 */
	nested?: { tag: 'memories'; text: string }[];
	scopePath?: string;
	messageIndex?: number;
	source?: PromptSource;
	sources?: PromptSource[];
	/** 技能目录逐项元数据（与 text 的每一行同序）：稳定身份与版本指纹，用于逐项冻结与复核。 */
	catalog?: { id: string; version: string; projectScoped?: boolean }[];
};
export const matchedMemoryPrefix = 'Matched memory index for this turn\n';
const reserved = new RegExp(`<(?=\\/?(?:${tags.join('|')})(?:[\\s/>]|$))`, 'giu');

export function xmlText(text: string): string {
	if (!/[&<>\p{Cc}\uD800-\uDFFF\uFFFE\uFFFF]/u.test(text)) return text;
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
	return text.includes('<') ? text.replace(reserved, '&lt;') : text;
}

function plainText(message: Message) {
	return !message.promptSections?.length && (message.role !== 'user' || (!message.taskPrompt && !message.conversationSource));
}

/** 原文中的保留标签把一个 < 换为 &lt;，恰好多三个 ASCII 字节，JSON 转义与此无交集。 */
function tagExpansion(text: string): number {
	if (!text.includes('<')) return 0;
	let extra = 0;
	while (reserved.test(text)) extra += 3;
	return extra;
}

const entities = /[&<>]/g;

function taskTag({ assignment, notice }: NonNullable<Message['taskPrompt']>): PromptSection['tag'] {
	return notice ? 'subagent-notice' : assignment ? 'subagent-assignment' : 'user-request';
}

function xmlExpansion(tag: PromptSection['tag'], text: string): number | undefined {
	// 需要处理控制字符或非法码元时，交给正式渲染逻辑。
	if (/[\p{Cc}\uD800-\uDFFF\uFFFE\uFFFF]/u.test(text)) return;
	let expansion = 0;
	while (entities.test(text)) expansion += text[entities.lastIndex - 1] === '&' ? 4 : 3;
	// 标签各出现两次，换行计入 JSON 转义后的字节数。
	return expansion + 2 * Buffer.byteLength(tag) + '<>\\n\\n</>'.length;
}

/** 统计正文之外的字节。单段任务与资料直接计量，来源、计划和复合消息仍走完整发送格式。 */
export function promptExpansion(message: Message): number | undefined {
	const { content, promptSections } = message;
	if (message.role === 'user') {
		if (message.conversationSource) return;
		const task = message.taskPrompt;
		if (task) {
			if (task.approvedPlan || promptSections?.length || task.instruction !== content.length || task.references || task.quotes) return;
			return xmlExpansion(taskTag(task), content);
		}
	}
	if (!promptSections?.length) return tagExpansion(content);
	if (promptSections.length !== 1) return;
	const { tag, text, nested } = promptSections[0]!;
	if (nested?.length || typeof text !== 'string' || tags.indexOf(tag) <= 0) return;
	const expansion = xmlExpansion(tag, text);
	if (expansion === undefined) return;
	// 非空正文与附加段之间有两个换行，资料本身不重复计外围引号。
	const separator = content ? '\\n\\n'.length : 0;
	return tagExpansion(content) + separator + expansion + Buffer.byteLength(JSON.stringify(text)) - 2;
}

export function promptText(message: Message): string {
	const { content, taskPrompt } = message;
	// 普通问答和工具回执没有附加段，仍需转义保留标签，但无需构造、过滤和拼接空段落。
	if (plainText(message)) {
		return neutralizePromptTags(content);
	}
	const sections: PromptSection[] = [];
	if (taskPrompt && message.role === 'user') {
		const { instruction, references, quotes, approvedPlan } = taskPrompt;
		const referenceEnd = instruction + references;
		const quoteEnd = referenceEnd + quotes;
		sections.push({ tag: taskTag(taskPrompt), text: content.slice(0, approvedPlan?.[0] ?? instruction) });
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
	let result = taskPrompt && message.role === 'user' ? '' : neutralizePromptTags(content);
	for (const { tag, text, nested } of sections) {
		if (typeof text !== 'string' || tags.indexOf(tag) <= 0) continue;
		if (result) result += '\n\n';
		const parts: string[] = [];
		if (text) parts.push(xmlText(text));
		for (const child of nested ?? []) {
			if (child.tag === 'memories') parts.push(`<memories>\n${xmlText(child.text)}\n</memories>`);
		}
		result += `<${tag}>\n${parts.join('\n')}\n</${tag}>`;
	}
	return result;
}

export function promptMessage(...promptSections: PromptSection[]): Message {
	return { role: 'user', content: '', promptSections };
}
