// 记忆 V2 最终传输核对：按各聊天协议的真实消息结构核对受控角色、顺序、唯一性与经验证的远端续接前缀证明。
import { createHash } from 'node:crypto';

export interface MemoryV2WireExpected {
	residentPrompt?: string;
	recallPrompt?: string;
	taskPrompt?: string;
}

/**
 * 经通信层核实的远端续接前缀证明：仅可由已成功完成、通过完整载荷核验且授权与前缀仍一致的历史请求生成。
 * 绝不能只凭请求体中的 previous_response_id 或 thread.continue 允许缺失预期记忆或任务消息。
 */
export interface MemoryV2ContinuationProof {
	continuationId: string;
	verifiedResidentPrompt?: string;
	verifiedTaskPrompt?: string;
	verifiedRecallPrompt?: string;
	residentInPrefix: boolean;
	taskInPrefix: boolean;
	recallInPrefix: boolean;
}

export interface MemoryV2WireEntry {
	role: string;
	text: string;
	itemType?: string;
}

export interface MemoryV2WireSnapshot {
	api: string;
	systemHash: string;
	toolsHash: string;
	itemHashes: string[];
	entries: MemoryV2WireEntry[];
	continuationDeclared: boolean;
	continuationId?: string;
}

export interface MemoryV2WireVerificationResult {
	residentEntryIndex?: number;
	recallEntryIndex?: number;
	taskEntryIndex?: number;
}

const verifiableProtocols = new Set([
	'anthropic-messages', 'azure-openai-responses', 'bedrock-converse-stream', 'google-generative-ai', 'google-vertex',
	'mistral-conversations', 'openai-codex-responses', 'openai-completions', 'openai-responses', 'pi-messages',
]);

/** 只有能按真实协议结构完整复核最终载荷的聊天协议才接入 V2 记忆；其他协议安全省略记忆继续聊天。 */
export function memoryV2ProtocolSupported(api: string | undefined): boolean {
	return typeof api === 'string' && verifiableProtocols.has(api.toLowerCase());
}

/** 各协议适配器固定使用的受控查询参数；除此之外的任意参数（例如租户参数）一律拒绝。 */
export function memoryV2ProtocolFixedQuery(api: string | undefined, key: string, value: string | null): boolean {
	switch (String(api ?? '').toLowerCase()) {
		case 'anthropic-messages':
			return key === 'beta' && value === 'true';
		case 'google-generative-ai':
		case 'google-vertex':
			return key === 'alt' && value === 'sse';
		case 'azure-openai-responses':
			return key === 'api-version' && value !== null && /^(?:v1|\d{4}-\d{2}-\d{2}(?:-preview)?)$/u.test(value);
		case 'pi-messages':
			return key === 'debug' && value === '1';
		default:
			return false;
	}
}

/** 判断某条消息是否属于服务端输出项（助手回复/工具调用/推理），禁止把用户输入或工具回执夹入服务端续接区间。 */
export function isMemoryV2ServerReplyEntry(entry: MemoryV2WireEntry, api: string | undefined): boolean {
	if (entry.role === 'assistant') return true;
	const normalized = String(api ?? '').toLowerCase();
	if (normalized === 'openai-responses' || normalized === 'azure-openai-responses' || normalized === 'openai-codex-responses') {
		return entry.itemType === 'function_call' || entry.itemType === 'custom_tool_call'
			|| entry.itemType === 'reasoning' || entry.itemType === 'compaction' || entry.itemType === 'item_reference';
	}
	return false;
}

function normalizeRole(value: unknown): string {
	if (typeof value !== 'string') return 'other';
	const role = value.toLowerCase();
	if (role === 'model') return 'assistant';
	if (role === 'developer') return 'system';
	if (role === 'toolresult') return 'tool';
	return role;
}

function extractContentText(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === 'string') { parts.push(block); continue; }
		if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
		const record = block as Record<string, unknown>;
		if (typeof record.text !== 'string') continue;
		const type = typeof record.type === 'string' ? record.type : undefined;
		if (type === undefined || type === 'text' || type === 'input_text' || type === 'output_text') parts.push(record.text);
	}
	return parts.join('\n');
}

function entryFrom(value: unknown): MemoryV2WireEntry {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return { role: 'other', text: '' };
	const record = value as Record<string, unknown>;
	const role = normalizeRole(record.role);
	const itemType = typeof record.type === 'string' ? record.type : undefined;
	if (Array.isArray(record.parts)) {
		// Gemini contents：文本位于 parts[].text，role 为 user/model。
		const parts = record.parts.flatMap((part) => {
			if (!part || typeof part !== 'object' || Array.isArray(part)) return [];
			const item = part as Record<string, unknown>;
			return typeof item.text === 'string' ? [item.text] : [];
		});
		return { role, text: parts.join('\n'), ...(itemType ? { itemType } : {}) };
	}
	return { role, text: extractContentText(record.content), ...(itemType ? { itemType } : {}) };
}

function stripCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripCacheControl);
	if (!value || typeof value !== 'object') return value;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([key, item]) => key !== 'cache_control' && item !== undefined)
		.sort(([left], [right]) => left.localeCompare(right));
	const result: Record<string, unknown> = {};
	for (const [key, item] of entries) result[key] = stripCacheControl(item);
	return result;
}

/** 归一化单条协议消息用于前缀哈希比对：忽略移动的 cache_control，并统一字符串/单文本块等价表示。 */
function canonicalMessageItem(item: unknown): unknown {
	if (!item || typeof item !== 'object' || Array.isArray(item)) return stripCacheControl(item);
	const record = item as Record<string, unknown>;
	const normalized: Record<string, unknown> = {};
	const entries = Object.entries(record)
		.filter(([key, value]) => key !== 'cache_control' && value !== undefined)
		.sort(([left], [right]) => left.localeCompare(right));
	for (const [key, value] of entries) {
		if (key === 'content' && typeof value === 'string') {
			normalized[key] = [{ text: value, type: 'text' }];
		} else {
			normalized[key] = stripCacheControl(value);
		}
	}
	return normalized;
}

function hashCanonical(prefix: string, value: unknown): string {
	return createHash('sha256').update(prefix + ':' + JSON.stringify(value ?? null), 'utf8').digest('hex').slice(0, 32);
}

function parseWireSnapshot(parsed: Record<string, unknown>, api: string | undefined): MemoryV2WireSnapshot | undefined {
	const normalized = String(api ?? '').toLowerCase();
	let list: unknown;
	let systemValue: unknown = null;
	let toolsValue: unknown = null;
	let continuationDeclared = false;
	let continuationId: string | undefined;

	if (normalized === 'google-generative-ai' || normalized === 'google-vertex' || (normalized === '' && Array.isArray(parsed.contents))) {
		list = parsed.contents;
		const config = parsed.config && typeof parsed.config === 'object' && !Array.isArray(parsed.config)
			? parsed.config as Record<string, unknown> : undefined;
		systemValue = config?.systemInstruction ?? parsed.systemInstruction ?? null;
		toolsValue = config?.tools ?? parsed.tools ?? null;
	} else if (normalized === 'openai-responses' || normalized === 'azure-openai-responses' || normalized === 'openai-codex-responses'
		|| (normalized === '' && (Array.isArray(parsed.input) || typeof parsed.input === 'string'))) {
		list = typeof parsed.input === 'string' ? [{ role: 'user', content: parsed.input }] : parsed.input;
		systemValue = parsed.instructions ?? null;
		toolsValue = parsed.tools ?? null;
		if ('previous_response_id' in parsed && parsed.previous_response_id !== undefined && parsed.previous_response_id !== null) {
			continuationDeclared = true;
			if (typeof parsed.previous_response_id === 'string' && parsed.previous_response_id.trim()) {
				continuationId = parsed.previous_response_id.trim();
			}
		}
	} else if (normalized === 'pi-messages') {
		const context = parsed.context && typeof parsed.context === 'object' && !Array.isArray(parsed.context)
			? parsed.context as Record<string, unknown> : undefined;
		list = context?.messages;
		systemValue = context?.systemPrompt ?? null;
		toolsValue = context?.tools ?? null;
	} else {
		list = parsed.messages;
		systemValue = parsed.system ?? null;
		const toolConfig = parsed.toolConfig && typeof parsed.toolConfig === 'object' && !Array.isArray(parsed.toolConfig)
			? parsed.toolConfig as Record<string, unknown> : undefined;
		toolsValue = toolConfig?.tools ?? parsed.tools ?? null;
		if (normalized === 'anthropic-messages' || normalized === '') {
			const thread = parsed.thread;
			if (thread && typeof thread === 'object' && !Array.isArray(thread)
				&& (thread as { type?: unknown }).type === 'continue') {
				continuationDeclared = true;
				const prev = (thread as { previous_message_id?: unknown }).previous_message_id;
				if (typeof prev === 'string' && prev.trim()) continuationId = prev.trim();
			}
		}
	}
	if (!Array.isArray(list)) return undefined;
	return {
		api: normalized,
		systemHash: hashCanonical('sys', stripCacheControl(systemValue)),
		toolsHash: hashCanonical('tools', stripCacheControl(toolsValue)),
		itemHashes: list.map(item => hashCanonical('item', canonicalMessageItem(item))),
		entries: list.map(entryFrom),
		continuationDeclared,
		...(continuationId ? { continuationId } : {}),
	};
}

/** 提取最终请求体的可验证结构快照（仅含哈希、角色与消息文本，不落盘）。 */
export function inspectMemoryV2WireBody(body: unknown, api?: string): MemoryV2WireSnapshot | undefined {
	let parsed: Record<string, unknown>;
	try { parsed = decodeWireBody(body); }
	catch { return undefined; }
	return parseWireSnapshot(parsed, api);
}

function countOccurrences(text: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	let index = 0;
	while ((index = text.indexOf(needle, index)) !== -1) { count += 1; index += needle.length; }
	return count;
}

interface Hit {
	entryIndex: number;
	role: string;
	start: number;
	end: number;
}

function findHits(entries: readonly MemoryV2WireEntry[], needle: string): Hit[] {
	if (!needle) return [];
	const hits: Hit[] = [];
	for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
		const entry = entries[entryIndex]!;
		let index = 0;
		while ((index = entry.text.indexOf(needle, index)) !== -1) {
			hits.push({ entryIndex, role: entry.role, start: index, end: index + needle.length });
			index += needle.length;
		}
	}
	return hits;
}

function countTag(entries: readonly MemoryV2WireEntry[], needle: string): number {
	return entries.reduce((sum, entry) => sum + countOccurrences(entry.text, needle), 0);
}

function reject(message: string): never {
	throw new Error(`记忆 V2 最终传输${message}`);
}

function isBefore(left: Hit, right: Hit): boolean {
	return left.entryIndex < right.entryIndex || (left.entryIndex === right.entryIndex && left.start < right.start);
}

export function verifyMemoryV2WirePayload(
	expected: MemoryV2WireExpected,
	body: unknown,
	api?: string,
	continuationProof?: MemoryV2ContinuationProof,
): MemoryV2WireVerificationResult {
	let parsed: Record<string, unknown>;
	try { parsed = decodeWireBody(body); }
	catch { reject('内容：请求体无法解析。'); }
	const wire = parseWireSnapshot(parsed, api);
	if (!wire) reject('内容：缺少可识别的消息序列。');
	const { entries, continuationDeclared, continuationId } = wire;
	// 严禁只凭续接字段存在就允许缺失预期内容：必须核实匹配且有效的已授权前缀证明。
	let verifiedProof: MemoryV2ContinuationProof | undefined;
	if (continuationDeclared) {
		if (!continuationProof || !continuationId || continuationProof.continuationId !== continuationId) {
			reject('的远端续接缺少已授权前缀证明。');
		}
		verifiedProof = continuationProof;
	}

	const residentPrompt = expected.residentPrompt;
	const recallPrompt = expected.recallPrompt;
	const taskPrompt = expected.taskPrompt;
	const residentTagOpen = countTag(entries, '<resident_memory>');
	const residentTagClose = countTag(entries, '</resident_memory>');
	const recallTagOpen = countTag(entries, '<recalled_memory>');
	const recallTagClose = countTag(entries, '</recalled_memory>');

	const checkBlock = (
		label: '常驻块' | '动态块',
		prompt: string | undefined,
		open: number,
		close: number,
		tag: string,
		inPrefix: boolean,
		verifiedPrefixPrompt: string | undefined,
	): Hit | undefined => {
		const expectsTag = prompt !== undefined && prompt.includes(tag);
		if (prompt === undefined) {
			if (open || close) reject(`出现未授权的${label}。`);
			// 已停用/撤权/不再授权的记忆块不能通过远端续接滞留在服务端上下文中。
			if (verifiedProof && verifiedPrefixPrompt !== undefined) {
				reject(`的远端续接前缀仍残留已失效的${label}。`);
			}
			return undefined;
		}
		if (inPrefix) {
			if (!verifiedProof || verifiedPrefixPrompt !== prompt) {
				reject(`的${label}与已授权续接前缀不一致。`);
			}
			if (open || close || findHits(entries, prompt).length > 0) {
				reject(`的${label}在续接后缀中重复或被改写。`);
			}
			return undefined;
		}
		if (open > 1 || close > 1 || open !== close) reject(`的${label}引用或位置与授权快照不一致。`);
		const hits = findHits(entries, prompt);
		if (hits.length !== 1) reject(`的${label}内容、引用或位置与授权快照不一致。`);
		if (expectsTag && open !== 1) reject(`的${label}内容、引用或位置与授权快照不一致。`);
		const hit = hits[0]!;
		if (hit.role !== 'user') reject(`的${label}角色与授权快照不一致。`);
		return hit;
	};

	const residentHit = checkBlock(
		'常驻块', residentPrompt, residentTagOpen, residentTagClose, '<resident_memory>',
		Boolean(verifiedProof?.residentInPrefix), verifiedProof?.verifiedResidentPrompt,
	);
	const recallHit = checkBlock(
		'动态块', recallPrompt, recallTagOpen, recallTagClose, '<recalled_memory>',
		Boolean(verifiedProof?.recallInPrefix), verifiedProof?.verifiedRecallPrompt,
	);
	if (recallHit) {
		if (recallHit.entryIndex !== entries.length - 1) reject('的动态块不在消息序列末尾。');
		const entry = entries[recallHit.entryIndex]!;
		if (entry.text.slice(recallHit.end).trim()) reject('的动态块后存在额外内容。');
	}

	let taskHit: Hit | undefined;
	if (verifiedProof?.taskInPrefix) {
		if (taskPrompt !== undefined && verifiedProof.verifiedTaskPrompt !== taskPrompt) {
			reject('的任务消息与已授权续接前缀不一致。');
		}
		if (taskPrompt !== undefined) {
			const hits = findHits(entries, taskPrompt);
			if (hits.length > 1) reject('的任务消息与授权快照不一致。');
			if (hits.length === 1) {
				if (hits[0]!.role !== 'user') reject('的任务消息角色与授权快照不一致。');
				taskHit = hits[0];
			}
		}
	} else if (taskPrompt !== undefined) {
		if (residentHit) {
			const inRegion = findHits(entries, taskPrompt).filter(hit => {
				if (hit.entryIndex < residentHit.entryIndex) return false;
				if (hit.entryIndex === residentHit.entryIndex && hit.start < residentHit.end) return false;
				if (recallHit) {
					if (hit.entryIndex > recallHit.entryIndex) return false;
					if (hit.entryIndex === recallHit.entryIndex && hit.start >= recallHit.start) return false;
				}
				return true;
			});
			if (inRegion.length !== 1 || inRegion[0]!.role !== 'user') reject('的任务消息与授权快照不一致。');
			taskHit = inRegion[0];
		} else {
			const hits = findHits(entries, taskPrompt).filter(hit => {
				if (recallHit) {
					if (hit.entryIndex > recallHit.entryIndex) return false;
					if (hit.entryIndex === recallHit.entryIndex && hit.start >= recallHit.start) return false;
				}
				return true;
			});
			const last = hits.at(-1);
			if (!last || last.role !== 'user') reject('的任务消息与授权快照不一致。');
			if (hits.filter(hit => hit.entryIndex === last.entryIndex).length !== 1) reject('的任务消息与授权快照不一致。');
			taskHit = last;
		}
	}
	if (residentHit && taskHit && !isBefore(residentHit, taskHit)) reject('的常驻块不在任务消息之前。');
	if (recallHit && taskHit && !isBefore(taskHit, recallHit)) reject('的动态块不在任务消息之后。');
	return {
		...(residentHit ? { residentEntryIndex: residentHit.entryIndex } : {}),
		...(recallHit ? { recallEntryIndex: recallHit.entryIndex } : {}),
		...(taskHit ? { taskEntryIndex: taskHit.entryIndex } : {}),
	};
}

function decodeWireBody(body: unknown): Record<string, unknown> {
	const parseText = (text: string): Record<string, unknown> => {
		const parsed: unknown = JSON.parse(text);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
		return parsed as Record<string, unknown>;
	};
	if (typeof body === 'string') return parseText(body);
	if (Buffer.isBuffer(body)) return parseText(body.toString('utf8'));
	if (body instanceof ArrayBuffer) return parseText(Buffer.from(body).toString('utf8'));
	if (ArrayBuffer.isView(body)) return parseText(Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8'));
	if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
	throw new Error('invalid');
}
