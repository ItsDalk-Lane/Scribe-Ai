import { Buffer } from 'node:buffer';
import type { ReadingSnapshot } from '../semantic/service';
import type { PromptSection } from './promptXml';
import type { TaskListState } from './taskListContext';
import { isMemoryV2Attempt, isMemoryV2DeliveryPart, memoryV2LatestCommitParts, type SavedMemoryV2Attempt, type SavedMemoryV2Delivery } from '../memoryV2/quickDelivery';
import { isSavedMemoryV2ReceiptsDelivery, latestMemoryV2ReceiptsGroup, type SavedMemoryV2ReceiptsDelivery } from '../memoryV2/toolReceipts';

// 旧会话只保留引用和跟踪信息的格式，用于读取历史记录，不再解析对应的记忆正文。
interface LegacyMemoryRef {
	id: string;
	version: number;
	fileHash: string;
	category: 'preference' | 'decision' | 'experience';
	scope: { kind: 'global' } | { kind: 'workspace'; workspaceId: string };
}

export interface LegacyMemoryTrace extends LegacyMemoryRef {
	origin: 'resident' | 'experience' | 'search';
	selected: boolean;
	distilled?: boolean;
	score?: number;
	reason?: 'duplicate' | 'already-in-context' | 'budget';
}

/**
 * 请求真正发出时随消息交付的上下文（记忆提醒、共享待办、附带材料、技能正文、MCP 参考块）。
 * 它只是可重建的缓存：丢失后对话照常重建，旧版本可以安全跳过整条记录。
 */
export interface SavedMemoryAnchor {
	refs: LegacyMemoryRef[];
	scores: number[];
	distilled: boolean;
	anchorKey: string;
}

export interface SavedMemoryDelivery {
	kind: 'memory';
	/** 提交时本轮已保存的消息数；从中间改写时丢弃其后的记录。 */
	after: number;
	/** 工作区与模型接收方的绑定指纹；换工作区或换接收方后不沿用。 */
	binding: string;
	/** 只存引用、版本、分数与顺序，不存记忆正文。distilled 表示交付的是精简结论。 */
	anchors: SavedMemoryAnchor[];
}

/** 实际交付的共享待办：完整清单冻结在首条用户消息上，之后只追加增量。 */
export interface TaskDelivery {
	/** 首次实际发出的有界清单，挂在当轮第一条用户消息上；没有发出过完整清单时省略。 */
	base?: PromptSection;
	/** 按发送顺序的增量；after 是当时本轮已保存的消息数。 */
	updates: { after: number; section: PromptSection }[];
	/** 最近一次实际发出的有界清单，供之后的请求计算增量。 */
	latest: TaskListState;
}

/** 一条记录只写这次新交付的部分：开头或重新开始的整条链，或者新追加的一个增量；回放时按顺序接成链。 */
export interface SavedTaskDelivery {
	kind: 'tasks';
	after: number;
	/** 从这一条开始新的增量链；之前的清单可能已不在上下文里。 */
	reset?: true;
	base?: PromptSection;
	update?: { after: number; section: PromptSection };
	latest: TaskListState;
}

/** 随请求登记为可读的完整报告：同一任务续做且来源版本未变时，据此恢复 Read attachment-report:N。 */
export interface SavedReadableReport {
	reference: string;
	source?: { path: string; fingerprint: string };
	content: string;
}

export type SavedMaterial =
	| { kind: 'note'; path: string; fingerprint: string; lines?: [number, number]; annotations?: string; annotationCount?: number; sections: PromptSection[] }
	| { kind: 'sample'; sources: { path: string; fingerprint: string }[]; sections: PromptSection[] }
	| { kind: 'report'; sources: { path: string; fingerprint: string; version?: string }[]; sections: PromptSection[]; readable?: SavedReadableReport[] };

export interface SavedMaterialsDelivery {
	kind: 'materials';
	after: number;
	/** 模型路由、工作区与权限模式的指纹，与工具声明窗口相同；换路由后不沿用。 */
	route: string;
	/** 按原始交付顺序排列；回放前逐项复核来源授权与内容版本。 */
	items: SavedMaterial[];
}

/**
 * 实际交付过的一份技能正文。只记标识、位置、版本指纹与恢复所需的信息，不保存正文：
 * 回放时按同一范围重新授权、重新读取并核对指纹，内容变了就不还原，也不拿新版顶替旧版。
 */
export interface SavedSkillText {
	id: string;
	name: string;
	/** 正文里出现的会话内短标识，按交付时的技能范围算出。 */
	reference: string;
	file: string;
	offset: number;
	/** 交付时读到的内容指纹；SKILL.md 连同当时的依赖状态。 */
	digest: string;
	/** 交付首页时列出的配套文件清单；清单变了这份回执也不再原样回放。 */
	files?: string;
}

export interface SavedSkillsDelivery {
	kind: 'skills';
	after: number;
	/** 交付时生效的技能范围（文件夹）与笔记路径；回放按同一范围重新核对授权。 */
	scope: string[];
	paths: string[];
	/**
	 * 用户点选的技能正文：anchor 是本轮首条请求（空串）或插话编号，同一条消息上的多项按交付顺序拼接。
	 * route 是这一项交付给的模型路由与工作区（与附带材料同一算法）：只回放给同一个接收方。
	 * 同一任务中途换了接收方时，记录逐项保留原路由，旧条目对新接收方失效，新交付的条目记下新路由。
	 */
	selected: { anchor: string; route: string; items: SavedSkillText[] }[];
	/** 经 read_skill 读到并交付的回执：index 是它在本轮已保存消息里的位置；auto 表示当时凭自动加载授权。 */
	receipts: { index: number; basis: 'auto' | 'selected'; route: string; item: SavedSkillText }[];
	/** 经 list_skills（带 id）列出并交付的配套文件清单回执：files 是交付时的清单原文，同一任务续做时沿用这一份。 */
	listings: { index: number; basis: 'auto' | 'selected'; route: string; id: string; files: string }[];
}

/** 已交付的 MCP 参考块里的一项：服务说明只记版本指纹，目录条目记当初显示的“服务 / 工具”。 */
export type SavedMcpEntry =
	| { kind: 'instructions'; server: string; connection: string; fingerprint: string }
	| { kind: 'tool'; server: string; connection: string; name: string; label: string };

/**
 * 随请求真正发出的一条 MCP 参考块（服务说明与可发现工具目录，不是 API 工具声明）。
 * 首次交付的是完整快照，之后只在有新内容时追加增量；回放前逐项核对授权与说明版本。
 * 它是服务提供的使用说明，不属于某个模型接收方的私有资料，所以不绑定模型路由：换模型后照常原位回放。
 */
export interface SavedMcpDelivery {
	kind: 'mcp';
	/** 交付时本轮已保存的消息数。回放按「原任务 + 这个位置」对上会话记录里的同一条检查点，不按文字指纹：
	 * 同样的文字可能来自换了连接地址的服务，按文字混为一条会让旧条目复活或整块挪位。 */
	after: number;
	/** 交付的段落文字的指纹。只在旧会话升级时用来认领内容一字不差的唯一一条旧检查点，不作为常规回放的依据。 */
	key: string;
	/** 这一条实际交付的内容，按交付顺序。 */
	entries: SavedMcpEntry[];
}

/** 自动本地笔记检索交付的一行引用：只留身份、版本与片段范围，不保存原文。 */
export interface SavedRecallLine {
	source?: 'notes' | 'chats';
	id: string;
	key: string;
	hash: string;
	messageId?: string;
	version?: string;
	line?: number;
	endLine?: number;
}

/** 自动本地检索与主动 SearchLocal 回执的跨轮引用；正文在回放前按当前授权与版本重新核对。 */
export interface SavedRecallDelivery {
	kind: 'recall';
	after: number;
	recipient: string;
	workspace: string;
	reading: ReadingSnapshot;
	anchors: { anchor: string; lines: SavedRecallLine[] }[];
	tools?: { token: string; lines: SavedRecallLine[] }[];
}

/** 显式输出路径触发的目录规则：记来源与内容版本，回放前重新核对权限与版本。 */
export interface SavedDirectoryRulesDelivery {
	kind: 'directory-rules';
	after: number;
	items: { target: string; directory: boolean; path: string; fingerprint: string; mtimeMs?: number }[];
	/** 交付时经核对尚不存在的输出文件；回放时只作为当时状态说明。 */
	uncreated: string[];
}

/** 图片可复核来源：原文件路径、会话缓存副本或不可回放的远程地址。 */
export interface SavedImageSource {
	kind: 'file' | 'cache' | 'url';
	path: string;
	resolved?: string;
}

/**
 * 实际派发时选入请求的一张图片凭据：绑定原始任务消息位置、用户锚点或工具回执调用、图片序号、
 * 准确接收方与工作区，以及实际加载字节的指纹和可复核来源。不保存图片字节或正文。
 */
export interface SavedImageCredential {
	messageIndex: number;
	role: 'user' | 'tool';
	anchor?: string;
	toolCallId?: string;
	toolName?: string;
	imageIndex: number;
	kind: 'file' | 'vault-link' | 'pasted' | 'tool';
	path: string;
	sourcePath?: string;
	fingerprint: string;
	source: SavedImageSource;
}

/** 已交付图片的稳定引用与指纹；按模型接收方与工作区绑定，跨接收方或工作区不回放。 */
export interface SavedImagesDelivery {
	kind: 'images';
	after: number;
	route: string;
	/** 仅记录实际加载并选入请求的图片；远程图片与未加载图片不产生凭据。 */
	credentials: SavedImageCredential[];
}

/** 实际交付过的一次知识库检索：只存回执身份、原任务位置与实际展开的条目范围，不保存原文。 */
export interface SavedKnowledgeItem {
	messageIndex: number;
	toolCallId: string;
	origin: 'manual' | 'model';
	receiptHash: string;
	delivered: { documentPath: string; chunkIndex: number; contentHash: string; documentVersion: string }[];
	omitted: number;
}

/** 知识库历史回执的交付凭据：按原始任务、消息位置、准确接收方、工作区与交付范围复核。 */
export interface SavedKnowledgeDelivery {
	kind: 'knowledge';
	after: number;
	route: string;
	workspace: string;
	items: SavedKnowledgeItem[];
}

/** SearchMemory 回执的引用与版本，回放前按工作区/接收方绑定与记忆版本重新核对。 */
export interface SavedMemoryReceiptsDelivery {
	kind: 'memory-receipts';
	after: number;
	binding: string;
	receipts: { token: string; refs: SavedMemoryAnchor['refs']; brief?: boolean }[];
}

/** 历史长回执已折叠的组标识；跨任务与重启保持折叠，真实压缩边界后重新计算。 */
export interface SavedReceiptFoldDelivery {
	kind: 'receipt-fold';
	after: number;
	groups: string[];
}

export type SavedContextDelivery = SavedMemoryDelivery | SavedTaskDelivery | SavedMaterialsDelivery | SavedSkillsDelivery | SavedMcpDelivery
	| SavedRecallDelivery | SavedDirectoryRulesDelivery | SavedImagesDelivery | SavedKnowledgeDelivery | SavedMemoryReceiptsDelivery | SavedReceiptFoldDelivery
	| SavedMemoryV2Delivery | SavedMemoryV2Attempt | SavedMemoryV2ReceiptsDelivery;

const maxSectionBytes = 32 * 1024;
const maxDeliveryBytes = 64 * 1024;
/** 记录里保存的完整报告正文：单份与合计都有上限，超出的编号续做时不可读。 */
const maxReadableReportBytes = 64 * 1024;
const maxReadableBytes = 128 * 1024;
const reportReference = /^attachment-report:[1-9]\d{0,3}$/u;

function record(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hash(value: unknown): value is string {
	return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

/** 一条不太长的路径或标识：技能范围、笔记路径、服务编号等。 */
function briefText(value: unknown, max = 4_096): value is string {
	return typeof value === 'string' && Boolean(value) && value.length <= max;
}

/** 已交付的段落：共享待办与解析报告是参考材料，选中笔记及其批注是选中材料。 */
function section(value: unknown): value is PromptSection {
	return record(value) && (value.tag === 'reference-material' || value.tag === 'selected-material') && typeof value.text === 'string'
		&& Buffer.byteLength(value.text) <= maxSectionBytes;
}

function memoryRef(value: unknown): boolean {
	if (!record(value) || typeof value.id !== 'string' || !value.id || value.id.length > 128
		|| !Number.isSafeInteger(value.version) || Number(value.version) < 1 || !hash(value.fileHash)
		|| !['preference', 'decision', 'experience'].includes(value.category as string)) return false;
	const { scope } = value;
	return record(scope) && (scope.kind === 'global' || (scope.kind === 'workspace' && typeof scope.workspaceId === 'string'));
}

function memoryAnchor(value: unknown): value is SavedMemoryAnchor {
	return record(value) && typeof value.anchorKey === 'string' && Boolean(value.anchorKey) && value.anchorKey.length <= 512
		&& Array.isArray(value.refs) && value.refs.length > 0 && value.refs.length <= 16 && value.refs.every(memoryRef)
		&& Array.isArray(value.scores) && value.scores.length === value.refs.length
		&& value.scores.every((score: unknown) => typeof score === 'number' && Number.isFinite(score))
		&& typeof value.distilled === 'boolean';
}

function attachmentSource(value: unknown): boolean {
	return record(value) && typeof value.path === 'string' && Boolean(value.path) && value.path.length <= 4_096 && hash(value.fingerprint)
		&& (value.version === undefined || (typeof value.version === 'string' && value.version.length <= 240));
}

function readableReports(value: unknown): value is SavedReadableReport[] {
	if (!Array.isArray(value) || value.length > 64) return false;
	let total = 0;
	for (const entry of value) {
		if (!record(entry) || typeof entry.reference !== 'string' || !reportReference.test(entry.reference)
			|| typeof entry.content !== 'string' || Buffer.byteLength(entry.content) > maxReadableReportBytes
			|| (entry.source !== undefined && !attachmentSource(entry.source))) return false;
		total += Buffer.byteLength(entry.content);
	}
	return total <= maxReadableBytes;
}

/** 记录里只保存放得下的完整报告正文；超出的编号续做时不可读，不影响其余内容的回放。 */
export function boundedReadableReports<T extends { content: string }>(entries: readonly T[]): T[] {
	let room = maxReadableBytes;
	const kept: T[] = [];
	for (const entry of entries) {
		const size = Buffer.byteLength(entry.content);
		if (size > maxReadableReportBytes || size > room) continue;
		room -= size;
		kept.push(entry);
	}
	return kept;
}

const taskFields = new Set(['id', 'subject', 'status', 'owner', 'blockedBy', 'blocks', 'awaitingPlanApproval']);
const taskStatuses = new Set(['pending', 'in_progress', 'completed', 'stopped']);
const idList = (value: unknown): boolean => Array.isArray(value) && value.length <= 256
	&& value.every((id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 128);

/** 有界清单的一行：字段齐全且类型正确，后续算增量时才会逐字段比较。 */
function taskRow(value: unknown): boolean {
	return record(value) && Object.keys(value).every((key) => taskFields.has(key))
		&& typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 128
		&& typeof value.subject === 'string' && Buffer.byteLength(value.subject) <= 4_096
		&& typeof value.status === 'string' && taskStatuses.has(value.status)
		&& (value.owner === undefined || typeof value.owner === 'string' && value.owner.length <= 256)
		&& (value.awaitingPlanApproval === undefined || value.awaitingPlanApproval === true)
		&& idList(value.blockedBy) && idList(value.blocks);
}

function taskState(value: unknown): boolean {
	return record(value)
		&& (value.batch === undefined || Number.isSafeInteger(value.batch))
		&& (value.remaining === undefined || (Number.isSafeInteger(value.remaining) && Number(value.remaining) >= 0))
		&& Array.isArray(value.tasks) && value.tasks.length <= 64 && value.tasks.every(taskRow);
}

function material(value: unknown): value is SavedMaterial {
	if (!record(value) || !Array.isArray(value.sections) || !value.sections.length || value.sections.length > 16
		|| !value.sections.every(section)) return false;
	if (value.kind === 'note') {
		return typeof value.path === 'string' && Boolean(value.path) && value.path.length <= 4_096 && hash(value.fingerprint)
			&& (value.lines === undefined || (Array.isArray(value.lines) && value.lines.length === 2
				&& value.lines.every((line: unknown) => Number.isSafeInteger(line) && Number(line) >= 1)))
			&& (value.annotations === undefined || typeof value.annotations === 'string')
			&& (value.annotationCount === undefined || Number.isSafeInteger(value.annotationCount));
	}
	if (value.kind !== 'sample' && value.kind !== 'report') return false;
	return Array.isArray(value.sources) && value.sources.length <= 64 && (value.kind === 'report' || value.sources.length > 0)
		&& value.sources.every(attachmentSource)
		&& (value.readable === undefined || (value.kind === 'report' && readableReports(value.readable)));
}

function materials(items: unknown): items is SavedMaterial[] {
	return Array.isArray(items) && items.length <= 64 && items.every(material)
		&& items.reduce((total, { sections }) => total + sections.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0), 0) <= maxDeliveryBytes;
}

/** 技能范围、笔记路径这类短文本的列表；混入空值或超长项的记录整条跳过。 */
function textList(value: unknown, max: number): value is string[] {
	return Array.isArray(value) && value.length <= max && value.every((item: unknown) => briefText(item));
}

function skillText(value: unknown): value is SavedSkillText {
	return record(value) && briefText(value.id) && typeof value.name === 'string' && Boolean(value.name) && value.name.length <= 256
		&& typeof value.reference === 'string' && value.reference.length <= 128
		&& briefText(value.file, 1_024) && Number.isSafeInteger(value.offset) && Number(value.offset) >= 0
		&& hash(value.digest) && (value.files === undefined || typeof value.files === 'string');
}

function mcpEntry(value: unknown): value is SavedMcpEntry {
	if (!record(value) || !briefText(value.server, 256) || !hash(value.connection)) return false;
	if (value.kind === 'instructions') return hash(value.fingerprint);
	return value.kind === 'tool' && briefText(value.name, 256) && typeof value.label === 'string' && value.label.length <= 1_024;
}

function optionalBrief(value: unknown, max = 512): boolean {
	return value === undefined || (typeof value === 'string' && value.length <= max);
}

function positiveInt(value: unknown): boolean {
	return Number.isSafeInteger(value) && Number(value) >= 1;
}

function recallLine(value: unknown): boolean {
	return record(value) && (value.source === undefined || value.source === 'notes' || value.source === 'chats')
		&& briefText(value.id, 4_096) && briefText(value.key, 4_096) && hash(value.hash)
		&& optionalBrief(value.messageId, 512) && optionalBrief(value.version, 240)
		&& (value.line === undefined || positiveInt(value.line))
		&& (value.endLine === undefined || positiveInt(value.endLine));
}

function recallLines(value: unknown, max = 128): value is SavedRecallLine[] {
	return Array.isArray(value) && value.length <= max && value.every(recallLine);
}

function recallAnchor(value: unknown): boolean {
	return record(value) && typeof value.anchor === 'string' && value.anchor.length <= 512 && recallLines(value.lines);
}

function recallTool(value: unknown): boolean {
	return record(value) && typeof value.token === 'string' && value.token.startsWith('<!--scribe-recall:')
		&& value.token.endsWith('-->') && value.token.length <= 256 && recallLines(value.lines);
}

function readingSnapshot(value: unknown): boolean {
	if (!record(value) || !Number.isSafeInteger(value.at) || Number(value.at) < 0 || !briefText(value.recipient, 256)) return false;
	return (value.notes === undefined || typeof value.notes === 'string' && value.notes.length <= 256)
		&& (value.chats === undefined || typeof value.chats === 'string' && value.chats.length <= 256);
}

function directoryRuleItem(value: unknown): boolean {
	return record(value) && briefText(value.target, 4_096) && typeof value.directory === 'boolean'
		&& briefText(value.path, 4_096) && hash(value.fingerprint)
		&& (value.mtimeMs === undefined || (typeof value.mtimeMs === 'number' && Number.isFinite(value.mtimeMs) && value.mtimeMs >= 0));
}

function imageSource(value: unknown): boolean {
	if (!record(value) || !['file', 'cache'].includes(value.kind as string) || !briefText(value.path, 4_096)) return false;
	return value.resolved === undefined || briefText(value.resolved, 4_096);
}

function knowledgeItem(value: unknown): boolean {
	if (!record(value) || !Number.isSafeInteger(value.messageIndex) || Number(value.messageIndex) < 0
		|| (value.toolCallId !== '' && !briefText(value.toolCallId, 512))
		|| (value.origin !== 'manual' && value.origin !== 'model')
		|| !hash(value.receiptHash) || !Array.isArray(value.delivered) || value.delivered.length === 0 || value.delivered.length > 20
		|| !Number.isSafeInteger(value.omitted) || Number(value.omitted) < 0) return false;
	return value.delivered.every((item: unknown) => record(item)
		&& briefText(item.documentPath, 4_096) && Number.isSafeInteger(item.chunkIndex) && Number(item.chunkIndex) >= 0
		&& briefText(item.contentHash, 256) && briefText(item.documentVersion, 256));
}

function imageCredential(value: unknown): boolean {
	if (!record(value) || !Number.isSafeInteger(value.messageIndex) || Number(value.messageIndex) < 0
		|| (value.role !== 'user' && value.role !== 'tool')
		|| (value.anchor !== undefined && typeof value.anchor !== 'string' || typeof value.anchor === 'string' && value.anchor.length > 512)
		|| (value.toolCallId !== undefined && !briefText(value.toolCallId, 512))
		|| (value.toolName !== undefined && !briefText(value.toolName, 256))
		|| !Number.isSafeInteger(value.imageIndex) || Number(value.imageIndex) < 0 || Number(value.imageIndex) > 64
		|| !['file', 'vault-link', 'pasted', 'tool'].includes(value.kind as string)
		|| !briefText(value.path, 4_096) || (value.sourcePath !== undefined && !briefText(value.sourcePath, 4_096))
		|| !hash(value.fingerprint) || !imageSource(value.source)) return false;
	return value.role === 'user' || Boolean(value.toolCallId && value.toolName);
}

function memoryReceipt(value: unknown): boolean {
	return record(value) && typeof value.token === 'string' && value.token.startsWith('<!--scribe-memory-recall:')
		&& value.token.endsWith('-->') && value.token.length <= 256
		&& Array.isArray(value.refs) && value.refs.length > 0 && value.refs.length <= 16 && value.refs.every(memoryRef)
		&& (value.brief === undefined || typeof value.brief === 'boolean');
}

/** 内容无效的交付按没有记录处理；它只是可重建的缓存，不参与对话完整性。 */
export function isSavedContextDelivery(value: unknown): value is SavedContextDelivery {
	if (!record(value) || !Number.isSafeInteger(value.after) || Number(value.after) < 0) return false;
	switch (value.kind) {
		case 'memory':
			return hash(value.binding) && Array.isArray(value.anchors) && value.anchors.length > 0 && value.anchors.length <= 64 && value.anchors.every(memoryAnchor);
		case 'tasks':
			return (value.reset === undefined || value.reset === true) && (value.base === undefined || section(value.base))
				&& (value.update === undefined || (record(value.update) && Number.isSafeInteger(value.update.after) && Number(value.update.after) >= 1
					&& Number(value.update.after) <= Number(value.after) && section(value.update.section)))
				&& taskState(value.latest);
		case 'materials':
			return hash(value.route) && materials(value.items);
		case 'skills':
			return textList(value.scope, 64) && textList(value.paths, 256)
				&& Array.isArray(value.selected) && value.selected.length <= 64 && value.selected.every((group: unknown) => record(group)
					&& typeof group.anchor === 'string' && group.anchor.length <= 512 && hash(group.route) && Array.isArray(group.items)
					&& group.items.length > 0 && group.items.length <= 32 && group.items.every(skillText))
				&& Array.isArray(value.receipts) && value.receipts.length <= 128 && value.receipts.every((entry: unknown) => record(entry)
					&& Number.isSafeInteger(entry.index) && Number(entry.index) >= 0 && Number(entry.index) < Number(value.after)
					&& (entry.basis === 'auto' || entry.basis === 'selected') && hash(entry.route) && skillText(entry.item))
				&& Array.isArray(value.listings) && value.listings.length <= 128 && value.listings.every((entry: unknown) => record(entry)
					&& Number.isSafeInteger(entry.index) && Number(entry.index) >= 0 && Number(entry.index) < Number(value.after)
					&& (entry.basis === 'auto' || entry.basis === 'selected') && hash(entry.route) && briefText(entry.id)
					&& typeof entry.files === 'string' && Buffer.byteLength(entry.files) <= maxSectionBytes)
				&& (value.selected.length > 0 || value.receipts.length > 0 || value.listings.length > 0);
		case 'mcp':
			return hash(value.key) && Array.isArray(value.entries) && value.entries.length > 0
				&& value.entries.length <= 1_024 && value.entries.every(mcpEntry);
		case 'recall':
			return hash(value.recipient) && typeof value.workspace === 'string' && value.workspace.length <= 256 && readingSnapshot(value.reading)
				&& Array.isArray(value.anchors) && value.anchors.length <= 64 && value.anchors.every(recallAnchor)
				&& (value.tools === undefined || Array.isArray(value.tools) && value.tools.length <= 128 && value.tools.every(recallTool))
				&& (value.anchors.length > 0 || (value.tools?.length ?? 0) > 0);
		case 'directory-rules':
			return Array.isArray(value.items) && value.items.length > 0 && value.items.length <= 64 && value.items.every(directoryRuleItem)
				&& Array.isArray(value.uncreated) && value.uncreated.length <= 64 && value.uncreated.every((item: unknown) => briefText(item, 4_096));
		case 'images':
			return hash(value.route) && Array.isArray(value.credentials) && value.credentials.length > 0
				&& value.credentials.length <= 128 && value.credentials.every(imageCredential);
		case 'knowledge':
			return hash(value.route) && briefText(value.workspace, 4_096)
				&& Array.isArray(value.items) && value.items.length > 0 && value.items.length <= 64
				&& value.items.every(knowledgeItem);
		case 'memory-receipts':
			return hash(value.binding) && Array.isArray(value.receipts) && value.receipts.length > 0
				&& value.receipts.length <= 128 && value.receipts.every(memoryReceipt);
		case 'receipt-fold':
			return Array.isArray(value.groups) && value.groups.length <= 512 && value.groups.every((item: unknown) => briefText(item, 512));
		case 'memory-v2':
			return isMemoryV2DeliveryPart(value);
		case 'memory-v2-attempt':
			return isMemoryV2Attempt(value);
		case 'memory-v2-receipts':
			return isSavedMemoryV2ReceiptsDelivery(value);
		default:
			return false;
	}
}

/** 某一轮里最近一份指定类别的有效交付。 */
export function latestDelivery<K extends SavedContextDelivery['kind']>(deliveries: readonly SavedContextDelivery[] | undefined, kind: K):
	Extract<SavedContextDelivery, { kind: K }> | undefined {
	return deliveries && [...deliveries].reverse().find((delivery): delivery is Extract<SavedContextDelivery, { kind: K }> => delivery.kind === kind);
}

const formOf = (anchor: SavedMemoryAnchor): string => memoryAnchorKey(anchor);

/** 一条提醒实际交付的形式：引用、版本、分数、顺序与完整或精简状态；相同即不重复写。 */
export function memoryAnchorKey({ anchorKey: _anchorKey, ...form }: SavedMemoryAnchor): string {
	return JSON.stringify(form);
}

/** 一轮里已交付的共享待办：按记录顺序接成一条增量链，从头或 reset 的那一条重新开始。 */
export function savedTaskChain(deliveries: readonly SavedContextDelivery[] | undefined): TaskDelivery | undefined {
	let chain: TaskDelivery | undefined;
	for (const delivery of deliveries ?? []) {
		if (delivery.kind !== 'tasks') continue;
		chain = delivery.reset || !chain ? { base: delivery.base, updates: [], latest: delivery.latest } : { ...chain, latest: delivery.latest };
		if (delivery.update) chain.updates.push(delivery.update);
	}
	return chain;
}

/** 某一轮或其之前最近一次实际发出的有界清单，供之后的请求计算增量。 */
export function savedTaskState(groups: Iterable<readonly SavedContextDelivery[]>): TaskListState | undefined {
	let latest: TaskListState | undefined;
	for (const deliveries of groups) for (const delivery of deliveries) if (delivery.kind === 'tasks') latest = delivery.latest;
	return latest;
}

/** 内容标识，不含消息位置：与最近一次落盘的内容相同就不重复写。 */
export function contextDeliveryKey(delivery: SavedContextDelivery): string {
	const { after: _after, ...content } = delivery;
	return JSON.stringify(content);
}

export interface DeliveryHost {
	/** 会话记录里仍有效的交付，按任务编号分组，顺序与对话一致。 */
	saved: ReadonlyMap<string, readonly SavedContextDelivery[]>;
	/** 请求实际发出后把本轮交付追加到会话记录。 */
	record(deliveries: readonly SavedContextDelivery[]): Promise<void>;
	/** 本轮已确认落盘的内容标识：记忆按锚点，其余各类取最近一份。 */
	committed?: { memory?: Map<string, string> } & Partial<Record<Exclude<SavedContextDelivery['kind'], 'memory'>, string>>;
	/** 每次真实派发尝试的已落盘集合：同一次尝试重放不重复写，不同尝试逐条保留。 */
	committedAttempts?: Set<string>;
	/** 上一次没写成的交付：下一次提交会被同类或同锚点的最新内容取代，本轮结束时若仍失败则保留并标为无法确认。 */
	unsaved?: SavedContextDelivery[];
	/** 写盘最终失败，已发出的请求存在无法确认的交付/尝试记录；不得为补记而重发请求。 */
	unconfirmed?: boolean;
}

type CommittedItem = Exclude<SavedContextDelivery, SavedMemoryDelivery> | SavedMemoryAnchor;
const committedKey = (host: DeliveryHost, item: CommittedItem): string | undefined =>
	'anchorKey' in item ? host.committed?.memory?.get(item.anchorKey) : host.committed?.[item.kind];

/**
 * 待办、附带材料与技能正文每个类别只留最新的一份（它们记录的是完整状态）；
 * MCP 参考块每条是独立的增量，逐条保留；记忆按锚点合并，后交付的形式覆盖先交付的。
 */
function memoryV2Signature(parts: readonly SavedMemoryV2Delivery[]): string {
	return JSON.stringify([...parts].sort((a, b) => a.part - b.part).map(part => contextDeliveryKey(part)));
}

function memoryV2ReceiptSignature(parts: readonly SavedMemoryV2ReceiptsDelivery[]): string {
	return JSON.stringify([...parts].sort((a, b) => a.part - b.part).map(part => contextDeliveryKey(part)));
}

/** 续做继承已提交签名：只取最后一次完整 V2 提交的全部分段，重复同组按分段去重，缺段不继承。 */
export function committedMemoryV2State(deliveries: readonly SavedContextDelivery[] | undefined): { signature?: string; attemptKeys: string[] } {
	if (!deliveries?.length) return { attemptKeys: [] };
	const attemptKeys = [...new Set(deliveries
		.filter((item): item is SavedMemoryV2Attempt => item.kind === 'memory-v2-attempt')
		.map(item => contextDeliveryKey(item)))];
	const v2 = deliveries.filter((item): item is SavedMemoryV2Delivery => item.kind === 'memory-v2');
	if (!v2.length) return { attemptKeys };
	const commit = memoryV2LatestCommitParts(v2);
	if (!commit.parts.length) return { attemptKeys };
	return { signature: memoryV2Signature(commit.parts), attemptKeys };
}

function mergeUnsaved(unsaved: readonly SavedContextDelivery[], delivered: readonly SavedContextDelivery[]): SavedContextDelivery[] {
	const items = [...unsaved, ...delivered];
	const latest = <K extends Exclude<SavedContextDelivery['kind'], 'memory' | 'mcp' | 'memory-v2' | 'memory-v2-attempt' | 'memory-v2-receipts'>>(kind: K) =>
		[...items].reverse().find((item): item is Extract<SavedContextDelivery, { kind: K }> => item.kind === kind);
	const memories = items.filter((item): item is SavedMemoryDelivery => item.kind === 'memory');
	const memory = memories.at(-1);
	// V2 交付按组完整提交：只保留最后一组的全部分段，旧组或残缺组不混入；每次派发尝试逐条保留。
	const v2 = items.filter((item): item is SavedMemoryV2Delivery => item.kind === 'memory-v2');
	const v2Group = v2.at(-1)?.group;
	const v2Parts = new Map<number, SavedMemoryV2Delivery>();
	for (const part of v2) if (v2Group && part.group === v2Group) v2Parts.set(part.part, part);
	const v2Latest = [...v2Parts.values()].sort((a, b) => a.part - b.part);
	const attempts = [...new Map(items
		.filter((item): item is SavedMemoryV2Attempt => item.kind === 'memory-v2-attempt')
		.map(item => [contextDeliveryKey(item), item] as const)).values()];
	const receiptParts = latestMemoryV2ReceiptsGroup(items);
	return [latest('tasks'), latest('materials'), latest('skills'), latest('recall'), latest('directory-rules'),
		latest('images'), latest('knowledge'), latest('memory-receipts'), latest('receipt-fold'),
		...items.filter((item) => item.kind === 'mcp'),
		...v2Latest, ...receiptParts, ...attempts,
		memory && { ...memory, anchors: [...new Map(memories.flatMap(({ anchors }) => anchors)
			.map((anchor) => [anchor.anchorKey, anchor] as const)).values()] }]
		.filter((item): item is SavedContextDelivery => item !== undefined);
}

/** 写入成功后才记为已保存；写失败不影响已经发出的请求，没写成的留在宿主里等下一次提交或本轮结束补写。 */
async function write(host: DeliveryHost): Promise<boolean> {
	const pending = host.unsaved;
	if (!pending?.length) return true;
	try {
		await host.record(pending);
	} catch {
		host.unconfirmed = true;
		return false;
	}
	const committed = host.committed ??= {};
	const v2Parts = pending.filter((item): item is SavedMemoryV2Delivery => item.kind === 'memory-v2');
	const attempts = pending.filter((item): item is SavedMemoryV2Attempt => item.kind === 'memory-v2-attempt');
	const receiptParts = latestMemoryV2ReceiptsGroup(pending);
	for (const item of pending) {
		if (item.kind === 'memory') {
			const anchors = committed.memory ??= new Map<string, string>();
			for (const anchor of item.anchors) anchors.set(anchor.anchorKey, formOf(anchor));
		} else if (item.kind !== 'memory-v2' && item.kind !== 'memory-v2-attempt' && item.kind !== 'memory-v2-receipts') committed[item.kind] = contextDeliveryKey(item);
	}
	if (receiptParts.length) committed['memory-v2-receipts'] = memoryV2ReceiptSignature(receiptParts);
	if (v2Parts.length) committed['memory-v2'] = memoryV2Signature(v2Parts);
	if (attempts.length) {
		const seen = host.committedAttempts ??= new Set<string>();
		for (const attempt of attempts) seen.add(contextDeliveryKey(attempt));
		committed['memory-v2-attempt'] = contextDeliveryKey(attempts.at(-1)!);
	}
	host.unsaved = undefined;
	host.unconfirmed = false;
	return true;
}

/** 请求实际发出后才调用；试组装或发送前失败不会留下记录。内容与已落盘的相同就不写。 */
export function commitDeliveries(host: DeliveryHost | undefined, delivered: readonly SavedContextDelivery[]): Promise<void> | undefined {
	if (!host) return;
	const merged = mergeUnsaved(host.unsaved ?? [], delivered);
	const v2Parts = merged.filter((item): item is SavedMemoryV2Delivery => item.kind === 'memory-v2');
	const v2Unchanged = v2Parts.length > 0 && host.committed?.['memory-v2'] === memoryV2Signature(v2Parts);
	const receiptParts = latestMemoryV2ReceiptsGroup(merged);
	const receiptsUnchanged = receiptParts.length > 0 && host.committed?.['memory-v2-receipts'] === memoryV2ReceiptSignature(receiptParts);
	const pending = merged.filter((item) => {
		if (item.kind === 'memory-v2') return !v2Unchanged;
		if (item.kind === 'memory-v2-attempt') return !host.committedAttempts?.has(contextDeliveryKey(item));
		if (item.kind === 'memory-v2-receipts') return !receiptsUnchanged;
		return item.kind === 'memory'
			? item.anchors.some((anchor) => committedKey(host, anchor) !== formOf(anchor))
			: committedKey(host, item) !== contextDeliveryKey(item);
	});
	host.unsaved = pending.length ? pending : undefined;
	return write(host).then(() => undefined);
}

/** 每次实际派发尝试独立提交；写入失败只保留待写并标记无法确认，绝不重发请求。 */
export async function recordDeliveryAttempt(host: DeliveryHost | undefined, attempt: SavedMemoryV2Attempt): Promise<void> {
	if (!host) return;
	await commitDeliveries(host, [attempt])?.catch(() => { host.unconfirmed = true; });
}

const flushedHosts = new WeakSet<object>();
/** 本轮结束时补写一次没写成的交付；仍失败时保留待写并标记无法确认，不静默清空也不重复补写。 */
export async function flushDeliveries(host: DeliveryHost | undefined): Promise<void> {
	if (!host) return;
	if (flushedHosts.has(host) && host.unconfirmed) return;
	flushedHosts.add(host);
	const saved = await write(host);
	if (!saved && host.unsaved?.length) host.unconfirmed = true;
}
