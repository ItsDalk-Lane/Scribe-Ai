import type { NovelPlan, NovelResult, NovelRow } from './types';

const object = (properties: Record<string, unknown>) => ({
	type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const array = (items: Record<string, unknown>) => ({ type: 'array', items });
// Keep the schema portable. Lengths, addresses, enums and evidence are checked locally as well.
export const candidateSchema = object({ alts: array(object({ rows: array(object({
	n: { type: 'integer' }, value: { type: 'string' },
})) })) });

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
	return typeof value === 'object' && !!value && !Array.isArray(value)
		&& Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

const mismatch = () => new Error('候选数量、字段或顺序与预览不一致。请重试或减少本次生成数量，原稿未改动。');
const single = new Set(['name', 'role', 'genre', 'pitch', 'titles', 'cast', 'time', 'pov', 'place', 'kind', 'desc', 'knownBy']);

function checkedValue(field: string, raw: unknown): string {
	if (typeof raw !== 'string' || !raw.trim()) throw mismatch();
	const text = raw.trim();
	if (single.has(field) && /[\r\n]/u.test(text)) throw new Error('模型把短属性写成了多行，请重试。');
	if (field === 'kind' && !['地点', '时间', '物品'].includes(text)) throw new Error('设定种类应是地点、时间或物品。');
	if (field === 'titles' && text.split(/[、，,]/u).length > 6) throw new Error('候选书名不能超过六个。');
	if (field === 'name' && /[\\/\p{Cc}]|^\.\.?$/u.test(text)) throw new Error('名称不能包含路径或控制字符。');
	if (/\0|<!--|\[\[|\]\(|^---[ \t]*(?:\r?\n|$)/u.test(text)) throw new Error('候选包含链接、控制标记或属性块，请重新生成。');
	return field === 'body' ? raw : text;
}

export function readNovelResponse(plan: NovelPlan, content: string): NovelResult {
	if (!content.trim()) throw new Error('模型没有返回可用的内容。');
	if (plan.request.mode === 'discuss' || plan.request.mode === 'review') return { text: content, alts: [] };
	let value: unknown;
	try { value = JSON.parse(content); }
	catch { throw new Error('模型没有返回完整的 JSON 候选，请重试。'); }
	if (!exact(value, ['alts']) || !Array.isArray(value.alts) || value.alts.length !== plan.request.count) throw mismatch();
	const alts = value.alts.map((alt: unknown, i) => {
		if (!exact(alt, ['rows']) || !Array.isArray(alt.rows) || alt.rows.length !== plan.targets.length) throw mismatch();
		const rows = alt.rows.map((entry: unknown, index): NovelRow => {
			const target = plan.targets[index]!;
			if (!exact(entry, ['n', 'value']) || entry.n !== index + 1) throw mismatch();
			const text = checkedValue(target.field, entry.value);
			if (target.kind === 'memory' && target.field === 'evidence') {
				const body = plan.sources.find(s => s.noteId === target.chapterId && s.field === 'body')?.text;
				if (!body || !body.includes(text) || body.indexOf(text) !== body.lastIndexOf(text)) {
					throw new Error('故事记录的证据无法在本章唯一定位。请重新提取更完整的连续原句。');
				}
			}
			return { ...target, value: text };
		});
		return { label: '方案 ' + (i + 1), rows };
	});
	return { text: '', alts };
}

/** Show only generated value strings during streaming. The preview never produces rows. */
export function previewText(raw: string): string {
	const pieces: string[] = [];
	const values = /"value"\s*:\s*"((?:[^"\\]|\\.)*)/gu;
	for (const match of raw.matchAll(values)) {
		try {
			const text: unknown = JSON.parse('"' + match[1]! + '"');
			if (typeof text === 'string') pieces.push(text);
		} catch { /* A JSON escape at the end may be incomplete until the next delta. */ }
	}
	return pieces.join('\n\n');
}
