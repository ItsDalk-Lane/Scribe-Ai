import type { Stats } from 'node:fs';
import type { Task } from '../types';
import { isMap, isScalar, LineCounter, parseDocument } from 'yaml';
import { noteLines } from '../orchestration/completion/evidence';
import { TEXT_LINE_BREAK } from './support/fileAccess';

export function evidenceNames(value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 8 || value.some(name => typeof name !== 'string'
		|| !name.trim() || name.length > 120 || /[\r\n\0]/u.test(name))) throw new Error('请提供最多八个非空的属性名或小节标题。');
	return [...new Set<string>(value)];
}

export function noteEvidence(text: string, properties: string[], sections: string[]) {
	const lines = text.split(TEXT_LINE_BREAK);
	const quote = (firstLine: number, lastLine: number) => {
		const end = Math.min(lastLine, firstLine + 7);
		const excerpt = lines.slice(firstLine - 1, end).join('\n');
		return { firstLine, lastLine, quote: excerpt.slice(0, 500), ...(end < lastLine || excerpt.length > 500 ? { truncated: true } : {}) };
	};
	type Hit = ReturnType<typeof quote> & { value?: string | number | boolean | null; bodyFirstLine?: number };
	const propertiesFound = new Map<string, Hit[]>();
	const front = lines[0]?.replace(/^\uFEFF/u, '').trimEnd() === '---';
	let invalid = false;
	let bodyStart = 0;
	if (front && properties.length) {
		const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/u.test(line));
		bodyStart = end >= 0 ? end + 1 : lines.length;
		const counter = new LineCounter();
		const yaml = end > 0 ? parseDocument(lines.slice(1, end).join('\n'), { lineCounter: counter, uniqueKeys: false, logLevel: 'silent' }) : undefined;
		invalid = !yaml || !!yaml.errors.length || (!!yaml.contents && !isMap(yaml.contents));
		if (!invalid && yaml && isMap(yaml.contents)) for (const pair of yaml.contents.items) {
			if (!isScalar(pair.key) || !pair.key.range || !properties.includes(String(pair.key.value))) continue;
			const value = pair.value;
			const last = value && typeof value === 'object' && 'range' in value && Array.isArray(value.range) ? Number(value.range[1]) : pair.key.range[1];
			const name = String(pair.key.value);
			const hits = propertiesFound.get(name) ?? [];
			const hit: Hit = quote(counter.linePos(pair.key.range[0]).line + 1, counter.linePos(Math.max(pair.key.range[0], last - 1)).line + 1);
			if (isScalar(value) && !hit.truncated) {
				const parsed: unknown = value.value;
				if (parsed === null || typeof parsed === 'boolean' || typeof parsed === 'number' || typeof parsed === 'string') hit.value = parsed;
			}
			hits.push(hit);
			propertiesFound.set(name, hits);
		}
	}
	const result = (name: string, kind: string, hits: Hit[], unavailable = false) => ({
		name, kind, state: unavailable ? 'invalid' : hits.length === 0 ? 'missing' : hits.length > 1 ? 'multiple' : 'found',
		matches: hits.slice(0, 3), ...(hits.length > 3 && { totalMatches: hits.length }),
	});
	// A later mention may qualify or contradict the YAML value. Give the model the actual lines to judge.
	const fields: (ReturnType<typeof result> & { bodyMentions?: ReturnType<typeof quote>[]; bodyMentionCount?: number })[] = properties.map(name => {
		const mentions: ReturnType<typeof quote>[] = [];
		let count = 0;
		for (let i = bodyStart; i < lines.length; i++) {
			if (!lines[i]!.includes(name)) continue;
			count++;
			if (mentions.length < 3) mentions.push(quote(i + 1, i + 1));
		}
		return { ...result(name, 'property', propertiesFound.get(name) ?? [], invalid), bodyMentions: mentions, bodyMentionCount: count };
	});
	if (!sections.length) return fields;
	const normalized = lines.join('\n').replace(/^\uFEFF/u, '');
	let row = 0, start = 0;
	const headings: { line: number; bodyFirstLine: number; level: number; title: string }[] = [];
	let previous: { line: number; text: string } | undefined;
	for (const entry of noteLines(normalized)) {
		while (start < entry.start) { start = normalized.indexOf('\n', start) + 1; row++; }
		if (entry.heading) headings.push({ line: row + 1, bodyFirstLine: row + 2, level: entry.heading[1]!.length, title: entry.heading[2]!.replace(/[ \t]+#+[ \t]*$/u, '').trim() });
		else if (previous?.line === row && /^ {0,3}(?:=+|-+)[ \t]*$/u.test(entry.text)) {
			headings.push({ line: row, bodyFirstLine: row + 2, level: entry.text.trimStart()[0] === '=' ? 1 : 2, title: previous.text.trim() });
		}
		previous = !entry.heading && /^ {0,3}[^ #>*+\-\t]/u.test(entry.text) ? { line: row + 1, text: entry.text } : undefined;
	}
	for (const name of sections) {
		const hits = [];
		for (const [i, heading] of headings.entries()) {
			if (heading.title !== name) continue;
			let j = i + 1;
			while (j < headings.length && headings[j]!.level > heading.level) j++;
			let end = (headings[j]?.line ?? lines.length + 1) - 1;
			while (end > heading.line && !lines[end - 1]?.trim()) end--;
			hits.push({ ...quote(heading.line, end), bodyFirstLine: heading.bodyFirstLine });
		}
		fields.push(result(name, 'section', hits));
	}
	return fields;
}


type Fields = ReturnType<typeof noteEvidence>;

export function completeNoteEvidence(fields: Fields): boolean {
	return fields.every(field => field.state !== 'invalid' && !field.totalMatches && field.matches.every(hit => !hit.truncated)
		&& field.bodyMentions?.every(hit => !hit.truncated) !== false
		&& (field.bodyMentionCount ?? 0) === (field.bodyMentions?.length ?? 0));
}

// A read-only extraction may reconfirm an unchanged projection once. An explicit range always requests ordinary text.
const confirmations = new WeakMap<Task, Map<string, { stat: Stats; result: string }>>();

export function rememberNoteEvidence(task: Task, path: string, stat: Stats, note: { version: string; fields: Fields }) {
	const existing = confirmations.get(task);
	existing?.delete(path);
	const question = task.request.instruction;
	if (!/(?:只交付|只回复|仅输出|只输出|不改笔记|只读|read.only|table only)/iu.test(question)
		|| !/(?:字段|属性|出处|行号|line numbers?|citations?)/iu.test(question)
		|| /(?:全文|通读|整篇|完整正文|full text|entire note)/iu.test(question) || !completeNoteEvidence(note.fields)) return;
	const entries = existing ?? new Map<string, { stat: Stats; result: string }>();
	if (entries.size >= 32) entries.delete(entries.keys().next().value!);
	entries.set(path, { stat, result: JSON.stringify({ path, version: note.version, fields: note.fields,
		verification: '文件与本轮结构查询时一致，以上为已核对的字段、原文和行号。需要这些字段以外的正文时，用 offset 和 limit 指定范围。' }) });
	confirmations.set(task, entries);
}

export function confirmNoteEvidence(task: Task, path: string, stat: Stats): string | undefined {
	const entries = confirmations.get(task);
	const saved = entries?.get(path);
	if (!entries || !saved) return;
	entries.delete(path);
	const prior = saved.stat;
	if (stat.nlink === 1 && stat.ino > 0 && stat.dev === prior.dev && stat.ino === prior.ino && stat.size === prior.size
		&& stat.ctimeMs === prior.ctimeMs && stat.mtimeMs === prior.mtimeMs) return saved.result;
	return undefined;
}
