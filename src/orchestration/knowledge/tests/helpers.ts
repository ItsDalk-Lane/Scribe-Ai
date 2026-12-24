import assert from 'node:assert/strict';
import fsPromises, { mkdtemp, realpath, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PdfJsLib, PdfJsLoader, PdfTextItem } from '../pdf';

export async function tempDir(t: { after(fn: () => unknown): void }, prefix = 'scribe-knowledge-'): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

export interface FakeDirEntry {
	name: string;
	isDirectory?: boolean;
	isFile?: boolean;
	isSymbolicLink?: boolean;
}

/** 只实现扫描器需要的最小目录对象；可让枚举在产出指定条目后抛错。 */
export function fakeDirEntries(entries: readonly FakeDirEntry[], failure?: Error): AsyncIterable<{
	name: string;
	isDirectory(): boolean;
	isFile(): boolean;
	isSymbolicLink(): boolean;
}> {
	return {
		async *[Symbol.asyncIterator]() {
			for (const entry of entries) {
				yield {
					name: entry.name,
					isDirectory: () => entry.isDirectory === true,
					isFile: () => entry.isFile === true,
					isSymbolicLink: () => entry.isSymbolicLink === true,
				};
			}
			if (failure !== undefined) throw failure;
		},
	};
}

/** 临时替换 fs.promises.opendir，按路径模拟目录打开或枚举失败；测试结束后自动恢复。 */
export function mockOpenDir(
	t: { after(fn: () => unknown): void },
	hook: (directory: string, original: (path: string) => Promise<unknown>) => unknown,
): void {
	const holder = fsPromises as unknown as { opendir: (path: string) => Promise<unknown> };
	const saved = holder.opendir;
	const original = saved.bind(fsPromises);
	holder.opendir = (path: string) => Promise.resolve(hook(String(path), original));
	syncBuiltinESMExports();
	t.after(() => {
		holder.opendir = saved;
		syncBuiltinESMExports();
	});
}

function crc32(data: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc ^= byte;
		for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** 生成不压缩的有效 ZIP（用于合成 DOCX/XLSX 测试样本）。 */
export function buildZip(files: Record<string, string | Uint8Array>): Buffer {
	const entries = Object.entries(files).map(([name, content]) => {
		const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
		return { nameBuffer: Buffer.from(name, 'utf8'), data, crc: crc32(data), offset: 0 };
	});
	const parts: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0x21, 12);
		local.writeUInt32LE(entry.crc, 14);
		local.writeUInt32LE(entry.data.length, 18);
		local.writeUInt32LE(entry.data.length, 22);
		local.writeUInt16LE(entry.nameBuffer.length, 26);
		local.writeUInt16LE(0, 28);
		entry.offset = offset;
		parts.push(local, entry.nameBuffer, entry.data);
		offset += 30 + entry.nameBuffer.length + entry.data.length;
	}
	const centralStart = offset;
	for (const entry of entries) {
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0x21, 14);
		central.writeUInt32LE(entry.crc, 16);
		central.writeUInt32LE(entry.data.length, 20);
		central.writeUInt32LE(entry.data.length, 24);
		central.writeUInt16LE(entry.nameBuffer.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
		central.writeUInt32LE(entry.offset, 42);
		parts.push(central, entry.nameBuffer);
		offset += 46 + entry.nameBuffer.length;
	}
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(offset - centralStart, 12);
	eocd.writeUInt32LE(centralStart, 16);
	parts.push(eocd);
	return Buffer.concat(parts);
}

export function fakePdfLoader(pages: readonly (readonly PdfTextItem[])[], onDestroy?: () => void): PdfJsLoader {
	const lib: PdfJsLib = {
		getDocument() {
			return {
				promise: Promise.resolve({
					numPages: pages.length,
					async getPage(pageNumber: number) {
						return {
							async getTextContent() {
								return { items: [...(pages[pageNumber - 1] ?? [])] };
							},
							cleanup() {},
						};
					},
					destroy() { onDestroy?.(); },
				}),
			};
		},
	};
	return async () => lib;
}

export function docxFixture(): Buffer {
	const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 总览</w:t></w:r></w:p>
<w:p><w:r><w:t>这是正文 &amp; 说明。</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="H2"/></w:pPr><w:r><w:t>要点</w:t></w:r></w:p>
<w:p><w:r><w:t>第一条</w:t></w:r><w:r><w:tab/><w:t>细节</w:t></w:r></w:p>
<w:tbl>
<w:tr><w:tc><w:p><w:r><w:t>名称</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>12</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
<w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>第三层</w:t></w:r></w:p>
<w:p><w:r><w:t>结尾段落</w:t></w:r></w:p>
</w:body>
</w:document>`;
	const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
<w:style w:type="paragraph" w:styleId="H2"><w:name w:val="Heading 2"/></w:style>
<w:style w:type="paragraph" w:styleId="Body"><w:name w:val="Normal"/></w:style>
</w:styles>`;
	const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:title>年度报告</dc:title>
</cp:coreProperties>`;
	return buildZip({
		'[Content_Types].xml': '<?xml version="1.0"?><Types/>',
		'_rels/.rels': '<?xml version="1.0"?><Relationships/>',
		'word/document.xml': documentXml,
		'word/styles.xml': stylesXml,
		'word/_rels/document.xml.rels': '<?xml version="1.0"?><Relationships/>',
		'docProps/core.xml': coreXml,
	});
}

export function xlsxFixture(): Buffer {
	const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>
<sheet name="概览" sheetId="1" r:id="rId1"/>
<sheet name="明细" sheetId="2" r:id="rId2"/>
</sheets>
</workbook>`;
	const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`;
	const shared = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
<si><t>名称</t></si>
<si><t>数量</t></si>
<si><r><t>苹</t></r><r><t>果</t></r></si>
<si><t>香蕉</t></si>
</sst>`;
	const sheet1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>12</v></c></row>
<row r="3"><c r="A3" t="inlineStr"><is><t>总计</t></is></c><c r="C3" t="b"><v>1</v></c></row>
</sheetData></worksheet>`;
	const sheet2 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>3.5</v></c></row>
</sheetData></worksheet>`;
	return buildZip({
		'[Content_Types].xml': '<?xml version="1.0"?><Types/>',
		'_rels/.rels': '<?xml version="1.0"?><Relationships/>',
		'xl/workbook.xml': workbook,
		'xl/_rels/workbook.xml.rels': rels,
		'xl/sharedStrings.xml': shared,
		'xl/worksheets/sheet1.xml': sheet1,
		'xl/worksheets/sheet2.xml': sheet2,
	});
}

export function assertDiagnosticCode(result: { ok: false; diagnostic: { code: string } } | { ok: true }, code: string): void {
	assert.equal(result.ok, false);
	if (!result.ok) assert.equal(result.diagnostic.code, code);
}