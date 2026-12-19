import { types } from 'node:util';
import type { ToolCall } from '../../types';
import { ToolError } from '../toolErrors';

// 只信任自己创建的快照。调用方冻结的外层对象仍可能含有可变的嵌套值。
const frozenInputs = new WeakSet<object>();
const frozenCalls = new WeakSet<ToolCall>();

function invalidInput(message = 'Invalid tool arguments. Only plain data is allowed.'): ToolError {
	return new ToolError('tool-input-invalid', message);
}

function dataValue(source: object, key: PropertyKey): unknown {
	const property = Object.getOwnPropertyDescriptor(source, key);
	if (!property?.enumerable || !('value' in property)) throw invalidInput();
	return property.value;
}

function cloneValue(value: unknown, copies: Map<object, object | null>): unknown {
	if (value === null || value === undefined || typeof value === 'boolean'
		|| typeof value === 'number' || typeof value === 'string') return value;
	if (typeof value !== 'object' || types.isProxy(value)) throw invalidInput();
	if (frozenInputs.has(value)) return value;
	// 只在一次复制中复用原对象的副本。尚未复制完成的节点再次出现表示循环。
	const previous = copies.get(value);
	if (previous === null) throw invalidInput('Invalid tool arguments. Circular references are not supported.');
	if (previous) return previous;
	copies.set(value, null);
	const prototype: unknown = Object.getPrototypeOf(value);
	const keys = Reflect.ownKeys(value);
	let copy: object;
	if (Array.isArray(value)) {
		if (prototype !== Array.prototype || keys.length !== value.length + 1) throw invalidInput();
		copy = Array.from({ length: value.length }, (_, i) => cloneValue(dataValue(value, i), copies));
	} else {
		if (prototype !== Object.prototype && prototype !== null) throw invalidInput();
		// fromEntries 将 __proto__ 也作为普通业务字段保留。
		copy = Object.fromEntries(keys.map(key => {
			if (typeof key !== 'string') throw invalidInput();
			return [key, cloneValue(dataValue(value, key), copies)];
		}));
	}
	Object.freeze(copy);
	copies.set(value, copy);
	frozenInputs.add(copy);
	return copy;
}

/** 保留旧调用的可选 undefined 和非有限数字，由目标的参数声明按原有规则判定是否合法。 */
export function snapshotToolInput<T>(input: T): T {
	if (input && typeof input === 'object' && frozenInputs.has(input)) return input;
	try {
		return cloneValue(input, new Map()) as T;
	} catch (error) {
		if (error instanceof ToolError) throw error;
		throw invalidInput();
	}
}

export function snapshotToolCall(call: ToolCall): ToolCall {
	if (frozenCalls.has(call)) return call;
	const data = snapshotToolInput(call);
	if (!data || typeof data.id !== 'string' || typeof data.name !== 'string'
		|| (data.label !== undefined && typeof data.label !== 'string')) {
		throw invalidInput('Invalid tool call. Name, ID and label must be strings.');
	}
	const { id, name, label, input } = data;
	const copy = Object.freeze({ id, name, ...(label !== undefined && { label }), input });
	frozenCalls.add(copy);
	return copy;
}

/** 错误配对也不触发原对象的访问器，且不把无效参数传给事件和审计。 */
export function rejectedToolCall(call: ToolCall): ToolCall {
	const field = (key: 'id' | 'name') => {
		const value: unknown = call && !types.isProxy(call) && Object.getOwnPropertyDescriptor(call, key)?.value;
		return typeof value === 'string' ? value : 'invalid';
	};
	return { id: field('id'), name: field('name'), input: null };
}
