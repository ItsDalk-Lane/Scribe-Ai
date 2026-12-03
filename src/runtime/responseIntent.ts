const intentOpening = '<scribe-intent>';
const intentClosing = '</scribe-intent>';
const summaryOpening = '<scribe-summary>';
const summaryClosing = '</scribe-summary>';

export const MAX_SEGMENT_SUMMARY_CHARS = 20;

export function normalizeModelIntent(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const intent = value.trim().replace(/[.。．]+$/u, '').trimEnd();
	return intent.length <= 48 && /\p{Script=Han}/u.test(intent) && !/[\r\n<>]/u.test(intent) ? intent : undefined;
}

/** 意图只用于展示；模型没给或给得不合规时按参数兜底，不因此拒绝调用。 */
export function fallbackToolIntent(call: { name: string; input?: unknown }): string {
	const args = call.input as Record<string, unknown> | null | undefined;
	const target = ['file_path', 'notebook_path', 'command', 'pattern', 'query', 'job_id']
		.map((key) => args?.[key]).find((value) => typeof value === 'string' && value.trim());
	const text = `执行 ${call.name}${typeof target === 'string' ? '：' + target : ''}`.replace(/[\r\n<>]/gu, ' ');
	return Array.from(text).slice(0, 48).join('');
}

export function normalizeSegmentSummary(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const cleaned = value.trim().replace(/\s+/gu, ' ').replace(/[.。．;；:：]+$/u, '').trimEnd();
	if (!cleaned || /[<>]/u.test(cleaned)) return undefined;
	const chars = Array.from(cleaned);
	return chars.length <= MAX_SEGMENT_SUMMARY_CHARS ? cleaned : `${chars.slice(0, MAX_SEGMENT_SUMMARY_CHARS - 1).join('')}…`;
}

export function thinkingHeadingIntent(content: string, complete: boolean): string | undefined {
	const firstLine = content.slice(0, 160).trimStart().split(/\r?\n/u, 2);
	const heading = firstLine[0]?.trim();
	if (!heading) return undefined;
	const bold = heading.match(/^\*\*(.+)\*\*$/u)?.[1];
	const markdown = complete || firstLine.length > 1 ? heading.match(/^#{1,6}\s+(.+?)\s*#*$/u)?.[1] : undefined;
	return normalizeModelIntent(bold ?? markdown);
}

export function splitResponseIntent(content: string, complete: boolean): { intent?: string; segmentSummary?: string; content: string } | undefined {
	const canWait = !complete && content.length < 320;
	let rest = content;
	let intent: string | undefined;
	let segmentSummary: string | undefined;
	let parsedAny = false;
	for (let step = 0; step < 2; step++) {
		const lead = rest.trimStart();
		const candidates: Array<{ kind: 'intent' | 'summary'; opening: string; closing: string }> = [];
		if (intent === undefined) candidates.push({ kind: 'intent', opening: intentOpening, closing: intentClosing });
		if (segmentSummary === undefined) candidates.push({ kind: 'summary', opening: summaryOpening, closing: summaryClosing });
		if (!candidates.length) break;
		if (!lead) {
			if (parsedAny && canWait) return undefined;
			break;
		}
		if (canWait && candidates.some(({ opening }) => lead.length < opening.length && opening.startsWith(lead))) {
			return undefined;
		}
		const match = candidates.find(({ opening }) => lead.startsWith(opening));
		if (!match) break;
		const end = lead.indexOf(match.closing, match.opening.length);
		if (end < 0) return canWait ? undefined : { ...(intent && { intent }), ...(segmentSummary && { segmentSummary }), content: rest };
		const raw = lead.slice(match.opening.length, end);
		if (match.kind === 'intent') intent = normalizeModelIntent(raw);
		else segmentSummary = normalizeSegmentSummary(raw);
		parsedAny = true;
		const after = lead.slice(end + match.closing.length);
		if (canWait && /^[ \t]*\r?$/u.test(after)) return undefined;
		rest = after.replace(/^[ \t]*\r?\n/u, '');
	}
	return { ...(intent && { intent }), ...(segmentSummary && { segmentSummary }), content: rest };
}
