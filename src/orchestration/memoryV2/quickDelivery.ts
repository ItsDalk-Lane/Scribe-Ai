import { isDispatchAudit, type DispatchAudit } from './dispatchAudit';
import { createHash } from 'node:crypto';
import type { MemoryV2QuickBinding, MemoryV2QuickSelection } from './quickTypes';
import type { MemoryV2EntryKind, MemoryV2ScopeType } from './types';

export const MEMORY_V2_DELIVERY_KIND = 'memory-v2';
export const MEMORY_V2_DELIVERY_VERSION = 1;
export const MEMORY_V2_DELIVERY_PART_BYTES = 24 * 1024;
export const MEMORY_V2_RESIDENT_MAX_ITEMS = 1_024;
/** 动态块是整个任务同时携带的唯一条数上限：配置范围与实际解析上限都不得超过 10。 */
export const MEMORY_V2_RECALL_MAX_ITEMS = 10;

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const scopes = new Set<MemoryV2ScopeType>(['personal', 'workspace', 'conversation', 'task']);
const entries = new Set<MemoryV2EntryKind>(['agent', 'dialog', 'side', 'subagent', 'plan', 'review', 'selection', 'automation', 'goal', 'notice', 'deep', 'extract', 'consolidate', 'wiki']);
const hashPattern = /^[a-f0-9]{64}$/u;

const partKeys = ['kind', 'after', 'group', 'part', 'parts', 'block', 'header'] as const;
const headerKeys = [
	'version', 'templateVersion', 'budgetVersion', 'queryHash', 'binding', 'configVersion', 'pinConfigVersion',
	'residentEnabled', 'residentBudgetTokens', 'recallEnabled', 'recallBudgetTokens', 'recallLimit',
	'residentTokens', 'recallTokens', 'residentCount', 'recallCount',
] as const;
const recipientKeys = ['providerId', 'model', 'protocol', 'baseUrl', 'fingerprint'] as const;
const itemKeys = ['recordId', 'alias', 'version', 'scope', 'sourceFingerprints', 'order'] as const;

export interface SavedMemoryV2Item {
	recordId: string;
	alias: string;
	version: number;
	scope: MemoryV2ScopeType;
	sourceFingerprints: string[];
	order: number;
}

export interface SavedMemoryV2Header {
	version: 1;
	templateVersion: string;
	budgetVersion: string;
	queryHash: string;
	binding: MemoryV2QuickBinding;
	configVersion: number;
	pinConfigVersion: number;
	residentEnabled: boolean;
	residentBudgetTokens: number;
	recallEnabled: boolean;
	recallBudgetTokens: number;
	recallLimit: number;
	residentTokens: number;
	recallTokens: number;
	residentCount: number;
	recallCount: number;
}

export interface SavedMemoryV2Delivery {
	kind: 'memory-v2';
	after: number;
	group: string;
	part: number;
	parts: number;
	block: 'resident' | 'recall' | 'empty';
	header: SavedMemoryV2Header;
	residentItems?: SavedMemoryV2Item[];
	recallItems?: SavedMemoryV2Item[];
}

/** 每次真实派发尝试独立记账，与可复用选择通过 group 关联；不保存请求或记忆正文。 */
export interface SavedMemoryV2Attempt {
	kind: 'memory-v2-attempt';
	after: number;
	group: string;
	requestId: string;
	attempt: number;
	send: number;
	audit?: DispatchAudit;
}

function record(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
	return Object.keys(value).every(key => allowed.includes(key));
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
	const allowed = new Set([...required, ...optional]);
	return required.every(key => key in value) && Object.keys(value).every(key => allowed.has(key));
}

function shortString(value: unknown, max: number, allowEmpty = false): value is string {
	return typeof value === 'string' && value.length <= max && (allowEmpty || value.length > 0);
}

function nonNegativeInt(value: unknown): value is number {
	return Number.isSafeInteger(value) && Number(value) >= 0;
}

function positiveInt(value: unknown): value is number {
	return Number.isSafeInteger(value) && Number(value) >= 1;
}

function canonicalItem(item: SavedMemoryV2Item): SavedMemoryV2Item {
	return {
		recordId: item.recordId, alias: item.alias, version: item.version, scope: item.scope,
		sourceFingerprints: [...item.sourceFingerprints], order: item.order,
	};
}

function selectionItem(value: unknown): value is SavedMemoryV2Item {
	if (!record(value) || !exactKeys(value, itemKeys)) return false;
	return shortString(value.recordId, 128) && shortString(value.alias, 64) && /^[A-Za-z][A-Za-z0-9._-]{0,63}$/u.test(value.alias)
		&& positiveInt(value.version) && typeof value.scope === 'string' && scopes.has(value.scope as MemoryV2ScopeType)
		&& Array.isArray(value.sourceFingerprints) && value.sourceFingerprints.length <= 64
		&& value.sourceFingerprints.every(item => shortString(item, 256))
		&& nonNegativeInt(value.order) && value.order < 10_000;
}

function recipientValid(value: unknown): boolean {
	return record(value) && exactKeys(value, recipientKeys)
		&& shortString(value.providerId, 256) && shortString(value.model, 256) && shortString(value.protocol, 128)
		&& shortString(value.baseUrl, 2_048) && shortString(value.fingerprint, 256);
}

function bindingValid(value: unknown): value is MemoryV2QuickBinding {
	if (!record(value) || !exactKeys(value, ['ownerContext', 'libraryId', 'workspaceKey', 'conversationId', 'entry', 'taskId', 'targetVersion'], ['workspaceKind', 'grantId', 'recipient'])) return false;
	if (!shortString(value.ownerContext, 512, true) || !shortString(value.libraryId, 256) || !shortString(value.conversationId, 256)
		|| !shortString(value.entry, 32) || !entries.has(value.entry as MemoryV2EntryKind)
		|| !shortString(value.taskId, 256) || !shortString(value.targetVersion, 512)) return false;
	if (value.workspaceKey !== null && !shortString(value.workspaceKey, 256)) return false;
	if (value.workspaceKind !== undefined && value.workspaceKind !== 'vault-root' && value.workspaceKind !== 'directory') return false;
	if (value.grantId !== undefined && !shortString(value.grantId, 256)) return false;
	if (value.recipient !== undefined && !recipientValid(value.recipient)) return false;
	return true;
}

function canonicalBinding(binding: MemoryV2QuickBinding): MemoryV2QuickBinding {
	return {
		ownerContext: binding.ownerContext, libraryId: binding.libraryId, workspaceKey: binding.workspaceKey,
		...(binding.workspaceKind ? { workspaceKind: binding.workspaceKind } : {}),
		conversationId: binding.conversationId, entry: binding.entry, taskId: binding.taskId, targetVersion: binding.targetVersion,
		...(binding.recipient ? { recipient: { ...binding.recipient } } : {}),
		...(binding.grantId ? { grantId: binding.grantId } : {}),
	};
}

function headerValid(value: unknown): value is SavedMemoryV2Header {
	if (!record(value) || !exactKeys(value, headerKeys) || value.version !== MEMORY_V2_DELIVERY_VERSION) return false;
	if (!shortString(value.templateVersion, 64) || !shortString(value.budgetVersion, 64) || !hashPattern.test(String(value.queryHash)) || !bindingValid(value.binding)) return false;
	if (!nonNegativeInt(value.configVersion) || !nonNegativeInt(value.pinConfigVersion)) return false;
	if (typeof value.residentEnabled !== 'boolean' || !nonNegativeInt(value.residentBudgetTokens) || value.residentBudgetTokens > 100_000) return false;
	if (typeof value.recallEnabled !== 'boolean' || !nonNegativeInt(value.recallBudgetTokens) || value.recallBudgetTokens > 100_000
		|| !positiveInt(value.recallLimit) || value.recallLimit > MEMORY_V2_RECALL_MAX_ITEMS) return false;
	if (!nonNegativeInt(value.residentTokens) || !nonNegativeInt(value.recallTokens)
		|| !nonNegativeInt(value.residentCount) || value.residentCount > MEMORY_V2_RESIDENT_MAX_ITEMS
		|| !nonNegativeInt(value.recallCount) || value.recallCount > MEMORY_V2_RECALL_MAX_ITEMS) return false;
	if (value.residentTokens > value.residentBudgetTokens || value.recallTokens > value.recallBudgetTokens) return false;
	if (value.residentCount === 0 && value.residentTokens !== 0) return false;
	if (value.recallCount === 0 && value.recallTokens !== 0) return false;
	return true;
}

function canonicalHeader(header: SavedMemoryV2Header): SavedMemoryV2Header {
	return {
		version: header.version, templateVersion: header.templateVersion, budgetVersion: header.budgetVersion,
		queryHash: header.queryHash, binding: canonicalBinding(header.binding), configVersion: header.configVersion,
		pinConfigVersion: header.pinConfigVersion, residentEnabled: header.residentEnabled,
		residentBudgetTokens: header.residentBudgetTokens, recallEnabled: header.recallEnabled,
		recallBudgetTokens: header.recallBudgetTokens, recallLimit: header.recallLimit,
		residentTokens: header.residentTokens, recallTokens: header.recallTokens,
		residentCount: header.residentCount, recallCount: header.recallCount,
	};
}

/** 新格式每段交付的独立校验：严格限定字段，动态条数不得超过 10；分组摘要由整份选择恢复时复核。 */
export function isMemoryV2DeliveryPart(value: unknown): value is SavedMemoryV2Delivery {
	if (!record(value) || value.kind !== MEMORY_V2_DELIVERY_KIND || !nonNegativeInt(value.after)) return false;
	if (!hashPattern.test(String(value.group)) || !positiveInt(value.parts) || value.parts > 64
		|| !nonNegativeInt(value.part) || value.part >= value.parts) return false;
	if (value.block !== 'resident' && value.block !== 'recall' && value.block !== 'empty') return false;
	if (!headerValid(value.header)) return false;
	if (!hasOnlyKeys(value, [...partKeys, ...(value.block === 'resident' ? ['residentItems'] : value.block === 'recall' ? ['recallItems'] : [])])) return false;
	if (!partKeys.every(key => key in value)) return false;
	const header = value.header;
	if (value.block === 'resident') {
		if (!Array.isArray(value.residentItems) || value.residentItems.length === 0
			|| value.residentItems.length > MEMORY_V2_RESIDENT_MAX_ITEMS
			|| !value.residentItems.every(selectionItem) || 'recallItems' in value
			|| value.residentItems.length > header.residentCount || header.residentCount === 0) return false;
		return true;
	}
	if (value.block === 'recall') {
		if (!Array.isArray(value.recallItems) || value.recallItems.length === 0
			|| value.recallItems.length > MEMORY_V2_RECALL_MAX_ITEMS
			|| !value.recallItems.every(selectionItem) || 'residentItems' in value
			|| value.recallItems.length > header.recallCount || header.recallCount === 0) return false;
		return true;
	}
	return !('residentItems' in value) && !('recallItems' in value) && header.residentCount === 0 && header.recallCount === 0;
}

export function isMemoryV2Attempt(value: unknown): value is SavedMemoryV2Attempt {
	return record(value) && value.kind === 'memory-v2-attempt' && exactKeys(value, ['kind', 'after', 'group', 'requestId', 'attempt', 'send'], ['audit'])
		&& (!('audit' in value) || isDispatchAudit(value.audit))
		&& nonNegativeInt(value.after) && hashPattern.test(String(value.group))
		&& shortString(value.requestId, 512) && nonNegativeInt(value.attempt) && nonNegativeInt(value.send);
}

function headerOf(selection: MemoryV2QuickSelection): SavedMemoryV2Header {
	return {
		version: MEMORY_V2_DELIVERY_VERSION,
		templateVersion: selection.templateVersion,
		budgetVersion: selection.budgetVersion,
		queryHash: selection.queryHash,
		binding: canonicalBinding(selection.binding),
		configVersion: selection.configVersion,
		pinConfigVersion: selection.pinConfigVersion,
		residentEnabled: selection.resident.enabled,
		residentBudgetTokens: selection.resident.budgetTokens,
		recallEnabled: selection.recall.enabled,
		recallBudgetTokens: selection.recall.budgetTokens,
		recallLimit: selection.recallLimit,
		residentTokens: selection.resident.tokens,
		recallTokens: selection.recall.tokens,
		residentCount: selection.resident.items.length,
		recallCount: selection.recall.items.length,
	};
}

function groupOf(header: SavedMemoryV2Header, resident: readonly SavedMemoryV2Item[], recall: readonly SavedMemoryV2Item[]): string {
	return sha256('scribe-memory-v2-delivery\0' + JSON.stringify([canonicalHeader(header), resident.map(canonicalItem), recall.map(canonicalItem)]));
}

function chunkItems(items: readonly SavedMemoryV2Item[], maxBytes: number): SavedMemoryV2Item[][] {
	if (!items.length) return [];
	const chunks: SavedMemoryV2Item[][] = [];
	let current: SavedMemoryV2Item[] = [];
	let size = 2;
	for (const item of items) {
		const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
		if (current.length && size + itemBytes > Math.max(256, maxBytes)) {
			chunks.push(current);
			current = [];
			size = 2;
		}
		current.push(item);
		size += itemBytes;
	}
	if (current.length) chunks.push(current);
	return chunks;
}

/** 每次提交重建完整选择；超过单段容量时拆成同组多段，恢复时缺段整份失效。 */
export function serializeMemoryV2DeliveryParts(
	selection: MemoryV2QuickSelection,
	after: number,
	options: { maxPartBytes?: number } = {},
): SavedMemoryV2Delivery[] {
	const header = headerOf(selection);
	const resident = [...selection.resident.items].sort((a, b) => a.order - b.order || a.recordId.localeCompare(b.recordId)).map(canonicalItem);
	const recall = [...selection.recall.items].sort((a, b) => a.order - b.order || a.recordId.localeCompare(b.recordId)).map(canonicalItem);
	const group = groupOf(header, resident, recall);
	const maxPartBytes = options.maxPartBytes ?? MEMORY_V2_DELIVERY_PART_BYTES;
	const residentChunks = chunkItems(resident, maxPartBytes);
	const recallChunks = chunkItems(recall, maxPartBytes);
	const layouts: { block: SavedMemoryV2Delivery['block']; residentItems?: SavedMemoryV2Item[]; recallItems?: SavedMemoryV2Item[] }[] = [
		...residentChunks.map(items => ({ block: 'resident' as const, residentItems: items })),
		...recallChunks.map(items => ({ block: 'recall' as const, recallItems: items })),
	];
	if (!layouts.length) layouts.push({ block: 'empty' });
	return layouts.map((layout, part) => ({
		kind: 'memory-v2', after, group, part, parts: layouts.length, ...layout, header,
	}));
}

export function memoryV2SelectionGroup(selection: MemoryV2QuickSelection, after: number): string | undefined {
	const part = serializeMemoryV2DeliveryParts(selection, after)[0];
	return part?.group;
}

export interface CollectedMemoryV2Selection {
	found: boolean;
	complete: boolean;
	reason?: string;
	selection?: MemoryV2QuickSelection;
}

/**
 * 只读取末尾最新一次完整提交：提交边界按不同分组或锚点区分，
 * 同一完整提交重复写入按分段去重；跨提交混段、缺段或分段乱序均整份失效。
 */
export function memoryV2LatestCommitParts(v2: readonly SavedMemoryV2Delivery[]): { parts: SavedMemoryV2Delivery[]; reason?: string } {
	if (!v2.length) return { parts: [], reason: 'missing' };
	const latest = v2.at(-1)!;
	if (!isMemoryV2DeliveryPart(latest)) return { parts: [], reason: 'invalid-part' };
	let start = v2.length - 1;
	while (start > 0) {
		const previous = v2[start - 1]!;
		if (previous.group !== latest.group || previous.after !== latest.after) break;
		start--;
	}
	const commit = v2.slice(start);
	const headerJson = JSON.stringify(canonicalHeader(latest.header));
	const byPart = new Map<number, SavedMemoryV2Delivery>();
	const counts = new Map<number, number>();
	for (let index = 0; index < commit.length; index++) {
		const part = commit[index]!;
		if (!isMemoryV2DeliveryPart(part)) return { parts: [], reason: 'invalid-part' };
		if (part.parts !== latest.parts || part.after !== latest.after || part.group !== latest.group
			|| JSON.stringify(canonicalHeader(part.header)) !== headerJson) {
			return { parts: [], reason: 'header-mismatch' };
		}
		// 同一提交的分段必须按 0..parts-1 顺序循环；乱序或跨提交拼接不算完整副本。
		if (part.part !== index % latest.parts) return { parts: [], reason: 'cross-commit' };
		const existing = byPart.get(part.part);
		if (existing && JSON.stringify(existing) !== JSON.stringify(part)) return { parts: [], reason: 'duplicate-part' };
		byPart.set(part.part, part);
		counts.set(part.part, (counts.get(part.part) ?? 0) + 1);
	}
	if (byPart.size !== latest.parts) return { parts: [], reason: 'missing-part' };
	for (let index = 0; index < latest.parts; index++) {
		if (!byPart.has(index)) return { parts: [], reason: 'missing-part' };
	}
	if (commit.length % latest.parts !== 0) return { parts: [], reason: 'duplicate-part' };
	const copies = commit.length / latest.parts;
	if ([...counts.values()].some(count => count !== copies)) return { parts: [], reason: 'duplicate-part' };
	return { parts: [...byPart.values()].sort((a, b) => a.part - b.part) };
}

/** 原子恢复：只恢复最新一次完整提交；头部一致、分组摘要与条目数匹配才构成完整选择。 */
export function collectMemoryV2Selection(deliveries: readonly { kind: string }[]): CollectedMemoryV2Selection {
	const v2 = deliveries.filter((item): item is SavedMemoryV2Delivery => item.kind === MEMORY_V2_DELIVERY_KIND);
	if (!v2.length) return { found: false, complete: false };
	const latest = v2.at(-1)!;
	if (!isMemoryV2DeliveryPart(latest)) return { found: true, complete: false, reason: 'invalid-part' };
	const group = latest.group;
	const commit = memoryV2LatestCommitParts(v2);
	if (!commit.parts.length) return { found: true, complete: false, reason: commit.reason ?? 'invalid-part' };
	const orderedParts = commit.parts;
	const resident = orderedParts.flatMap(part => part.residentItems ?? []);
	const recall = orderedParts.flatMap(part => part.recallItems ?? []);
	const header = canonicalHeader(latest.header);
	if (resident.length !== header.residentCount || recall.length !== header.recallCount) {
		return { found: true, complete: false, reason: 'count-mismatch' };
	}
	const residentOrdered = resident.map(canonicalItem);
	const recallOrdered = recall.map(canonicalItem);
	const orderOk = (items: readonly SavedMemoryV2Item[]) => {
		const ids = new Set<string>();
		const aliases = new Set<string>();
		return items.every((item, index) => {
			if (item.order !== index || ids.has(item.recordId) || aliases.has(item.alias)) return false;
			ids.add(item.recordId);
			aliases.add(item.alias);
			return true;
		});
	};
	if (!orderOk(residentOrdered) || !orderOk(recallOrdered)) {
		return { found: true, complete: false, reason: 'order-mismatch' };
	}
	const allIds = new Set<string>();
	const allAliases = new Set<string>();
	for (const item of [...residentOrdered, ...recallOrdered]) {
		if (allIds.has(item.recordId) || allAliases.has(item.alias)) return { found: true, complete: false, reason: 'duplicate-item' };
		allIds.add(item.recordId);
		allAliases.add(item.alias);
	}
	if (groupOf(header, residentOrdered, recallOrdered) !== group) {
		return { found: true, complete: false, reason: 'group-mismatch' };
	}
	const selection: MemoryV2QuickSelection = {
		format: 1,
		templateVersion: header.templateVersion,
		budgetVersion: header.budgetVersion,
		queryHash: header.queryHash,
		binding: canonicalBinding(header.binding),
		configVersion: header.configVersion,
		pinConfigVersion: header.pinConfigVersion,
		recallLimit: header.recallLimit,
		residentCount: header.residentCount,
		recallCount: header.recallCount,
		resident: {
			enabled: header.residentEnabled, budgetTokens: header.residentBudgetTokens, tokens: header.residentTokens,
			items: residentOrdered, overflow: [],
		},
		recall: {
			enabled: header.recallEnabled, budgetTokens: header.recallBudgetTokens, tokens: header.recallTokens,
			items: recallOrdered, overflow: [],
		},
	};
	return { found: true, complete: true, selection };
}

/** 幂等地把同一选择恢复成一个逻辑选择记录，供上下文组装使用。 */
export function toQuickSelection(value: unknown): MemoryV2QuickSelection | undefined {
	if (!record(value) || value.format !== 1 || !Array.isArray(value.resident) || !Array.isArray(value.recall)) return undefined;
	const selection = value as unknown as MemoryV2QuickSelection;
	return selection;
}
