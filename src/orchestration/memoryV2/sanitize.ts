import type { AssistantRecord, Message, ToolCall } from '../../types';
import { deferredToolNames } from '../../tools/toolCatalog';

const searchModes = new Set(['fast', 'detail', 'relation', 'timeline', 'source', 'history', 'deep']);
const scopes = new Set(['personal', 'workspace', 'conversation', 'task']);
const writeScopes = new Set(['personal', 'workspace', 'conversation']);
const writeActions = new Set(['remember', 'correct', 'supersede', 'disable', 'forget', 'undo']);
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const safeIdPattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const legacyMemoryNamePattern = /^memory[a-z0-9_-]*$/iu;
const mcpTargetNamePattern = /^mcp__[A-Za-z0-9_.:-]+$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isLegacyMemoryToolName(name: string): boolean {
	const trimmed = name.trim();
	return legacyMemoryNamePattern.test(trimmed);
}

function isMemoryNameOrVariant(name: string): boolean {
	const trimmed = name.trim().toLowerCase();
	return trimmed === 'searchmemory' || trimmed === 'writememory' || isLegacyMemoryToolName(trimmed);
}

function isCallToolVariant(name: string): boolean {
	return name.trim().toLowerCase() === 'call_tool';
}

function isVerifiableIndirectTarget(name: string): boolean {
	return deferredToolNames.has(name) || mcpTargetNamePattern.test(name);
}

// 外层名称合法也不能证明内层是安全的普通调用。拒绝二次路由、记忆载荷及无法界定深度的结构。
function hasNestedMemoryInput(value: unknown, depth = 0): boolean {
	if (!value || typeof value !== 'object') return false;
	if (depth >= 16) return true;
	if (Array.isArray(value)) return value.some(item => hasNestedMemoryInput(item, depth + 1));
	for (const [key, field] of Object.entries(value)) {
		if (/^(?:quote|summary|expectedVersion|undo|arguments|memory|memorySave|searchMemory|writeMemory)$/iu.test(key)) return true;
		if (/^(?:name|tool|toolName)$/iu.test(key) && (typeof field !== 'string' || isSensitiveStreamToolName(field))) return true;
		if (depth > 0 && /^(?:query|text|body|excerpt|content)$/iu.test(key)) return true;
		if (hasNestedMemoryInput(field, depth + 1)) return true;
	}
	return false;
}

function isValidNonMemoryIndirectInput(input: unknown): boolean {
	if (!isRecord(input)) return false;
	for (const key of Object.keys(input)) {
		if (key !== 'name' && key !== 'arguments' && key !== 'intent') return false;
	}
	if (typeof input.name !== 'string' || !input.name || input.name !== input.name.trim() || /\s/u.test(input.name)) return false;
	if (input.intent !== undefined && typeof input.intent !== 'string') return false;
	if (!isRecord(input.arguments)) return false;
	if (isMemoryNameOrVariant(input.name) || isCallToolVariant(input.name)) return false;
	return isVerifiableIndirectTarget(input.name) && !hasNestedMemoryInput(input.arguments);
}

/** 只保留结构与枚举可验证的非敏感元数据；查询、编号、原话、正文与未知字段一律不进入记录。 */
function sanitizeSearchInput(input: unknown): unknown {
	if (!isRecord(input)) return {};
	const copy: Record<string, unknown> = {};
	if (typeof input.mode === 'string' && searchModes.has(input.mode)) copy.mode = input.mode;
	if (typeof input.scope === 'string' && scopes.has(input.scope)) copy.scope = input.scope;
	for (const key of ['after', 'before'] as const) {
		const value = input[key];
		if (typeof value === 'string' && datePattern.test(value)) copy[key] = value;
	}
	if (typeof input.limit === 'number' && Number.isSafeInteger(input.limit) && input.limit >= 1 && input.limit <= 20) copy.limit = input.limit;
	return copy;
}

function sanitizeWriteInput(input: unknown): unknown {
	if (!isRecord(input)) return {};
	const copy: Record<string, unknown> = {};
	if (typeof input.action === 'string' && writeActions.has(input.action)) copy.action = input.action;
	if (typeof input.scope === 'string' && writeScopes.has(input.scope)) copy.scope = input.scope;
	if (typeof input.pin === 'boolean') copy.pin = input.pin;
	if (typeof input.expectedVersion === 'number' && Number.isSafeInteger(input.expectedVersion) && input.expectedVersion >= 1 && input.expectedVersion <= 2147483647) {
		copy.expectedVersion = input.expectedVersion;
	}
	return copy;
}

/** 记忆工具参数中的查询、编号、原话、正文、旧式字段与无法验证结构的间接调用默认脱敏，不得进入持久层、审计、审批、诊断和历史请求。 */
export function sanitizeMemoryToolInput(toolName: string | undefined, input: unknown): unknown {
	if (!toolName) return input;
	if (toolName === 'SearchMemory') return sanitizeSearchInput(input);
	if (toolName === 'WriteMemory') return sanitizeWriteInput(input);
	if (isMemoryNameOrVariant(toolName)) return {};
	if (isCallToolVariant(toolName)) {
		if (toolName !== 'call_tool' || !isRecord(input)) return {};
		for (const key of Object.keys(input)) {
			if (key !== 'name' && key !== 'arguments' && key !== 'intent') return {};
		}
		if (typeof input.name !== 'string' || !input.name || input.name !== input.name.trim() || /\s/u.test(input.name)) return {};
		if (input.intent !== undefined && typeof input.intent !== 'string') return {};
		if (input.name === 'SearchMemory') return { name: 'SearchMemory', arguments: sanitizeSearchInput(input.arguments) };
		if (input.name === 'WriteMemory') return { name: 'WriteMemory', arguments: sanitizeWriteInput(input.arguments) };
		return isValidNonMemoryIndirectInput(input) ? input : {};
	}
	return input;
}

export function hasSignedRawAssistant(raw: AssistantRecord | undefined): boolean {
	if (!raw) return false;
	return raw.content.some(block =>
		(block.type === 'thinking' && (Boolean(block.thinkingSignature) || block.redacted === true))
		|| (block.type === 'toolCall' && Boolean(block.thoughtSignature))
		|| (block.type === 'text' && Boolean(block.textSignature)));
}

function callsFromRaw(raw: AssistantRecord | undefined): ToolCall[] | undefined {
	if (!raw) return undefined;
	const calls = raw.content.flatMap(block => block.type === 'toolCall'
		? [{ id: block.id, name: block.name, input: block.input }] : []);
	return calls.length ? calls : undefined;
}

function needsMemorySanitization(call: { name: string; input?: unknown }): boolean {
	if (isMemoryNameOrVariant(call.name)) return true;
	if (isCallToolVariant(call.name)) {
		if (call.name !== 'call_tool') return true;
		return !isValidNonMemoryIndirectInput(call.input);
	}
	return false;
}

export function isSensitiveStreamToolName(name: string | undefined): boolean {
	return Boolean(name && (isMemoryNameOrVariant(name) || isCallToolVariant(name)));
}

export function isMemoryToolCall(call: { name: string; input?: unknown }): boolean {
	return needsMemorySanitization(call);
}

/** 对含记忆工具或畸形间接调用的助手消息统一脱敏：去掉协议原始块，保留脱敏后的调用配对与多工具签名批次标记。 */
export function sanitizeMessageMemoryArgs(message: Message): Message {
	if (message.role !== 'assistant') return message;
	const originalCalls = message.toolCalls?.length ? message.toolCalls : callsFromRaw(message.rawAssistant);
	if (!originalCalls?.length) return message;
	const memoryInCalls = originalCalls.some(needsMemorySanitization);
	const rawHasMemory = message.rawAssistant?.content.some(block => block.type === 'toolCall'
		&& needsMemorySanitization({ name: block.name, input: block.input })) === true;
	if (!memoryInCalls && !rawHasMemory) return message;
	const signedBatch = message.signedMemoryBatch === true
		|| (originalCalls.length > 1 && hasSignedRawAssistant(message.rawAssistant));
	const toolCalls = originalCalls.map(call => needsMemorySanitization(call)
		? { ...call, input: sanitizeMemoryToolInput(call.name, call.input) } : call);
	const { rawAssistant: _raw, ...rest } = message;
	return signedBatch ? { ...rest, toolCalls, signedMemoryBatch: true } : { ...rest, toolCalls };
}

/** 辅助请求的审计不走会话消息投影。含敏感调用的原始输出只保留可核对的状态、普通文本和计量。 */
export function sanitizeAssistantAudit(raw: AssistantRecord): AssistantRecord {
	if (!raw?.content?.some(block => block.type === 'toolCall' && needsMemorySanitization(block))) return raw;
	const { version, protocol, provider, model, usage, stopReason, timestamp } = raw;
	return {
		version, protocol, provider, model, usage, stopReason, timestamp,
		content: raw.content.flatMap(block => block.type === 'text' ? [{ type: 'text' as const, text: block.text }] : []),
	};
}

export { safeIdPattern };
