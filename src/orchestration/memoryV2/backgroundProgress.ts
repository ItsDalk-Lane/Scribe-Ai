import type { SqliteDatabase } from '../knowledge/sqlite';
import type { BackgroundCandidate, BackgroundEvidence, ReconcileOutput, WikiClaim, WikiOutput } from './backgroundContract';
import { sha256 } from './scope';

// 旧进度含模型原文，不能以该副本恢复或据此重发。仅清理当前身份的旧格式。
export function discardLegacyProgress(db: SqliteDatabase, actor: string): void {
	db.prepare(`UPDATE background_jobs SET progress_json=NULL,
		error=CASE WHEN status IN ('success','cancelled','stale') THEN error ELSE 'obsolete-progress' END,
		status=CASE WHEN status IN ('success','cancelled','stale','running') THEN status ELSE 'stale' END
		WHERE actor=? AND progress_json IS NOT NULL AND instr(progress_json,'"candidates"')>0`).run(actor);
}

// 只记录已获准证据的索引、字符区间和指纹。不能由证据精确重建的模型改写不在进度中保存。
type Span = [index: number, offset: number, length: number] | null;
interface Locator {
	kind: BackgroundCandidate['kind'];
	refs: number[];
	preference?: boolean;
	spans: Span[];
	digest: string;
}

export interface ExtractCursor {
	stage: 'extract';
	evidence: string;
	// 多包提取只保存下一包的位置和切分指纹，禁止持久化原文或模型正文。
	remaining?: { next: number; layout: string };
	locators: Locator[];
	// 已验证的裁决只留枚举、目标版本和输入集合指纹，不保存模型理由或候选内容。
	decision?: Pick<ReconcileOutput, 'action' | 'target'> & { index: number; related: string };
	done: number[];
	rejected: number;
	applied: number;
}
export interface PacketCursor {
	stage: 'dream' | 'wiki';
	input: string;
	next: number;
	invalid: boolean;
	accepted: number;
	outputIds?: string[];
	/** 只含未公开复核草稿的身份与已核实到哪一项，正文跟随依赖失效。 */
	review?: { digest:string; checked:boolean[] };
	proposals: number;
	uncovered: number;
}

export function cursorFor(candidates: BackgroundCandidate[], evidence: BackgroundEvidence[]): ExtractCursor {
	const locators = candidates.map(c => {
		const refs = c.refs.map(id => evidence.findIndex(e => e.id === id));
		const values = [c.summary, c.quote, c.subject, c.topic, c.when, c.limit, c.result, ...c.steps];
		if (c.preference) values.push(c.preference.context,c.preference.action);
		const spans = values.map((value): Span => {
			if (!value) return [-1, 0, 0];
			for (const index of refs) {
				const offset = evidence[index]?.text.indexOf(value) ?? -1;
				if (offset >= 0) return [index, offset, value.length];
			}
			return null;
		});
		return { kind: c.kind, refs, spans, ...(c.preference!==undefined && { preference: !!c.preference }), digest: sha256(JSON.stringify(values)) };
	});
	return { stage: 'extract', evidence: sha256(JSON.stringify(evidence)), locators, done: [], rejected: 0, applied: 0 };
}

export function resolveCursor(cursor: ExtractCursor, evidence: BackgroundEvidence[]) {
	if (cursor.evidence !== sha256(JSON.stringify(evidence))) return undefined;
	const review = new Set<string>();
	// 定位失败属于单条候选。未标作 done 的位置可在下次恢复时重新判断，
	// 并且不会使进程恢复误以为整包都已提交。
	const unavailable = new Set<number>();
	const candidates: BackgroundCandidate[] = [];
	for (const [index, pointer] of cursor.locators.entries()) {
		if (cursor.done.includes(index)) continue;
		const refs = pointer.refs.map(i => evidence[i]?.id ?? '');
		if (!refs.length || refs.includes('')) { unavailable.add(index); continue; }
		const values = pointer.spans.map(span => {
			if (!span || span[0] === -1) return '';
			const [i, start, length] = span;
			return evidence[i]?.text.slice(start, start + length) ?? '';
		});
		const [summary = '', quote = '', subject = '', topic = '', when = '', limit = '', result = '', ...steps] = values;
		const cid = 'C' + (index + 1);
		if (sha256(JSON.stringify(values)) !== pointer.digest) {
			// 已定位的用户事实可列为待核，绝不以丢失限定词的候选生效或继续外发。
			if (!quote || !summary || pointer.kind !== 'belief') { unavailable.add(index); continue; }
			review.add(cid);
		}
		const preference = pointer.preference ? {context:steps[0]??'',action:steps[1]??''} : null;
		if (pointer.preference) steps.splice(0,2);
		candidates[index] = { ...(pointer.preference!==undefined && {preference}), cid, kind: pointer.kind, refs, summary, quote, subject, topic, when, limit, result, steps };
	}
	return { candidates, review, unavailable };
}

export function packetCursor(stage: 'wiki' | 'dream', cards: unknown, serialized: string): PacketCursor | undefined {
	const input = sha256(JSON.stringify(cards));
	if (!serialized) return { stage, input, next: 0, invalid: false, proposals: 0, accepted: 0, uncovered: 0 };
	try {
		const parsed = JSON.parse(serialized) as PacketCursor;
		return parsed?.stage === stage && parsed.input === input && typeof parsed.invalid === 'boolean' &&
			[parsed.next,parsed.accepted,parsed.proposals,parsed.uncovered].every(n=>Number.isSafeInteger(n)&&n>=0) ? parsed : undefined;
	} catch { return undefined; }
}

// 每个子主题的模型输出独立遵守契约上限。最终视图按结论及日期合并引用，不截断后一包。
export function mergeWiki(parts: WikiOutput[]): WikiOutput {
	const unique = <T extends WikiClaim>(items: T[]) => {
		const merged = new Map<string, T>();
		for (const item of items) {
			const key = JSON.stringify(['at' in item ? item.at : null, item.text.normalize('NFKC').trim()]);
			const prior = merged.get(key);
			if (prior) prior.ids = [...new Set([...prior.ids, ...item.ids])];
			else merged.set(key, { ...item });
		}
		return [...merged.values()];
	};
	return {
		topics:[...new Set(parts.flatMap(part=>part.topics??[]))],
		summary: unique(parts.flatMap(part => part.summary)),
		timeline: unique(parts.flatMap(part => part.timeline)).sort((a,b) => a.at.localeCompare(b.at)),
		gaps: [...new Set(parts.flatMap(part => part.gaps))],
		links: [...new Set(parts.flatMap(part => part.links))],
	};
}
