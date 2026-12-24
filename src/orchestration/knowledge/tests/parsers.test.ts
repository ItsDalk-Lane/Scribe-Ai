import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
	KnowledgeError,
	chunkContentHash,
	createPdfJsLoader,
	parseDocument,
	parseKnowledgeFile,
	readScopedFile,
	scanKnowledgeScope,
	type ParseResult,
} from '../index';
import { assertDiagnosticCode, buildZip, docxFixture, fakePdfLoader, tempDir, xlsxFixture } from './helpers';

const textEncoder = new TextEncoder();
const encode = (value: string): Uint8Array => textEncoder.encode(value);

const MARKDOWN = `---
title: 知识库笔记
aliases: [别名一, 别名二]
tags: [项目, 中文]
status: draft
---
# 一级标题

正文第一段，包含 #行内标签 和 [[另一篇|别名]]、[[另一篇#小节]] 以及 [链接](notes/a.md) 与 [外链](https://example.com)。

## 二级标题

\`\`\`js
# 不是标题
const x = '#不是标签';
\`\`\`

结束段落。
`;

void test('Markdown 解析标题层级、别名、标签、属性、双链、链接与代码围栏', async () => {
	const result = await parseDocument({ path: 'notes/guide.md', data: encode(MARKDOWN) });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	const doc = result.document;
	assert.equal(doc.title, '知识库笔记');
	assert.deepEqual(doc.metadata.aliases, ['别名一', '别名二']);
	assert.deepEqual(doc.metadata.tags.slice().sort(), ['中文', '项目', '行内标签'].sort());
	assert.equal(doc.metadata.properties.status, 'draft');
	assert.deepEqual(doc.metadata.wikilinks.map((link) => ({ target: link.target, heading: link.heading, alias: link.alias })), [
		{ target: '另一篇', heading: undefined, alias: '别名' },
		{ target: '另一篇', heading: '小节', alias: undefined },
	]);
	assert.deepEqual(doc.metadata.links.map((link) => ({ target: link.target, kind: link.kind })), [
		{ target: 'notes/a.md', kind: 'internal' },
		{ target: 'https://example.com', kind: 'external' },
	]);
	assert.deepEqual(doc.metadata.headings.map((heading) => ({ level: heading.level, text: heading.text, path: heading.headingPath })), [
		{ level: 1, text: '一级标题', path: ['一级标题'] },
		{ level: 2, text: '二级标题', path: ['一级标题', '二级标题'] },
	]);
	const kinds = doc.blocks.map((block) => block.kind);
	assert.deepEqual(kinds, ['heading', 'paragraph', 'heading', 'code', 'paragraph']);
	assert.equal(doc.blocks[3]!.text.includes('# 不是标题'), true);
	assert.deepEqual(doc.blocks[4]!.headingPath, ['一级标题', '二级标题']);
	assert.equal(doc.blocks[1]!.locator.lineStart, 9);
	assert.equal(doc.chunks.length, 2);
	assert.deepEqual(doc.chunks.map((chunk) => chunk.headingPath), [['一级标题'], ['一级标题', '二级标题']]);
	assert.ok(doc.chunks.every((chunk) => chunk.locator.charStart !== undefined && chunk.locator.charEnd !== undefined));
	assert.equal(doc.chunks[0]!.contentHash, chunkContentHash(doc.chunks[0]!.text, doc.chunks[0]!.headingPath));
	const again = await parseDocument({ path: 'notes/guide.md', data: encode(MARKDOWN) });
	assert.equal(again.ok, true);
	if (again.ok) {
		assert.equal(again.document.contentFingerprint, doc.contentFingerprint);
		assert.equal(again.document.versionFingerprint, doc.versionFingerprint);
	}
});

void test('Markdown 支持 Setext 标题并按字符上限切分长文且不拆代理对', async () => {
	const setext = await parseDocument({ path: 'setext.md', data: encode('标题\n====\n\n正文内容。') });
	assert.equal(setext.ok, true);
	if (setext.ok) {
		assert.equal(setext.document.blocks[0]!.kind, 'heading');
		assert.equal(setext.document.blocks[0]!.level, 1);
		assert.equal(setext.document.blocks[0]!.text, '标题');
	}
	const long = await parseDocument(
		{ path: 'long.md', data: encode('第一句。第二句！' + '🍀'.repeat(30) + '\n\n' + '啊'.repeat(25)) },
		{ maxCharsPerChunk: 8 },
	);
	assert.equal(long.ok, true);
	if (long.ok) {
		assert.ok(long.document.chunks.length > 2);
		for (const chunk of long.document.chunks) {
			assert.ok(chunk.text.length <= 8, `分块过长：${chunk.text.length}`);
			assert.equal(Buffer.from(chunk.text, 'utf8').toString('utf8'), chunk.text);
		}
	}
});

void test('TXT 解析段落、句子并保留行号与字符偏移', async () => {
	const text = '第一句。第二句！\r\n\r\n第三段第一句？第三段第二句。\r\nVersion 3.14 stays.\r\n';
	const result = await parseDocument({ path: 'notes/plain.txt', data: encode(text) });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.document.title, 'plain');
	assert.equal(result.document.blocks.length, 2);
	assert.deepEqual(result.document.blocks[0]!.sentences, ['第一句。', '第二句！']);
	assert.deepEqual(result.document.blocks[1]!.sentences, ['第三段第一句？', '第三段第二句。', 'Version 3.14 stays.']);
	assert.equal(result.document.blocks[0]!.locator.lineStart, 1);
	assert.equal(result.document.blocks[0]!.locator.lineEnd, 1);
	assert.equal(result.document.blocks[1]!.locator.lineStart, 3);
	assert.equal(result.document.blocks[1]!.locator.lineEnd, 4);
	assert.equal(result.document.blocks[0]!.locator.charStart, 0);
	assert.equal(result.document.blocks[1]!.locator.charStart, 10);
});

void test('PDF 按页解析并保留页码，空页跳过，扫描件与缺少解析器给出明确诊断', async () => {
	let destroyed = false;
	const pages = [
		[{ str: '第一页第一行', hasEOL: true }, { str: '第一页第二行' }],
		[],
		[{ str: '第三页', transform: [1, 0, 0, 1, 0, 10] }, { str: '下一行', transform: [1, 0, 0, 1, 0, 5] }],
	];
	const result = await parseDocument(
		{ path: 'docs/report.pdf', data: Buffer.from('%PDF-1.4\n...') },
		{ loadPdfJs: fakePdfLoader(pages, () => { destroyed = true; }) },
	);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(destroyed, true);
	assert.equal(result.document.structure.pageCount, 3);
	assert.deepEqual(result.document.blocks.map((block) => block.page), [1, 3]);
	assert.equal(result.document.blocks[0]!.text, '第一页第一行\n第一页第二行');
	assert.equal(result.document.blocks[1]!.text, '第三页\n下一行');
	assert.deepEqual(result.document.chunks.map((chunk) => chunk.locator.page), [1, 3]);

	const scanned = await parseDocument(
		{ path: 'docs/scan.pdf', data: Buffer.from('%PDF-1.7\n...') },
		{ loadPdfJs: fakePdfLoader([[], []]) },
	);
	assertDiagnosticCode(scanned, 'no-extractable-text');
	if (!scanned.ok) assert.match(scanned.diagnostic.message, /扫描件|OCR/u);

	const noLoader = await parseDocument({ path: 'docs/a.pdf', data: Buffer.from('%PDF-1.4\n') });
	assertDiagnosticCode(noLoader, 'pdf-loader-unavailable');
	const badHeader = await parseDocument({ path: 'docs/a.pdf', data: encode('not pdf') }, { loadPdfJs: fakePdfLoader([]) });
	assertDiagnosticCode(badHeader, 'parse-failed');
	const tooMany = await parseDocument(
		{ path: 'docs/a.pdf', data: Buffer.from('%PDF-1.4\n') },
		{ loadPdfJs: fakePdfLoader(pages), maxItems: 2 },
	);
	assertDiagnosticCode(tooMany, 'too-many-items');

	const hostLoader = createPdfJsLoader(async () => (await fakePdfLoader(pages)()));
	const adapted = await parseDocument({ path: 'docs/host.pdf', data: Buffer.from('%PDF-1.4\n') }, { loadPdfJs: hostLoader });
	assert.equal(adapted.ok, true);
	const badHost = createPdfJsLoader(async () => ({}));
	const badHostResult = await parseDocument({ path: 'docs/bad.pdf', data: Buffer.from('%PDF-1.4\n') }, { loadPdfJs: badHost });
	assertDiagnosticCode(badHostResult, 'pdf-loader-unavailable');
});

void test('DOCX 解析 Word 标题、样式、大纲级别、段落与表格结构', async () => {
	const result = await parseDocument({ path: 'docs/annual.docx', data: docxFixture() });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	const doc = result.document;
	assert.equal(doc.title, '年度报告');
	const headings = doc.blocks.filter((block) => block.kind === 'heading');
	assert.deepEqual(headings.map((heading) => ({ level: heading.level, text: heading.text, path: heading.headingPath })), [
		{ level: 1, text: '第一章 总览', path: ['第一章 总览'] },
		{ level: 2, text: '要点', path: ['第一章 总览', '要点'] },
		{ level: 3, text: '第三层', path: ['第一章 总览', '要点', '第三层'] },
	]);
	const paragraphs = doc.blocks.filter((block) => block.kind === 'paragraph');
	assert.deepEqual(paragraphs.map((block) => block.text), ['这是正文 & 说明。', '第一条\t细节', '结尾段落']);
	const rows = doc.blocks.filter((block) => block.kind === 'table-row');
	assert.deepEqual(rows.map((row) => row.cells), [['名称', '数值'], ['甲', '12']]);
	assert.deepEqual(rows.map((row) => [row.tableIndex, row.rowIndex]), [[0, 0], [0, 1]]);
	assert.equal(rows[0]!.headingPath.join('/'), '第一章 总览/要点');
	assert.equal(doc.chunks.length, 3);
	const corrupt = await parseDocument({ path: 'docs/bad.docx', data: buildZip({ 'word/x.xml': '<x/>' }) });
	assertDiagnosticCode(corrupt, 'corrupt-archive');
	const limited = await parseDocument({ path: 'docs/annual.docx', data: docxFixture() }, { maxItems: 2 });
	assertDiagnosticCode(limited, 'too-many-items');
});

void test('XLSX 解析工作表、共享字符串、行列与单元格定位', async () => {
	const result = await parseDocument({ path: 'docs/table.xlsx', data: xlsxFixture() });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	const doc = result.document;
	assert.deepEqual(doc.structure.sheetNames, ['概览', '明细']);
	assert.deepEqual(doc.blocks.map((block) => ({ sheet: block.sheet, row: block.row, cells: block.cells })), [
		{ sheet: '概览', row: 1, cells: ['名称', '数量'] },
		{ sheet: '概览', row: 2, cells: ['苹果', '12'] },
		{ sheet: '概览', row: 3, cells: ['总计', '', 'TRUE'] },
		{ sheet: '明细', row: 3, cells: ['香蕉', '3.5'] },
	]);
	assert.equal(doc.chunks.length, 2);
	assert.deepEqual(doc.chunks.map((chunk) => ({ sheet: chunk.locator.sheet, start: chunk.locator.rowStart, end: chunk.locator.rowEnd })), [
		{ sheet: '概览', start: 1, end: 3 },
		{ sheet: '明细', start: 3, end: 3 },
	]);
	assert.match(doc.chunks[0]!.text, /苹果\t12/u);
	assert.match(doc.chunks[0]!.text, /总计\t\tTRUE/u);
	const corrupt = await parseDocument({ path: 'docs/bad.xlsx', data: buildZip({ 'x/y.xml': '<x/>' }) });
	assertDiagnosticCode(corrupt, 'corrupt-archive');
	const limited = await parseDocument({ path: 'docs/table.xlsx', data: xlsxFixture() }, { maxItems: 2 });
	assertDiagnosticCode(limited, 'too-many-items');
});

void test('解析器统一处理大小上限、块/分块上限、空文档、格式与编码错误', async () => {
	const large = await parseDocument({ path: 'a.md', data: encode('12345') }, { maxBytes: 2 });
	assertDiagnosticCode(large, 'file-too-large');
	const manyBlocks = await parseDocument(
		{ path: 'a.md', data: encode('# 一\n\n段落一\n\n# 二\n\n段落二\n\n# 三') },
		{ maxBlocks: 2 },
	);
	assertDiagnosticCode(manyBlocks, 'too-many-items');
	if (!manyBlocks.ok) assert.equal(manyBlocks.diagnostic.details?.item, 'blocks');
	const manyChunks = await parseDocument(
		{ path: 'a.txt', data: encode('第一段内容很长。\n\n第二段内容很长。\n\n第三段内容很长。') },
		{ maxCharsPerChunk: 5, maxChunks: 2 },
	);
	assertDiagnosticCode(manyChunks, 'too-many-items');
	if (!manyChunks.ok) assert.equal(manyChunks.diagnostic.details?.item, 'chunks');
	const empty = await parseDocument({ path: 'empty.md', data: encode('   \n\n') });
	assertDiagnosticCode(empty, 'no-extractable-text');
	const unsupported = await parseDocument({ path: 'image.png', data: encode('x') });
	assertDiagnosticCode(unsupported, 'unsupported-format');
	const badPath = await parseDocument({ path: '../outside.md', data: encode('x') });
	assertDiagnosticCode(badPath, 'invalid-argument');
	const badUtf8 = await parseDocument({ path: 'bad.txt', data: new Uint8Array([0xff, 0xfe, 0xfd]) });
	assertDiagnosticCode(badUtf8, 'parse-failed');
	const invalidLimits = await parseDocument({ path: 'a.md', data: encode('x') }, { maxCharsPerChunk: 0 });
	assertDiagnosticCode(invalidLimits, 'invalid-argument');
});

void test('parseKnowledgeFile 读取并解析安全范围内的文件，链接文件返回结构化失败', async (t) => {
	const root = await tempDir(t, 'scribe-parse-file-');
	const outside = await tempDir(t, 'scribe-parse-file-out-');
	await mkdir(join(root, 'notes'), { recursive: true });
	await writeFile(join(root, 'notes/a.md'), '# 标题\n\n正文');
	await writeFile(join(outside, 'secret.md'), '# 机密');
	await symlink(join(outside, 'secret.md'), join(root, 'notes/link.md'));
	const scan = await scanKnowledgeScope(root, { kind: 'directory', path: 'notes' });
	assert.equal(scan.ok, true);
	if (!scan.ok) return;
	const file = scan.files.find((item) => item.path === 'notes/a.md')!;
	const parsed: ParseResult = await parseKnowledgeFile(root, file);
	assert.equal(parsed.ok, true);
	if (parsed.ok) assert.equal(parsed.document.title, 'a');
	const linked = await parseKnowledgeFile(root, { path: 'notes/link.md', kind: 'markdown' });
	assertDiagnosticCode(linked, 'symlink-not-allowed');
	await assert.rejects(
		() => readScopedFile(root, { path: 'notes/missing.md' }),
		(error: unknown) => error instanceof KnowledgeError,
	);
});