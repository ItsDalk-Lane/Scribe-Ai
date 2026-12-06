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

export const attachmentEvidenceScope = '本请求只提供当前这一份附件。用户问题仅用于判断本附件中哪些证据相关。只报告当前附件可见的证据和位置，并在必要时标注当前附件自身缺少或无法辨认的字段。跨附件的对照、总计和最终回答由主模型处理。省略其他附件、处理范围或分工的说明。';
const attachmentEvidenceTask = '只提取当前附件中与参考问题有关的证据。逐条给出实际值及出处，答复到此为止。';

export function attachmentEvidenceMessage(question: string): Message {
	return { role: 'user', content: attachmentEvidenceTask,
		...(question && { promptSections: [{ tag: 'reference-material', text: question }] }) };
}

export function attachmentEvidenceKey(previousKey: string, alreadySaved: boolean): string {
	// 新任务使用按单份取证生成的报告。中断续做仍可沿用当轮已经保存的报告。
	return alreadySaved ? previousKey : createHash('sha256').update(previousKey).update(attachmentEvidenceScope).update(attachmentEvidenceTask).digest('hex');
}

/** 只把全句可解释为字段提取、可选合计的提问识别为可验证的证据需求。 */
export function attachmentFields(question: string): string[] {
	const clauses = question.normalize('NFKC').trim().split(/[。！？\n]/u).map((part) => part.trim()).filter(Boolean);
	if (clauses[0] && /^p[012]\s+[\p{L}\p{N} -]{1,28}实测$/iu.test(clauses[0])) clauses.shift();
	if (/^只在聊天中交付(?:[,，]用当前附件报告直接作答)?$/u.test(clauses.at(-1) ?? '')) clauses.pop();
	if (clauses.length !== 1) return [];
	const query = clauses[0]!.replace(/^(?:请\s*)?(?:只(?:依据|根据|用)本轮[^,，]{1,30}[,，]\s*)?/u, '');
	const match = /^(?:请\s*)?(?:(?:分别|逐份)\s*)?(?:列出|提取|给出|提供|告诉我)\s*(?:每份附件的|各附件的|以下字段[:：]\s*)?(.+?)\s*(?:[,，]\s*(?:再|并)(?:算出|计算|汇总)\s*([A-Za-z][A-Za-z0-9 _-]{0,31})\s*(?:的)?合计)?[.。]?$/u.exec(query);
	if (!match) return [];
	const fields = match[1]!.split(/\s*(?:、|[,，]|和|及|\band\b)\s*/iu)
		.filter((part) => part !== '文件名').map((part) => part.trim().replace(/^[「“`"]|[」”`"]$/gu, '').toLowerCase());
	if (!fields.length || fields.length > 8 || fields.some((field) => !/^[a-z][a-z0-9 _-]{0,31}$/u.test(field))
		|| (match[2] && !fields.includes(match[2].trim().toLowerCase()))) return [];
	return [...new Set(fields)];
}

export function attachmentFieldFormat(fields: readonly string[]): string {
	return fields.length
		? `把有可引用值的字段先按「字段名: 值〔出处〕」逐行列出。保留以下字段名原样或仅改变大小写：${JSON.stringify(fields)}。缺失、矛盾或无法识别的字段另行说明，勿填入该格式。`
		: '';
}

export function reuseAttachmentEvidence(items: readonly SavedMediaAnalysisItem[] | undefined, scopeKey: string,
	fields: readonly string[]): SavedMediaAnalysisItem | undefined {
	if (!fields.length) return;
	return items?.slice().reverse().find(({ evidenceScopeKey, content }) => {
		if (evidenceScopeKey !== scopeKey) return false;
		const seen = new Map<string, string[]>();
		for (const line of content.split('\n')) {
			const match = /^(?:(?:[-+*]|[0-9]{1,9}[.)])[ \t]+)?([a-z][a-z0-9 _-]{0,31})\s*[:：]\s*([^〔\r\n]{1,160})〔([^〔〕\r\n]{2,160})〕$/iu.exec(line.trim());
			const value = match?.[2]?.trim();
			if (!value || /^(?:无|未知|未见|无法|缺失|不详|不适用|unknown\b|missing\b|not found\b|n\/a\b|[-—?]+$)/iu.test(value)) continue;
			const key = match![1]!.trim().toLowerCase();
			seen.set(key, [...seen.get(key) ?? [], value]);
		}
		return fields.every((field) => seen.get(field)?.length === 1);
	});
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

export function analysisReportSections(groups: [string, AnalysisReport[] | undefined][], budget: number, paths: readonly string[],
	readable?: Map<string, string>, previous?: ReadonlyMap<string, AttachmentVersionHistory>): PromptSection[] {
	const rows = groups.flatMap(([title, reports]) => (reports ?? []).map((report) => ({ title, ...report })));
	const order = new Map(paths.map((path, index) => [path, index]));
	// 正文里的视频链接沿用原有顺序。带路径的报告按输入框里的附件次序交付。
	const position = ({ source }: AnalysisReport) => source ? order.get(source.path) ?? -1 : -1;
	rows.sort((a, b) => position(a) - position(b));
	const sections: { title: string; parts: string[] }[] = [];
	const indexNotice = `本次有 ${rows.length} 份解析报告。用 Read 按附件顺序读取 attachment-report:1 至 attachment-report:${rows.length} 的完整正文。`;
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
			heading += `\n应用核对的版本变化：${JSON.stringify(source.path)} ` + (earlier === undefined
				? '本轮首次出现这个内容版本，本报告是新版，前一次对应此路径的记录属于旧版。'
				: `本轮已恢复到本对话此前使用过的第 ${earlier} 个已确认版本，内容与当时完全一致。上一次使用的是第 ${last} 个版本。请说明恢复到了先前版本，并以恢复版报告为准。`);
		}
		// Include XML tags and message overhead in the per-report allowance.
		const render = (body: string) => `${title}\n${heading}\n${body}`;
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
	return Buffer.byteLength(text) <= 16_384 ? text : excerpt(text, 15_000) + '\n（各项完整报告已单独保存。）';
}
