import { parse as parseYaml } from 'yaml';
import { normalizeNewlines } from './chunking';
import { fileNameWithoutExtension } from './formats';
import {
	EMPTY_OBSIDIAN_METADATA,
	knowledgeError,
	type DocumentBlock,
	type KnowledgeDiagnostic,
	type ObsidianHeading,
	type ObsidianLink,
	type ObsidianMetadata,
	type ObsidianWikiLink,
	type ParsedDocumentContent,
} from './types';

interface Line {
	text: string;
	start: number;
	end: number;
	number: number;
}

function splitLines(text: string): Line[] {
	const lines: Line[] = [];
	let start = 0;
	let number = 1;
	for (;;) {
		const newline = text.indexOf('\n', start);
		const end = newline < 0 ? text.length : newline;
		lines.push({ text: text.slice(start, end), start, end, number });
		if (newline < 0) break;
		start = newline + 1;
		number++;
	}
	return lines;
}

function jsonSafe(value: unknown, depth = 0, seen = new Set<unknown>()): unknown {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (value instanceof Date) return value.toISOString();
	if (typeof value !== 'object') return undefined;
	if (depth > 8 || seen.has(value)) return null;
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			return value.map((item) => {
				const safe = jsonSafe(item, depth + 1, seen);
				return safe === undefined ? null : safe;
			});
		}
		const result: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const safe = jsonSafe(item, depth + 1, seen);
			if (safe !== undefined) result[key] = safe;
		}
		return result;
	} finally {
		seen.delete(value);
	}
}

function parseAliases(properties: Record<string, unknown>): string[] {
	const raw = properties.aliases ?? properties.alias;
	const values: string[] = [];
	const push = (value: unknown) => {
		if (typeof value === 'string') {
			for (const part of value.split(/[\n,]/u)) {
				const trimmed = part.trim();
				if (trimmed) values.push(trimmed);
			}
		} else if (typeof value === 'number') {
			values.push(String(value));
		}
	};
	if (Array.isArray(raw)) raw.forEach(push);
	else push(raw);
	return [...new Set(values)];
}

function normalizeTag(value: string): string | undefined {
	const tag = value.trim().replace(/^#+/u, '');
	if (!tag || !/^[\p{L}\p{N}_/-]+$/u.test(tag)) return undefined;
	if (/^\d+$/u.test(tag)) return undefined;
	return tag;
}

function parseFrontmatterTags(properties: Record<string, unknown>): string[] {
	const raw = properties.tags ?? properties.tag;
	const result: string[] = [];
	const push = (value: unknown) => {
		if (typeof value !== 'string') return;
		for (const part of value.split(/[\s,]+/u)) {
			const tag = normalizeTag(part);
			if (tag) result.push(tag);
		}
	};
	if (Array.isArray(raw)) raw.forEach(push);
	else push(raw);
	return [...new Set(result)];
}

function inlineTags(line: string): string[] {
	const stripped = line.replace(/`[^`]*`/gu, '');
	const result: string[] = [];
	for (const match of stripped.matchAll(/(?:^|[\s(（[])#([\p{L}\p{N}_/-]+)/gu)) {
		const tag = normalizeTag(match[1] ?? '');
		if (tag) result.push(tag);
	}
	return result;
}

function scanLinks(line: string, lineNumber: number, links: ObsidianLink[], wikilinks: ObsidianWikiLink[]): void {
	const stripped = line.replace(/`[^`]*`/gu, '');
	for (const match of stripped.matchAll(/(!?)\[\[([^\]]+)\]\]/gu)) {
		const body = match[2]!;
		const pipe = body.indexOf('|');
		const targetPart = pipe >= 0 ? body.slice(0, pipe) : body;
		const alias = pipe >= 0 ? body.slice(pipe + 1).trim() : undefined;
		const hash = targetPart.indexOf('#');
		const target = (hash >= 0 ? targetPart.slice(0, hash) : targetPart).trim();
		const heading = hash >= 0 ? targetPart.slice(hash + 1).trim() : undefined;
		if (!target && !heading) continue;
		wikilinks.push({
			target,
			...(heading ? { heading } : {}),
			...(alias ? { alias } : {}),
			...(match[1] === '!' ? { embed: true } : {}),
			line: lineNumber,
		});
	}
	const withoutWiki = stripped.replace(/!?\[\[[^\]]+\]\]/gu, '');
	for (const match of withoutWiki.matchAll(/(!?)\[([^\]]*)\]\(([^)\n]+)\)/gu)) {
		let target = match[3]!.trim();
		if (!target) continue;
		if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
		else target = target.split(/\s+/u)[0] ?? '';
		if (!target) continue;
		const external = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(target) || target.startsWith('//');
		links.push({
			text: match[2]!,
			target,
			kind: external ? 'external' : 'internal',
			...(match[1] === '!' ? { embed: true } : {}),
			line: lineNumber,
		});
	}
}

function isListLine(line: string): boolean {
	return /^\s*(?:[-*+]|\d+[.)])\s+/u.test(line);
}

export function parseMarkdown(path: string, rawText: string, options: { maxItems: number }): ParsedDocumentContent {
	const text = normalizeNewlines(rawText);
	const lines = splitLines(text);
	const diagnostics: KnowledgeDiagnostic[] = [];
	const metadata: ObsidianMetadata = { ...EMPTY_OBSIDIAN_METADATA, aliases: [], tags: [], properties: {}, links: [], wikilinks: [], headings: [] };
	let properties: Record<string, unknown> = {};
	let bodyStart = 0;
	if (lines[0] && /^---\s*$/u.test(lines[0].text)) {
		const closeIndex = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/u.test(line.text));
		if (closeIndex > 0) {
			const yamlText = lines.slice(1, closeIndex).map((line) => line.text).join('\n');
			try {
				const parsed: unknown = parseYaml(yamlText);
				if (parsed !== null && parsed !== undefined) {
					const safe = jsonSafe(parsed);
					if (safe && typeof safe === 'object' && !Array.isArray(safe)) properties = safe as Record<string, unknown>;
					else diagnostics.push({ code: 'parse-failed', message: '属性（frontmatter）不是键值映射，已忽略。', path });
				}
			} catch (error) {
				diagnostics.push({
					code: 'parse-failed',
					message: '属性（frontmatter）YAML 解析失败，已按正文继续：' + (error instanceof Error ? error.message : String(error)),
					path,
				});
			}
			bodyStart = closeIndex + 1;
		}
	}
	metadata.properties = properties;
	const frontmatterTitle = properties.title;
	const title = typeof frontmatterTitle === 'string' && frontmatterTitle.trim()
		? frontmatterTitle.trim()
		: fileNameWithoutExtension(path);
	const aliases = parseAliases(properties);
	const tags = parseFrontmatterTags(properties);
	const tagSet = new Set(tags);

	const blocks: DocumentBlock[] = [];
	const headingStack: { level: number; text: string }[] = [];
	const headings: ObsidianHeading[] = [];
	const links: ObsidianLink[] = [];
	const wikilinks: ObsidianWikiLink[] = [];
	let itemCount = 0;
	const countItem = () => {
		itemCount++;
		if (itemCount > options.maxItems) {
			throw knowledgeError('too-many-items', `解析项数超过上限（${options.maxItems}）。`, { path, details: { item: 'items', limit: options.maxItems } });
		}
	};
	const pushParagraph = (buffer: Line[]) => {
		if (!buffer.length) return;
		const joined = buffer.map((line) => line.text).join('\n');
		const trimmed = joined.trim();
		if (!trimmed) return;
		const leading = joined.length - joined.trimStart().length;
		const charStart = buffer[0]!.start + leading;
		const headingPath = headingStack.map((heading) => heading.text);
		const kind: DocumentBlock['kind'] = isListLine(buffer[0]!.text) ? 'list' : 'paragraph';
		countItem();
		const first = buffer[0]!;
		const last = buffer[buffer.length - 1]!;
		blocks.push({
			index: blocks.length,
			kind,
			text: trimmed,
			headingPath,
			locator: {
				path,
				lineStart: first.number,
				lineEnd: last.number,
				charStart,
				charEnd: charStart + trimmed.length,
				blockIndex: blocks.length,
				...(headingPath.length ? { headingPath } : {}),
			},
		});
	};

	let buffer: Line[] = [];
	const flushParagraph = () => {
		pushParagraph(buffer);
		buffer = [];
	};
	let fence: { char: string; length: number } | undefined;
	let codeLines: Line[] = [];
	let lineIndex = bodyStart;
	while (lineIndex < lines.length) {
		const line = lines[lineIndex]!;
		const fenceOpen = /^\s{0,3}(`{3,}|~{3,})/u.exec(line.text);
		if (fence) {
			codeLines.push(line);
			if (fenceOpen && fenceOpen[1]![0] === fence.char && fenceOpen[1]!.length >= fence.length && line.text.trim() === fenceOpen[1]) {
				const first = codeLines[0]!;
				const last = codeLines[codeLines.length - 1]!;
				const joined = text.slice(first.start, last.end);
				const headingPath = headingStack.map((heading) => heading.text);
				countItem();
				blocks.push({
					index: blocks.length,
					kind: 'code',
					text: joined,
					headingPath,
					locator: {
						path,
						lineStart: first.number,
						lineEnd: last.number,
						charStart: first.start,
						charEnd: last.end,
						blockIndex: blocks.length,
						...(headingPath.length ? { headingPath } : {}),
					},
				});
				codeLines = [];
				fence = undefined;
			}
			lineIndex++;
			continue;
		}
		if (fenceOpen) {
			flushParagraph();
			fence = { char: fenceOpen[1]![0]!, length: fenceOpen[1]!.length };
			codeLines = [line];
			lineIndex++;
			continue;
		}
		if (!line.text.trim()) {
			flushParagraph();
			lineIndex++;
			continue;
		}
		const atx = /^(#{1,6})[ \t]+(.*?)[ \t]*$/u.exec(line.text);
		const setext = !atx && !buffer.length && lineIndex + 1 < lines.length && /^(=+|-+)[ \t]*$/u.test(lines[lineIndex + 1]!.text);
		if (atx || setext) {
			flushParagraph();
			const level = atx ? atx[1]!.length : lines[lineIndex + 1]!.text.trim()[0] === '=' ? 1 : 2;
			const rawHeading = atx ? atx[2]!.replace(/[ \t]+#+[ \t]*$/u, '').trim() : line.text.trim();
			const headingText = rawHeading.trim();
			if (headingText) {
				const startLine = line;
				const endLine = setext ? lines[lineIndex + 1]! : line;
				while (headingStack.length && headingStack[headingStack.length - 1]!.level >= level) headingStack.pop();
				headingStack.push({ level, text: headingText });
				const headingPath = headingStack.map((heading) => heading.text);
				headings.push({ level, text: headingText, line: line.number, headingPath: [...headingPath] });
				const offsetInLine = Math.max(0, line.text.indexOf(headingText));
				countItem();
				blocks.push({
					index: blocks.length,
					kind: 'heading',
					text: headingText,
					level,
					headingPath: [...headingPath],
					locator: {
						path,
						lineStart: startLine.number,
						lineEnd: endLine.number,
						charStart: line.start + offsetInLine,
						charEnd: line.start + offsetInLine + headingText.length,
						blockIndex: blocks.length,
						headingPath: [...headingPath],
					},
				});
				scanLinks(line.text, line.number, links, wikilinks);
				for (const tag of inlineTags(line.text)) {
					if (!tagSet.has(tag)) { tagSet.add(tag); tags.push(tag); }
				}
			}
			lineIndex += setext ? 2 : 1;
			continue;
		}
		scanLinks(line.text, line.number, links, wikilinks);
		for (const tag of inlineTags(line.text)) {
			if (!tagSet.has(tag)) { tagSet.add(tag); tags.push(tag); }
		}
		buffer.push(line);
		lineIndex++;
	}
	if (fence && codeLines.length) {
		const first = codeLines[0]!;
		const last = codeLines[codeLines.length - 1]!;
		const headingPath = headingStack.map((heading) => heading.text);
		countItem();
		blocks.push({
			index: blocks.length,
			kind: 'code',
			text: text.slice(first.start, last.end),
			headingPath,
			locator: {
				path,
				lineStart: first.number,
				lineEnd: last.number,
				charStart: first.start,
				charEnd: last.end,
				blockIndex: blocks.length,
				...(headingPath.length ? { headingPath } : {}),
			},
		});
	}
	flushParagraph();
	metadata.aliases = aliases;
	metadata.tags = tags;
	metadata.links = links;
	metadata.wikilinks = wikilinks;
	metadata.headings = headings;
	return { title, blocks, metadata, structure: {}, diagnostics };
}