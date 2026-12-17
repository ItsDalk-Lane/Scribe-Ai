const progressMarker = '[SCRIBE_PROGRESS]';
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

export function splitResponseIntent(content: string, complete: boolean, acceptProgress = false): {
	intent?: string; segmentSummary?: string; progressOnly?: true; content: string;
} | undefined {
	const canWait = !complete && content.length < 320;
	let rest = content;
	const parsed: { intent?: string; segmentSummary?: string; progressOnly?: true } = {};
	for (let step = 0; step < (acceptProgress ? 3 : 2); step++) {
		const lead = rest.trimStart();
		if (step && !lead && canWait) return;
		if (acceptProgress && !parsed.progressOnly && lead.startsWith(progressMarker)) {
			parsed.progressOnly = true;
			rest = lead.slice(progressMarker.length).replace(/^[ \t]*\r?\n/u, '');
			continue;
		}
		const candidates = [];
		if (parsed.intent === undefined) candidates.push({ opening: intentOpening, closing: intentClosing });
		if (parsed.segmentSummary === undefined) candidates.push({ opening: summaryOpening, closing: summaryClosing });
		if (canWait && (candidates.some(({ opening }) => opening.startsWith(lead))
			|| (acceptProgress && !parsed.progressOnly && progressMarker.startsWith(lead)))) return;
		const match = candidates.find(({ opening }) => lead.startsWith(opening));
		if (!match) break;
		const end = lead.indexOf(match.closing, match.opening.length);
		if (end < 0) {
			if (canWait) return;
			break;
		}
		const raw = lead.slice(match.opening.length, end);
		if (match.opening === intentOpening) parsed.intent = normalizeModelIntent(raw);
		else parsed.segmentSummary = normalizeSegmentSummary(raw);
		const after = lead.slice(end + match.closing.length);
		if (canWait && /^[ \t]*\r?$/u.test(after)) return;
		rest = after.replace(/^[ \t]*\r?\n/u, '');
	}
	return { ...parsed, content: rest };
}
