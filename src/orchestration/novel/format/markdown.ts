import { isMap, isNode, isScalar, parseDocument } from 'yaml';

export type Properties = Record<string, unknown>;
export const isRecord = (value: unknown): value is Properties =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
export const text = (value: unknown): string => typeof value === 'string' ? value : '';
export const asList = (value: unknown): string[] =>
	(Array.isArray(value) ? value : [value]).map(text).filter(Boolean);
export const lineEndings = (s: string, eol: string) => s.replace(/\r\n?|\n/gu, eol);

export function serialize(attrs: Properties, body: string): string {
	return '---\n' + Object.entries(attrs).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n')
		+ '\n---\n' + body + '\n';
}

function loadYaml(raw: string) {
	const doc = parseDocument(raw, { logLevel: 'silent' });
	if (doc.errors.length || !isMap(doc.contents)) throw new Error('笔记属性格式无效或含有重复属性。');
	const values: unknown = doc.toJS({ maxAliasCount: 32 });
	if (!isRecord(values)) throw new Error('笔记属性必须为键值表。');
	return { values, map: doc.contents };
}

export function readMarkdown(source: string) {
	const head = /^\uFEFF?---[ \t]*(\r?\n)/u.exec(source);
	if (!head) throw new Error('缺少笔记属性起始行。');
	const end = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/gmu;
	end.lastIndex = head[0].length;
	const close = end.exec(source);
	if (!close) throw new Error('笔记属性缺少结束行。');
	const raw = source.slice(head[0].length, close.index);
	const { values, map } = loadYaml(raw);
	const eol = head[1]!;
	const body = source.slice(end.lastIndex);
	// 对源文本做局部补丁，不重新序列化作者其余属性、注释和引号。
	function write(changes: Properties, updatedBody: string): string {
		const edits: Edit[] = [];
		const extra: string[] = [];
		for (const [key, value] of Object.entries(changes)) {
			const serialized = JSON.stringify(value);
			if (serialized === JSON.stringify(values[key])) continue;
			const pair = map.items.find(entry => isScalar(entry.key) && entry.key.value === key);
			if (!pair) {
				extra.push((map.flow ? JSON.stringify(key) : key) + ': ' + serialized);
				continue;
			}
			const node = pair.value;
			if (!isNode(node) || !node.range || node.anchor || node.tag) throw new Error('该属性使用了特殊格式，请先在笔记中核对。');
			const [from, to] = node.range;
			const old = raw.slice(from, to);
			const trailing = old.match(/\r?\n$/u)?.[0] ?? '';
			const comment = old.match(/^[>|][+\d-]*([ \t]+#[^\r\n]*)/u)?.[1] ?? '';
			edits.push({ from, to, insert: (raw[from-1] === ':' ? ' ' : '') + serialized + comment + trailing });
		}
		if (extra.length) {
			if (map.flow && map.range) {
				const from = map.range[1] - 1;
				const comma = map.items.length && !raw.slice(0, from).trimEnd().endsWith(',') ? ', ' : '';
				edits.push({from, to: from, insert: comma + extra.join(', ')});
			} else {
				edits.push({from: raw.length, to: raw.length, insert: extra.join(eol) + eol});
			}
		}
		const yaml = replaceRanges(raw, edits);
		if (edits.length) {
			const check = loadYaml(yaml).values;
			for (const [key, expected] of Object.entries({...values, ...changes})) {
				if (JSON.stringify(check[key]) !== JSON.stringify(expected)) throw new Error('笔记属性写入预览未通过校验。');
			}
		}
		return head![0] + yaml + close![0] + updatedBody;
	}
	return { values, eol, body, write };
}

interface Edit {
	from: number;
	to: number;
	insert: string;
}

function replaceRanges(source: string, edits: Edit[]): string {
	const out: string[] = [];
	let position = 0;
	for (const {from, to, insert} of edits.sort((a, b) => a.from - b.from)) {
		if (position > from) throw new Error('有多处修改指向同一段内容。');
		out.push(source.slice(position, from), insert);
		position = to;
	}
	out.push(source.slice(position));
	return out.join('');
}

const looksLikeMarker = /<!--[^\r\n]*?snowflake\s*:\s*section/iu;
export function marked(id: string, value = ''): string {
	if (looksLikeMarker.test(value)) throw new Error('正文不能嵌入雪花托管标记。');
	return '<!-- snowflake:section:' + id + ':start -->\n' + value + '\n<!-- snowflake:section:' + id + ':end -->';
}

// 区段必须成对且不交叉。未知但完整的区段由原插件管理，保留原文。
export function scanSections(body: string) {
	const spans = new Map<string, { from: number; to: number }>();
	let open: { id: string; from: number } | undefined;
	let error = '';
	for (const line of body.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/gu)) {
		const raw = line[0];
		if (!looksLikeMarker.test(raw)) continue;
		const found = /^<!-- snowflake:section:([a-z0-9][a-z0-9-]*):(start|end) -->$/u.exec(raw.trim());
		if (!found) { error = '托管区段标记不规范'; break; }
		const id = found[1]!;
		if (found[2] === 'start') {
			if (open || spans.has(id)) { error = '托管区段重复或交叉'; break; }
			open = { id, from: line.index + raw.length };
		} else {
			if (!open || open.id !== id) { error = '托管区段缺少开始标记或顺序错误'; break; }
			spans.set(id, {from: open.from, to: line.index});
			open = undefined;
		}
	}
	if (open && !error) error = '托管区段缺少结束标记';
	function get(id: string): string {
		const span = spans.get(id);
		if (!span) return '';
		return lineEndings(body.slice(span.from, span.to), '\n').replace(/\n$/u, '');
	}
	function write(values: Record<string, string>, eol: string): string {
		if (error) throw new Error(error);
		const edits: Edit[] = [];
		for (const [id, value] of Object.entries(values)) {
			const span = spans.get(id);
			if (!span) throw new Error('缺少托管区段 ' + id + '，已停止写入。');
			if (looksLikeMarker.test(value)) throw new Error('不能在内容中写入嵌套的托管标记。');
			if (get(id) === value) continue;
			const end = body.slice(span.from, span.to).match(/\r?\n/u)?.[0] ?? eol;
			edits.push({...span, insert: lineEndings(value, end) + end});
		}
		return replaceRanges(body, edits);
	}
	return {has: (id: string) => spans.has(id), error, get, write};
}
