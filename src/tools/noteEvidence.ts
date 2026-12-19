import type { Stats } from 'node:fs';
import type { Task } from '../types';
import { isMap, isScalar, LineCounter, parseDocument } from 'yaml';
import { noteLines } from '../orchestration/completion/evidence';
import { objectSchema, type InferSchema } from './defineTool';
import { TEXT_LINE_BREAK } from './support/fileAccess';

const positiveInteger = { type: 'integer', minimum: 1 } as const;
const quoteSchema = objectSchema({
	firstLine: positiveInteger,
	lastLine: positiveInteger,
	quote: { type: 'string' },
	truncated: { const: true },
}, ['firstLine', 'lastLine', 'quote']);
const propertyMatchSchema = objectSchema({
	...quoteSchema.properties,
	value: { type: ['string', 'number', 'boolean', 'null'] },
}, quoteSchema.required);
const sectionMatchSchema = objectSchema({
	...quoteSchema.properties,
	bodyFirstLine: positiveInteger,
}, [...quoteSchema.required, 'bodyFirstLine']);
const fieldStateSchema = { type: 'string', enum: ['invalid', 'missing', 'multiple', 'found'] } as const;
const propertyFieldSchema = objectSchema({
	name: { type: 'string' },
	kind: { const: 'property' },
	state: fieldStateSchema,
	matches: { type: 'array', items: propertyMatchSchema },
	totalMatches: { type: 'integer', minimum: 4 },
	bodyMentions: { type: 'array', items: quoteSchema },
	bodyMentionCount: { type: 'integer', minimum: 0 },
}, ['name', 'kind', 'state', 'matches', 'bodyMentions', 'bodyMentionCount']);
const sectionFieldSchema = objectSchema({
	name: { type: 'string' },
	kind: { const: 'section' },
	state: fieldStateSchema,
	matches: { type: 'array', items: sectionMatchSchema },
	totalMatches: { type: 'integer', minimum: 4 },
}, ['name', 'kind', 'state', 'matches']);
export const noteFieldSchema = { oneOf: [propertyFieldSchema, sectionFieldSchema] } as const;
type NoteField = InferSchema<typeof noteFieldSchema>;

export function evidenceNames(value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 8 || value.some(name => typeof name !== 'string'
		|| !name.trim() || name.length > 120 || /[\r\n\0]/u.test(name))) throw new Error('Provide up to eight nonempty property names or section headings.');
	return [...new Set<string>(value)];
}

export function noteEvidence(text: string, properties: string[], sections: string[]): NoteField[] {
	const lines = text.split(TEXT_LINE_BREAK);
	const quote = (firstLine: number, lastLine: number) => {
		const end = Math.min(lastLine, firstLine + 7);
		let excerpt = '';
		// 最多保留一个额外字符用于判断截断，避免把几条超长原文先拼成整段。
		for (let i = firstLine - 1; i < end && excerpt.length <= 500; i++) {
			if (i !== firstLine - 1) excerpt += '\n';
			excerpt += (lines[i] ?? '').slice(0, 501 - excerpt.length);
		}
		return { firstLine, lastLine, quote: excerpt.slice(0, 500).replace(/[\uD800-\uDBFF]$/u, ''), ...(end < lastLine || excerpt.length > 500 ? { truncated: true as const } : {}) };
	};
	type Hit = InferSchema<typeof propertyMatchSchema>;
	const propertiesFound = new Map<string, { hits: Hit[]; count: number }>();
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
			let group = propertiesFound.get(name);
			if (!group) {
				group = { hits: [], count: 0 };
				propertiesFound.set(name, group);
			}
			if (++group.count > 3) continue;
			const hit: Hit = quote(counter.linePos(pair.key.range[0]).line + 1, counter.linePos(Math.max(pair.key.range[0], last - 1)).line + 1);
			if (isScalar(value) && !hit.truncated) {
				const parsed: unknown = value.value;
				if (parsed === null || typeof parsed === 'boolean' || typeof parsed === 'number' || typeof parsed === 'string') {
					// 与 JSON 序列化一致，YAML 的 .nan 和 .inf 在返回前转成 null。
					hit.value = typeof parsed === 'number' && !Number.isFinite(parsed) ? null : parsed;
				}
			}
			group.hits.push(hit);
		}
	}
	const result = <K extends NoteField['kind'], H>(name: string, kind: K, hits: H[], count: number, unavailable = false) => ({
		name, kind, state: unavailable ? 'invalid' : count === 0 ? 'missing' : count > 1 ? 'multiple' : 'found',
		matches: hits, ...(count > 3 && { totalMatches: count }),
	} as const);
	// A later mention may qualify or contradict the YAML value. Give the model the actual lines to judge.
	const fields: NoteField[] = properties.map(name => {
		const mentions: ReturnType<typeof quote>[] = [];
		let count = 0;
		for (let i = bodyStart; i < lines.length; i++) {
			if (!lines[i]!.includes(name)) continue;
			count++;
			if (mentions.length < 3) mentions.push(quote(i + 1, i + 1));
		}
		const group = propertiesFound.get(name);
		return { ...result(name, 'property', group?.hits ?? [], group?.count ?? 0, invalid), bodyMentions: mentions, bodyMentionCount: count };
	});
	if (!sections.length) return fields;
	const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	const breaks = new RegExp(TEXT_LINE_BREAK, 'g');
	let row = 0, start = 0;
	const headings: { line: number; bodyFirstLine: number; level: number; title: string }[] = [];
	let previous: { line: number; text: string } | undefined;
	for (const entry of noteLines(normalized)) {
		while (start < entry.start && breaks.test(normalized)) { start = breaks.lastIndex; row++; }
		if (entry.heading) headings.push({ line: row + 1, bodyFirstLine: row + 2, level: entry.heading[1]!.length, title: entry.heading[2]!.replace(/[ \t]+#+[ \t]*$/u, '').trim() });
		else if (previous?.line === row && /^ {0,3}(?:=+|-+)[ \t]*$/u.test(entry.text)) {
			headings.push({ line: row, bodyFirstLine: row + 2, level: entry.text.trimStart()[0] === '=' ? 1 : 2, title: previous.text.trim() });
		}
		previous = !entry.heading && /^ {0,3}[^ #>*+\-\t]/u.test(entry.text) ? { line: row + 1, text: entry.text } : undefined;
	}
	for (const name of sections) {
		const hits = [];
		let count = 0;
		for (const [i, heading] of headings.entries()) {
			if (heading.title !== name || ++count > 3) continue;
			let j = i + 1;
			while (j < headings.length && headings[j]!.level > heading.level) j++;
			let end = (headings[j]?.line ?? lines.length + 1) - 1;
			while (end > heading.line && !lines[end - 1]?.trim()) end--;
			hits.push({ ...quote(heading.line, end), bodyFirstLine: heading.bodyFirstLine });
		}
		fields.push(result(name, 'section', hits, count));
	}
	return fields;
}

export function completeNoteEvidence(fields: NoteField[]): boolean {
	return fields.every(field => field.state !== 'invalid' && !field.totalMatches && field.matches.every(hit => !hit.truncated)
		&& (field.kind !== 'property' || (field.bodyMentions.every(hit => !hit.truncated) && field.bodyMentionCount === field.bodyMentions.length)));
}

// A read-only extraction may reconfirm an unchanged projection once. An explicit range always requests ordinary text.
type Confirmation = { version: string; note: string };
const confirmations = new WeakMap<Task, Map<string, Confirmation>>();

function versionOf(stat: Stats) {
	return [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join('/');
}

export function clearNoteEvidence(task: Task) {
	confirmations.delete(task);
}

export function hasNoteEvidence(task: Task, path: string) {
	return confirmations.get(task)?.has(path) ?? false;
}

export function rememberNoteEvidence(task: Task, path: string, stat: Stats,
	note: { version: string; fields: NoteField[] } | { serialized: string; complete: boolean }) {
	const existing = confirmations.get(task);
	existing?.delete(path);
	const question = task.request.instruction;
	if (!/(?:只交付|只回复|仅输出|只输出|不改笔记|只读|read.only|table only)/iu.test(question)
		|| !/(?:字段|属性|出处|行号|line numbers?|citations?)/iu.test(question)
		|| /(?:全文|通读|整篇|完整正文|full text|entire note)/iu.test(question) || !('complete' in note ? note.complete : completeNoteEvidence(note.fields))) return;
	const entries = existing ?? new Map<string, Confirmation>();
	if (entries.size >= 32) entries.delete(entries.keys().next().value!);
	entries.set(path, { version: versionOf(stat), note: 'serialized' in note ? note.serialized : JSON.stringify({ path, version: note.version, fields: note.fields }) });
	confirmations.set(task, entries);
}

export function confirmNoteEvidence(task: Task, path: string, stat: Stats): string | undefined {
	const entries = confirmations.get(task);
	const saved = entries?.get(path);
	if (!entries || !saved) return;
	entries.delete(path);
	if (stat.nlink === 1 && stat.ino > 0 && versionOf(stat) === saved.version) {
		// 已保存的是本轮 JSON 编码过的完整笔记对象，仅追加核对说明。
		const tail = JSON.stringify({ verification: 'The file matches this turn’s structural query. Fields, source text and line numbers above are verified. Use offset and limit to request other lines.' });
		return saved.note.slice(0, -1) + ',' + tail.slice(1);
	}
	return undefined;
}
