// 前缀缓存合同工具：与服务商的字节级前缀缓存配合，保证"同样的集合 → 同样的字节"，
// 并在稳定内容边界补齐滚动缓存断点。这里只做纯函数变换，不依赖运行时环境，便于回归测试。
import { createHash } from 'node:crypto';

/** 工具表规范序：按名字排序，使同一工具集合无论注册/启用顺序如何都序列化出相同字节。 */
export function sortToolsByName<T extends { name: string }>(tools: readonly T[]): T[] {
	return [...tools].sort((a, b) => a.name.localeCompare(b.name));
}

interface CacheBlock {
	type?: string;
	text?: unknown;
	cache_control?: { type?: string; ttl?: string; [key: string]: unknown };
	[key: string]: unknown;
}

interface CacheMessage {
	role?: string;
	content?: unknown;
	[key: string]: unknown;
}

/** Anthropic 每个缓存断点最多回看的消息内容块位置数（包括断点自身所在块）。 */
export const ANTHROPIC_CACHE_LOOKBACK_POSITIONS = 20;

/** 记录在基准里的实际缓存断点：只含位置、档位与不可逆前缀指纹，不保存正文。 */
export interface SavedCacheBreakpoint {
	segment: 'system' | 'tools' | 'messages';
	/** messages 为 1 起的转换后内容块位置；system/tools 为 1 起的数组位置。 */
	position: number;
	/** messages 断点的前缀内容指纹（不含 cache_control）。 */
	fingerprint?: string;
	ttl?: string;
}

const cacheableBlockTypes = new Set([
	'text', 'image', 'document', 'tool_use', 'tool_result', 'search_result', 'server_tool_use', 'web_search_tool_result',
	'tool_addition', 'tool_removal',
]);

function blocks(value: unknown): CacheBlock[] | undefined {
	return Array.isArray(value) ? value as CacheBlock[] : undefined;
}

function isControl(value: unknown): value is { type: string; ttl?: string } {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const control = value as Record<string, unknown>;
	return typeof control.type === 'string';
}

/** 统计请求体里已有的缓存断点数量（系统块、工具、消息）。Anthropic 上限为 4。 */
export function countCacheBreakpoints(payload: Record<string, unknown>): number {
	let count = 0;
	const visit = (value: unknown) => {
		const list = blocks(value);
		if (!list) return;
		for (const block of list) if (block && isControl(block.cache_control)) count++;
	};
	visit(payload.system);
	visit(payload.tools);
	if (Array.isArray(payload.messages)) {
		for (const message of payload.messages as CacheMessage[]) visit(message?.content);
	}
	return count;
}

/** 收集请求体里所有已使用的缓存标记，用于沿用同一档位并避免混合 TTL。 */
function allCacheControls(payload: Record<string, unknown>): { type: string; ttl?: string }[] {
	const found: { type: string; ttl?: string }[] = [];
	const visit = (value: unknown) => {
		const list = blocks(value);
		if (!list) return;
		for (const block of list) {
			const control = block?.cache_control;
			if (!isControl(control)) continue;
			found.push({ type: control.type, ...(typeof control.ttl === 'string' && { ttl: control.ttl }) });
		}
	};
	visit(payload.system);
	visit(payload.tools);
	if (Array.isArray(payload.messages)) {
		for (const message of payload.messages as CacheMessage[]) visit(message?.content);
	}
	return found;
}

/** 取请求体里已使用的缓存档位（短/长），新断点沿用同一档位，避免混用 TTL。 */
function existingCacheControl(payload: Record<string, unknown>): { type: string; ttl?: string } | undefined {
	const controls = allCacheControls(payload);
	if (!controls.length) return undefined;
	const tiers = new Set(controls.map((control) => `${control.type}\u0000${control.ttl ?? ''}`));
	// 已有断点混用了不同 TTL 或类型时不追加新断点，避免请求出现混合档位。
	if (tiers.size > 1) return undefined;
	const first = controls[0]!;
	return { type: first.type, ...(first.ttl && { ttl: first.ttl }) };
}

function textOf(message: CacheMessage): string | undefined {
	if (typeof message.content === 'string') return message.content;
	const list = blocks(message.content);
	if (!list?.length || !list.every((block) => block.type === 'text' && typeof block.text === 'string')) return undefined;
	return list.map((block) => block.text as string).join('\n');
}

function stripMessageCacheControl(message: CacheMessage): { message: CacheMessage; changed: boolean } {
	const list = blocks(message.content);
	if (!list) return { message, changed: false };
	let changed = false;
	const content = list.map((block) => {
		if (!isControl(block?.cache_control)) return block;
		changed = true;
		const { cache_control: _ignored, ...rest } = block;
		return rest;
	});
	return changed ? { message: { ...message, content }, changed: true } : { message, changed: false };
}

function cacheableBlock(block: unknown): block is CacheBlock {
	if (!block || typeof block !== 'object' || Array.isArray(block)) return false;
	const item = block as CacheBlock;
	if (typeof item.type !== 'string' || !cacheableBlockTypes.has(item.type)) return false;
	if (item.type === 'text' && (typeof item.text !== 'string' || !item.text.trim())) return false;
	return !item.cache_control;
}

/** 块是否可以被安全地放置协议缓存断点（忽略其当前是否已经带标）。 */
function markableBlock(block: unknown): block is CacheBlock {
	if (!block || typeof block !== 'object' || Array.isArray(block)) return false;
	const item = block as CacheBlock;
	if (typeof item.type !== 'string' || !cacheableBlockTypes.has(item.type)) return false;
	if (item.type === 'text' && (typeof item.text !== 'string' || !item.text.trim())) return false;
	return true;
}

/** 不含协议 cache_control 的块内容副本；字符串消息统一成普通文本块，便于跨请求比对前缀。 */
function normalizedBlock(block: CacheBlock): CacheBlock {
	if (!('cache_control' in block)) return block;
	const { cache_control: _ignored, ...rest } = block;
	return rest;
}

interface BlockSlot {
	/** 消息角色（用户/助手/工具回执转换后的用户等），参与前缀指纹避免同文换角色误认。 */
	role?: string;
	/** 消息下标。 */
	messageIndex: number;
	/** 消息内块下标；字符串消息记为 0。 */
	blockIndex: number;
	/** 1 起、跨全部消息累计的内容块位置。 */
	position: number;
	/** 原始块（字符串消息用临时文本块表示）。 */
	block: CacheBlock;
	/** 该消息的原始内容是否为纯字符串。 */
	stringContent: boolean;
}

function blockSlots(messages: readonly CacheMessage[]): BlockSlot[] {
	const slots: BlockSlot[] = [];
	let position = 0;
	for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
		const message = messages[messageIndex]!;
		const role = typeof message.role === 'string' ? message.role : undefined;
		const content = message.content;
		if (typeof content === 'string') {
			position++;
			slots.push({ role, messageIndex, blockIndex: 0, position, block: { type: 'text', text: content }, stringContent: true });
			continue;
		}
		const list = blocks(content);
		if (!list?.length) continue;
		for (let blockIndex = 0; blockIndex < list.length; blockIndex++) {
			const block = list[blockIndex];
			if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
			position++;
			slots.push({ role, messageIndex, blockIndex, position, block, stringContent: false });
		}
	}
	return slots;
}

function prefixFingerprint(slots: readonly BlockSlot[], position: number): string {
	// 指纹包含消息角色、消息边界与块位置，避免同一段文字换角色或跨越消息边界时被当成旧前缀。
	const prefix = slots.slice(0, position).map((slot) => [slot.role ?? null, slot.messageIndex, slot.blockIndex, normalizedBlock(slot.block)]);
	return createHash('sha256').update(JSON.stringify(prefix)).digest('hex').slice(0, 32);
}

/** 计算最终 Anthropic 载荷在指定内容块位置的前缀指纹（不含 cache_control）。 */
export function anthropicBlockFingerprint(payload: unknown, position: number): string | undefined {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
	const messages = (payload as Record<string, unknown>).messages;
	if (!Array.isArray(messages)) return undefined;
	const slots = blockSlots(messages as CacheMessage[]);
	if (!Number.isSafeInteger(position) || position < 1 || position > slots.length) return undefined;
	return prefixFingerprint(slots, position);
}

/** 从最终 Anthropic 载荷提取实际缓存断点（位置、档位与前缀指纹）；用于诊断与前次断点复用。 */
export function extractAnthropicCacheBreakpoints(payload: unknown): SavedCacheBreakpoint[] {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
	const body = payload as Record<string, unknown>;
	const found: SavedCacheBreakpoint[] = [];
	const collect = (value: unknown, segment: 'system' | 'tools') => {
		const list = blocks(value);
		if (!list) return;
		list.forEach((block, index) => {
			const control = block?.cache_control;
			if (!isControl(control)) return;
			found.push({ segment, position: index + 1, ...(typeof control.ttl === 'string' && { ttl: control.ttl }) });
		});
	};
	collect(body.system, 'system');
	collect(body.tools, 'tools');
	if (Array.isArray(body.messages)) {
		const slots = blockSlots(body.messages as CacheMessage[]);
		for (const slot of slots) {
			const control = slot.block.cache_control;
			if (!isControl(control)) continue;
			found.push({ segment: 'messages', position: slot.position,
				fingerprint: prefixFingerprint(slots, slot.position), ...(typeof control.ttl === 'string' && { ttl: control.ttl }) });
		}
	}
	return found;
}

/** 受控位置映射确认后的常驻消息文本；只用于核对指定转换消息，不做全文搜索猜测。 */
export function anthropicMessageTextAt(payload: unknown, index: number): string | undefined {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Number.isSafeInteger(index) || index < 0) return undefined;
	const messages = (payload as Record<string, unknown>).messages;
	if (!Array.isArray(messages)) return undefined;
	const message = (messages as CacheMessage[])[index];
	return message && typeof message === 'object' ? textOf(message) : undefined;
}

/** 只保留消息内容断点的位置与指纹，供断点排布在不同协议/位置之间复用。 */
export function messageBreakpointReferences(breakpoints: readonly SavedCacheBreakpoint[] | undefined):
	{ position: number; fingerprint: string }[] {
	if (!breakpoints?.length) return [];
	return breakpoints.flatMap((item) => item.segment === 'messages' && item.fingerprint
		? [{ position: item.position, fingerprint: item.fingerprint }] : []);
}

export interface RollingCacheOptions {
	/** 仅本次请求携带的临时尾部提示文本（对应 ModelRequest 里的 transient 消息）；断点放在它们之前的稳定内容上。 */
	transientTail?: readonly string[];
	/** 受控标记推导出的临时尾部消息下标；存在时不再按全文匹配猜测尾部。 */
	transientTailIndices?: readonly number[];
	/** 同会话同路径前次请求的实际消息断点位置与指纹；只在旧前缀未变时用于跨大批次保留可查找位置。 */
	previous?: readonly { position: number; fingerprint: string }[];
	/** 回看窗口（包括断点自身所在块），缺省 20。 */
	lookbackPositions?: number;
	/** 受控标记命中的常驻记忆独立块在转换后消息中的下标（0 起）；仅由受控映射确认，不能证明时省略。 */
	residentMemoryMessage?: number;
	/** 服务端线程增量续接：SDK 只会发送从该消息下标起的后缀，断点只能落在实际传输的内容块上。 */
	threadContinue?: { prefixMessages: number };
}

/**
 * 在稳定内容边界补一个滚动缓存断点：Anthropic 协议、已有同档位缓存标记且总数未达 4 时生效。
 * 支持普通字符串与内容块，跳过思考块等不可标记块；尾部临时提示上的断点会被撤下并移到稳定历史末端，
 * 不把过期提示固定进历史。按转换后的内容块位置测距：前次断点仍在 20 位置回看窗口内时照常放在稳定末端；
 * 距离过大且旧前缀未变时，用同一名额保留前次实际断点，让另一个已有断点保护当前稳定末端。
 * 线程增量续接只发送后缀：前次断点落在被裁去的前缀时，在够得到的早期新回执上补一个断点，
 * 仍保留稳定末端并遵守最多 4 个断点。不改动其余已有字节；不满足条件、缓存关闭或线程续接载荷原样返回。
 */
export function addRollingCacheBreakpoint(payload: unknown, api: string, options: RollingCacheOptions = {}): unknown {
	if (api !== 'anthropic-messages' || !payload || typeof payload !== 'object') return payload;
	const body = payload as Record<string, unknown>;
	// 服务端线程的增量续接载荷本身只含新消息，无法标记省略的历史块，也不沿用完整历史的位置。
	const thread = body.thread;
	if (thread && typeof thread === 'object' && !Array.isArray(thread) && (thread as { type?: unknown }).type === 'continue') return payload;
	const rawMessages = body.messages;
	if (!Array.isArray(rawMessages) || rawMessages.length < 1) return payload;
	let messages = rawMessages as CacheMessage[];
	const control = existingCacheControl(body);
	if (!control) return payload;
	// 识别尾部临时提示：它们只属于本轮，不应该作为历史前缀的缓存写入位置。
	const controlledTail = options.transientTailIndices?.filter(index => Number.isSafeInteger(index) && index >= 0 && index < messages.length);
	const transientTexts = new Set(options.transientTail ?? []);
	let tailStart = messages.length;
	if (controlledTail?.length) {
		const expected = Array.from({ length: controlledTail.length }, (_, index) => messages.length - controlledTail.length + index);
		if (controlledTail.every((value, index) => value === expected[index])) tailStart = messages.length - controlledTail.length;
	} else if (transientTexts.size) {
		while (tailStart > 0) {
			const text = textOf(messages[tailStart - 1]!);
			if (text === undefined || !transientTexts.has(text)) break;
			tailStart--;
		}
	}
	const hasTransientTail = tailStart < messages.length;
	let changed = false;
	if (hasTransientTail) {
		const stripped = messages.map((message, index) => {
			if (index < tailStart) return message;
			const result = stripMessageCacheControl(message);
			if (result.changed) changed = true;
			return result.message;
		});
		if (changed) messages = stripped;
	}
	const strippedBody = changed ? { ...body, messages } : body;
	const memoryIndex = options.residentMemoryMessage;
	const hasMemoryBoundary = typeof memoryIndex === 'number' && Number.isSafeInteger(memoryIndex)
		&& memoryIndex >= 0 && memoryIndex < messages.length && memoryIndex < tailStart;
	const target = hasTransientTail ? tailStart - 1 : messages.length - 2;
	if (!hasMemoryBoundary && target < 0) return changed ? strippedBody : payload;
	const slots = blockSlots(messages);
	const slotsByPosition = new Map(slots.map((slot) => [slot.position, slot]));
	const threadPrefixMessages = options.threadContinue?.prefixMessages;
	const threadStart = typeof threadPrefixMessages === 'number' && Number.isSafeInteger(threadPrefixMessages)
		&& threadPrefixMessages >= 0 && threadPrefixMessages < messages.length ? threadPrefixMessages : undefined;
	const hasThread = threadStart !== undefined;
	const transmitted = (slot: BlockSlot) => threadStart === undefined || slot.messageIndex >= threadStart;
	const stableLastPosition = hasTransientTail
		? (slots.filter((slot) => slot.messageIndex < tailStart).at(-1)?.position ?? 0)
		: (slots.at(-1)?.position ?? 0);
	// 尾部临时消息不允许被选作断点，也不能作为前次断点的候选。
	const inTransient = (slot: BlockSlot) => hasTransientTail && slot.messageIndex >= tailStart;
	const marker = { ...control };
	// 现有稳定消息上的断点位置（SDK 通常已把最后一个消息标记在尾部）。
	const existingMessagePositions = slots.filter((slot) => !inTransient(slot) && isControl(slot.block.cache_control))
		.map((slot) => slot.position);
	// 线程续接时被裁去前缀里的断点不随请求发出，不计入本次传输的断点额度与覆盖判断。
	const transmittedExistingPositions = hasThread
		? existingMessagePositions.filter((position) => {
			const slot = slotsByPosition.get(position);
			return Boolean(slot && transmitted(slot));
		})
		: existingMessagePositions;
	const lookback = Math.max(1, Math.floor(options.lookbackPositions ?? ANTHROPIC_CACHE_LOOKBACK_POSITIONS));
	const maxReach = lookback - 1;
	const prefixAt = (position: number) => prefixFingerprint(slots, position);
	const previousValid = (options.previous ?? []).flatMap((reference) => {
		const slot = slotsByPosition.get(reference.position);
		if (!slot || inTransient(slot) || !markableBlock(slot.block)) return [];
		if (prefixAt(reference.position) !== reference.fingerprint) return [];
		return [slot];
	});
	// 已经存在的稳定断点本身就能覆盖前次位置（包含它自己先前写入的位置）。
	const coveredBy = (position: number, markers: Iterable<number>) => {
		for (const markerPosition of markers) if (markerPosition >= position && markerPosition - position <= maxReach) return true;
		return false;
	};
	const latestPrevious = previousValid.reduce<BlockSlot | undefined>((best, slot) =>
		!best || slot.position > best.position ? slot : best, undefined);
	const staticControlCount = (): number => {
		let count = 0;
		const visit = (value: unknown) => {
			const list = blocks(value);
			if (!list) return;
			for (const block of list) if (block && isControl(block.cache_control)) count++;
		};
		visit(body.system);
		visit(body.tools);
		return count;
	};
	// 线程续接时创建线程的系统和工具断点仍占服务额度；被裁去前缀里的历史消息断点不占本次额度。
	let total = hasThread
		? staticControlCount() + slots.filter((slot) => transmitted(slot) && !inTransient(slot) && isControl(slot.block.cache_control)).length
		: countCacheBreakpoints(strippedBody);
	const additions: BlockSlot[] = [];
	const addSlot = (slot: BlockSlot | undefined): void => {
		if (!slot || total >= 4) return;
		if (!transmitted(slot) || inTransient(slot) || !markableBlock(slot.block)) return;
		if (existingMessagePositions.includes(slot.position) || additions.some((item) => item.position === slot.position)) return;
		if (isControl(slot.block.cache_control)) return;
		additions.push(slot);
		total++;
	};
	// 线程续接够不到被裁去前缀里的旧断点时，找第一个在其回看窗口内的新可标记块。
	const findEarlySlot = (previous: BlockSlot): BlockSlot | undefined => {
		if (!hasThread) return undefined;
		const limit = previous.position + maxReach;
		for (const slot of slots) {
			if (slot.position <= previous.position || slot.position > limit) continue;
			if (!transmitted(slot) || inTransient(slot) || !markableBlock(slot.block) || isControl(slot.block.cache_control)) continue;
			if (existingMessagePositions.includes(slot.position) || additions.some((item) => item.position === slot.position)) continue;
			return slot;
		}
		return undefined;
	};
	const coverThreadPrevious = (previous: BlockSlot | undefined, plannedMarkers: Set<number>): void => {
		if (!previous || !hasThread || plannedMarkers.has(previous.position) || coveredBy(previous.position, plannedMarkers)
			|| isControl(previous.block.cache_control)) return;
		if (transmitted(previous)) { addSlot(previous); return; }
		const early = findEarlySlot(previous);
		if (early && coveredBy(previous.position, new Set([...plannedMarkers, early.position]))) addSlot(early);
	};
	if (hasMemoryBoundary) {
		const memoryMessage = messages[memoryIndex]!;
		// 常驻记忆块由发送层的受控标志映射成下标；只有确实是用户角色且稳定时才按跨轮边界排布。
		if (memoryMessage.role === 'user') {
			const lastMarkableIn = (messageIndex: number): BlockSlot | undefined => {
				for (let index = slots.length - 1; index >= 0; index--) {
					const slot = slots[index]!;
					if (slot.messageIndex !== messageIndex || inTransient(slot) || !transmitted(slot) || !markableBlock(slot.block)) continue;
					return slot;
				}
				return undefined;
			};
			// 跨轮稳定历史边界：常驻记忆块之前最后一个可缓存块，下一轮仍位于同一前缀。
			let historySlot: BlockSlot | undefined;
			for (let index = memoryIndex - 1; index >= 0; index--) {
				historySlot = lastMarkableIn(index);
				if (historySlot) break;
			}
			// 本轮最后稳定内容：常驻记忆块之后、临时尾部之前的最后一个可缓存块。
			let turnSlot: BlockSlot | undefined;
			for (let index = tailStart - 1; index >= memoryIndex; index--) {
				turnSlot = lastMarkableIn(index);
				if (turnSlot) break;
			}
			addSlot(historySlot);
			addSlot(turnSlot);
			const planned = new Set<number>([...transmittedExistingPositions, ...additions.map((slot) => slot.position)]);
			// 仅当更新的有效前次断点未被当前任何断点覆盖时才保留旧位置，避免永久锁死更早的位置。
			if (latestPrevious && !planned.has(latestPrevious.position)
				&& !coveredBy(latestPrevious.position, planned) && !isControl(latestPrevious.block.cache_control)) {
				if (hasThread) coverThreadPrevious(latestPrevious, planned);
				else addSlot(latestPrevious);
			}
		}
	} else {
		// 普通（无常驻记忆块）请求保持原有滚动目标：稳定末端之前、尚未带断点的最后一个可标记块。
		let tailCandidate: BlockSlot | undefined;
		for (let index = target; index >= 0 && index < messages.length; index--) {
			if (threadStart !== undefined && index < threadStart) break;
			const message = messages[index]!;
			if (typeof message.content === 'string') {
				if (message.content.trim()) tailCandidate = slots.find((slot) => slot.messageIndex === index && slot.stringContent);
				if (tailCandidate) break;
				continue;
			}
			const list = blocks(message.content);
			if (!list?.length) continue;
			// 消息里已经有断点时不再重复放在同一位置。
			if (list.some((block) => isControl(block?.cache_control))) break;
			for (let blockIndex = list.length - 1; blockIndex >= 0; blockIndex--) {
				if (cacheableBlock(list[blockIndex])) {
					tailCandidate = slots.find((slot) => slot.messageIndex === index && slot.blockIndex === blockIndex && !slot.stringContent);
					break;
				}
			}
			if (tailCandidate) break;
		}
		const tailPosition = tailCandidate?.position;
		// 只有已有稳定断点位于稳定末端之后才算已保护当前末端；尾部临时消息上的断点已被撤下，不算。
		const tailCovered = transmittedExistingPositions.some((position) => position >= (tailPosition ?? stableLastPosition));
		if (hasThread) {
			// 线程续接时已有更靠后的稳定末端断点（例如 SDK 在最后一条消息上的标记）就跳过前一条消息的冗余位置，
			// 把名额留给能命中旧断点的早期断点；否则照常保护当前稳定末端。
			const willAddTail = Boolean(tailCandidate && !transmittedExistingPositions.includes(tailCandidate.position) && !tailCovered);
			const planned = new Set<number>([...transmittedExistingPositions, ...(willAddTail && tailPosition !== undefined ? [tailPosition] : [])]);
			const boundedPrevious = latestPrevious && latestPrevious.position <= (tailPosition ?? stableLastPosition) ? latestPrevious : undefined;
			const retainPrevious = boundedPrevious && !planned.has(boundedPrevious.position)
				&& !coveredBy(boundedPrevious.position, planned) && !isControl(boundedPrevious.block.cache_control)
				? boundedPrevious : undefined;
			if (willAddTail) addSlot(tailCandidate);
			if (retainPrevious) coverThreadPrevious(retainPrevious, planned);
		} else {
			const planned = new Set<number>([...transmittedExistingPositions, ...(tailPosition !== undefined ? [tailPosition] : [])]);
			const boundedPrevious = latestPrevious && latestPrevious.position <= (tailPosition ?? stableLastPosition) ? latestPrevious : undefined;
			const retainPrevious = boundedPrevious && !planned.has(boundedPrevious.position)
				&& !coveredBy(boundedPrevious.position, planned) && !isControl(boundedPrevious.block.cache_control)
				? boundedPrevious : undefined;
			if (tailCandidate && !existingMessagePositions.includes(tailCandidate.position)) {
				if (retainPrevious) {
					if (!tailCovered) addSlot(tailCandidate);
					addSlot(retainPrevious);
				} else addSlot(tailCandidate);
			} else addSlot(retainPrevious);
		}
	}
	if (!additions.length) return changed ? strippedBody : payload;
	const byMessage = new Map<number, BlockSlot[]>();
	for (const slot of additions) byMessage.set(slot.messageIndex, [...byMessage.get(slot.messageIndex) ?? [], slot]);
	const nextMessages = messages.map((message, index) => {
		const additionsForMessage = byMessage.get(index);
		if (!additionsForMessage?.length) return message;
		if (typeof message.content === 'string') {
			return { ...message, content: [{ type: 'text', text: message.content, cache_control: marker }] };
		}
		const list = blocks(message.content);
		if (!list) return message;
		return { ...message, content: list.map((block, blockIndex) => additionsForMessage.some((slot) => slot.blockIndex === blockIndex)
			? { ...block, cache_control: marker } : block) };
	});
	return { ...body, messages: nextMessages };
}

/**
 * 整理 Anthropic 工具断点：任何带 defer_loading 的声明都不得同时携带 cache_control；
 * 工具断点统一放在最后一个稳定（非延迟）工具上，工具顺序、档位与既有引用保持不变。
 * 原本没有任何工具断点（关闭缓存）时原样返回。
 */
export function normalizeAnthropicToolCacheBreakpoints(payload: unknown): unknown {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
	const body = payload as Record<string, unknown>;
	const tools = Array.isArray(body.tools) ? body.tools as unknown[] : undefined;
	if (!tools?.length) return payload;
	const controls: { type: string; ttl?: string }[] = [];
	for (const tool of tools) {
		if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue;
		const control = (tool as { cache_control?: unknown }).cache_control;
		if (isControl(control)) controls.push({ type: control.type, ...(typeof control.ttl === 'string' && { ttl: control.ttl }) });
	}
	if (!controls.length) return payload;
	const tiers = new Set(controls.map((item) => `${item.type}\u0000${item.ttl ?? ''}`));
	// 混用档位时不擅自选择新的档位，直接去掉全部工具断点（较原状态只会减少断点数量）。
	const marker = tiers.size === 1 ? { ...controls[0]! } : undefined;
	let target = -1;
	for (let index = tools.length - 1; index >= 0; index--) {
		const tool = tools[index];
		if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue;
		if ((tool as { defer_loading?: unknown }).defer_loading !== true) { target = index; break; }
	}
	let changed = false;
	const nextTools = tools.map((tool, index) => {
		if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return tool;
		const record = tool as Record<string, unknown>;
		const hadControl = 'cache_control' in record && isControl(record.cache_control);
		if (!hadControl) return tool;
		changed = true;
		const { cache_control: _ignored, ...rest } = record;
		if (index === target && marker) return { ...rest, cache_control: marker };
		return rest;
	});
	if (!changed) return payload;
	// 目标工具原先没有标记、但其他工具曾被标记：还需要把标记补到目标工具上。
	if (marker && target >= 0 && !nextTools.some((tool, index) => index === target && tool && typeof tool === 'object'
		&& !Array.isArray(tool) && isControl((tool as { cache_control?: unknown }).cache_control))) {
		const targetTool = tools[target];
		if (targetTool && typeof targetTool === 'object' && !Array.isArray(targetTool)) {
			nextTools[target] = { ...(targetTool as Record<string, unknown>), cache_control: marker };
		}
	}
	// 若整理前后逐字节一致（例如标记本来就在最后一个非延迟工具上），保持原对象引用。
	const before = JSON.stringify(tools);
	const after = JSON.stringify(nextTools);
	return before === after ? payload : { ...body, tools: nextTools };
}
