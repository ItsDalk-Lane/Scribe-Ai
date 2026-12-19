import type { ToolCallOrigin } from '../types';

/** 旧的进程内调用没有来源标记。模型与新的内部调用始终遵循当前协议。 */
export function legacyCall(origin: ToolCallOrigin = 'legacy') {
	return origin === 'legacy' || origin === 'history';
}

export function adaptInvocation(input: Readonly<Record<string, unknown>>, _fields: readonly string[], origin?: ToolCallOrigin) {
	return legacyCall(origin) ? { name: input.name, arguments: input.arguments ?? {} } : input;
}

export function adaptToolSearch(input: Readonly<Record<string, unknown>>, _fields?: readonly string[], origin?: ToolCallOrigin) {
	return legacyCall(origin) ? legacyToolSearch(input) : input;
}

export function legacyToolSearch({ query, offset }: Readonly<Record<string, unknown>>) {
	return { query: typeof query === 'string' ? query : '',
		...(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && { offset }) };
}
