import { Buffer } from 'node:buffer';
import { defineTool, isPlainObject, textOutput } from './defineTool';
import type { Message, ToolModule } from '../types';

export const structuredOutputToolName = 'set_response_schema';

const invalidRoot = 'Supply a JSON Schema with an object root.';

function responseSchema(schema: unknown): Record<string, unknown> {
	if (!isPlainObject(schema) || schema.type !== 'object') throw new Error(invalidRoot);
	if (Buffer.byteLength(JSON.stringify(schema)) > 16_384) throw new Error('JSON Schema must not exceed 16 KiB.');
	return schema;
}

const responseTool = defineTool({
	name: structuredOutputToolName,
	description: 'For a structured JSON answer, call once after all research and tool work. The next response follows the supplied JSON Schema.',
	inputSchema: {
		type: 'object',
		properties: { schema: { type: 'object', description: 'JSON Schema with an object root. At each object level, list properties, mark every field required and set additionalProperties to false. Use null for nullable values.' } },
		required: ['schema'],
		additionalProperties: false,
	},
	isReadOnly: true,
	effects: [],
	...textOutput,
	fieldError: () => invalidRoot,
	prepare(input) {
		responseSchema(input.schema);
		return { run: () => 'JSON structure set for the next response. Reply directly in this structure.' };
	},
});

export const structuredOutputTool: ToolModule = () => [{ ...responseTool }];

export function nextResponseSchema(messages: readonly Message[]): Record<string, unknown> | undefined {
	const succeeded = new Set<string>();
	for (let index = messages.length - 1; index >= 0; index--) {
		const { role, local, incomplete, toolName, toolCallId, isError, skipped, toolCalls } = messages[index]!;
		if (role === 'tool' && toolName === structuredOutputToolName && toolCallId && !isError && !skipped) succeeded.add(toolCallId);
		if (role !== 'assistant' || local || incomplete) continue;
		const call = toolCalls?.filter(({ name, id }) => name === structuredOutputToolName && succeeded.has(id)).at(-1);
		return call && responseSchema(isPlainObject(call.input) ? call.input.schema : undefined);
	}
	return undefined;
}
