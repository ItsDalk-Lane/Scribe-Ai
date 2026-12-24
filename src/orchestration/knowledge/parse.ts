import { parseDocx } from './docx';
import { documentKindForPath, normalizeVaultRelativePath } from './formats';
import { sha256Hex, versionFingerprint } from './hashing';
import { resolveParseLimits, type KnowledgeParseLimits, type ResolvedParseLimits } from './limits';
import { parseMarkdown } from './markdown';
import { parsePdf, type PdfJsLoader } from './pdf';
import { readScopedFile } from './scope';
import { parseText } from './text';
import { finalizeChunks, normalizeBlockIndexes } from './chunking';
import {
	EMPTY_OBSIDIAN_METADATA,
	KnowledgeError,
	knowledgeError,
	type KnowledgeDiagnostic,
	type KnowledgeDocumentInput,
	type KnowledgeDocumentKind,
	type ParsedDocument,
	type ParsedDocumentContent,
	type ParseResult,
	type ScannedFile,
} from './types';
import { parseXlsx } from './xlsx';

/** 解析器行为或输出结构变化时递增，促使版本指纹失效并重建。 */
export const KNOWLEDGE_PARSER_VERSION = '1';

export interface KnowledgeParseOptions extends KnowledgeParseLimits {
	/** 注入宿主 Obsidian 的 loadPdfJs（或 createPdfJsLoader 适配后的加载器）。 */
	loadPdfJs?: PdfJsLoader | null;
}

export interface KnowledgeParseInput {
	/** 库内相对路径。 */
	path: string;
	data: Uint8Array;
	kind?: KnowledgeDocumentKind;
}

const EMPTY_METADATA = (): ParsedDocumentContent['metadata'] => ({
	...EMPTY_OBSIDIAN_METADATA,
	aliases: [],
	tags: [],
	properties: {},
	links: [],
	wikilinks: [],
	headings: [],
});

function failure(diagnostic: KnowledgeDiagnostic): ParseResult {
	return { ok: false, diagnostic };
}

function withPath(diagnostic: KnowledgeDiagnostic, path: string): KnowledgeDiagnostic {
	return diagnostic.path ? diagnostic : { ...diagnostic, path };
}

async function parseContent(
	path: string,
	kind: KnowledgeDocumentKind,
	bytes: Uint8Array,
	limits: ResolvedParseLimits,
	options: KnowledgeParseOptions,
): Promise<ParsedDocumentContent> {
	const pathForData = path;
	switch (kind) {
		case 'markdown':
		case 'text': {
			let text: string;
			try {
				text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
			} catch {
				throw knowledgeError('parse-failed', '文本文件不是有效的 UTF-8 编码。', { path: pathForData, details: { reason: 'invalid-utf8' } });
			}
			if (text.includes('\0')) throw knowledgeError('parse-failed', '文本文件包含 NUL 字节，可能是二进制文件。', { path: pathForData });
			text = text.replace(/^\uFEFF/u, '');
			return kind === 'markdown'
				? parseMarkdown(pathForData, text, { maxItems: limits.maxItems })
				: parseText(pathForData, text, { maxItems: limits.maxItems });
		}
		case 'pdf':
			return parsePdf(pathForData, bytes, { limits, loadPdfJs: options.loadPdfJs });
		case 'docx':
			return parseDocx(pathForData, bytes, { maxItems: limits.maxItems });
		case 'xlsx':
			return parseXlsx(pathForData, bytes, { maxItems: limits.maxItems, maxBytes: limits.maxBytes });
	}
}

export async function parseDocument(input: KnowledgeParseInput, options: KnowledgeParseOptions = {}): Promise<ParseResult> {
	const normalizedPath = normalizeVaultRelativePath(input.path);
	if (normalizedPath === undefined) {
		return failure({ code: 'invalid-argument', message: '文档路径必须是知识库内的相对路径：' + String(input.path), path: String(input.path) });
	}
	let limits: ResolvedParseLimits;
	try {
		limits = resolveParseLimits(options);
	} catch (error) {
		return failure({ code: 'invalid-argument', message: error instanceof Error ? error.message : String(error), path: normalizedPath });
	}
	const kind = input.kind ?? documentKindForPath(normalizedPath);
	if (!kind) {
		return failure({ code: 'unsupported-format', message: '不支持的文件格式：' + normalizedPath, path: normalizedPath });
	}
	const bytes = input.data;
	if (bytes.byteLength > limits.maxBytes) {
		return failure({
			code: 'file-too-large',
			message: `文件超过大小上限（${limits.maxBytes} 字节）：${normalizedPath}`,
			path: normalizedPath,
			details: { limit: limits.maxBytes, actual: bytes.byteLength },
		});
	}
	try {
		const content = await parseContent(normalizedPath, kind, bytes, limits, options);
		const blocks = normalizeBlockIndexes(content.blocks);
		if (!blocks.length) {
			throw knowledgeError('no-extractable-text', '文件中没有可提取的文字：' + normalizedPath, { path: normalizedPath });
		}
		const chunks = finalizeChunks(blocks, limits);
		if (!chunks.length) {
			throw knowledgeError('no-extractable-text', '文件中没有可提取的文字：' + normalizedPath, { path: normalizedPath });
		}
		const contentFingerprint = sha256Hex(bytes);
		const document: ParsedDocument = {
			path: normalizedPath,
			kind,
			title: content.title.trim() || normalizedPath,
			contentFingerprint,
			versionFingerprint: versionFingerprint(KNOWLEDGE_PARSER_VERSION, kind, limits.maxCharsPerChunk, contentFingerprint),
			byteLength: bytes.byteLength,
			charCount: blocks.reduce((total, block) => total + block.text.length, 0),
			blocks,
			chunks,
			metadata: content.metadata ?? EMPTY_METADATA(),
			structure: content.structure ?? {},
			diagnostics: (content.diagnostics ?? []).map((diagnostic) => withPath(diagnostic, normalizedPath)),
		};
		return { ok: true, document };
	} catch (error) {
		if (error instanceof KnowledgeError) return failure(withPath(error.diagnostic, normalizedPath));
		return failure({
			code: 'parse-failed',
			message: `解析失败（${kind}）：${normalizedPath}：` + (error instanceof Error ? error.message : String(error)),
			path: normalizedPath,
		});
	}
}

/** 读取并解析扫描到的文件；读取或解析失败都转为结构化诊断。 */
export async function parseKnowledgeFile(
	vaultRoot: string,
	file: Pick<ScannedFile, 'path' | 'kind'>,
	options: KnowledgeParseOptions = {},
): Promise<ParseResult> {
	let limits: ResolvedParseLimits;
	try {
		limits = resolveParseLimits(options);
	} catch (error) {
		return failure({ code: 'invalid-argument', message: error instanceof Error ? error.message : String(error), path: file.path });
	}
	try {
		const data = await readScopedFile(vaultRoot, file, limits.maxBytes);
		return await parseDocument({ path: file.path, data, kind: file.kind }, options);
	} catch (error) {
		if (error instanceof KnowledgeError) return failure(withPath(error.diagnostic, file.path));
		return failure({ code: 'parse-failed', message: '读取或解析文件失败：' + file.path, path: file.path });
	}
}

/** 将解析结果转换为持久化输入；阶段2可附加知识点、实体、关系与向量。 */
export function documentInputFromParsed(
	parsed: ParsedDocument,
	extras: Pick<KnowledgeDocumentInput, 'knowledgePoints' | 'entities' | 'relations' | 'vectors'> = {},
): KnowledgeDocumentInput {
	return {
		document: {
			path: parsed.path,
			kind: parsed.kind,
			title: parsed.title,
			contentFingerprint: parsed.contentFingerprint,
			versionFingerprint: parsed.versionFingerprint,
			sourceSize: parsed.byteLength,
			charCount: parsed.charCount,
			blockCount: parsed.blocks.length,
			chunkCount: parsed.chunks.length,
			status: 'indexed',
		},
		chunks: parsed.chunks.map((chunk) => ({
			index: chunk.index,
			text: chunk.text,
			contentHash: chunk.contentHash,
			locator: chunk.locator,
			headingPath: chunk.headingPath,
			blockIndexes: chunk.blockIndexes,
		})),
		metadata: parsed.metadata,
		...extras,
	};
}