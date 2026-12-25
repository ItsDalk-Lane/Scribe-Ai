import type { Context, Message as OutgoingMessage } from '@earendil-works/pi-ai';
import { estimateTextAndImageContentTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import type { ContextCategory, ContextComposition } from '../contextMetrics';
import { matchedMemoryPrefix, promptMessage, promptText } from '../orchestration/context/promptXml';
import type { PromptSection } from '../orchestration/context/promptXml';
import type { ModelRequest } from '../types';

const systemSections = new Set<PromptSection['tag']>([
	'project-context', 'session-context', 'session-snapshot', 'system-reminder', 'available-subagents',
	'subagent-state', 'subagent-assignment', 'collaboration-update',
]);
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function parse(text: string): unknown {
	try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

function memoryFiles(value: unknown) {
	const entries = Array.isArray(value) ? value : [value];
	return entries.flatMap(entry => isObject(entry) && typeof entry.topic === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/u.test(entry.topic)
		? [{ name: entry.topic + '.txt', weight: estimateTextTokens(JSON.stringify(entry)) }] : []);
}

function messageWeight({ content, role }: OutgoingMessage) {
	if (role !== 'assistant') return estimateTextAndImageContentTokens(content);
	const blocks = content.flatMap(block => {
		if (block.type === 'text') return [block.text];
		if (block.type === 'thinking') return block.redacted ? [] : [block.thinking];
		return [JSON.stringify({ name: block.name, arguments: block.arguments })];
	});
	return estimateTextTokens(blocks.join('\n'));
}

/** Measure the provider-facing input, retaining only display names and numeric weights. */
export function contextComposition(request: ModelRequest, outgoing: Context, withAttachment = false): ContextComposition {
	const weights: ContextComposition['weights'] = {};
	const mcpTools = new Map<string, number>(), memory = new Map<string, number>();
	function add(category: ContextCategory, weight: number) {
		if (weight > 0) weights[category] = (weights[category] ?? 0) + weight;
		return weight;
	}
	function items(category: 'mcpTools' | 'memoryFiles', entries: { name: string; weight: number }[]) {
		const group = category === 'mcpTools' ? mcpTools : memory;
		return add(category, entries.reduce((sum, { name, weight }) => {
			const label = category === 'mcpTools' ? name.replace(' / ', ' · ') : name;
			if (weight > 0) group.set(label, (group.get(label) ?? 0) + weight);
			return sum + weight;
		}, 0));
	}
	function sectionWeight(section: PromptSection) {
		const { tag, text } = section;
		if (!text) return 0;
		const weight = estimateTextTokens(promptText(promptMessage(section)));
		if (tag === 'project-rules') {
			const name = request.contextSources?.rules?.get(text);
			return name ? items('memoryFiles', [{ name, weight }]) : add('memoryFiles', weight);
		}
		if (tag === 'memory-index') return items('memoryFiles', text.split('\n').flatMap(line => memoryFiles(parse(line))));
		if (tag === 'reference-material' && text.startsWith(matchedMemoryPrefix)) {
			return items('memoryFiles', memoryFiles(parse(text.slice(matchedMemoryPrefix.length))));
		}
		if (tag === 'skill-instructions' || tag === 'available-skills') return add('skills', weight);
		if (tag === 'mcp-context') return add('mcpInstructions', weight);
		if (tag === 'resident_memory' || tag === 'recalled_memory') {
			return items('memoryFiles', [{ name: tag, weight }]);
		}
		return systemSections.has(tag) ? add('systemPrompt', weight) : 0;
	}
	add('systemPrompt', outgoing.systemPrompt ? estimateTextTokens(outgoing.systemPrompt) : 0);
	if (request.responseSchema) add('systemPrompt', estimateTextTokens(JSON.stringify(request.responseSchema)));
	const addTool = (name: string, tool: unknown, weight: number) => {
		const label = request.contextSources?.mcpTools?.get(name);
		if (label) items('mcpTools', [{ name: label, weight }]);
		else add('systemTools', weight);
	};
	for (const tool of outgoing.tools ?? []) addTool(tool.name, tool, estimateTextTokens(JSON.stringify(tool)));
	for (const [index, message] of outgoing.messages.entries()) {
		const original = request.messages[index];
		const added = 'toolsAdded' in message && Array.isArray(message.toolsAdded) ? message.toolsAdded : [];
		for (const tool of added) {
			const name = typeof tool?.name === 'string' ? tool.name : '';
			if (name) addTool(name, tool, estimateTextTokens(JSON.stringify(tool)));
		}
		let attributed = original?.rawAssistant ? 0 : (original?.promptSections ?? []).reduce((sum, section) => sum + sectionWeight(section), 0);
		if (original?.role === 'tool' && !original.isError) {
			if (original.toolName === 'MemoryRead' || original.toolName === 'MemorySearch') {
				attributed += items('memoryFiles', memoryFiles(parse(original.content)));
			} else if ((original.toolName === 'search_tools' || original.toolName === 'search_mcp_tools')) {
				const result = parse(original.content);
				if (isObject(result) && Array.isArray(result.tools)) attributed += items('mcpTools', result.tools.flatMap((entry: unknown) =>
					isObject(entry) && typeof entry.tool === 'string' && entry.tool.trim()
						? [{ name: entry.tool, weight: estimateTextTokens(JSON.stringify(entry)) }] : []));
			}
		}
		add('messages', Math.max(0, messageWeight(message) - attributed));
	}
	if (withAttachment) add('messages', estimateTextAndImageContentTokens([{ type: 'image', mimeType: 'image/png', data: '' }]));
	const details = (group: Map<string, number>) => [...group].map(([name, weight]) => ({ name, weight }));
	return { weights, ...(mcpTools.size && { mcpTools: details(mcpTools) }), ...(memory.size && { memoryFiles: details(memory) }) };
}
