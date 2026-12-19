import { ToolError } from '../toolErrors';
import { legacyCall } from '../toolCompatibility';
import type { ToolCallOrigin, ToolSpec } from '../../types';

export function isDirectMcpToolName(name: string): boolean {
	return name.startsWith('mcp__');
}

/** 向模型或历史记录投影时只选取协议字段，避免把权限、回调或服务器绑定带入请求。 */
export function modelToolSpec({ name, description, inputSchema }: ToolSpec): ToolSpec {
	return { name, description, inputSchema };
}

export function withToolIntent(tool: ToolSpec): ToolSpec {
	const spec = modelToolSpec(tool);
	const { inputSchema } = spec;
	if (inputSchema.type !== 'object') return spec;
	return { ...spec, inputSchema: {
		...inputSchema,
		properties: {
			...(inputSchema.properties as Record<string, unknown> | undefined),
			intent: { type: 'string' },
		},
		required: [...(Array.isArray(inputSchema.required) ? inputSchema.required as string[] : []), 'intent'],
	} };
}

export function toolExecutionInput(input: unknown, origin?: ToolCallOrigin): unknown {
	if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
	if (!Object.prototype.hasOwnProperty.call(input, 'intent') && !Object.prototype.hasOwnProperty.call(input, 'i')) return input;
	const args = { ...input } as Record<string, unknown>;
	// 现有模型适配器也可能只给出短名称。只兼容这一项，不把整次调用降为宽松校验。
	if (legacyCall(origin) || (!('intent' in args) && typeof args.i === 'string')) delete args.i;
	delete args.intent;
	return args;
}

export function unexpectedFields(extraFields: readonly string[], fields: readonly string[]) {
	// 不回显参数值或任意字段文本，避免把私密数据或伪造标签带入错误回执。
	const names = extraFields.filter(key => /^[a-z][a-z0-9_]{0,39}$/iu.test(key)).slice(0, 3).join(', ');
	return 'Invalid tool arguments. ' + (names ? 'Unsupported: ' + names + '.' : '') + (fields.length ? 'Available fields: ' + fields.join(', ') + '.' : 'No additional fields allowed.');
}

/** 用于角色或服务商在运行时收窄字段，以及校验脚本、清单和存档里的外部对象。 */
export function inputObject(input: unknown, fields: readonly string[]): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ToolError('tool-input-invalid', 'Invalid tool arguments. Supply an object.');
	const unknown = Object.keys(input).filter(key => !fields.includes(key));
	if (unknown.length) throw new ToolError('tool-input-invalid', unexpectedFields(unknown, fields));
	return input as Record<string, unknown>;
}

/** 已通过类型校验的字符串只需检查业务上是否允许省略或留空。原文不裁剪。 */
export function nonEmptyText(value: string | undefined, key: string): string {
	if (!value?.trim()) throw new ToolError('tool-input-invalid', `${key} must be nonempty text.`);
	return value;
}

/** 仅从未类型化的外部对象取值。 */
export function requiredText(input: Record<string, unknown>, key: string): string {
	const value = Object.prototype.hasOwnProperty.call(input, key) ? input[key] : undefined;
	return nonEmptyText(typeof value === 'string' ? value : undefined, key);
}
