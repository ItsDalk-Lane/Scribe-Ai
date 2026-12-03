import type { ToolSpec } from '../../types';

export function isDirectMcpToolName(name: string): boolean {
	return name.startsWith('mcp__');
}

export function withToolIntent({ name, description, inputSchema }: ToolSpec): ToolSpec {
	if (inputSchema.type !== 'object') return { name, description, inputSchema };
	return { name, description, inputSchema: {
		...inputSchema,
		properties: {
			...(inputSchema.properties as Record<string, unknown> | undefined),
			intent: { type: 'string', description: '本次操作说明' },
		},
		required: [...(Array.isArray(inputSchema.required) ? inputSchema.required as string[] : []), 'intent'],
	} };
}

export function toolExecutionInput(input: unknown): unknown {
	if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
	if (!Object.prototype.hasOwnProperty.call(input, 'intent') && !Object.prototype.hasOwnProperty.call(input, 'i')) return input;
	const args = { ...input } as Record<string, unknown>;
	delete args.intent;
	delete args.i;
	return args;
}
