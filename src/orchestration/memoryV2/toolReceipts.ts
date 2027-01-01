import { validWikiProof, wikiProofs, type WikiProof } from './wikiReader';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../knowledge/sqlite';
import type { MemoryV2Internal } from './internal';
import { rowNumber, rowString, loadRecord } from './rows';
import { readLibrarySettings, recordScopeAccess } from './internal';
import { documentCardSources, HISTORY_NOTE, SOURCE_NOTE, searchResult, summaryNote, unavailableSource, type SearchEngine } from './searchOps';
import { safeCardAlias } from './quickSelect';
import { normalizeRecipientBinding, evaluateGrantPure } from './grants';
import { sha256 } from './scope';
import { MEMORY_V2_TOOL_PROMPT_VERSION, isHistoryAlias, validateSearchResultShape, validateWriteResultShape } from './toolContract';
import type { MemoryV2QuickCard } from './quickTypes';
import { historyResults, readHistoryRefs, type HistoryRef } from './history';
import type { DeepSentSnapshot } from './deepOps';
import type {
	MemoryV2SearchMode, MemoryV2SearchResult, MemoryV2WriteResult,
} from './toolTypes';
import type { MemoryV2Context, MemoryV2ScopeType, MemoryV2TaskGrant } from './types';

type Db = SqliteDatabase;

export const MEMORY_V2_RECEIPT_VERSION = 1;
export { memoryV2ReceiptMarker, parseMemoryV2ReceiptMarker } from './receiptMarker';
const tokenPattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
// 调用号由模型服务提供。它可以是纯数字，仍须与真实调用、内外两层回执逐字匹配。
const callIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const safeIdPattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const hashPattern = /^[a-f0-9]{64}$/u;
const searchStatuses = ['ok', 'empty', 'pending', 'unavailable', 'denied', 'timeout', 'cancelled', 'budget', 'stale', 'invalid'] as const;
const writeStatuses = ['applied', 'preview', 'conflict', 'denied', 'unavailable', 'invalid', 'cancelled', 'stale'] as const;

export interface MemoryV2ReceiptItemRef {
	alias: string;
	recordId: string;
	version: number;
	scope: MemoryV2ScopeType;
	sourceFingerprints: string[];
}

export interface MemoryV2ReceiptBinding {
	taskId: string;
	targetVersion: string;
	conversationId: string;
	workspaceKey: string | null;
	grantId?: string;
	recipientKey?: string;
	templateVersion?: string;
	callId?: string;
}

export interface ReceiptFragment {
	index: number;
	count: number;
}

export interface SavedMemoryV2SearchReceipt {
	version: 1;
	tool: 'SearchMemory';
	token: string;
	mode: MemoryV2SearchMode;
	status: MemoryV2SearchResult['status'];
	items: MemoryV2ReceiptItemRef[];
	topicId?:string;
	topicVersion?:number;
	wiki?:WikiProof;
	detailTruncated?: boolean;
	truncated?: boolean;
	excerptRef?: string;
	job?: string;
	callId?: string;
	fragment?: ReceiptFragment;
	binding?: MemoryV2ReceiptBinding;
}

export interface SavedMemoryV2WriteReceipt {
	version: 1;
	tool: 'WriteMemory';
	token: string;
	status: MemoryV2WriteResult['status'];
	id: string | null;
	v: number | null;
	undo: string | null;
	reason: string;
	pendingId?: string;
	callId?: string;
	fragment?: ReceiptFragment;
	binding?: MemoryV2ReceiptBinding;
}

export type SavedMemoryV2Receipt = SavedMemoryV2SearchReceipt | SavedMemoryV2WriteReceipt;

/** 会话记录中的主动工具回执引用与所需状态；不保存查询正文、摘录或分析文本。 */
export interface SavedMemoryV2ReceiptsDelivery {
	kind: 'memory-v2-receipts';
	after: number;
	version: 1;
	group: string;
	part: number;
	count: number;
	receipts: SavedMemoryV2Receipt[];
}

export interface ReceiptDeepCheck {
	snapshotOf?(result: MemoryV2SearchResult): DeepSentSnapshot | undefined;
	canProject(ctx: MemoryV2Context, binding?: { grantId?: string; job?: string }): Promise<boolean>;
	recheckSnapshot?(ctx: MemoryV2Context, snapshot: DeepSentSnapshot, options: {
		grant?: MemoryV2TaskGrant | null; instruction?: string; steeringTexts?: string[];
	}): Promise<boolean>;
}

function validBinding(value: unknown): value is MemoryV2ReceiptBinding {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const item = value as MemoryV2ReceiptBinding;
	return Object.keys(value).every(key => ['taskId', 'targetVersion', 'conversationId', 'workspaceKey', 'grantId', 'recipientKey', 'templateVersion', 'callId'].includes(key))
		&& typeof item.taskId === 'string' && item.taskId.length <= 128
		&& typeof item.targetVersion === 'string' && item.targetVersion.length <= 128
		&& typeof item.conversationId === 'string' && item.conversationId.length <= 128
		&& (item.workspaceKey === null || typeof item.workspaceKey === 'string' && item.workspaceKey.length <= 128)
		&& (item.grantId === undefined || typeof item.grantId === 'string' && item.grantId.length <= 128)
		&& (item.recipientKey === undefined || (typeof item.recipientKey === 'string' && hashPattern.test(item.recipientKey)))
		&& (item.templateVersion === undefined || typeof item.templateVersion === 'string' && item.templateVersion.length <= 64)
		&& (item.callId === undefined || typeof item.callId === 'string' && callIdPattern.test(item.callId));
}

function validFragment(value: unknown): value is ReceiptFragment {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const item = value as ReceiptFragment;
	return Object.keys(value).every(key => ['index', 'count'].includes(key))
		&& Number.isSafeInteger(item.index) && Number.isSafeInteger(item.count)
		&& item.index >= 0 && item.count >= 1 && item.count <= 128 && item.index < item.count;
}

function validRef(value: unknown): value is MemoryV2ReceiptItemRef {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const item = value as MemoryV2ReceiptItemRef;
	return Object.keys(value).every(key => ['alias', 'recordId', 'version', 'scope', 'sourceFingerprints'].includes(key))
		&& safeIdPattern.test(item.alias) && typeof item.recordId === 'string' && item.recordId.length > 0 && item.recordId.length <= 128
		&& Number.isSafeInteger(item.version) && item.version >= 1 && item.version <= 2147483647
		&& ['personal', 'workspace', 'conversation', 'task'].includes(item.scope)
		&& Array.isArray(item.sourceFingerprints) && item.sourceFingerprints.every(fp => typeof fp === 'string' && hashPattern.test(fp));
}

export function isSavedMemoryV2Receipt(value: unknown): value is SavedMemoryV2Receipt {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	if (item.version !== 1 || typeof item.token !== 'string' || !tokenPattern.test(item.token)) return false;
	if (item.binding !== undefined && !validBinding(item.binding)) return false;
	if (item.callId !== undefined && (typeof item.callId !== 'string' || !callIdPattern.test(item.callId))) return false;
	if (item.fragment !== undefined && !validFragment(item.fragment)) return false;
	if (item.tool === 'SearchMemory') {
		const allowed = new Set(['version', 'tool', 'token', 'mode', 'status', 'items','topicId','topicVersion','wiki', 'detailTruncated', 'truncated', 'excerptRef', 'job', 'callId', 'fragment', 'binding']);
		if (!Object.keys(item).every(key => allowed.has(key))) return false;
		if (!['fast', 'detail', 'relation', 'timeline', 'source', 'history', 'deep'].includes(item.mode as string)) return false;
		if (!searchStatuses.includes(item.status as never)) return false;
		if (!Array.isArray(item.items) || item.items.length > 20 || !item.items.every(validRef)) return false;
		if (new Set(item.items.map(ref => (ref).alias)).size !== item.items.length) return false;
		if(item.wiki!==undefined && (!validWikiProof(item.wiki) || item.topicId!==item.wiki.id || item.topicVersion!==item.wiki.version)) return false;
		if (item.topicId !== undefined && (item.mode!=='detail' || typeof item.topicId!=='string'|| !/^T[a-f0-9]+$/u.test(item.topicId) || !Number.isSafeInteger(item.topicVersion))) return false;
		if (item.detailTruncated !== undefined && typeof item.detailTruncated !== 'boolean') return false;
		if (item.truncated !== undefined && typeof item.truncated !== 'boolean') return false;
		if (item.excerptRef !== undefined && (typeof item.excerptRef !== 'string' || !safeIdPattern.test(item.excerptRef))) return false;
		if (item.job !== undefined && (typeof item.job !== 'string' || !safeIdPattern.test(item.job))) return false;
		if (item.status === 'pending' && item.job === undefined) return false;
		return true;
	}
	if (item.tool === 'WriteMemory') {
		const allowed = new Set(['version', 'tool', 'token', 'status', 'id', 'v', 'undo', 'reason', 'pendingId', 'callId', 'fragment', 'binding']);
		if (!Object.keys(item).every(key => allowed.has(key))) return false;
		if (!writeStatuses.includes(item.status as never)) return false;
		if (item.id !== null && !(typeof item.id === 'string' && safeIdPattern.test(item.id))) return false;
		if (item.v !== null && !(typeof item.v === 'number' && Number.isSafeInteger(item.v) && item.v >= 1)) return false;
		if (item.undo !== null && !(typeof item.undo === 'string' && safeIdPattern.test(item.undo))) return false;
		if (typeof item.reason !== 'string' || Array.from(item.reason).length > 100) return false;
		if (item.pendingId !== undefined && (typeof item.pendingId !== 'string' || !safeIdPattern.test(item.pendingId))) return false;
		if (item.status === 'applied' && (item.id === null || item.v === null || item.undo === null)) return false;
		if (item.status !== 'applied' && (item.id !== null || item.v !== null || item.undo !== null)) return false;
		return true;
	}
	return false;
}

function fragmentKey(receipt: SavedMemoryV2Receipt): string {
	return `${receipt.tool}:${receipt.token}:${receipt.fragment?.index ?? 'x'}`;
}

const maxDeliveryBytes = 60 * 1024;

export function isSavedMemoryV2ReceiptsDelivery(value: unknown): value is SavedMemoryV2ReceiptsDelivery {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	const allowed = new Set(['kind', 'after', 'version', 'group', 'part', 'count', 'receipts']);
	if (!Object.keys(item).every(key => allowed.has(key))) return false;
	let byteLength: number;
	try { byteLength = Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch { return false; }
	if (byteLength > maxDeliveryBytes) return false;
	return item.kind === 'memory-v2-receipts' && item.version === 1
		&& Number.isSafeInteger(item.after) && Number(item.after) >= 0
		&& typeof item.group === 'string' && item.group.length > 0 && item.group.length <= 128
		&& Number.isSafeInteger(item.part) && Number(item.part) >= 0
		&& Number.isSafeInteger(item.count) && Number(item.count) >= 1 && Number(item.count) <= 1024
		&& Number(item.part) < Number(item.count)
		&& Array.isArray(item.receipts) && item.receipts.length > 0 && item.receipts.length <= 128
		&& item.receipts.every(isSavedMemoryV2Receipt)
		&& new Set(item.receipts.map(fragmentKey)).size === item.receipts.length;
}

function partBytes(receipts: readonly SavedMemoryV2Receipt[], after: number, group: string, part: number, count: number): number {
	return Buffer.byteLength(JSON.stringify({
		kind: 'memory-v2-receipts', after, version: 1, group, part, count, receipts,
	}), 'utf8');
}

function fragmentReceipts(receipt: SavedMemoryV2Receipt, after: number, group: string): SavedMemoryV2Receipt[] {
	if (receipt.tool !== 'SearchMemory' || !receipt.items.length) return [];
	const chunks: MemoryV2ReceiptItemRef[][] = [];
	let current: MemoryV2ReceiptItemRef[] = [];
	const probeCount = 128;
	const sizeOf = (items: MemoryV2ReceiptItemRef[]) => partBytes([{ ...receipt, items, fragment: { index: 0, count: probeCount } }], after, group, 0, 1024);
	for (const item of receipt.items) {
		if (current.length && sizeOf([...current, item]) > maxDeliveryBytes) {
			chunks.push([...current]);
			current = [];
		}
		if (!current.length && sizeOf([item]) > maxDeliveryBytes) return [];
		current.push(item);
	}
	if (current.length) chunks.push([...current]);
	if (chunks.length <= 1) return [];
	const count = chunks.length;
	return chunks.map((items, index) => ({ ...receipt, items, fragment: { index, count } }));
}

export function serializeMemoryV2ReceiptParts(receipts: readonly SavedMemoryV2Receipt[], after: number): SavedMemoryV2ReceiptsDelivery[] {
	if (!receipts.length) return [];
	const group = createHash('sha256').update(JSON.stringify(receipts)).digest('hex').slice(0, 32);
	const entries: SavedMemoryV2Receipt[] = [];
	for (const receipt of receipts) {
		if (partBytes([receipt], after, group, 0, 1024) <= maxDeliveryBytes) {
			entries.push(receipt);
			continue;
		}
		const fragments = fragmentReceipts(receipt, after, group);
		if (!fragments.length) throw new Error('单条回执超过存储事件容量且无法按完整条目分段。');
		entries.push(...fragments);
	}
	const batches: SavedMemoryV2Receipt[][] = [];
	let current: SavedMemoryV2Receipt[] = [];
	for (const entry of entries) {
		if (current.length && (current.length >= 128 || partBytes([...current, entry], after, group, 0, 1024) > maxDeliveryBytes)) {
			batches.push(current);
			current = [];
		}
		current.push(entry);
	}
	if (current.length) batches.push(current);
	const count = batches.length;
	if (count > 1024) throw new Error('回执分段超过存储事件上限。');
	const parts = batches.map((batch, part) => ({
		kind: 'memory-v2-receipts' as const, after, version: 1 as const, group, part, count, receipts: batch,
	}));
	if (parts.some(part => partBytes(part.receipts, part.after, part.group, part.part, part.count) > maxDeliveryBytes)) {
		throw new Error('回执分段超过单条存储事件容量。');
	}
	return parts;
}

interface ValidatedGroup {
	group: string;
	parts: SavedMemoryV2ReceiptsDelivery[];
	positions: number[];
}

function scalarOf(receipt: SavedMemoryV2Receipt): string {
	if (receipt.tool === 'SearchMemory') {
		const { items: _items, fragment: _fragment, ...rest } = receipt;
		return JSON.stringify(rest);
	}
	const { fragment: _fragment, ...rest } = receipt;
	return JSON.stringify(rest);
}

function validateGroup(parts: SavedMemoryV2ReceiptsDelivery[], positions: number[]): boolean {
	const first = parts[0]!;
	const count = first.count;
	const after = first.after;
	if (parts.length !== count) return false;
	for (let index = 0; index < count; index++) {
		const part = parts[index]!;
		if (part.part !== index || part.count !== count || part.after !== after || part.group !== first.group) return false;
	}
	for (let index = 1; index < positions.length; index++) {
		if (positions[index] !== positions[index - 1]! + 1) return false;
	}
	const byToken = new Map<string, SavedMemoryV2Receipt[]>();
	for (const part of parts) {
		for (const receipt of part.receipts) {
			const key = `${receipt.tool}:${receipt.token}`;
			const list = byToken.get(key) ?? [];
			list.push(receipt);
			byToken.set(key, list);
		}
	}
	for (const list of byToken.values()) {
		if (list.length === 1) {
			if (list[0]!.fragment) return false;
			continue;
		}
		const fragments = list.filter(item => item.fragment);
		if (fragments.length !== list.length || fragments.some((f,i)=>f.fragment!.index!==i)) return false;
		if (fragments.some(item => item.tool !== 'SearchMemory')) return false;
		const expected = list[0]!.fragment!.count;
		if (expected < 2 || fragments.length !== expected) return false;
		const indexes = new Set<number>();
		const scalars = new Set(fragments.map(scalarOf));
		if (scalars.size !== 1) return false;
		for (const item of fragments) {
			if (item.fragment!.count !== expected || indexes.has(item.fragment!.index)) return false;
			indexes.add(item.fragment!.index);
		}
		for (let index = 0; index < expected; index++) if (!indexes.has(index)) return false;
		if (fragments.some(item => item.tool === 'SearchMemory' && !item.items.length)) return false;
		// 重组后重新校验条目总数、别名与记录编号唯一性，任何重复或超限整份失效。
		const ordered = [...fragments].sort((left, right) => left.fragment!.index - right.fragment!.index);
		const items: MemoryV2ReceiptItemRef[] = [];
		const aliases = new Set<string>();
		const recordIds = new Set<string>();
		for (const fragment of ordered) {
			if (fragment.tool !== 'SearchMemory') return false;
			for (const item of fragment.items) {
				if (aliases.has(item.alias) || recordIds.has(item.recordId)) return false;
				aliases.add(item.alias);
				recordIds.add(item.recordId);
				items.push(item);
			}
		}
		if (items.length > 20) return false;
		const base = scalarOf(list[0]!) ? (() => {
			const { fragment: _fragment, ...rest } = list[0] as SavedMemoryV2SearchReceipt;
			return rest;
		})() : undefined;
		if (!base || !isSavedMemoryV2Receipt({ ...base, items })) return false;
	}
	return true;
}

function validGroups(deliveries: readonly { kind: string }[]): ValidatedGroup[] {
	const all: { item: SavedMemoryV2ReceiptsDelivery; index: number }[] = [];
	deliveries.forEach((item, index) => {
		if (item.kind === 'memory-v2-receipts' && isSavedMemoryV2ReceiptsDelivery(item)) all.push({ item, index });
	});
	const groups = new Map<string, { parts: SavedMemoryV2ReceiptsDelivery[]; positions: number[] }>();
	for (const { item, index } of all) {
		const entry = groups.get(item.group) ?? { parts: [], positions: [] };
		entry.parts.push(item);
		entry.positions.push(index);
		groups.set(item.group, entry);
	}
	const result: ValidatedGroup[] = [];
	for (const [group, entry] of groups) {
		// 同组分段必须在交付记录中连续出现，且全部使用同一消息锚点。
		let contiguous = true;
		for (let index = entry.positions[0]!; index <= entry.positions[entry.positions.length - 1]!; index++) {
			const delivery = deliveries[index] as SavedMemoryV2ReceiptsDelivery | undefined;
			if (!delivery || delivery.kind !== 'memory-v2-receipts' || delivery.group !== group) { contiguous = false; break; }
		}
		if (!contiguous) continue;
		if (!validateGroup(entry.parts, entry.positions)) continue;
		result.push({ group, parts: entry.parts, positions: entry.positions });
	}
	return result;
}

function mergeGroup(parts: readonly SavedMemoryV2ReceiptsDelivery[]): SavedMemoryV2Receipt[] {
	const order: string[] = [];
	const normal = new Map<string, SavedMemoryV2Receipt>();
	const fragments = new Map<string, { base: SavedMemoryV2Receipt; entries: Map<number, SavedMemoryV2SearchReceipt> }>();
	for (const part of parts) {
		for (const receipt of part.receipts) {
			const key = `${receipt.tool}:${receipt.token}`;
			if (!normal.has(key) && !fragments.has(key)) order.push(key);
			if (receipt.fragment && receipt.tool === 'SearchMemory') {
				const entry = fragments.get(key) ?? { base: receipt as SavedMemoryV2Receipt, entries: new Map() };
				entry.entries.set(receipt.fragment.index, receipt);
				fragments.set(key, entry);
			} else {
				normal.set(key, receipt);
			}
		}
	}
	const merged: SavedMemoryV2Receipt[] = [];
	for (const key of order) {
		const plain = normal.get(key);
		if (plain) { merged.push(plain); continue; }
		const entry = fragments.get(key);
		if (!entry) continue;
		const { fragment: _fragment, ...base } = entry.base as SavedMemoryV2SearchReceipt;
		const count = entry.base.fragment!.count;
		const items: MemoryV2ReceiptItemRef[] = [];
		for (let index = 0; index < count; index++) {
			const part = entry.entries.get(index);
			if (!part) return [];
			items.push(...part.items);
		}
		merged.push({ ...base, items });
	}
	return merged;
}

/** 只接受末尾最新一组连续完整分段；缺段、乱序、重复、跨段混组或不同消息锚点整份失效。 */
export function latestMemoryV2ReceiptsGroup(deliveries: readonly { kind: string }[]): SavedMemoryV2ReceiptsDelivery[] {
	const last = [...deliveries].reverse().find(item => item.kind === 'memory-v2-receipts');
	if (!last || !isSavedMemoryV2ReceiptsDelivery(last)) return [];
	const group = validGroups(deliveries).find(item => item.group === last.group);
	return group ? group.parts : [];
}

export function memoryV2ReceiptsAt(deliveries: readonly { kind: string }[]): Map<string, SavedMemoryV2Receipt> {
	const map = new Map<string, SavedMemoryV2Receipt>();
	for (const receipt of mergeGroup(latestMemoryV2ReceiptsGroup(deliveries))) map.set(receipt.token, receipt);
	return map;
}

/** 同组只可连续出现一次。仅继承已通过分段校验的组号，防止重开后重复追加使整组失效。 */
export function completeReceiptGroups(deliveries: readonly { kind: string }[]): string[] {
	return validGroups(deliveries).map(group => group.group);
}

/** 同一工具回执在后一次请求中可能改变状态或被裁剪。查看发送记录时保留各次完整版本。 */
export function memoryV2ReceiptHistory(deliveries: readonly { kind: string }[]): SavedMemoryV2Receipt[] {
	return validGroups(deliveries).flatMap(group => mergeGroup(group.parts));
}

/** 所有完整分段组中的回执引用；同一 token 以较后记录为准。 */
export function allMemoryV2ReceiptsAt(deliveries: readonly { kind: string }[]): Map<string, SavedMemoryV2Receipt> {
	const map = new Map<string, SavedMemoryV2Receipt>();
	for (const group of validGroups(deliveries)) {
		for (const receipt of mergeGroup(group.parts)) map.set(receipt.token, receipt);
	}
	return map;
}

export interface ReceiptIssueSearchMeta {
	mode: MemoryV2SearchMode;
	topicId?:string;
	topicVersion?:number;
	detailTruncated?: boolean;
	truncated?: boolean;
	excerptRef?: string;
	job?: string;
	callId?: string;
	deepSent?: DeepSentSnapshot;
}

interface SnapshotEntry {
	history?: HistoryRef[];
	tool: 'SearchMemory' | 'WriteMemory';
	result: MemoryV2SearchResult | MemoryV2WriteResult;
	resultJson: string;
	descriptor: SavedMemoryV2Receipt;
	binding: MemoryV2ReceiptBinding;
	createdAt: number;
	deepSent?: DeepSentSnapshot;
}

export interface ProjectReceiptInput {
	token: string;
	tool: 'SearchMemory' | 'WriteMemory';
	saved?: SavedMemoryV2Receipt;
	grant?: MemoryV2TaskGrant | null;
	instruction?: string;
	steeringTexts?: string[];
	callId?: string;
}

export interface ProjectReceiptResult {
	content: string;
	descriptor?: SavedMemoryV2Receipt;
	stale: boolean;
}

export interface ReceiptRuntime {
	dispose(): void;
	allocateToken(tool: 'SearchMemory' | 'WriteMemory'): string;
	registerSearch(ctx: MemoryV2Context, token: string, result: MemoryV2SearchResult, meta: ReceiptIssueSearchMeta, binding: MemoryV2ReceiptBinding): Promise<SavedMemoryV2SearchReceipt>;
	registerWrite(ctx: MemoryV2Context, token: string, result: MemoryV2WriteResult, binding: MemoryV2ReceiptBinding, meta?: { pendingId?: string; callId?: string }): Promise<SavedMemoryV2WriteReceipt>;
	project(ctx: MemoryV2Context, input: ProjectReceiptInput): Promise<ProjectReceiptResult>;
	validate(ctx: MemoryV2Context, descriptor: SavedMemoryV2Receipt, grant?: MemoryV2TaskGrant | null): Promise<boolean>;
	recordDelivered(token: string, descriptor: SavedMemoryV2Receipt, content: string): void;
	peek(token: string): SavedMemoryV2Receipt | undefined;
	releaseTask(ctx: MemoryV2Context): void;
}

function staleSearchJson(): string {
	return JSON.stringify(searchResult('stale', { gaps: ['结果已失效'] }));
}

function staleWriteJson(): string {
	return JSON.stringify({ status: 'stale', id: null, v: null, undo: null, reason: 'stale' });
}

function unsuccessfulSearch(receipt: SavedMemoryV2SearchReceipt): MemoryV2SearchResult {
	if (receipt.mode === 'source' && receipt.status === 'unavailable') return unavailableSource();
	return searchResult(receipt.status, { truncated: receipt.truncated === true });
}

function emptySearch(status: MemoryV2SearchResult['status'], extra: Partial<MemoryV2SearchResult> = {}): MemoryV2SearchResult {
	return searchResult(status, extra);
}

function bindingMatchesContext(ctx: MemoryV2Context, binding: MemoryV2ReceiptBinding | undefined, workspaceKey: string | null,
	grant: MemoryV2TaskGrant | null | undefined): boolean {
	if (!binding) return false;
	if ((ctx.taskId ?? '') !== binding.taskId) return false;
	if ((ctx.targetVersion ?? '') !== binding.targetVersion) return false;
	if ((ctx.conversationId ?? '') !== binding.conversationId) return false;
	if ((workspaceKey ?? null) !== (binding.workspaceKey ?? null)) return false;
	if ((binding.recipientKey ?? '') !== recipientKeyOf(ctx)) return false;
	// 旧普通回执仍按当前权限从记录重建。主题片段在恢复时还须通过当版摘要和位置校验。
	if (!binding.templateVersion || ![MEMORY_V2_TOOL_PROMPT_VERSION, '2.3.0', '2.6.0', '2.7.0'].includes(binding.templateVersion)) return false;
	if (grant?.id) {
		if (binding.grantId !== grant.id) return false;
	} else if (binding.grantId) return false;
	return true;
}

function recipientKeyOf(ctx: MemoryV2Context): string {
	const recipient = normalizeRecipientBinding(ctx.recipient);
	return recipient ? sha256('scribe-memory-v2-receipt-recipient\0' + JSON.stringify([recipient.providerId, recipient.model, recipient.protocol, recipient.baseUrl, recipient.fingerprint])) : '';
}

export function createReceiptRuntime(rt: MemoryV2Internal, getSearch: () => SearchEngine, deep?: ReceiptDeepCheck): ReceiptRuntime {
	const snapshots = new Map<string, SnapshotEntry>();
	const maxSnapshots = 256;
	let disposed=false;
	function live() {
		if (!disposed && (!rt.options.lifetime || rt.options.lifetime.accepts(undefined))) return true;
		snapshots.clear();
		return false;
	}
	function requireLive() {
		if (!live()) throw new Error('记忆服务已退出。');
	}

	function remember(entry: SnapshotEntry) {
		requireLive();
		snapshots.set(entry.descriptor.token, entry);
		if (snapshots.size > maxSnapshots) {
			const oldest = [...snapshots.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
			if (oldest) snapshots.delete(oldest.descriptor.token);
		}
	}

	function callIdMatches(descriptor: { callId?: string; binding?: MemoryV2ReceiptBinding }, callId?: string): boolean {
		const outer = descriptor.callId;
		const inner = descriptor.binding?.callId;
		if (!outer || !inner || outer !== inner) return false;
		if (callId === undefined) return false;
		return callId === outer;
	}

	async function writeAllowedNow(ctx: MemoryV2Context, grant: MemoryV2TaskGrant | null | undefined): Promise<boolean> {
		const db = await rt.db.readDb();
		if (!db) return false;
		const library = readLibrarySettings(db);
		if (!library.masterEnabled) return false;
		// 以数据库授权记录为准，避免任务执行期间绑定更新后旧快照误判。
		let storedGrant: MemoryV2TaskGrant | null | undefined = grant?.id
			? await import('./grantsOps').then(module => module.getGrant(rt, grant.id)).catch(() => undefined) : undefined;
		if (!storedGrant) {
			const row = db.prepare(`SELECT id FROM grants WHERE owner_context = ? AND conversation_id = ? AND task_id = ? AND target_version = ?
				ORDER BY captured_at DESC LIMIT 1`).get(rt.ownerContext, ctx.conversationId ?? '', ctx.taskId ?? '', ctx.targetVersion ?? '') as { id?: string } | undefined;
			storedGrant = row?.id ? await import('./grantsOps').then(module => module.getGrant(rt, row.id!)).catch(() => undefined) : null;
		}
		if (!storedGrant) return false;
		const evaluation = evaluateGrantPure(storedGrant, { recipient: ctx.recipient }, {
			ownerContext: rt.ownerContext, libraryId: storedGrant.libraryId, entry: storedGrant.entry,
			workspaceKey: await import('./internal').then(module => module.workspaceKeyOf(rt, ctx)).catch(() => null), conversationId: ctx.conversationId,
			taskId: ctx.taskId, targetVersion: ctx.targetVersion,
		}, library.masterEnabled, false, {
			deepEnabled: library.deepEnabled, deepAuthorized: library.deepAuthorized,
		});
		return evaluation.state === 'allowed' && evaluation.tools.write && evaluation.purposes['tool-write']?.allowed === true;
	}

	async function appliedWriteStillValid(db: Db, ctx: MemoryV2Context, stored: MemoryV2WriteResult): Promise<boolean> {
		if (stored.status !== 'applied' || !stored.id || stored.v === null || !stored.undo) return false;
		const token = db.prepare('SELECT * FROM write_undo_tokens WHERE token = ?').get(stored.undo);
		if (!token || rowString(token, 'actor') !== rt.ownerContext) return false;
		if (rowNumber(token, 'consumed_at') || rowNumber(token, 'expires_at') <= rt.now()) return false;
		const operation = db.prepare('SELECT * FROM operations WHERE id = ?').get(rowString(token, 'operation_id'));
		if (!operation || rowString(operation, 'actor') !== rt.ownerContext || rowString(operation, 'undone_by')) return false;
		const undoneBy = operation as { undone_by?: unknown };
		if (undoneBy.undone_by) return false;
		const record = loadRecord(db, stored.id, { includeForgotten: true, includePurged: true });
		if (!record || record.status === 'purged' || record.version !== stored.v) return false;
		const workspaceKey = await import('./internal').then(module => module.workspaceKeyOf(rt, ctx)).catch(() => undefined);
		if (workspaceKey === undefined) return false;
		return recordScopeAccess(db, ctx, record, workspaceKey, 'read').allowed;
	}

	async function currentWriteProjection(ctx: MemoryV2Context, descriptor: SavedMemoryV2WriteReceipt, grant: MemoryV2TaskGrant | null | undefined): Promise<ProjectReceiptResult> {
		const db = await rt.db.readDb();
		if (!db) return { content: staleWriteJson(), descriptor, stale: true };
		if (!await writeAllowedNow(ctx, grant)) return { content: staleWriteJson(), descriptor, stale: true };
		if (descriptor.pendingId) {
			const pending = db.prepare('SELECT * FROM pending_writes WHERE id = ? AND actor = ?').get(descriptor.pendingId, rt.ownerContext);
			if (!pending) return { content: staleWriteJson(), descriptor, stale: true };
			const status = rowString(pending, 'status');
			const currentKey = await import('./internal').then(module => module.workspaceKeyOf(rt, ctx)).catch(() => undefined);
			if (currentKey === undefined || (rowString(pending, 'workspace_key') || null) !== (currentKey ?? null)) return { content: staleWriteJson(), descriptor, stale: true };
			if (rowString(pending, 'task_id') && rowString(pending, 'task_id') !== (ctx.taskId ?? '')) return { content: staleWriteJson(), descriptor, stale: true };
			if (rowString(pending, 'conversation_id') && rowString(pending, 'conversation_id') !== (ctx.conversationId ?? '')) return { content: staleWriteJson(), descriptor, stale: true };
			if (rowString(pending, 'grant_id') && rowString(pending, 'grant_id') !== (grant?.id ?? '')) return { content: staleWriteJson(), descriptor, stale: true };
			if (status === 'cancelled') {
				return { content: JSON.stringify({ status: 'cancelled', id: null, v: null, undo: null, reason: 'cancelled' }), descriptor, stale: false };
			}
			if (status === 'stale' || status === 'applying') return { content: staleWriteJson(), descriptor, stale: true };
			if (status === 'preview' && rowNumber(pending, 'expires_at') <= rt.now()) return { content: staleWriteJson(), descriptor, stale: true };
			if (status === 'applied') {
				try {
					const stored = JSON.parse(rowString(pending, 'result_json') || '{}') as MemoryV2WriteResult;
					if (stored.status === 'applied' && validateWriteResultShape(stored) && await appliedWriteStillValid(db, ctx, stored)) {
						const next: SavedMemoryV2WriteReceipt = {
							...descriptor, status: 'applied', id: stored.id, v: stored.v, undo: stored.undo, reason: stored.reason,
						};
						return { content: JSON.stringify(stored), descriptor: next, stale: false };
					}
				} catch { /* fall through */ }
				const nextStale: SavedMemoryV2WriteReceipt = { ...descriptor, status: 'stale', id: null, v: null, undo: null, reason: 'stale' };
				return { content: staleWriteJson(), descriptor: nextStale, stale: true };
			}
			if (status === 'preview') {
				return { content: JSON.stringify({ status: 'preview', id: null, v: null, undo: null, reason: rowString(pending, 'reason') || descriptor.reason }), descriptor, stale: false };
			}
			return { content: staleWriteJson(), descriptor, stale: true };
		}
		if (descriptor.status !== 'applied') {
			return { content: JSON.stringify({ status: descriptor.status, id: null, v: null, undo: null, reason: descriptor.reason }), descriptor, stale: false };
		}
		if (!descriptor.id || descriptor.v === null || !descriptor.undo) return { content: staleWriteJson(), descriptor, stale: true };
		const token = db.prepare('SELECT * FROM write_undo_tokens WHERE token = ?').get(descriptor.undo);
		if (!token || rowString(token, 'actor') !== rt.ownerContext) return { content: staleWriteJson(), descriptor, stale: true };
		if (rowNumber(token, 'consumed_at') || rowNumber(token, 'expires_at') <= rt.now()) return { content: staleWriteJson(), descriptor, stale: true };
		const operationId = rowString(token, 'operation_id');
		const operation = db.prepare('SELECT * FROM operations WHERE id = ?').get(operationId);
		if (!operation || rowString(operation, 'actor') !== rt.ownerContext) return { content: staleWriteJson(), descriptor, stale: true };
		const record = loadRecord(db, descriptor.id, { includeForgotten: true, includePurged: true });
		if (!record || record.status === 'purged' || record.version !== descriptor.v) return { content: staleWriteJson(), descriptor, stale: true };
		const workspaceKey = await import('./internal').then(module => module.workspaceKeyOf(rt, ctx)).catch(() => undefined);
		if (workspaceKey === undefined || !recordScopeAccess(db, ctx, record, workspaceKey, 'read').allowed) return { content: staleWriteJson(), descriptor, stale: true };
		return { content: JSON.stringify({ status: 'applied', id: descriptor.id, v: descriptor.v, undo: descriptor.undo, reason: descriptor.reason }), descriptor, stale: false };
	}

	async function validateSearchDescriptor(ctx: MemoryV2Context, descriptor: SavedMemoryV2SearchReceipt, options: { grant?: MemoryV2TaskGrant | null; instruction?: string; steeringTexts?: string[]; allowDeepAnalysis: boolean; deepSent?: DeepSentSnapshot }): Promise<{ ok: boolean; result?: MemoryV2SearchResult }> {
		if (descriptor.status !== 'ok' && descriptor.status !== 'pending') return { ok: true };
		if (descriptor.status === 'pending') {
			if (!descriptor.job) return { ok: false };
			const db = await rt.db.readDb();
			if (!db) return { ok: false };
			const row = db.prepare('SELECT status, task_id, conversation_id, target_version FROM deep_jobs WHERE id = ? AND actor = ?').get(descriptor.job, rt.ownerContext);
			if (!row) return { ok: false };
			if (rowString(row, 'task_id') !== (ctx.taskId ?? '') || rowString(row, 'conversation_id') !== (ctx.conversationId ?? '')
				|| rowString(row, 'target_version') !== (ctx.targetVersion ?? '')) return { ok: false };
			if (!['running', 'pending', 'done', 'delivered'].includes(rowString(row, 'status'))) return { ok: false };
			if (deep && !await deep.canProject(ctx, { ...(descriptor.binding?.grantId ? { grantId: descriptor.binding.grantId } : {}), job: descriptor.job })) return { ok: false };
			return { ok: true, result: emptySearch('pending', { job: descriptor.job }) };
		}
		if (descriptor.mode === 'history') {
			const entry = snapshots.get(descriptor.token);
			if (!entry?.history || !descriptor.items.length) return { ok: false };
			const info = await getSearch().resolveInfo(ctx, options);
			if ('status' in info || !bindingMatchesContext(ctx, entry.binding, info.workspaceKey, options.grant)) return { ok: false };
			const refs = descriptor.items.flatMap(item => entry.history!.filter(ref =>
				ref.alias === item.alias && item.alias === item.recordId && item.sourceFingerprints[0] === ref.fingerprint));
			if (refs.length !== descriptor.items.length) return { ok: false };
			const cards = await readHistoryRefs(rt, info, ctx, refs).catch(() => undefined);
			return cards ? { ok: true, result: searchResult('ok', { items: cards, truncated: !!descriptor.truncated, detail: HISTORY_NOTE }) } : { ok: false };
		}
		if (descriptor.mode === 'deep') {
			if (!options.allowDeepAnalysis) return { ok: false };
			if (deep && !await deep.canProject(ctx, { ...(descriptor.binding?.grantId ? { grantId: descriptor.binding.grantId } : {}), ...(descriptor.job ? { job: descriptor.job } : {}) })) return { ok: false };
			if (!options.deepSent) return { ok: false };
			if (deep?.recheckSnapshot) {
				const live = await deep.recheckSnapshot(ctx, options.deepSent, {
					grant: options.grant, instruction: options.instruction, steeringTexts: options.steeringTexts,
				}).catch(() => false);
				if (!live) return { ok: false };
			}
		}
		const search = getSearch();
		if (descriptor.topicId) {
			if(descriptor.binding?.templateVersion!==MEMORY_V2_TOOL_PROMPT_VERSION || !descriptor.wiki || !validWikiProof(descriptor.wiki)) return {ok:false};
			const result=await search.replayWiki(ctx,descriptor.wiki,options);
			const db=await rt.db.readDb();
			if(!db || result.status!=='ok'||result.items.length!==descriptor.items.length ||
				!descriptor.items.every((i,n)=>result.items[n]?.id===i.alias && i.alias===i.recordId && result.items[n]?.v===i.version &&
					result.items[n]?.scope===i.scope && JSON.stringify(search.sourceFingerprints(db,i.recordId,i.version))===JSON.stringify(i.sourceFingerprints))) return {ok:false};
			return {ok:true,result};
		}
		if (!descriptor.items.length && (descriptor.mode === 'detail' || descriptor.mode === 'source')) return { ok: false };
		const validated = await search.validateItems(ctx, descriptor.items.filter(item => !isHistoryAlias(item.alias)).map(item => ({
			recordId: item.recordId, version: item.version, scope: item.scope, sourceFingerprints: item.sourceFingerprints,
		})), { grant: options.grant, instruction: options.instruction, steeringTexts: options.steeringTexts });
		if (!validated.ok) return { ok: false };
		const aliasDb = await rt.db.readDb();
		if (!aliasDb) return { ok: false };

		for (const item of descriptor.items) {
			if (isHistoryAlias(item.alias)) {
				if (descriptor.mode !== 'deep' || !options.deepSent?.history?.some(ref =>
					ref.alias === item.alias && ref.fingerprint === item.sourceFingerprints[0])) return { ok: false };
				continue;
			}
			const record = loadRecord(aliasDb, item.recordId, { includeForgotten: true, includePurged: true });
			if (!record || safeCardAlias(record.id) !== item.alias) return { ok: false };
		}
		if (descriptor.mode === 'source') {
			if (!descriptor.excerptRef || !descriptor.items[0]) return { ok: false };
			const excerpt = await search.excerptFor(ctx, descriptor.items[0].recordId, descriptor.excerptRef, { grant: options.grant, instruction: options.instruction, steeringTexts: options.steeringTexts });
			if (!excerpt) return { ok: false };
		}
		return { ok: true, result: undefined };
	}

	async function validateWriteDescriptor(ctx: MemoryV2Context, descriptor: SavedMemoryV2WriteReceipt): Promise<boolean> {
		if (descriptor.status === 'applied') {
			if (!descriptor.id || descriptor.v === null || !descriptor.undo) return false;
			const db = await rt.db.readDb();
			if (!db) return false;
			const token = db.prepare('SELECT * FROM write_undo_tokens WHERE token = ?').get(descriptor.undo);
			if (!token || rowString(token, 'actor') !== rt.ownerContext) return false;
			if (rowNumber(token, 'consumed_at') || rowNumber(token, 'expires_at') <= rt.now()) return false;
			const operationId = rowString(token, 'operation_id');
			const operation = db.prepare('SELECT * FROM operations WHERE id = ?').get(operationId);
			if (!operation || rowString(operation, 'actor') !== rt.ownerContext || (operation as { undone_by?: unknown }).undone_by) return false;
			const record = loadRecord(db, descriptor.id, { includeForgotten: true, includePurged: true });
			if (!record || record.status === 'purged' || record.version !== descriptor.v) return false;
			const workspaceKey = await import('./internal').then(module => module.workspaceKeyOf(rt, ctx)).catch(() => undefined);
			if (workspaceKey === undefined) return false;
			if (!recordScopeAccess(db, ctx, record, workspaceKey, 'read').allowed) return false;
			return true;
		}
		if (descriptor.status === 'preview') {
			const db = await rt.db.readDb();
			if (!db) return false;
			if (descriptor.pendingId) {
				const row = db.prepare('SELECT * FROM pending_writes WHERE id = ? AND actor = ?').get(descriptor.pendingId, rt.ownerContext);
				if (!row) return false;
				const status = rowString(row, 'status');
				if (status === 'cancelled' || status === 'stale' || status === 'applying') return false;
				if (status === 'preview' && rowNumber(row, 'expires_at') <= rt.now()) return false;
				const currentKey = await import('./internal').then(module => module.workspaceKeyOf(rt, ctx)).catch(() => undefined);
				if (currentKey === undefined || (rowString(row, 'workspace_key') || null) !== (currentKey ?? null)) return false;
				if (rowString(row, 'task_id') && rowString(row, 'task_id') !== (ctx.taskId ?? '')) return false;
				if (rowString(row, 'conversation_id') && rowString(row, 'conversation_id') !== (ctx.conversationId ?? '')) return false;
				return true;
			}
			return false;
		}
		return true;
	}

	function buildSearchFromRecords(descriptor: SavedMemoryV2SearchReceipt, records: readonly MemoryV2RecordLike[], instruction?: string): MemoryV2SearchResult {
		const items = records.map(item => ({ ...getSearch().cardFor(item.db, item.record), id: item.alias }));

		if (descriptor.mode === 'detail') {
			const detail = getSearch().detailFor(records[0]!.record);
			return emptySearch('ok', { items: [items[0]!], detail: detail.detail, truncated: detail.truncated });
		}
		if (!items.length) return emptySearch('empty');
		return emptySearch('ok', { items, detail: descriptor.mode === 'fast' ? summaryNote(instruction) : null });
	}

	interface MemoryV2RecordLike { alias: string; record: import('./types').MemoryV2Record; db: Db }

	return {
		dispose() { disposed=true; snapshots.clear(); },
		allocateToken(tool) {
			requireLive();
			return (tool === 'SearchMemory' ? 'r_' : 'w_') + randomUUID().replace(/-/gu, '').slice(0, 24);
		},
		peek(token) {
			return live() ? snapshots.get(token)?.descriptor : undefined;
		},
		releaseTask(ctx) {
			getSearch().releaseWiki(ctx.taskId??'');
			const taskId = ctx.taskId ?? '';
			const conversationId = ctx.conversationId ?? '';
			for (const [token, entry] of snapshots.entries()) {
				if (entry.binding.taskId === taskId && entry.binding.conversationId === conversationId) snapshots.delete(token);
			}
		},
		async registerSearch(ctx, token, result, meta, binding) {
			requireLive();
			const db = await rt.db.readDb();
			// 登记前最后一次异步读取后复核任务存活，防止迟到调用重新缓存已释放的分析和原文。
			if (meta.mode === 'deep' && result.status === 'ok'
				&& (!meta.deepSent || deep?.snapshotOf?.(result) !== meta.deepSent)) {
				return {
					version: 1, tool: 'SearchMemory', token, mode: 'deep', status: 'stale', items: [],
					...(meta.callId ? { callId: meta.callId } : {}),
				};
			}
			const items: MemoryV2ReceiptItemRef[] = [];
			const history = meta.mode === 'history' ? historyResults.get(result) : meta.deepSent?.history;
			if (db) {
				for (const card of result.items) {
					const ref = history?.find(item => item.alias === card.id);
					if (ref) {
						items.push({ alias: ref.alias, recordId: ref.alias, version: 1, scope: 'workspace', sourceFingerprints: [ref.fingerprint] });
						continue;
					}
					const record = getSearch().recordForAlias(db, card.id);
					if (!record || record.version!==card.v || record.scope.type!==card.scope) continue;
					const sourceFingerprints=getSearch().sourceFingerprints(db,record.id,card.v);
					if(record.documentBound) {
						const captured=meta.deepSent?.records.find(r=>r.recordId===record.id&&r.version===card.v)?.fingerprints??documentCardSources.get(card);
						if(!captured||JSON.stringify(captured)!==JSON.stringify(sourceFingerprints)) {
							return {version:1,tool:'SearchMemory',token,mode:meta.mode,status:'stale',items:[],callId:meta.callId};
						}
					}
					items.push({
						alias: card.id, recordId: record.id, version: card.v, scope: card.scope,
						sourceFingerprints,
					});
				}
			}
			const proof=wikiProofs.get(result);
			const descriptor: SavedMemoryV2SearchReceipt = {
				version: 1, tool: 'SearchMemory', token, mode: meta.mode, status: result.status, items,
				...(proof ? {topicId:proof.id,topicVersion:proof.version,wiki:proof}:meta.topicId && result.status==='ok'?{topicId:meta.topicId,topicVersion:0}:{}),
				...(meta.detailTruncated !== undefined ? { detailTruncated: meta.detailTruncated } : {}),
				...(meta.truncated !== undefined ? { truncated: meta.truncated } : {}),
				...(meta.excerptRef ? { excerptRef: meta.excerptRef } : {}),
				...(meta.job || result.job ? { job: meta.job ?? result.job! } : {}),
				...(meta.callId ? { callId: meta.callId } : {}),
				binding: {
					...binding, templateVersion: binding.templateVersion ?? MEMORY_V2_TOOL_PROMPT_VERSION,
					...(meta.callId ? { callId: meta.callId } : {}),
				},
			};
			remember({ tool: 'SearchMemory', result, resultJson: JSON.stringify(result), descriptor, binding: descriptor.binding!, createdAt: rt.now(), ...(meta.deepSent ? { deepSent: meta.deepSent } : {}), ...(history ? { history } : {}) });
			return descriptor;
		},
		async registerWrite(ctx, token, result, binding, meta) {
			requireLive();
			void ctx;
			const descriptor: SavedMemoryV2WriteReceipt = {
				version: 1, tool: 'WriteMemory', token, status: result.status,
				id: result.id, v: result.v, undo: result.undo, reason: result.reason,
				...(meta?.pendingId ? { pendingId: meta.pendingId } : {}),
				...(meta?.callId ? { callId: meta.callId } : {}),
				binding: {
					...binding, templateVersion: binding.templateVersion ?? MEMORY_V2_TOOL_PROMPT_VERSION,
					...(meta?.callId ? { callId: meta.callId } : {}),
				},
			};
			remember({ tool: 'WriteMemory', result, resultJson: JSON.stringify(result), descriptor, binding: descriptor.binding!, createdAt: rt.now() });
			return descriptor;
		},
		async project(ctx, input) {
			if (!live()) return { content: input.tool === 'SearchMemory' ? staleSearchJson() : staleWriteJson(), stale:true };
			const db = await rt.db.readDb();
			if (!db) return { content: input.tool === 'SearchMemory' ? staleSearchJson() : staleWriteJson(), stale: true };
			const workspaceKey = await import('./internal').then(module => module.workspaceKeyOf(rt, ctx)).catch(() => undefined);
			if (workspaceKey === undefined) return { content: input.tool === 'SearchMemory' ? staleSearchJson() : staleWriteJson(), stale: true };
			const workspace = workspaceKey;
			const saved = input.saved;
			// 令牌与工具身份必须同时对应：不同工具令牌、另一会话/任务、缺调用号、缺模板版本或字段不全都安全失效。
			if (saved && (!isSavedMemoryV2Receipt(saved) || saved.token !== input.token || saved.tool !== input.tool)) {
				return { content: input.tool === 'SearchMemory' ? staleSearchJson() : staleWriteJson(), descriptor: saved, stale: true };
			}
			const entry = snapshots.get(input.token);
			if (entry && entry.tool === input.tool && entry.descriptor.token === input.token
				&& bindingMatchesContext(ctx, entry.binding, workspace, input.grant)
				&& callIdMatches(entry.descriptor, input.callId)) {
				if (entry.tool === 'SearchMemory' && entry.descriptor.tool === 'SearchMemory') {
					const descriptor = entry.descriptor;
					const snapshotResult = entry.result as MemoryV2SearchResult;
					if (descriptor.mode === 'deep' && snapshotResult.analysis !== null) {
						const validated = await validateSearchDescriptor(ctx, descriptor, {
							grant: input.grant, instruction: input.instruction, steeringTexts: input.steeringTexts, allowDeepAnalysis: true,
							...(entry.deepSent ? { deepSent: entry.deepSent } : {}),
						});
						const selectedValid = validated.ok && descriptor.status === 'ok'
							? await getSearch().validateItems(ctx, descriptor.items.filter(item => !isHistoryAlias(item.alias)).map(item => ({
								recordId: item.recordId, version: item.version, scope: item.scope, sourceFingerprints: item.sourceFingerprints,
							})), { grant: input.grant, instruction: input.instruction, steeringTexts: input.steeringTexts })
							: { ok: validated.ok };
						if (!selectedValid.ok) return { content: staleSearchJson(), descriptor, stale: true };
						if (descriptor.status === 'ok' && descriptor.items.length) {
							const keptIds = new Set(descriptor.items.map(item => item.alias));
							const items = descriptor.items.map(item => snapshotResult.items.find(card => card.id === item.alias)).filter((card): card is NonNullable<typeof card> => Boolean(card));
							const sourceAnalysis = snapshotResult.analysis;
							const selected = sourceAnalysis.selected.filter(id => keptIds.has(id));
							let analysis: MemoryV2SearchResult['analysis'] = null;
							if (selected.length && items.length) {
								const keepClaims = (claims: NonNullable<MemoryV2SearchResult['analysis']>['facts']) => claims.filter(claim => claim.ids.every(id => keptIds.has(id)));
								analysis = {
									...sourceAnalysis, selected,
									facts: keepClaims(sourceAnalysis.facts), inferences: keepClaims(sourceAnalysis.inferences),
								};
							}
							const rebuilt: MemoryV2SearchResult = searchResult(analysis ? 'ok' : 'empty', {
								...(analysis ? { items, analysis, gaps: sourceAnalysis.gaps } : { gaps: sourceAnalysis.gaps }),
								truncated: descriptor.truncated === true || snapshotResult.truncated,
							});
							return { content: JSON.stringify(rebuilt), descriptor, stale: false };
						}
						return { content: JSON.stringify(searchResult(descriptor.status === 'ok' ? 'empty' : descriptor.status,
							{ gaps: descriptor.status === 'ok' ? snapshotResult.analysis.gaps : [], truncated: descriptor.truncated === true })), descriptor, stale: false };
					}
					const validated = await validateSearchDescriptor(ctx, descriptor, {
						grant: input.grant, instruction: input.instruction, steeringTexts: input.steeringTexts, allowDeepAnalysis: false,
					});
					if (!validated.ok) return { content: staleSearchJson(), descriptor, stale: true };
					if ((descriptor.topicId || descriptor.mode === 'history') && descriptor.status === 'ok') {
						return validated.result ? { content: JSON.stringify(validated.result), descriptor, stale: false }
							: { content: staleSearchJson(), descriptor, stale: true };
					}
					if (descriptor.status === 'pending') return { content: JSON.stringify(emptySearch('pending', { job: descriptor.job })), descriptor, stale: false };
					if (descriptor.status !== 'ok') return { content: JSON.stringify(unsuccessfulSearch(descriptor)), descriptor, stale: false };
					const records: MemoryV2RecordLike[] = [];
					for (const item of descriptor.items) {
						const record = loadRecord(db, item.recordId);
						if (!record || record.version !== item.version) return { content: staleSearchJson(), descriptor, stale: true };
						records.push({ alias: item.alias, record, db });
					}
					if (!records.length) return { content: JSON.stringify(emptySearch('empty')), descriptor, stale: false };
					const rebuilt = buildSearchFromRecords(descriptor, records, input.instruction);
					if (descriptor.mode === 'source') {
						const excerpt = descriptor.excerptRef ? await getSearch().excerptFor(ctx, records[0]!.record.id, descriptor.excerptRef, { grant: input.grant, instruction: input.instruction, steeringTexts: input.steeringTexts }) : undefined;
						if (!excerpt) return { content: staleSearchJson(), descriptor, stale: true };
						rebuilt.excerpt = excerpt;
						rebuilt.detail = SOURCE_NOTE;
					}
					if (descriptor.truncated) rebuilt.truncated = true;
					return { content: JSON.stringify(rebuilt), descriptor, stale: false };
				}
				if (entry.tool === 'WriteMemory' && entry.descriptor.tool === 'WriteMemory') {
					const projected = await currentWriteProjection(ctx, entry.descriptor, input.grant);
					return projected;
				}
			}
			if (!saved) return { content: input.tool === 'SearchMemory' ? staleSearchJson() : staleWriteJson(), stale: true };
			if (!bindingMatchesContext(ctx, saved.binding, workspace, input.grant) || !callIdMatches(saved, input.callId)) {
				return { content: saved.tool === 'SearchMemory' ? staleSearchJson() : staleWriteJson(), descriptor: saved, stale: true };
			}
			if (saved.tool === 'SearchMemory') {
				if (saved.mode === 'history') return { content: staleSearchJson(), descriptor: saved, stale: true };
				if (saved.mode === 'deep') {
					if (saved.status === 'pending' && saved.job) {
						const dbRow = db.prepare('SELECT status, task_id, conversation_id, target_version FROM deep_jobs WHERE id = ? AND actor = ?')
							.get(saved.job, rt.ownerContext);
						if (dbRow && ['running', 'pending', 'done', 'delivered'].includes(rowString(dbRow, 'status'))
							&& rowString(dbRow, 'task_id') === (ctx.taskId ?? '') && rowString(dbRow, 'conversation_id') === (ctx.conversationId ?? '')
							&& rowString(dbRow, 'target_version') === (ctx.targetVersion ?? '')
							&& (!deep || await deep.canProject(ctx, { ...(saved.binding?.grantId ? { grantId: saved.binding.grantId } : {}), job: saved.job }))) {
							return { content: JSON.stringify(emptySearch('pending', { job: saved.job })), descriptor: saved, stale: false };
						}
					}
					return { content: staleSearchJson(), descriptor: saved, stale: true };
				}
				if (saved.status !== 'ok') return { content: JSON.stringify(unsuccessfulSearch(saved)), descriptor: saved, stale: false };
				const validated = await validateSearchDescriptor(ctx, saved, {
					grant: input.grant, instruction: input.instruction, steeringTexts: input.steeringTexts, allowDeepAnalysis: false,
				});
				if (!validated.ok) return { content: staleSearchJson(), descriptor: saved, stale: true };
				if(saved.topicId && validated.result) return {content:JSON.stringify(validated.result),descriptor:saved,stale:false};
				const records: MemoryV2RecordLike[] = [];
				for (const item of saved.items) {
					const record = loadRecord(db, item.recordId);
					if (!record || record.version !== item.version) return { content: staleSearchJson(), descriptor: saved, stale: true };
					records.push({ alias: item.alias, record, db });
				}
				const result = buildSearchFromRecords(saved, records, input.instruction);
				if (saved.mode === 'source') {
					const excerpt = saved.excerptRef && records[0] ? await getSearch().excerptFor(ctx, records[0].record.id, saved.excerptRef, { grant: input.grant, instruction: input.instruction, steeringTexts: input.steeringTexts }) : undefined;
					if (!excerpt) return { content: staleSearchJson(), descriptor: saved, stale: true };
					result.excerpt = excerpt;
					result.detail = SOURCE_NOTE;
				}
				if (saved.mode === 'detail' && !saved.topicId && result.items[0]) {
					const detail = getSearch().detailFor(records[0]!.record);
					result.detail = detail.detail; result.truncated = detail.truncated;
				}
				if (saved.truncated) result.truncated = true;
				return { content: JSON.stringify(result), descriptor: saved, stale: false };
			}
			const projected = await currentWriteProjection(ctx, saved, input.grant);
			return projected;
		},
		recordDelivered(token, descriptor, content) {
			if (!live()) return;
			const entry = snapshots.get(token);
			if (!entry || entry.tool !== descriptor.tool) return;
			entry.descriptor = descriptor;
			entry.resultJson = content;
			try { entry.result = JSON.parse(content) as MemoryV2SearchResult | MemoryV2WriteResult; } catch { /* 保持原结果校验路径 */ }
			entry.binding = descriptor.binding ?? entry.binding;
		},
		async validate(ctx, descriptor, grant) {
			if (!live()) return false;
			if (descriptor.tool === 'SearchMemory') {
				if (descriptor.mode === 'deep') {
					if (descriptor.status === 'pending') return true;
					const entry = snapshots.get(descriptor.token);
					if (!entry) return false;
					const workspaceKey = await import('./internal').then(module => module.workspaceKeyOf(rt, ctx)).catch(() => undefined);
					if (workspaceKey === undefined || !bindingMatchesContext(ctx, entry.binding, workspaceKey, grant)) return false;
					const result = await validateSearchDescriptor(ctx, descriptor, {
						grant, allowDeepAnalysis: true, ...(entry.deepSent ? { deepSent: entry.deepSent } : {}),
					});
					if (!result.ok) return false;
					if (descriptor.status === 'ok') {
						const selected = await getSearch().validateItems(ctx, descriptor.items.filter(item => !isHistoryAlias(item.alias)).map(item => ({
							recordId: item.recordId, version: item.version, scope: item.scope, sourceFingerprints: item.sourceFingerprints,
						})), { grant });
						return selected.ok;
					}
					return true;
				}
				if (descriptor.status === 'empty') return true;
				if (descriptor.status !== 'ok' && descriptor.status !== 'pending') return true;
				const result = await validateSearchDescriptor(ctx, descriptor, { grant, allowDeepAnalysis: false });
				return result.ok;
			}
			if (descriptor.tool === 'WriteMemory') {
				const allowed = await writeAllowedNow(ctx, grant ?? null);
				if (!allowed) return false;
				if (descriptor.status === 'preview') return validateWriteDescriptor(ctx, descriptor);
				if (descriptor.status === 'applied') return validateWriteDescriptor(ctx, descriptor);
				return true;
			}
			return false;
		},
	};
}

export function validateProjectedSearchResult(result: unknown): boolean {
	return validateSearchResultShape(result);
}

export function validateProjectedWriteResult(result: unknown): boolean {
	return validateWriteResultShape(result);
}

export type { MemoryV2QuickCard, MemoryV2Context };
