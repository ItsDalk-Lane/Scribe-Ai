import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import type { Context } from '@earendil-works/pi-ai';
import { matchedMemoryPrefix, promptMessage, promptText } from '../../orchestration/context/promptXml';
import type { Message, ModelRequest } from '../../types';
import { contextComposition } from '../contextComposition';

void test('context composition counts authorized outgoing content and names the MCP and memory items', () => {
	const rootRules = 'Use the project conventions when editing.';
	const directoryRules = 'notes/AGENTS.md\nUse the note conventions.';
	const discovered = [{ tool: 'second / lookup', inputSchema: { type: 'object' } }];
	const messages: Message[] = [
		promptMessage({ tag: 'project-rules', text: rootRules }, { tag: 'project-rules', text: directoryRules },
			{ tag: 'memory-index', text: JSON.stringify({ topic: 'project-name', summary: 'Name' }) + '\n' + JSON.stringify({ topic: 'format', summary: 'Format' }) },
			{ tag: 'available-skills', text: 'review' }, { tag: 'mcp-context', text: 'Server instruction' },
			{ tag: 'reference-material', text: matchedMemoryPrefix + JSON.stringify([{ topic: 'format', summary: 'Format' }]) }),
		{ role: 'user', content: 'Summarize the project.' },
		{ role: 'tool', toolName: 'search_mcp_tools', content: JSON.stringify({ tools: discovered }) },
		{ role: 'tool', toolName: 'MemoryRead', content: JSON.stringify({ topic: 'format', content: 'Prefer Markdown.' }) },
		{ role: 'tool', toolName: 'search_mcp_tools', content: 'MCP 工具定义已变化或不再获准，请重新搜索。' },
		{ role: 'tool', toolName: 'MemoryRead', content: '此项资料已变化或授权已撤回。' },
	];
	const request: ModelRequest = {
		providerId: 'test', model: 'test', messages,
		tools: [
			{ name: 'mcp__first_list', description: 'List folders', inputSchema: { type: 'object' } },
			{ name: 'Read', description: 'Read a note', inputSchema: { type: 'object' } },
		],
		contextSources: {
			mcpTools: new Map([['mcp__first_list', 'first / list']]),
			rules: new Map([[rootRules, 'AGENTS.md'], [directoryRules, 'notes/AGENTS.md']]),
		},
	};
	const outgoing: Context = {
		systemPrompt: 'The assistant system prompt.',
		messages: messages.map((message, index) => message.role === 'tool'
			? { role: 'toolResult', toolName: message.toolName ?? '', toolCallId: 'call-' + index, isError: false,
				content: [{ type: 'text', text: message.content }], timestamp: 0 }
			: { role: 'user', content: promptText(message), timestamp: 0 }),
		tools: request.tools.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema })),
	};
	const measured = contextComposition(request, outgoing);
	assert.deepEqual(Object.keys(measured.weights).sort(), [
		'mcpInstructions', 'mcpTools', 'memoryFiles', 'messages', 'skills', 'systemPrompt', 'systemTools',
	]);
	assert.deepEqual(measured.mcpTools?.map(({ name }) => name), ['first · list', 'second · lookup']);
	assert.deepEqual(measured.memoryFiles?.map(({ name }) => name), ['AGENTS.md', 'notes/AGENTS.md', 'project-name.txt', 'format.txt']);
	for (const kind of ['mcpTools', 'memoryFiles'] as const) {
		assert.equal(measured[kind]?.reduce((total, { weight }) => total + weight, 0), measured.weights[kind]);
	}

	const minimal = contextComposition(request, { messages: outgoing.messages.slice(0, 1), tools: [] });
	assert.equal(minimal.mcpTools, undefined);
	assert.equal(minimal.weights.systemTools, undefined);
});


void test('增量工具事件按工具定义计重，不挤占或错位后续消息归属', () => {
	const added = { name: 'mcp__server__lookup', description: 'Lookup fixture', parameters: { type: 'object', properties: { q: { type: 'string' } } } };
	const messages: Message[] = [
		{ role: 'user', content: 'Do the task.' },
		{ role: 'system', content: '', toolsAdded: [{ name: 'mcp__server__lookup', description: 'Lookup fixture', inputSchema: added.parameters }] },
		{ role: 'user', content: '', promptSections: [{ tag: 'memory-index', text: JSON.stringify({ topic: 'pref', summary: 'Prefer Markdown' }) }] },
	];
	const request: ModelRequest = {
		providerId: 'test', model: 'test', tools: [{ name: 'Read', description: 'Read', inputSchema: { type: 'object' } }],
		messages, contextSources: { mcpTools: new Map([['mcp__server__lookup', 'server / lookup']]) },
	};
	const outgoing: Context = {
		systemPrompt: 'System.',
		messages: messages.map((message, index) => message.role === 'system'
			? { role: 'system' as const, content: '', toolsAdded: [added], timestamp: 0 }
			: message.role === 'user' && message.promptSections
				? { role: 'user' as const, content: promptText(message), timestamp: 0 }
				: { role: 'user' as const, content: message.content, timestamp: 0 }),
		tools: [{ name: 'Read', description: 'Read', parameters: { type: 'object' } }],
	};
	const measured = contextComposition(request, outgoing);
	assert.deepEqual(measured.mcpTools?.map(({ name }) => name), ['server · lookup']);
	assert.equal(measured.weights.mcpTools, estimateTextTokens(JSON.stringify(added)));
	assert.ok(measured.memoryFiles?.some(({ name }) => name === 'pref.txt'));
	assert.ok(measured.weights.messages! < estimateTextTokens(JSON.stringify(outgoing.messages)), '工具定义不应重复计入普通消息');
});
