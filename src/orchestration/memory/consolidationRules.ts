import { createHash } from 'node:crypto';
import { createTwoFilesPatch } from 'diff';
import { parseSkillFile } from '../../skills/library/skillFormat';
import { nearDuplicateMemory } from './search';
import { stripSystemNotes } from './systemNotes';
import { evidenceKey, independentSourceKey, sanitizeSourceRef } from './sources';
import type { MemoryCategory, MemoryEntry, MemoryScope, MemorySourceRef } from './types';
import {
	INDUCTION_MIN_INDEPENDENT_SOURCES,
	SKILL_SUGGESTION_MIN_INDEPENDENT_SOURCES,
	type MemoryDiffField,
	type MemoryDiffPreview,
	type MemoryDraft,
	type MemoryEntryRef,
} from './consolidationState';

function sha256(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

function exactText(value: string): string {
	return value.trim();
}

function exactList(values: readonly string[]): string[] {
	return values.map(value => value.trim()).filter(Boolean);
}

function foldText(value: string): string {
	return value.normalize('NFKC').trim().toLocaleLowerCase();
}

export function sameMemoryScope(a: MemoryScope, b: MemoryScope): boolean {
	return a.kind === b.kind && (a.kind === 'global' || (b.kind === 'workspace' && a.workspaceId === b.workspaceId));
}

export function memoryScopeKey(scope: MemoryScope): string {
	return scope.kind === 'global' ? 'global' : 'workspace:' + scope.workspaceId;
}

function canonicalContent(content: Pick<MemoryDraft, 'title' | 'summary' | 'tags' | 'conditions' | 'experience' | 'failures' | 'result' | 'verification' | 'notes'>) {
	// 精确比较保留实际值、大小写、顺序与备注；任何有含义差异都不允许自动合并。
	return [
		exactText(content.title),
		exactText(content.summary),
		exactList(content.tags),
		exactList(content.conditions),
		exactText(content.experience.success),
		exactList(content.experience.steps),
		exactList(content.failures),
		exactText(content.result),
		exactText(content.verification),
		exactText(content.notes),
	];
}

/** 完整内容指纹（包含备注）；只有全部字段一致才算可自动合并的完全重复。 */
export function memoryContentHash(entry: Pick<MemoryEntry, 'title' | 'summary' | 'tags' | 'conditions' | 'experience' | 'failures' | 'result' | 'verification' | 'notes'>): string {
	return sha256(JSON.stringify(canonicalContent(entry)));
}

/** 系统自动追加的待确认说明不参与“是否同一内容”的冲突判断。 */
function pendingComparableHash(entry: Pick<MemoryEntry, 'title' | 'summary' | 'tags' | 'conditions' | 'experience' | 'failures' | 'result' | 'verification' | 'notes'>): string {
	const notes = stripSystemNotes(entry.notes);
	return sha256(JSON.stringify(canonicalContent({ ...entry, notes })));
}

export function memoryDraftFromEntry(entry: MemoryEntry): MemoryDraft {
	return {
		title: entry.title,
		summary: entry.summary,
		tags: [...entry.tags],
		conditions: [...entry.conditions],
		experience: { success: entry.experience.success, steps: [...entry.experience.steps] },
		failures: [...entry.failures],
		result: entry.result,
		verification: entry.verification,
		notes: entry.notes,
	};
}

export function memoryDraftHash(draft: MemoryDraft): string {
	const value: MemoryDraft = {
		title: draft.title.trim(),
		summary: draft.summary.trim(),
		tags: draft.tags.map(item => item.trim()).filter(Boolean),
		conditions: draft.conditions.map(item => item.trim()).filter(Boolean),
		experience: {
			success: draft.experience.success.trim(),
			steps: draft.experience.steps.map(item => item.trim()).filter(Boolean),
		},
		failures: draft.failures.map(item => item.trim()).filter(Boolean),
		result: draft.result.trim(),
		verification: draft.verification.trim(),
		notes: draft.notes.trim(),
	};
	return sha256(JSON.stringify(value));
}

export function skillDraftHash(content: string): string {
	return sha256(content);
}

export function entryRef(entry: MemoryEntry): MemoryEntryRef {
	return { id: entry.id, version: entry.version, contentHash: memoryContentHash(entry), title: entry.title };
}

export function sameEntryRef(ref: MemoryEntryRef, entry: MemoryEntry | undefined): boolean {
	return Boolean(entry) && entry!.id === ref.id && entry!.version === ref.version && memoryContentHash(entry!) === ref.contentHash;
}

function displayValue(entry: MemoryEntry, field: string): string {
	switch (field) {
		case 'title': return entry.title;
		case 'summary': return entry.summary;
		case 'tags': return entry.tags.join('\n');
		case 'conditions': return entry.conditions.join('\n');
		case 'success': return entry.experience.success;
		case 'steps': return entry.experience.steps.map((step, index) => `${index + 1}. ${step}`).join('\n');
		case 'failures': return entry.failures.join('\n');
		case 'result': return entry.result;
		case 'verification': return entry.verification;
		case 'notes': return entry.notes;
		default: return '';
	}
}

function fieldKey(entry: MemoryEntry, field: string): string {
	switch (field) {
		case 'title': return exactText(entry.title);
		case 'summary': return exactText(entry.summary);
		case 'tags': return exactList(entry.tags).join('\u0000');
		case 'conditions': return exactList(entry.conditions).join('\u0000');
		case 'success': return exactText(entry.experience.success);
		case 'steps': return exactList(entry.experience.steps).join('\u0000');
		case 'failures': return exactList(entry.failures).join('\u0000');
		case 'result': return exactText(entry.result);
		case 'verification': return exactText(entry.verification);
		case 'notes': return exactText(entry.notes);
		default: return '';
	}
}

const diffFields = ['title', 'summary', 'conditions', 'success', 'steps', 'result', 'verification', 'failures', 'tags', 'notes'] as const;

export function buildMemoryDiff(entries: readonly MemoryEntry[]): MemoryDiffPreview {
	const fields: MemoryDiffField[] = [];
	for (const field of diffFields) {
		const values = entries.map(entry => ({ entryId: entry.id, value: displayValue(entry, field) }));
		const keys = new Set(entries.map(entry => fieldKey(entry, field)));
		fields.push({ field, values, differs: keys.size > 1 });
	}
	return { fields };
}

export interface ConsolidationEntryView {
	entry: MemoryEntry;
	/** 当前仍可用且活跃的原始来源（已通过会话存储核对与授权过滤）。 */
	evidence: MemorySourceRef[];
	/** 真实验证来源谱系键；用户可改的 branch 字段不能影响计数。 */
	lineages?: string[];
	/** 通过第三阶段结论相关性验证的任务谱系键；技能/归纳门槛使用。 */
	qualifiedLineages?: string[];
	independentSources: number;
}

export function uniqueSources(sources: readonly MemorySourceRef[]): MemorySourceRef[] {
	const seen = new Set<string>();
	const result: MemorySourceRef[] = [];
	for (const source of sources) {
		const valid = sanitizeSourceRef(source);
		const key = evidenceKey(valid);
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(valid);
	}
	return result;
}

export function countIndependentSources(sources: readonly MemorySourceRef[]): number {
	return new Set(sources.map(source => independentSourceKey(sanitizeSourceRef(source)))).size;
}

export function combineEvidence(views: readonly ConsolidationEntryView[], qualifiedOnly = false): { evidence: MemorySourceRef[]; independentSources: number; lineages: string[] } {
	const seen = new Set<string>();
	const evidence: MemorySourceRef[] = [];
	const lineages = new Set<string>();
	for (const view of views) {
		for (const raw of view.evidence) {
			const source = sanitizeSourceRef(raw);
			const key = evidenceKey(source);
			if (!seen.has(key)) {
				seen.add(key);
				evidence.push(source);
			}
		}
		const keys = qualifiedOnly ? (view.qualifiedLineages ?? view.lineages) : view.lineages;
		if (keys?.length) for (const lineage of keys) lineages.add(lineage);
		else if (!qualifiedOnly) for (const raw of view.evidence) lineages.add(independentSourceKey(sanitizeSourceRef(raw)));
	}
	return { evidence, independentSources: lineages.size, lineages: [...lineages].sort() };
}

export interface ExactMergePlan {
	category: MemoryCategory;
	scope: MemoryScope;
	target: ConsolidationEntryView;
	duplicates: ConsolidationEntryView[];
	evidence: MemorySourceRef[];
	independentSources: number;
	lineages: string[];
}

/** 只合并同一类别、同一作用域内内容完全一致的活跃条目。 */
export function planExactMerges(views: readonly ConsolidationEntryView[]): ExactMergePlan[] {
	const groups = new Map<string, ConsolidationEntryView[]>();
	for (const view of views) {
		if (view.entry.status !== 'active' || !view.evidence.length) continue;
		const key = JSON.stringify([view.entry.category, memoryScopeKey(view.entry.scope), memoryContentHash(view.entry)]);
		const list = groups.get(key) ?? [];
		list.push(view);
		groups.set(key, list);
	}
	const plans: ExactMergePlan[] = [];
	for (const list of groups.values()) {
		if (list.length < 2) continue;
		const sorted = [...list].sort((a, b) => a.entry.createdAt - b.entry.createdAt || (a.entry.id < b.entry.id ? -1 : 1));
		const target = sorted[0]!;
		const duplicates = sorted.slice(1);
		const combined = combineEvidence(sorted);
		plans.push({
			category: target.entry.category,
			scope: { ...target.entry.scope },
			target,
			duplicates,
			...combined,
		});
	}
	return plans;
}

export type ConflictReason = 'near-duplicate' | 'condition-conflict' | 'decision-conflict';

export interface ConflictPlan {
	kind: 'conflict';
	category: MemoryCategory;
	scope: MemoryScope;
	reason: ConflictReason;
	entries: ConsolidationEntryView[];
	evidence: MemorySourceRef[];
	independentSources: number;
	lineages: string[];
	diff: MemoryDiffPreview;
}

function sameTitle(a: MemoryEntry, b: MemoryEntry): boolean {
	return foldText(a.title) === foldText(b.title);
}

function similarEntries(a: MemoryEntry, b: MemoryEntry): boolean {
	if (a.category !== b.category || !sameMemoryScope(a.scope, b.scope)) return false;
	if (memoryContentHash(a) === memoryContentHash(b)) return false;
	if (pendingComparableHash(a) === pendingComparableHash(b)) return false;
	return sameTitle(a, b) || nearDuplicateMemory(a, b);
}

function conflictReason(a: MemoryEntry, b: MemoryEntry): ConflictReason {
	if (a.category === 'decision' && (exactText(a.summary) !== exactText(b.summary)
		|| exactText(a.result) !== exactText(b.result))) return 'decision-conflict';
	if (exactList(a.conditions).join('\u0000') !== exactList(b.conditions).join('\u0000')) return 'condition-conflict';
	return 'near-duplicate';
}

const CONFLICT_GROUP_CHUNK = 50;

/** 近似但不完全等价的条目进入待确认，不静默合并或覆盖；真实写入的待确认冲突候选也纳入差异决策。 */
export function planConflicts(views: readonly ConsolidationEntryView[]): ConflictPlan[] {
	const comparableContent = (entry: MemoryEntry) => sha256(JSON.stringify(canonicalContent({ ...entry, notes: stripSystemNotes(entry.notes) })));
	const activeContent = new Set(views.filter(view => view.entry.status === 'active').map(view => comparableContent(view.entry)));
	const candidates = views.filter(view => {
		if (!['active', 'pending', 'pending-validation', 'conflict'].includes(view.entry.status) || !view.evidence.length) return false;
		// 只是待确认重复候选与有效条目在剥离真实系统说明后内容相同，才不制造伪冲突；用户备注不同仍进入冲突。
		if (view.entry.status !== 'active' && activeContent.has(comparableContent(view.entry))) return false;
		return true;
	});
	const absorbed = new Set<string>();
	const plans: ConflictPlan[] = [];
	for (let i = 0; i < candidates.length; i++) {
		const first = candidates[i]!;
		if (absorbed.has(first.entry.id)) continue;
		const component = [first];
		const queue = [first];
		absorbed.add(first.entry.id);
		while (queue.length) {
			const current = queue.shift()!;
			for (let j = i + 1; j < candidates.length; j++) {
				const other = candidates[j]!;
				if (absorbed.has(other.entry.id)) continue;
				if (!similarEntries(current.entry, other.entry)) continue;
				absorbed.add(other.entry.id);
				component.push(other);
				queue.push(other);
			}
		}
		if (component.length < 2) continue;
		const orderedAll = [...component].sort((a, b) => a.entry.createdAt - b.entry.createdAt || (a.entry.id < b.entry.id ? -1 : 1));
		const chunks: ConsolidationEntryView[][] = [];
		for (let offset = 0; offset < orderedAll.length;) {
			let size = Math.min(CONFLICT_GROUP_CHUNK, orderedAll.length - offset);
			// 避免尾部只剩 1 条：提前调整上一块大小，让最后一块至少 2 条。
			if (orderedAll.length - (offset + size) === 1 && size > 1) size -= 1;
			chunks.push(orderedAll.slice(offset, offset + size));
			offset += size;
		}
		for (const chunk of chunks) {
			if (chunk.length < 2) continue;
			const entries = chunk.map(item => item.entry);
			let reason: ConflictReason = 'near-duplicate';
			for (let x = 0; x < chunk.length && reason === 'near-duplicate'; x++) {
				for (let y = x + 1; y < chunk.length; y++) {
					const candidate = conflictReason(chunk[x]!.entry, chunk[y]!.entry);
					if (candidate === 'decision-conflict' || (candidate === 'condition-conflict' && reason === 'near-duplicate')) reason = candidate;
				}
			}
			plans.push({
				kind: 'conflict',
				category: chunk[0]!.entry.category,
				scope: { ...chunk[0]!.entry.scope },
				reason,
				entries: chunk,
				...combineEvidence(chunk),
				diff: buildMemoryDiff(entries),
			});
		}
	}
	return plans;
}

export interface DistillPlan {
	kind: 'distill';
	category: MemoryCategory;
	scope: MemoryScope;
	entry: ConsolidationEntryView;
	entries: ConsolidationEntryView[];
	draft: MemoryDraft;
	title: string;
	evidence: MemorySourceRef[];
	independentSources: number;
	lineages: string[];
}

export function shortReusableConclusion(entry: MemoryEntry): string {
	const conditions = entry.conditions.map(item => item.trim()).filter(Boolean);
	const method = entry.experience.success.trim() || entry.experience.steps.map(item => item.trim()).filter(Boolean).join(' → ');
	const result = entry.result.trim();
	const parts = [
		...(conditions.length ? [`当${conditions.slice(0, 2).join('；')}时`] : []),
		...(method ? [method] : []),
		...(result ? [`可达成${result}`] : []),
	];
	let summary = parts.join('，').replace(/[。；，\s]+$/u, '');
	if (!summary) summary = entry.title.trim();
	if (summary.length > 240) summary = summary.slice(0, 239) + '…';
	if (!summary || foldText(summary) === foldText(entry.summary)) summary = `可复用结论：${summary || entry.title.trim()}`;
	if (summary.length > 260) summary = summary.slice(0, 259) + '…';
	return summary;
}

export function distillDraftFromEntry(entry: MemoryEntry): MemoryDraft {
	return { ...memoryDraftFromEntry(entry), summary: shortReusableConclusion(entry) };
}

/** 单条提炼保留原步骤与全部来源链路，同时生成可复用的短结论。 */
export function planDistillations(views: readonly ConsolidationEntryView[], excludeIds: ReadonlySet<string> = new Set()): DistillPlan[] {
	const plans: DistillPlan[] = [];
	for (const view of views) {
		const entry = view.entry;
		if (entry.category !== 'experience' || entry.status !== 'active' || !view.evidence.length || excludeIds.has(entry.id)) continue;
		const hasProcess = entry.experience.steps.length > 0 || entry.experience.success.trim().length > 0 || entry.result.trim().length > 0;
		if (!hasProcess || !entry.title.trim()) continue;
		plans.push({
			kind: 'distill',
			category: entry.category,
			scope: { ...entry.scope },
			entry: view,
			entries: [view],
			draft: distillDraftFromEntry(entry),
			title: entry.title,
			evidence: view.evidence,
			independentSources: view.independentSources,
			lineages: view.lineages ?? view.evidence.map(source => independentSourceKey(sanitizeSourceRef(source))).sort(),
		});
	}
	return plans;
}

export function processGroupKey(entry: MemoryEntry): string | undefined {
	if (entry.category !== 'experience' || entry.status !== 'active') return undefined;
	if (!entry.conditions.length || !entry.experience.steps.length || !entry.result.trim() || !entry.verification.trim()) return undefined;
	return JSON.stringify([
		exactList(entry.conditions),
		exactList(entry.experience.steps),
	]);
}

function commonListItems(lists: readonly (readonly string[])[]): string[] {
	if (!lists.length) return [];
	const normalized = lists.map(list => new Set(list.map(item => foldText(item)).filter(Boolean)));
	const first = lists[0]!;
	const result: string[] = [];
	const seen = new Set<string>();
	for (const item of first) {
		const key = foldText(item);
		if (!key || seen.has(key)) continue;
		if (normalized.every(set => set.has(key))) {
			seen.add(key);
			result.push(item.trim());
		}
	}
	return result;
}

function commonText(values: readonly string[], fallback: string): string {
	const cleaned = values.map(value => value.trim()).filter(Boolean);
	if (!cleaned.length) return fallback;
	const counts = new Map<string, { text: string; count: number; first: number }>();
	cleaned.forEach((text, index) => {
		const key = foldText(text);
		const entry = counts.get(key);
		if (entry) entry.count += 1;
		else counts.set(key, { text, count: 1, first: index });
	});
	const best = [...counts.values()].sort((a, b) => b.count - a.count || a.first - b.first)[0]!;
	return best.text;
}

/** 从多条经验抽取公共规律：只保留各条共有的条件、步骤、失败与备注，不拼接各自独有内容。 */
export function mergeInductionDraft(views: readonly ConsolidationEntryView[]): MemoryDraft {
	const entries = views.map(view => view.entry);
	const first = entries[0]!;
	const tags = [...new Set(entries.flatMap(item => item.tags.map(tag => tag.trim()).filter(Boolean)))];
	const conditions = commonListItems(entries.map(item => item.conditions));
	const steps = first.experience.steps.map(item => item.trim()).filter(Boolean);
	const successes = entries.map(item => item.experience.success);
	const commonSuccess = commonText(successes, steps.length ? `按固定步骤执行：${steps.join(' → ')}` : '按统一方法执行');
	const results = entries.map(item => item.result);
	const commonResult = commonText(results, '流程验证通过');
	const commonVerification = [...new Set(entries.map(item => item.verification.trim()).filter(Boolean))].join('\n');
	const commonFailures = commonListItems(entries.map(item => item.failures));
	const commonNotes = commonListItems(entries.map(item => item.notes.split(/\n\s*\n/u).map(block => block.trim()).filter(Boolean)));
	const conditionText = conditions.slice(0, 2).join('；');
	const stepText = steps.slice(0, 5).join(' → ');
	const ruleParts = [
		...(conditionText ? [`当${conditionText}时`] : []),
		...(stepText ? [`按固定步骤执行：${stepText}`] : []),
		...(commonResult ? [`，${commonResult}`] : []),
	];
	let summary = `共性规律：${ruleParts.join('')}`.replace(/[。；，\s]+$/u, '');
	if (summary.length > 300) summary = summary.slice(0, 299) + '…';
	if (entries.some(item => foldText(item.summary) === foldText(summary))) summary = `可复用${summary}`;
	return {
		title: first.title,
		summary,
		tags,
		conditions,
		experience: {
			success: commonSuccess,
			steps: [...first.experience.steps],
		},
		failures: commonFailures,
		result: commonResult,
		verification: commonVerification,
		notes: commonNotes.join('\n\n'),
	};
}

export interface InductionPlan {
	kind: 'induction';
	category: MemoryCategory;
	scope: MemoryScope;
	key: string;
	entries: ConsolidationEntryView[];
	draft: MemoryDraft;
	title: string;
	evidence: MemorySourceRef[];
	independentSources: number;
	lineages: string[];
}

/** 多条独立验证且流程做法一致的经验可归纳新建议；来源必须是原始来源且独立去重。 */
export function planInductions(views: readonly ConsolidationEntryView[]): InductionPlan[] {
	const groups = new Map<string, ConsolidationEntryView[]>();
	for (const view of views) {
		if (!view.evidence.length) continue;
		const key = processGroupKey(view.entry);
		if (!key) continue;
		const groupKey = JSON.stringify([view.entry.category, memoryScopeKey(view.entry.scope), key]);
		const list = groups.get(groupKey) ?? [];
		list.push(view);
		groups.set(groupKey, list);
	}
	const plans: InductionPlan[] = [];
	for (const list of groups.values()) {
		if (list.length < 2) continue;
		const sorted = [...list].sort((a, b) => a.entry.createdAt - b.entry.createdAt || (a.entry.id < b.entry.id ? -1 : 1));
		const combined = combineEvidence(sorted);
		if (combined.independentSources < INDUCTION_MIN_INDEPENDENT_SOURCES) continue;
		const draft = mergeInductionDraft(sorted);
		plans.push({
			kind: 'induction',
			category: sorted[0]!.entry.category,
			scope: { ...sorted[0]!.entry.scope },
			key: processGroupKey(sorted[0]!.entry)!,
			entries: sorted,
			draft,
			title: draft.title,
			...combined,
		});
	}
	return plans;
}

export interface SkillPlan {
	kind: 'skill';
	category: MemoryCategory;
	scope: MemoryScope;
	key: string;
	entries: ConsolidationEntryView[];
	title: string;
	evidence: MemorySourceRef[];
	independentSources: number;
	lineages: string[];
}

/** 重复验证的流程达到独立成功来源门槛，且条件、步骤、验证依据齐全时生成技能建议。 */
export function planSkillSuggestions(views: readonly ConsolidationEntryView[]): SkillPlan[] {
	const groups = new Map<string, ConsolidationEntryView[]>();
	for (const view of views) {
		if (view.entry.category !== 'experience' || view.entry.status !== 'active' || !view.evidence.length) continue;
		const key = processGroupKey(view.entry);
		if (!key) continue;
		const groupKey = JSON.stringify([memoryScopeKey(view.entry.scope), key]);
		const list = groups.get(groupKey) ?? [];
		list.push(view);
		groups.set(groupKey, list);
	}
	const plans: SkillPlan[] = [];
	for (const list of groups.values()) {
		const sorted = [...list].sort((a, b) => a.entry.createdAt - b.entry.createdAt || (a.entry.id < b.entry.id ? -1 : 1));
		const combined = combineEvidence(sorted, true);
		if (combined.independentSources < SKILL_SUGGESTION_MIN_INDEPENDENT_SOURCES) continue;
		const first = sorted[0]!.entry;
		plans.push({
			kind: 'skill',
			category: first.category,
			scope: { ...first.scope },
			key: processGroupKey(first)!,
			entries: sorted,
			title: first.title,
			...combined,
		});
	}
	return plans;
}

export function suggestSkillName(title: string, key: string): string {
	const ascii = title.toLocaleLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 48).replace(/-+$/u, '');
	if (ascii.length >= 3) return ascii;
	return 'learned-process-' + sha256(key).slice(0, 8);
}

export function validateSkillName(value: string): boolean {
	return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value) && value.length <= 64;
}

export function validateMemoryDraft(draft: MemoryDraft): string | undefined {
	if (!draft || typeof draft !== 'object') return 'invalid-draft';
	if (typeof draft.title !== 'string' || !draft.title.trim() || draft.title.length > 200) return 'invalid-title';
	if (typeof draft.summary !== 'string' || draft.summary.length > 4_000) return 'invalid-summary';
	const lists: [unknown, string, number, number][] = [
		[draft.tags, 'tags', 20, 100], [draft.conditions, 'conditions', 20, 500],
		[draft.experience?.steps, 'steps', 50, 1_000], [draft.failures, 'failures', 30, 1_000],
	];
	for (const [value, label, limit, itemLimit] of lists) {
		if (!Array.isArray(value) || value.length > limit) return 'invalid-' + label;
		for (const item of value) {
			if (typeof item !== 'string' || item.length > itemLimit) return 'invalid-' + label;
		}
	}
	if (typeof draft.experience?.success !== 'string' || draft.experience.success.length > 4_000) return 'invalid-success';
	if (typeof draft.result !== 'string' || draft.result.length > 4_000) return 'invalid-result';
	if (typeof draft.verification !== 'string' || draft.verification.length > 4_000) return 'invalid-verification';
	if (typeof draft.notes !== 'string' || draft.notes.length > 8_000) return 'invalid-notes';
	return undefined;
}

export function missingOriginalSteps(original: MemoryEntry, draft: MemoryDraft): boolean {
	let index = 0;
	for (const step of original.experience.steps.map(item => item.trim()).filter(Boolean)) {
		while (index < draft.experience.steps.length && draft.experience.steps[index]!.trim() !== step) index += 1;
		if (index >= draft.experience.steps.length) return true;
		index += 1;
	}
	return false;
}

function orderedSubsequenceContains(haystack: readonly string[], needles: readonly string[]): boolean {
	let index = 0;
	for (const needle of needles.map(item => item.trim()).filter(Boolean)) {
		while (index < haystack.length && haystack[index]!.trim() !== needle) index += 1;
		if (index >= haystack.length) return false;
		index += 1;
	}
	return true;
}

function containsFolded(haystack: string, needle: string): boolean {
	const target = foldText(needle);
	return !target || foldText(haystack).includes(target);
}

export function validateDistillDraft(original: MemoryEntry, draft: MemoryDraft): string | undefined {
	const baseError = validateMemoryDraft(draft);
	if (baseError) return baseError;
	if (draft.summary.trim().length < 4) return 'summary-too-short';
	if (original.summary.trim() && foldText(draft.summary) === foldText(original.summary)) return 'summary-copied';
	if (memoryDraftHash(draft) === memoryDraftHash(memoryDraftFromEntry(original))) return 'copy-of-origin';
	if (!orderedSubsequenceContains(draft.conditions, original.conditions)) return 'missing-original-conditions';
	if (missingOriginalSteps(original, draft)) return 'missing-original-steps';
	if (original.experience.success.trim() && !containsFolded(draft.experience.success, original.experience.success)) return 'missing-original-success';
	if (!draft.experience.success.trim() && !draft.experience.steps.length) return 'missing-method';
	if (original.result.trim() && !containsFolded(draft.result, original.result)) return 'missing-original-result';
	if (!draft.result.trim()) return 'missing-result';
	if (!draft.verification.trim()) return 'missing-verification';
	if (original.verification.trim() && !containsFolded(draft.verification, original.verification)) return 'missing-original-verification';
	return undefined;
}

export function validateInductionDraft(originalEntries: readonly MemoryEntry[], draft: MemoryDraft): string | undefined {
	const baseError = validateMemoryDraft(draft);
	if (baseError) return baseError;
	if (draft.summary.trim().length < 4) return 'summary-too-short';
	const first = originalEntries[0];
	if (!first) return 'missing-origin';
	if (originalEntries.some(entry => foldText(entry.summary) === foldText(draft.summary))) return 'summary-copied';
	if (memoryDraftHash(draft) === memoryDraftHash(memoryDraftFromEntry(first))) return 'copy-of-origin';
	if (!draft.conditions.length || !orderedSubsequenceContains(draft.conditions, first.conditions)) return 'missing-original-conditions';
	if (missingOriginalSteps(first, draft)) return 'missing-original-steps';
	if (!draft.experience.success.trim()) return 'missing-method';
	if (!draft.result.trim()) return 'missing-result';
	if (!draft.verification.trim()) return 'missing-verification';
	for (const entry of originalEntries) {
		if (entry.verification.trim() && !containsFolded(draft.verification, entry.verification)) return 'missing-original-verification';
	}
	return undefined;
}

function yamlString(value: string): string {
	return JSON.stringify(value);
}

function skillTitleAndDescription(plan: SkillPlan | InductionPlan): { title: string; description: string } {
	const first = plan.entries[0]!.entry;
	const conditions = first.conditions.slice(0, 3).join('；');
	const description = (conditions ? `${first.title}（适用：${conditions}）` : first.title).slice(0, 1_024);
	return { title: first.title, description: description || first.title };
}

function renderSkillSection(plan: SkillPlan | InductionPlan): string {
	const first = plan.entries[0]!.entry;
	const conditions = first.conditions.length ? first.conditions : plan.entries.flatMap(view => view.entry.conditions).filter((item, index, all) => all.indexOf(item) === index);
	const steps = first.experience.steps;
	const verification = [first.verification, ...plan.entries.map(view => view.entry.verification)]
		.filter((item, index, all) => item.trim() && all.indexOf(item) === index);
	const result = [first.result, ...plan.entries.map(view => view.entry.result)]
		.filter((item, index, all) => item.trim() && all.indexOf(item) === index);
	const lines = [
		`## ${first.title}`,
		'',
		'### 适用条件',
		...conditions.map(item => `- ${item}`),
		'',
		'### 步骤',
		...steps.map((step, index) => `${index + 1}. ${step}`),
		'',
		'### 验证依据',
		...verification.map(item => `- ${item}`),
		'',
		'### 预期结果',
		...result.map(item => `- ${item}`),
	];
	return lines.join('\n');
}

export function skillDraftForCreate(targetName: string, plan: SkillPlan): string {
	if (!validateSkillName(targetName)) throw new Error('技能名称无效。');
	const { description } = skillTitleAndDescription(plan);
	const content = [
		'---',
		`name: ${yamlString(targetName)}`,
		`description: ${yamlString(description)}`,
		'---',
		'',
		renderSkillSection(plan),
		'',
	].join('\n');
	parseSkillFile(content, targetName);
	return content;
}

export function skillDraftForUpdate(targetName: string, baseContent: string, plan: SkillPlan): string {
	if (!validateSkillName(targetName)) throw new Error('技能名称无效。');
	parseSkillFile(baseContent, targetName);
	const digest = sha256(plan.key).slice(0, 12);
	const startMarker = `<!-- scribe-memory-skill:${digest}:start -->`;
	const endMarker = `<!-- scribe-memory-skill:${digest}:end -->`;
	const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
	// 只替换有界成对标记内的旧生成区段，保留标记之后的用户追加内容；缺少结束标记时不截断正文。
	let base = baseContent;
	const paired = new RegExp(`\\n*${escape(startMarker)}[\\s\\S]*?${escape(endMarker)}\\n*`, 'u');
	if (paired.test(base)) base = base.replace(paired, '\n\n');
	const content = `${base.trimEnd()}\n\n${startMarker}\n${renderSkillSection(plan)}\n${endMarker}\n`;
	parseSkillFile(content, targetName);
	return content;
}

export function skillDiff(name: string, before: string, after: string): string {
	return createTwoFilesPatch(`${name}/SKILL.md`, `${name}/SKILL.md`, before, after, undefined, undefined, { context: 3 });
}

export function validateSkillDraft(content: string, targetName: string): string | undefined {
	if (typeof content !== 'string' || !content.trim()) return 'invalid-draft';
	if (content.length > 200_000) return 'draft-too-large';
	try {
		const parsed = parseSkillFile(content, targetName);
		if (parsed.frontmatter.name !== targetName) return 'name-mismatch';
		return undefined;
	} catch {
		return 'invalid-skill-format';
	}
}