import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { AttachmentVersion, Message, RunContext, SavedMediaAnalysisItem, SavedRun } from '../../types';
import type { PromptSection } from './promptXml';
import { xmlText } from './promptXml';

export interface AnalysisReport {
	label: string;
	content: string;
	source?: AttachmentVersion;
}

export interface AttachmentVersionHistory {
	latest?: string;
	seen: ReadonlyMap<string, number>;
}

export function previousAttachmentVersions(runs: readonly SavedRun[]): ReadonlyMap<string, AttachmentVersionHistory> {
	const versions = new Map<string, { latest?: string; seen: Map<string, number> }>();
	const remember = (path: string, fingerprint: string) => {
		const history = versions.get(path) ?? { seen: new Map<string, number>() };
		if (!history.seen.has(fingerprint)) history.seen.set(fingerprint, history.seen.size + 1);
		history.latest = fingerprint;
		versions.set(path, history);
	};
	for (const run of runs) {
		if (run.state.status !== 'done' && run.state.status !== 'file-changes-done') continue;
		const items = [...run.fileItems ?? [], ...run.pdfItems ?? [], ...run.videoItems ?? []];
		if (!items.length) continue;
		if (items.some(({ source }) => !source)) {
			// 旧轮次可能复用了一个没有出站快照的版本。不要猜它与更早轮次相同。
			for (const { path } of run.request.refs) {
				const history = versions.get(path);
				if (history) history.latest = undefined;
			}
			for (const [path, fingerprint] of run.legacyAttachmentVersions ?? []) remember(path, fingerprint);
		}
		for (const { source } of items) if (source) remember(source.path, source.fingerprint);
	}
	return versions;
}

export const attachmentEvidenceScope = 'This request provides only this single attachment. The user question is given solely to determine which evidence in this attachment is relevant. Report only evidence and locations visible in this attachment, noting when a requested field is missing or illegible here. Cross-attachment comparisons, totals, and the final answer are handled by the main model. Omit commentary about other attachments, scope, or division of work. ';
const attachmentEvidenceTask = 'Extract only the evidence in this attachment relevant to the reference question. List actual values and their sources item by item, then stop.';

export function attachmentEvidenceMessage(question: string): Message {
	return { role: 'user', content: attachmentEvidenceTask,
		...(question && { promptSections: [{ tag: 'reference-material', text: question }] }) };
}

export function attachmentEvidenceKey(previousKey: string, alreadySaved: boolean): string {
	// 新任务使用按单份取证生成的报告。中断续做仍可沿用当轮已经保存的报告。
	return alreadySaved ? previousKey : createHash('sha256').update(previousKey).update(attachmentEvidenceScope).update(attachmentEvidenceTask).digest('hex');
}

const fieldName = /^[a-z\p{Script=Han}][a-z0-9\p{Script=Han} _-]{0,31}$/iu;
const expiryDate = /^到期日(?:期)?$/u;

function fieldKey(name: string): string {
	const key = name.normalize('NFKC').trim().toLowerCase();
	return expiryDate.test(key) ? '到期日' : key;
}

/** 仅在整个问题可由明确字段回答时复用。条件筛选、解释原因等仍交给解析模型。 */
export function attachmentFields(question: string): string[] {
	const clauses = question.normalize('NFKC').trim().split(/[。！？?!\n]/u).map((part) => part.trim()).filter(Boolean);
	if (clauses[0] && /^p[012]\s+[\p{L}\p{N} -]{1,28}实测$/iu.test(clauses[0])) clauses.shift();
	if (/^只在聊天中交付(?:[,，]用当前附件报告直接作答)?$/u.test(clauses.at(-1) ?? '')) clauses.pop();
	if (clauses.length !== 1) return [];
	const query = clauses[0]!.replace(/^(?:那么|那(?=哪)|那请问)?(?:请问|请)?\s*(?:只(?:依据|根据|用)本轮[^,，]{1,30}[,，]\s*)?/u, '');
	if (/^(?:哪(?:一)?份(?:合同|协议|文件|附件)?(?:最|更)?[先早晚]到期|(?:这|这两份|两份|各份|每份)?(?:合同|协议)(?:分别)?(?:何时|什么时候)到期)$/u.test(query)) return ['到期日'];
	const comparison = /^哪(?:一)?份(?:合同|协议|文件|附件)?的(.{1,32}?)(?:最|更)[高低多少早晚大小]$/u.exec(query);
	if (comparison && fieldName.test(comparison[1]!)) return [comparison[1]!];
	const lookup = /^(?:(?:这两份|两份|每份|各份?|这份)(?:附件|合同|协议|文件)的)?(.{1,32}?)(?:的合计|合计|总和)?(?:分别)?(?:是多少|是什么|是几号)$/u.exec(query);
	if (lookup && fieldName.test(lookup[1]!)) return [lookup[1]!];
	const match = /^(?:请\s*)?(?:(?:分别|逐份)\s*)?(?:列出|提取|给出|提供|告诉我|比较|对比)\s*(?:(?:每份|各份?|这两份|两份)(?:附件|文件|合同|协议)的|它们的|以下字段[:：]\s*)?(.+?)\s*(?:[,，]\s*(?:再|并)(?:算出|计算|汇总)\s*(.+?)\s*(?:的)?合计)?[.]?$/u.exec(query);
	if (!match) return [];
	const fields = match[1]!.split(/\s*(?:、|[,，]|以及|和|及|\band\b)\s*/iu)
		.map((part) => part.trim().replace(/^[「“`"]|[」”`"]$/gu, '').toLowerCase()).filter((part) => part !== '文件名');
	if (!fields.length || fields.length > 8 || fields.some((field) => !fieldName.test(field))
		|| (match[2] && !fields.some(field => fieldKey(field) === fieldKey(match[2]!)))) return [];
	return [...new Set(fields)];
}

export function attachmentFieldFormat(fields: readonly string[]): string {
	return fields.length
		? ` List fields with citable values first, one per line as "fieldName: value〔source〕". Keep these exact field names (case-insensitive): ${JSON.stringify(fields)}. Explain missing, contradictory, or unreadable fields separately rather than using that format.`
		: ' When explicit fields are involved, list verifiable raw values one per line as "fieldName: value〔source〕".';
}

export function reuseAttachmentEvidence(items: readonly SavedMediaAnalysisItem[] | undefined, scopeKey: string,
	fields: readonly string[]): SavedMediaAnalysisItem | undefined {
	if (!fields.length) return;
	const requested = new Set(fields.map(fieldKey));
	const found = new Map<string, { value: string; source: string; line: string }>();
	let origin: SavedMediaAnalysisItem | undefined;
	for (const item of items ?? []) {
		if (item.evidenceScopeKey !== scopeKey) continue;
		const seen = new Set<string>();
		for (const raw of item.content.split('\n')) {
			const line = raw.trim().replace(/^(?:[-+*]|[0-9]{1,9}[.)])[ \t]+/u, '');
			const row = /^([^:：]{1,36})[:：]\s*(.*)$/u.exec(line);
			if (!row) continue;
			const key = fieldKey(row[1]!);
			if (!requested.has(key)) continue;
			const evidence = /^([^〔〕]{1,160})〔([^〔〕]{1,160})〕$/u.exec(row[2]!);
			const value = evidence?.[1]?.trim(), source = evidence?.[2]?.trim();
			if (!value || !source || /^(?:未知|不详|未注明|无出处|unknown|[-—?？]+)$/iu.test(source) || seen.has(key)
				|| /^(?:无$|未知|未见|无法|缺失|不详|不适用|unknown\b|missing\b|not found\b|n\/a\b|[-—?]+$)/iu.test(value)) return;
			const previous = found.get(key);
			if (previous && (previous.value !== value || previous.source !== source)) return;
			seen.add(key);
			found.set(key, { value, source, line });
			origin = item;
		}
	}
	if (!origin || found.size !== requested.size) return;
	return { ...origin, content: [...requested].map(key => found.get(key)!.line).join('\n') };
}

export async function attachmentResults<T>(jobs: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>[]> {
	const settled = await Promise.allSettled(jobs);
	return settled.map((job) => {
		if (job.status === 'rejected') throw job.reason;
		return job.value;
	});
}

/** 限额跨文件类型共享，已开始的操作在本轮结束前完成清理。 */
export function attachmentAnalysisScope(ctx: RunContext, limit: number): RunContext {
	const inFlight = new Set<Promise<void>>();
	let failure: { error: unknown } | undefined;
	let workCount = 0;
	return {
		...ctx,
		observer: limit === 1 ? ctx.observer : { ...ctx.observer, onWork: (taskId, active) => {
			const before = workCount;
			workCount += active ? 1 : -1;
			if (active ? before === 0 : workCount === 0) ctx.observer.onWork?.(taskId, active);
		} },
		async scheduleAttachment(work) {
			while (inFlight.size >= limit) await Promise.race(inFlight);
			ctx.signal.throwIfAborted();
			if (failure) throw failure.error;
			const running = Promise.resolve().then(work);
			const settled = running.then(() => {}, (error: unknown) => { failure ??= { error }; });
			inFlight.add(settled);
			try { return await running; } finally { inFlight.delete(settled); }
		},
	};
}

export async function analyzeAttachmentItems<T, R>(ctx: RunContext, items: readonly T[], analyze: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const schedule = ctx.scheduleAttachment;
	if (schedule) return attachmentResults(items.map((item, index) => schedule(() => analyze(item, index))));
	const reports: R[] = [];
	for (const [index, item] of items.entries()) reports.push(await analyze(item, index));
	return reports;
}

export function restoredReports(items: SavedMediaAnalysisItem[] | undefined, keys: string[] | undefined, legacy: string): AnalysisReport[] {
	if (keys) {
		const byKey = new Map(items?.map((item) => [item.key, item]));
		const selected = keys.flatMap((key) => {
			const item = byKey.get(key);
			return item?.label ? [{ label: item.label, content: item.content, source: item.source }] : [];
		});
		if (selected.length === keys.length) return selected;
	}
	return [{ label: 'Saved report', content: legacy }];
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

/** 全部报告按交付顺序排列：正文里的视频链接沿用原有顺序，带路径的报告按输入框里的附件次序。下标加一即 attachment-report:N。 */
export function attachmentReportRows(groups: [string, AnalysisReport[] | undefined][], paths: readonly string[]) {
	const rows = groups.flatMap(([title, reports]) => (reports ?? []).map((report) => ({ title, ...report })));
	const order = new Map(paths.map((path, index) => [path, index]));
	const position = ({ source }: AnalysisReport) => source ? order.get(source.path) ?? -1 : -1;
	return rows.sort((a, b) => position(a) - position(b));
}

export function analysisReportSections(groups: [string, AnalysisReport[] | undefined][], budget: number, paths: readonly string[],
	readable?: Map<string, string>, previous?: ReadonlyMap<string, AttachmentVersionHistory>): PromptSection[] {
	const rows = attachmentReportRows(groups, paths);
	const sections: { title: string; parts: string[] }[] = [];
	const indexNotice = `There are ${rows.length} analysis reports in this turn. Use Read in attachment order to read attachment-report:1 through attachment-report:${rows.length} in full.`;
	const reserve = readable ? Buffer.byteLength(indexNotice) + 56 : 0;
	const canIndex = budget >= reserve && readable;
	if (canIndex) budget -= reserve;
	let omitted = false;
	for (const [index, { title, label, content, source }] of rows.entries()) {
		const share = Math.floor(budget / (rows.length - index));
		const reference = `attachment-report:${index + 1}`;
		const history = source && previous?.get(source.path);
		let heading = label;
		if (source && history?.latest && history.latest !== source.fingerprint) {
			const earlier = history.seen.get(source.fingerprint);
			const last = history.seen.get(history.latest);
			heading += `\nApplication-verified version change: ${JSON.stringify(source.path)} ` + (earlier === undefined
				? 'appears with this content version for the first time in this turn; this report is the newer version, and the previous record for this path belongs to an older version.'
				: `has been restored to confirmed version #${earlier} previously used in this conversation, with identical content. The previous turn used version #${last}. State clearly that an earlier version was restored and treat this restored report as authoritative.`);
		}
		// Include XML tags and message overhead in the per-report allowance.
		const render = (body: string) => `${title}\n${heading}\n${body}`;
		const size = (body: string) => Buffer.byteLength(JSON.stringify(xmlText(render(body)))) + 48;
		let body = content;
		if (size(body) > share) {
			const notice = readable ? `\n(Excerpt. Use Read on ${reference} for the full report.)` : '\n(Excerpt.)';
			let allowance = share - size(notice);
			if (allowance <= 0) { omitted = true; continue; }
			body = excerpt(content, allowance) + notice;
			while (size(body) > share && allowance > 0) {
				allowance -= size(body) - share;
				body = excerpt(content, Math.max(0, allowance)) + notice;
			}
			if (readable) readable.set(reference, content);
		}
		const last = sections.at(-1);
		const part = heading + '\n' + body;
		if (last?.title === title) last.parts.push(part);
		else sections.push({ title, parts: [part] });
		budget -= size(body);
	}
	const result = sections.map(({ title, parts }): PromptSection => ({ tag: 'reference-material', text: `${title}\n${parts.join('\n\n')}` }));
	if (omitted && canIndex) {
		rows.forEach(({ content }, index) => readable.set(`attachment-report:${index + 1}`, content));
		result.push({ tag: 'reference-material', text: indexNotice });
	}
	return result;
}

export function savedAnalysisPreview(reports: AnalysisReport[]): string {
	const text = reports.map(({ label, content }) => `${label}\n${content}`).join('\n\n');
	return Buffer.byteLength(text) <= 16_384 ? text : excerpt(text, 15_000) + '\n(Full individual reports are saved separately.)';
}
