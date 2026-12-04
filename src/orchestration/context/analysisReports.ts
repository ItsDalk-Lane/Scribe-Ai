import { Buffer } from 'node:buffer';
import type { SavedMediaAnalysisItem } from '../../types';
import type { PromptSection } from './promptXml';
import { xmlText } from './promptXml';

export interface AnalysisReport {
	label: string;
	content: string;
}

export function restoredReports(items: SavedMediaAnalysisItem[] | undefined, keys: string[] | undefined, legacy: string): AnalysisReport[] {
	if (keys) {
		const byKey = new Map(items?.map((item) => [item.key, item]));
		const selected = keys.flatMap((key) => {
			const item = byKey.get(key);
			return item?.label ? [{ label: item.label, content: item.content }] : [];
		});
		if (selected.length === keys.length) return selected;
	}
	return [{ label: '已保存报告', content: legacy }];
}

/** Stop at a Unicode character boundary and prefer complete evidence lines. */
function excerpt(text: string, bytes: number): string {
	let length = 0;
	let end = 0;
	for (const char of text) {
		length += Buffer.byteLength(xmlText(char));
		if (length > bytes) break;
		end += char.length;
	}
	const newline = text.lastIndexOf('\n', end - 1);
	return text.slice(0, end < text.length && newline >= end / 2 ? newline : end).trimEnd();
}

export function analysisReportSections(groups: [string, AnalysisReport[] | undefined][], budget: number,
	readable?: Map<string, string>): PromptSection[] {
	const rows = groups.flatMap(([title, reports]) => (reports ?? []).map((report) => ({ title, ...report })));
	const sections = new Map<string, string[]>();
	const indexNotice = `本次有 ${rows.length} 份解析报告。用 Read 按附件顺序读取 attachment-report:1 至 attachment-report:${rows.length} 的完整正文。`;
	const reserve = readable ? Buffer.byteLength(indexNotice) + 56 : 0;
	const canIndex = budget >= reserve && readable;
	if (canIndex) budget -= reserve;
	let omitted = false;
	for (const [index, { title, label, content }] of rows.entries()) {
		const share = Math.floor(budget / (rows.length - index));
		const reference = `attachment-report:${index + 1}`;
		// Include XML tags and message overhead in the per-report allowance.
		const render = (body: string) => `${title}\n${label}\n${body}`;
		const size = (body: string) => Buffer.byteLength(JSON.stringify(xmlText(render(body)))) + 48;
		let body = content;
		if (size(body) > share) {
			const notice = readable ? `\n（节选。完整报告可用 Read 读取 ${reference}。）` : '\n（节选。）';
			let allowance = share - size(notice);
			if (allowance <= 0) { omitted = true; continue; }
			body = excerpt(content, allowance) + notice;
			while (size(body) > share && allowance > 0) {
				allowance -= size(body) - share;
				body = excerpt(content, Math.max(0, allowance)) + notice;
			}
			if (readable) readable.set(reference, content);
		}
		const parts = sections.get(title) ?? [];
		parts.push(label + '\n' + body);
		sections.set(title, parts);
		budget -= size(body);
	}
	const result = Array.from(sections, ([title, parts]): PromptSection => ({ tag: 'reference-material', text: `${title}\n${parts.join('\n\n')}` }));
	if (omitted && canIndex) {
		rows.forEach(({ content }, index) => readable.set(`attachment-report:${index + 1}`, content));
		result.push({ tag: 'reference-material', text: indexNotice });
	}
	return result;
}

export function savedAnalysisPreview(reports: AnalysisReport[]): string {
	const text = reports.map(({ label, content }) => `${label}\n${content}`).join('\n\n');
	return Buffer.byteLength(text) <= 16_384 ? text : excerpt(text, 15_000) + '\n（各项完整报告已单独保存。）';
}
