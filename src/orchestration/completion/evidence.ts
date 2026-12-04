const HEADING = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/u;

export function* noteLines(doc: string): Generator<{ text: string; start: number; section: number; heading?: RegExpExecArray }> {
	let section = -1;
	let fence = '';
	let comment = '';
	let frontmatter = false;
	for (const match of doc.matchAll(/[^\r\n]+/gu)) {
		const text = match[0];
		const start = match.index;
		if (start === 0 && /^---[ \t]*$/u.test(text)) { frontmatter = true; continue; }
		if (frontmatter) {
			if (/^(?:---|\.\.\.)[ \t]*$/u.test(text)) frontmatter = false;
			continue;
		}
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(text);
		if (fence) {
			const run = marker?.[1] ?? '';
			if (run.startsWith(fence) && !marker?.[2]?.trim()) fence = '';
			continue;
		}
		if (comment) {
			if (text.includes(comment)) comment = '';
			continue;
		}
		if (marker?.[1]) { fence = marker[1]; continue; }
		const opening = /<!--|%%/u.exec(text);
		if (opening) {
			const close = opening[0] === '<!--' ? '-->' : '%%';
			if (!text.includes(close, opening.index + opening[0].length)) comment = close;
			continue;
		}
		const heading = HEADING.exec(text);
		if (heading) section = start;
		yield { text, start, section, heading: heading ?? undefined };
	}
}

const FIELD = /^ {0,3}(?:[-*+][ \t]+)?(?<subject>[\p{L}\p{N} _-]{0,40}?)(?<kind>发布日期|上线日期|截止日期|上线日|截止日|日期|版本号|版本|(?:工单|事项|任务)(?:号|编号)|release date|due date|version|ticket(?: id)?|issue id)[ \t]*(?:[:：]|是|为)[ \t]*(?<value>.*)$/iu;
const DATE = /^(?:\d{4}-\d{2}-\d{2}|(?:\d{4}[ \t]*年[ \t]*)?\d{1,2}[ \t]*月[ \t]*\d{1,2}[ \t]*日)$/u;
const VERSION = /^v?\d+(?:\.\d+){1,3}(?:[-+][a-z\d][a-z\d.-]*)?$/iu;
const IDENTIFIER = /^(?:[A-Z][A-Z\d]{0,19}-)?\d{1,12}$/iu;
const endOfField = /(?:[。；;]|\.(?=\s*$))[ \t]*$/u;

function fieldValue(kind: string): RegExp {
	if (/日期|上线日|截止日|date/iu.test(kind)) return DATE;
	if (/版本|version/iu.test(kind)) return VERSION;
	return IDENTIFIER;
}

const fieldKey = (groups: Record<string, string | undefined>): string =>
	((groups.subject ?? '') + (groups.kind ?? '')).replace(/[ \t]+/gu, '').toLowerCase();

/** undefined 表示普通写作，null 表示识别到了事实字段但无法确定该填什么。 */
export function completeFact(doc: string, lineStart: number, left: string, right: string): string | null | undefined {
	const target = FIELD.exec(left)?.groups;
	if (!target) return undefined;
	const kind = target.kind ?? '';
	const format = fieldValue(kind);
	const before = target.value ?? '';
	const after = (right.split(/[，,。；;！？!?]/u, 1)[0] ?? '').replace(endOfField, '').trimEnd();
	const shape = format === DATE ? /^[\d年月日 \t-]*$/u : /^[a-z\d.+-]*$/iu;
	if (!shape.test(before + after)) return undefined;

	let section: number | undefined;
	const key = fieldKey(target);
	const values: { section: number; value: string }[] = [];
	for (const line of noteLines(doc)) {
		if (line.start === lineStart) { section = line.section; continue; }
		if (line.heading) continue;
		const source = FIELD.exec(line.text)?.groups;
		if (!source || fieldKey(source) !== key) continue;
		const value = source.value?.replace(endOfField, '').trim();
		if (value && format.test(value)) values.push({ section: line.section, value });
	}
	if (section === undefined) return null;
	const qualified = Boolean(target.subject?.trim());
	const distinct = new Map<string, string>();
	for (const entry of values) {
		if (entry.section !== section && !qualified) continue;
		distinct.set(format === DATE ? entry.value.replace(/[ \t]+/gu, '') : entry.value, entry.value);
	}
	if (distinct.size !== 1) return null;
	const value = distinct.values().next().value;
	if (!value) return null;
	if (value.startsWith(before) && value.endsWith(after) && before.length + after.length < value.length) {
		return value.slice(before.length, value.length - after.length);
	}
	// 中文日期可以沿用正在编辑的空格习惯，仅补缺失的数字。
	if (format !== DATE || !after.trim()) return null;
	const compact = value.replace(/[ \t]+/gu, '');
	const a = before.replace(/[ \t]+/gu, '');
	const b = after.replace(/[ \t]+/gu, '');
	if (!compact.startsWith(a) || !compact.endsWith(b)) return null;
	const missing = compact.slice(a.length, compact.length - b.length);
	return /^\d+$/u.test(missing) ? missing : null;
}
