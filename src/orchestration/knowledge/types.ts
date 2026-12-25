/** 知识库基础层共享类型。阶段2的建库与检索引擎直接复用这些类型。 */

export type KnowledgeDocumentKind = 'markdown' | 'text' | 'pdf' | 'docx' | 'xlsx';

/** 各类别开关；Markdown 类别同时覆盖 .md 与 .markdown。 */
export interface KnowledgeCategoryConfig {
	markdown?: boolean;
	text?: boolean;
	pdf?: boolean;
	docx?: boolean;
	xlsx?: boolean;
}

export const KNOWLEDGE_EXTENSIONS: Readonly<Record<KnowledgeDocumentKind, readonly string[]>> = {
	markdown: ['.md', '.markdown'],
	text: ['.txt'],
	pdf: ['.pdf'],
	docx: ['.docx'],
	xlsx: ['.xlsx'],
};

export const DEFAULT_KNOWLEDGE_CATEGORIES: Readonly<Required<KnowledgeCategoryConfig>> = {
	markdown: true,
	text: true,
	pdf: true,
	docx: true,
	xlsx: true,
};

export type KnowledgeErrorCode =
	| 'scope-invalid'
	| 'scope-missing'
	| 'scope-unreadable'
	| 'scope-protected'
	| 'path-outside-vault'
	| 'symlink-not-allowed'
	| 'file-unreadable'
	| 'file-changed'
	| 'unsupported-format'
	| 'file-too-large'
	| 'too-many-items'
	| 'no-extractable-text'
	| 'pdf-loader-unavailable'
	| 'pdf-render-unavailable'
	| 'corrupt-archive'
	| 'parse-failed'
	| 'database-unavailable'
	| 'database-invalid-path'
	| 'database-version-unsupported'
	| 'invalid-argument'
	| 'invalid-vector'
	| 'missing-owner'
	| 'authorization-required'
	| 'model-failed'
	| 'model-invalid-response'
	| 'embedding-failed'
	| 'build-quota-exceeded'
	| 'index-failed'
	| 'not-ready'
	| 'cancelled';

/** 所有失败都带稳定的机器可读原因码；message 为可直接展示的中文说明。 */
export interface KnowledgeDiagnostic {
	code: KnowledgeErrorCode;
	message: string;
	path?: string;
	details?: Record<string, unknown>;
}

export class KnowledgeError extends Error {
	readonly diagnostic: KnowledgeDiagnostic;

	constructor(diagnostic: KnowledgeDiagnostic) {
		super(diagnostic.message);
		this.name = 'KnowledgeError';
		this.diagnostic = diagnostic;
	}
}

export function knowledgeError(code: KnowledgeErrorCode, message: string, extra?: { path?: string; details?: Record<string, unknown> }): KnowledgeError {
	return new KnowledgeError({ code, message, ...(extra?.path ? { path: extra.path } : {}), ...(extra?.details ? { details: extra.details } : {}) });
}

export function knowledgeAbortError(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	return reason instanceof Error ? reason : new DOMException('知识库任务已中止。', 'AbortError');
}

export type KnowledgeScope = { kind: 'vault' } | { kind: 'directory'; path: string };

export interface KnowledgeScopeOptions {
	/** 额外排除的目录（库内相对路径，按目录及全部子项排除）。 */
	excludeDirectories?: readonly string[];
	/** 额外排除的单个文件（库内相对路径）。 */
	excludeFiles?: readonly string[];
	categories?: KnowledgeCategoryConfig;
	/** 宿主自定义配置目录名；默认 .obsidian。 */
	configDir?: string;
	/** 插件私有数据目录名；默认 .scribe-ai。 */
	pluginDataDir?: string;
	/** 当前与历史记忆根目录（库内相对路径）；始终排除在知识库范围之外。 */
	memoryRoots?: readonly string[];
}

export type ScopeSkipReason =
	| 'hidden'
	| 'excluded'
	| 'config'
	| 'plugin-data'
	| 'temp'
	| 'symlink'
	| 'link'
	| 'special'
	| 'unsupported-format'
	| 'category-disabled';

export interface ScannedFile {
	/** 库内相对路径，统一使用 / 分隔。 */
	path: string;
	absolutePath: string;
	kind: KnowledgeDocumentKind;
	size: number;
	mtimeMs: number;
	ctimeMs?: number;
	/** 文件身份（设备与 inode），用于后续不读正文即可发现替换。 */
	dev?: number;
	ino?: number;
}

export interface SkippedEntry {
	path: string;
	reason: ScopeSkipReason;
}

export interface ScopeScanSuccess {
	ok: true;
	scope: KnowledgeScope;
	files: ScannedFile[];
	skipped: SkippedEntry[];
	diagnostics: KnowledgeDiagnostic[];
}

export interface ScopeScanFailure {
	ok: false;
	diagnostics: KnowledgeDiagnostic[];
}

export type ScopeScanResult = ScopeScanSuccess | ScopeScanFailure;

/** 同步路径判定选项：支持库内相对路径，或提供 vaultRoot 后支持库内绝对路径。 */
export interface ScopePathCheckOptions extends KnowledgeScopeOptions {
	/** 可选：知识库根的规范绝对路径，提供后 path 也可以是库内的绝对路径（仅做词法归属判断，符号链接由文件系统检查拒绝）。 */
	vaultRoot?: string;
	/** 目标是否为目录；目录不应用排除文件与类别/格式规则。默认 false。 */
	isDirectory?: boolean;
}

export type ScopePathDenyReason = ScopeSkipReason | 'invalid-path' | 'path-outside-vault';

export interface ScopePathEvaluation {
	allowed: boolean;
	/** 归一化后的库内相对路径；输入无效或越出知识库时为空字符串。 */
	path: string;
	reason?: ScopePathDenyReason;
	/** 仅文件且允许时给出可解析的文档类别。 */
	kind?: KnowledgeDocumentKind;
	/** 路径无效、越界或处于受保护/排除位置时提供稳定诊断。 */
	diagnostic?: KnowledgeDiagnostic;
}

/** 来源定位；不同格式按各自合适的维度填写。 */
export interface SourceLocator {
	path: string;
	page?: number;
	pageEnd?: number;
	sheet?: string;
	rowStart?: number;
	rowEnd?: number;
	lineStart?: number;
	lineEnd?: number;
	/** 文本格式为原文字符偏移（已统一换行符）；二进制格式为提取文本局部偏移（若提供）。 */
	charStart?: number;
	charEnd?: number;
	blockIndex?: number;
	headingPath?: string[];
}

export type ChunkLocator = Omit<SourceLocator, 'blockIndex'>;

export type DocumentBlockKind = 'heading' | 'paragraph' | 'list' | 'code' | 'page' | 'table-row' | 'sheet-row';

export interface DocumentBlock {
	/** 文档内 0 起始的块序号。 */
	index: number;
	kind: DocumentBlockKind;
	text: string;
	level?: number;
	page?: number;
	sheet?: string;
	row?: number;
	cells?: string[];
	tableIndex?: number;
	rowIndex?: number;
	/** TXT 段落的句子切分结果。 */
	sentences?: string[];
	headingPath: string[];
	locator: SourceLocator;
}

export interface ParsedChunk {
	index: number;
	text: string;
	/** 分块内容指纹；由标题路径与正文共同决定。 */
	contentHash: string;
	charStart?: number;
	charEnd?: number;
	locator: ChunkLocator;
	headingPath: string[];
	blockIndexes: number[];
}

export interface ObsidianLink {
	text: string;
	target: string;
	kind: 'internal' | 'external';
	embed?: boolean;
	line: number;
}

export interface ObsidianWikiLink {
	target: string;
	heading?: string;
	alias?: string;
	embed?: boolean;
	line: number;
}

export interface ObsidianHeading {
	level: number;
	text: string;
	line: number;
	headingPath: string[];
}

export interface ObsidianMetadata {
	aliases: string[];
	tags: string[];
	properties: Record<string, unknown>;
	links: ObsidianLink[];
	wikilinks: ObsidianWikiLink[];
	headings: ObsidianHeading[];
}

export interface DocumentStructure {
	pageCount?: number;
	sheetNames?: string[];
}

export interface ParsedDocument {
	path: string;
	kind: KnowledgeDocumentKind;
	title: string;
	/** 原文内容指纹（sha256）。 */
	contentFingerprint: string;
	/** 版本指纹（解析器版本、类别、分块上限与内容指纹共同决定），用于增量跳过。 */
	versionFingerprint: string;
	byteLength: number;
	charCount: number;
	blocks: DocumentBlock[];
	chunks: ParsedChunk[];
	metadata: ObsidianMetadata;
	structure: DocumentStructure;
	/** 非致命提示；致命失败使用 ParseFailure。 */
	diagnostics: KnowledgeDiagnostic[];
}

export interface ParseSuccess {
	ok: true;
	document: ParsedDocument;
}

/** 各格式解析器统一的中间结果，由 parse.ts 补齐指纹与分块。 */
export interface ParsedDocumentContent {
	title: string;
	blocks: DocumentBlock[];
	metadata: ObsidianMetadata;
	structure: DocumentStructure;
	diagnostics: KnowledgeDiagnostic[];
}

export interface ParseFailure {
	ok: false;
	diagnostic: KnowledgeDiagnostic;
}

export type ParseResult = ParseSuccess | ParseFailure;

/**
 * 向量类别。ownerKey 始终指向本文档内的所有者：
 * - original：分块内容指纹；
 * - title：知识点键，内容指纹只取该知识点自己的标题（不是文档标题）；
 * - knowledge / entity / relation：知识点键 / 实体键 / 关系键。
 */
export type VectorKind = 'original' | 'title' | 'knowledge' | 'entity' | 'relation';

export interface DocumentDescriptor {
	path: string;
	kind: KnowledgeDocumentKind;
	title: string;
	contentFingerprint: string;
	versionFingerprint: string;
	sourceSize?: number;
	sourceDev?: number | null;
	sourceIno?: number | null;
	mtimeMs?: number | null;
	sourceCtimeMs?: number | null;
	charCount: number;
	blockCount: number;
	chunkCount: number;
	status?: 'indexed' | 'partial' | 'failed';
	indexedAt?: number;
}

export interface KnowledgeDocumentRecord {
	path: string;
	kind: KnowledgeDocumentKind;
	title: string;
	contentFingerprint: string;
	versionFingerprint: string;
	sourceSize: number;
	/** 索引时源文件的设备与 inode；旧记录或合成记录可能为空。 */
	sourceDev?: number | null;
	sourceIno?: number | null;
	mtimeMs: number | null;
	sourceCtimeMs?: number | null;
	charCount: number;
	blockCount: number;
	chunkCount: number;
	status: 'indexed' | 'partial' | 'failed';
	createdAt: number;
	updatedAt: number;
	indexedAt: number;
}

export interface ChunkRecord {
	id: number;
	documentPath: string;
	index: number;
	text: string;
	contentHash: string;
	locator: ChunkLocator;
	headingPath: string[];
	blockIndexes: number[];
}

export type KnowledgeChunkInput = Pick<ParsedChunk, 'index' | 'text' | 'contentHash' | 'locator' | 'headingPath' | 'blockIndexes'>;

export interface KnowledgePointInput {
	key: string;
	title: string;
	summary?: string;
	category?: string;
	keywords?: string[];
	content?: string;
	locator?: SourceLocator;
	chunkIndexes?: number[];
	metadata?: Record<string, unknown>;
}

export interface KnowledgePointRecord {
	id: number;
	documentPath: string;
	key: string;
	title: string;
	summary: string | null;
	category: string | null;
	keywords: string[];
	content: string | null;
	locator: SourceLocator | null;
	chunkIndexes: number[];
	metadata: Record<string, unknown>;
	createdAt: number;
	updatedAt: number;
}

export type RelationEndpointKind = 'entity' | 'knowledge';

export interface EntityInput {
	key: string;
	name: string;
	type: string;
	description?: string;
	aliases?: string[];
	locator?: SourceLocator;
	metadata?: Record<string, unknown>;
}

export interface EntityRecord {
	id: number;
	documentPath: string;
	key: string;
	name: string;
	type: string;
	description: string | null;
	aliases: string[];
	locator: SourceLocator | null;
	metadata: Record<string, unknown>;
}

export interface RelationInput {
	key: string;
	sourceKind: RelationEndpointKind;
	sourceKey: string;
	targetKind: RelationEndpointKind;
	targetKey: string;
	type: string;
	description?: string;
	weight?: number;
	locator?: SourceLocator;
	metadata?: Record<string, unknown>;
}

export interface RelationRecord {
	id: number;
	documentPath: string;
	key: string;
	sourceKind: RelationEndpointKind;
	sourceKey: string;
	targetKind: RelationEndpointKind;
	targetKey: string;
	type: string;
	description: string | null;
	weight: number | null;
	locator: SourceLocator | null;
	metadata: Record<string, unknown>;
}

export interface VectorInput {
	kind: VectorKind;
	ownerKey: string;
	model: string;
	vector: ArrayLike<number>;
}

export interface VectorRecord {
	documentPath: string;
	kind: VectorKind;
	ownerKey: string;
	model: string;
	dimensions: number;
	vector: Float32Array;
	contentHash: string;
	updatedAt: number;
}

export interface KnowledgeGraphInput {
	knowledgePoints: readonly KnowledgePointInput[];
	entities: readonly EntityInput[];
	relations: readonly RelationInput[];
}

export interface KnowledgeDocumentInput {
	document: DocumentDescriptor;
	chunks: readonly KnowledgeChunkInput[];
	metadata?: ObsidianMetadata;
	knowledgePoints?: readonly KnowledgePointInput[];
	entities?: readonly EntityInput[];
	relations?: readonly RelationInput[];
	vectors?: readonly VectorInput[];
}

export interface DocumentWriteOptions {
	/** 版本指纹未变时直接跳过。 */
	skipIfUnchanged?: boolean;
	/** 原子替换时保留内容指纹未变的旧向量，默认 true。 */
	preserveVectors?: boolean;
}

export interface DocumentWriteResult {
	status: 'replaced' | 'skipped';
	path: string;
	chunkCount: number;
	vectorCount: number;
	reusedVectors: number;
}

export interface ChunkSearchOptions {
	limit?: number;
	docPaths?: readonly string[];
	docPathPrefix?: string;
	documentKind?: KnowledgeDocumentKind;
}

export interface ChunkSearchHit {
	chunkId: number;
	documentPath: string;
	documentTitle: string;
	documentKind: KnowledgeDocumentKind;
	chunkIndex: number;
	text: string;
	contentHash: string;
	locator: ChunkLocator;
	headingPath: string[];
	score: number;
}

export type SearchMode = 'fts5' | 'terms';

export interface KnowledgeDatabaseCapabilities {
	searchMode: SearchMode;
	fts5: boolean;
	schemaVersion: number;
}

export type BuildStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';

export interface BuildJobInput {
	id?: string;
	scope?: unknown;
	total?: number;
	status?: BuildStatus;
}

export interface BuildJobPatch {
	scope?: unknown;
	status?: BuildStatus;
	total?: number;
	processed?: number;
	skipped?: number;
	failed?: number;
	error?: string | null;
	finishedAt?: number | null;
}

export interface BuildUsageTotals {
	calls: number;
	inputTokens: number;
	outputTokens: number;
}

export interface BuildJobRecord {
	id: string;
	scope: unknown;
	status: BuildStatus;
	total: number;
	processed: number;
	skipped: number;
	failed: number;
	error: string | null;
	startedAt: number;
	updatedAt: number;
	finishedAt: number | null;
	usage: BuildUsageTotals;
}

export interface FailureInput {
	jobId?: string | null;
	path?: string | null;
	stage?: string;
	diagnostic: KnowledgeDiagnostic;
}

export interface FailureRecord {
	id: number;
	jobId: string | null;
	path: string | null;
	stage: string;
	code: KnowledgeErrorCode;
	message: string;
	details: Record<string, unknown>;
	createdAt: number;
}

export interface UsageInput {
	jobId?: string | null;
	docId?: string | null;
	stage: string;
	model?: string | null;
	calls?: number;
	inputTokens?: number;
	outputTokens?: number;
	metadata?: Record<string, unknown>;
	/** 可注入的记账时间戳（毫秒），缺省使用当前时间。 */
	createdAt?: number;
}

export interface UsageRecord {
	id: number;
	jobId: string | null;
	docId: string | null;
	stage: string;
	model: string | null;
	calls: number;
	inputTokens: number;
	outputTokens: number;
	metadata: Record<string, unknown>;
	createdAt: number;
}

export interface KnowledgeStats {
	documents: number;
	chunks: number;
	knowledgePoints: number;
	entities: number;
	relations: number;
	vectors: number;
	searchMode: SearchMode;
	schemaVersion: number;
}

export const EMPTY_OBSIDIAN_METADATA: ObsidianMetadata = {
	aliases: [],
	tags: [],
	properties: {},
	links: [],
	wikilinks: [],
	headings: [],
};
