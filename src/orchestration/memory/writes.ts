import { nearDuplicateMemory } from './search';
import { comparableNotes as stripSystemNotes, formatSystemNote } from './systemNotes';
import { evidenceKey, sanitizeSourceRef } from './sources';
import { anchorFieldStatus, memoryDirectiveText, targetMatchesInstruction, targetMentionsId, unquotedInstruction } from './userText';
import {
	MemoryError,
	type MemoryCategory,
	type MemoryContentInput,
	type MemoryEntry,
	type MemoryExperience,
	type MemoryScope,
	type MemorySourceRef,
	type MemoryStatus,
} from './types';
import type { MemoryStore } from './store';

export type ExplicitMemoryAction = 'remember' | 'correct' | 'supersede' | 'disable' | 'forget' | 'undo';

/** 主 Agent 可提交的结构化操作；指令原文由运行时从已提交记录读取，不接受模型伪造。 */
export interface ExplicitMemoryWriteInput {
	action: ExplicitMemoryAction;
	id?: string;
	replaces?: string[];
	category?: MemoryCategory;
	title?: string;
	summary?: string;
	tags?: string[];
	conditions?: string[];
	experience?: Partial<MemoryExperience>;
	success?: string;
	steps?: string[];
	failures?: string[];
	result?: string;
	verification?: string;
	notes?: string;
	/** 可选：直接引自当前用户指令的片段，用于核对原文，不持久化。 */
	quote?: string;
}

export interface ExplicitMemoryWriteRequest extends ExplicitMemoryWriteInput {
	instruction: string;
	source: MemorySourceRef;
	store: MemoryStore;
	now?: () => number;
}

export interface ExplicitMemoryWriteResult {
	action: ExplicitMemoryAction;
	status: MemoryStatus;
	id?: string;
	entry?: MemoryEntry;
	entries?: MemoryEntry[];
	duplicate?: boolean;
	pending?: boolean;
	reason?: string;
	operationId?: string;
	versions?: Record<string, number | null>;
}

function operationFields(entries: readonly (MemoryEntry | undefined)[], operationId?: string): Pick<ExplicitMemoryWriteResult, 'operationId' | 'versions'> {
	const id = operationId ?? entries.find(entry => entry?.operationId)?.operationId;
	if (!id) return {};
	const versions: Record<string, number | null> = {};
	for (const entry of entries) if (entry) versions[entry.id] = entry.version;
	return { operationId: id, versions };
}

export interface UserMemoryInstructionAnalysis {
	operations: Set<ExplicitMemoryAction>;
	temporary: boolean;
	uncertain: boolean;
	durable: boolean;
}

const temporaryPattern = /这次|这一次|本次|这回|临时|暂时|暂且|先这样|仅此一次|就这一次|今天|今晚|明天|本周|这周|这趟|this time|temporarily|temporary|for now|just today|today only/iu;
const uncertainPattern = /可能|也许|或许|大概|考虑一下|待定|不确定|先看看|maybe|perhaps|probably|might|not sure|tentative|consider/iu;
const durablePattern = /以后|今后|从现在(?:起|开始)|从今天起|始终|一直|永远|每次|默认|长期|永久|习惯|偏好|项目决定|决定|约定|规则|一律|统一|总是|from now on|always|by default|prefer|we use|decided|decision|standard is|rule is/iu;
const rememberPattern = /记住|记下|记牢|记一下|保存.{0,8}记忆|记到.{0,8}(?:记忆|偏好|决定)|记录.{0,8}(?:偏好|决定|规则)|\bremember\b|\bmemorize\b|save.{0,20}memory|keep in mind/iu;
const correctPattern = /更正|纠正|(?:偏好|决定|记忆|规则|设置).{0,12}(?:改为|改成|更新为|替换为|修改为)|(?:改为|改成|更新为|替换为).{0,12}(?:偏好|决定|记忆|规则)|更新.{0,8}记忆|修改.{0,8}记忆|取代|\bcorrect\b|\bsupersede\b|(?:update|change)\b.{0,20}\bmemor(?:y|ies)\b/iu;
const disablePattern = /(?:停用|禁用|关闭)(?:这条|那条|该|我的|这个)?(?:的)?(?:长期)?(?:记忆|偏好|决定|规则)|(?:停用|禁用|关闭).{0,8}(?:记忆|偏好|决定|规则)|\b(?:disable|deactivate|turn off)\b.{0,24}\b(?:memory|memories|preference|preferences|decision|rule)\b/iu;
const forgetPattern = /忘记|忘掉|删(?:除|掉).{0,8}(?:记忆|偏好|决定|规则)|移除.{0,8}(?:记忆|偏好|决定|规则)|清除.{0,12}记忆|\bforget\b|(?:delete|remove|erase).{0,20}\b(?:memory|memories)\b/iu;
const undoPattern = /(?:撤销|撤回|恢复).{0,12}(?:记忆|偏好|决定|规则|条目|上一条|刚才记住|刚才的?记忆)|\b(?:undo|revert|withdraw)\b.{0,24}\bmemor(?:y|ies)\b/iu;

function normalized(text: string): string {
	return text.normalize('NFKC').trim().toLocaleLowerCase();
}

function compactWhitespace(text: string): string {
	return text.replace(/\s+/gu, ' ').trim();
}

export function analyzeUserMemoryInstruction(instruction: string): UserMemoryInstructionAnalysis {
	const raw = typeof instruction === 'string' ? instruction : '';
	const text = memoryDirectiveText(raw);
	const operations = new Set<ExplicitMemoryAction>();
	if (rememberPattern.test(text)) operations.add('remember');
	if (correctPattern.test(text)) operations.add('correct');
	if (disablePattern.test(text)) operations.add('disable');
	if (forgetPattern.test(text)) operations.add('forget');
	if (undoPattern.test(text)) operations.add('undo');
	return {
		operations,
		temporary: temporaryPattern.test(text),
		uncertain: uncertainPattern.test(text),
		durable: durablePattern.test(text),
	};
}

export function isTemporaryMemoryInstruction(instruction: string): boolean {
	return temporaryPattern.test(instruction) || uncertainPattern.test(instruction);
}

export function isDurableMemoryInstruction(instruction: string): boolean {
	return durablePattern.test(instruction) && !temporaryPattern.test(instruction);
}

export function quoteAppearsInInstruction(quote: string, instruction: string): boolean {
	const needle = compactWhitespace(quote).toLocaleLowerCase();
	if (!needle) return false;
	return compactWhitespace(unquotedInstruction(instruction)).toLocaleLowerCase().includes(needle);
}

function actionAllowed(action: ExplicitMemoryAction, analysis: UserMemoryInstructionAnalysis): boolean {
	switch (action) {
		case 'remember': return analysis.operations.has('remember');
		case 'correct':
		case 'supersede': return analysis.operations.has('correct');
		case 'disable': return analysis.operations.has('disable');
		case 'forget': return analysis.operations.has('forget');
		case 'undo': return analysis.operations.has('undo');
	}
}

function textValue(value: unknown, field: string, max = 4_000, required = false): string {
	if (value === undefined) {
		if (required) throw new MemoryError('invalid', `${field} 不能为空。`);
		return '';
	}
	if (typeof value !== 'string') throw new MemoryError('invalid', `${field} 必须是文本。`);
	const trimmed = value.trim();
	if (required && !trimmed) throw new MemoryError('invalid', `${field} 不能为空。`);
	if (trimmed.length > max) throw new MemoryError('invalid', `${field} 过长。`);
	return trimmed;
}

function listValue(value: unknown, field: string, limit = 20, itemLimit = 1_000): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new MemoryError('invalid', `${field} 必须是列表。`);
	if (value.length > limit) throw new MemoryError('invalid', `${field} 条目过多。`);
	const result: string[] = [];
	for (const item of value) {
		if (typeof item !== 'string') throw new MemoryError('invalid', `${field} 只能包含文本。`);
		const trimmed = item.trim();
		if (!trimmed) continue;
		if (trimmed.length > itemLimit) throw new MemoryError('invalid', `${field} 条目过长。`);
		if (!result.includes(trimmed)) result.push(trimmed);
	}
	return result;
}

function entryFingerprintInput(content: DraftContent) {
	return {
		title: content.title,
		summary: content.summary,
		tags: content.tags,
		conditions: content.conditions,
		experience: content.experience,
		failures: content.failures,
		result: content.result,
		verification: content.verification,
		notes: content.notes,
	};
}

function sameScope(a: MemoryScope, b: MemoryScope): boolean {
	return a.kind === b.kind && (a.kind === 'global' || (b.kind === 'workspace' && a.workspaceId === b.workspaceId));
}

function sameText(a: string, b: string): boolean {
	return normalized(a) === normalized(b);
}

function entryFingerprint(entry: Pick<MemoryEntry, 'title' | 'summary' | 'conditions' | 'experience' | 'failures' | 'result' | 'verification' | 'tags' | 'notes'>): string {
	// 精确重复必须逐字一致：保留大小写、参数、路径、顺序与备注差异。
	return JSON.stringify([
		(entry.title ?? '').trim(),
		(entry.summary ?? '').trim(),
		(entry.tags ?? []).map(item => item.trim()).filter(Boolean),
		(entry.conditions ?? []).map(item => item.trim()).filter(Boolean),
		(entry.experience?.success ?? '').trim(),
		(entry.experience?.steps ?? []).map(item => item.trim()).filter(Boolean),
		(entry.failures ?? []).map(item => item.trim()).filter(Boolean),
		(entry.result ?? '').trim(),
		(entry.verification ?? '').trim(),
		comparableNotes(entry.notes ?? '').trim(),
	]);
}

/** 仅剥离真实系统生成的待确认说明，用户任意备注（含“待确认：”开头）必须保留。 */
function comparableNotes(notes: string): string {
	return stripSystemNotes(notes);
}

interface DraftContent {
	title: string;
	summary: string;
	tags: string[];
	conditions: string[];
	experience: MemoryExperience;
	failures: string[];
	result: string;
	verification: string;
	notes: string;
}

function readDraft(input: ExplicitMemoryWriteInput, existing?: MemoryEntry): DraftContent {
	const title = input.title === undefined ? (existing?.title ?? '') : textValue(input.title, 'title', 200);
	const summary = input.summary === undefined ? (existing?.summary ?? '') : textValue(input.summary, 'summary', 4_000);
	const tags = input.tags === undefined ? (existing?.tags ?? []) : listValue(input.tags, 'tags') ?? [];
	const conditions = input.conditions === undefined ? (existing?.conditions ?? []) : listValue(input.conditions, 'conditions') ?? [];
	const success = input.experience?.success === undefined && input.success === undefined ? (existing?.experience.success ?? '')
		: textValue(input.experience?.success ?? input.success, 'experience.success');
	const steps = input.experience?.steps === undefined && input.steps === undefined ? (existing?.experience.steps ?? [])
		: listValue(input.experience?.steps ?? input.steps, 'experience.steps') ?? [];
	const failures = input.failures === undefined ? (existing?.failures ?? []) : listValue(input.failures, 'failures') ?? [];
	const result = input.result === undefined ? (existing?.result ?? '') : textValue(input.result, 'result');
	const verification = input.verification === undefined ? (existing?.verification ?? '') : textValue(input.verification, 'verification');
	const notes = input.notes === undefined ? (existing?.notes ?? '') : textValue(input.notes, 'notes', 8_000);
	if (!title) throw new MemoryError('invalid', '请提供记忆标题。');
	return {
		title,
		summary: summary || title,
		tags,
		conditions,
		experience: { success, steps: [...steps] },
		failures,
		result,
		verification,
		notes,
	};
}

function draftMemoryEntry(content: DraftContent, category: MemoryCategory, scope: MemoryScope): MemoryEntry {
	const now = 0;
	return {
		id: 'draft', version: 0, category, scope, status: 'active',
		...content, evidence: [], supersedes: [], createdAt: now, updatedAt: now,
		path: '', fileHash: '', coreHash: '',
	};
}

function isComparableStatus(status: MemoryStatus): boolean {
	return status === 'active' || status === 'pending' || status === 'pending-validation' || status === 'conflict';
}

function findDuplicate(entries: readonly MemoryEntry[], content: DraftContent, category: MemoryCategory): MemoryEntry | undefined {
	const fingerprint = entryFingerprint(entryFingerprintInput(content));
	return entries.find(entry => entry.category === category && isComparableStatus(entry.status)
		&& entryFingerprint(entry) === fingerprint);
}

function findConflict(entries: readonly MemoryEntry[], content: DraftContent, category: MemoryCategory, exclude: ReadonlySet<string>): MemoryEntry | undefined {
	const draft = draftMemoryEntry(content, category, { kind: 'global' });
	return entries.find(entry => entry.category === category && entry.status === 'active' && !exclude.has(entry.id)
		&& (sameText(entry.title, draft.title) || nearDuplicateMemory(entry, draft)));
}

function contentInput(content: DraftContent): MemoryContentInput {
	return {
		title: content.title,
		summary: content.summary,
		tags: [...content.tags],
		conditions: [...content.conditions],
		experience: { success: content.experience.success, steps: [...content.experience.steps] },
		failures: [...content.failures],
		result: content.result,
		verification: content.verification,
		notes: content.notes,
	};
}

async function listComparable(store: MemoryStore, category: MemoryCategory): Promise<MemoryEntry[]> {
	return store.list({
		categories: [category],
		statuses: ['active', 'pending', 'pending-validation', 'conflict'],
	});
}

function providedFields(input: ExplicitMemoryWriteInput): { label: string; value: string }[] {
	const fields: { label: string; value: string }[] = [];
	if (input.title !== undefined) fields.push({ label: 'title', value: textValue(input.title, 'title', 200) });
	if (input.summary !== undefined) fields.push({ label: 'summary', value: textValue(input.summary, 'summary', 4_000) });
	for (const [label, value, numeric] of [
		['conditions', input.conditions, true], ['steps', input.experience?.steps ?? input.steps, true],
		['failures', input.failures, true],
	] as const) {
		if (!numeric || value === undefined) continue;
		for (const item of listValue(value, label) ?? []) fields.push({ label, value: item });
	}
	const success = input.experience?.success ?? input.success;
	if (success !== undefined) fields.push({ label: 'success', value: textValue(success, 'experience.success') });
	for (const [label, value] of [
		['result', input.result], ['verification', input.verification], ['notes', input.notes],
	] as const) {
		if (value !== undefined) fields.push({ label, value: textValue(value, label, label === 'notes' ? 8_000 : 4_000) });
	}
	return fields.filter(field => field.value);
}

/** 显式写入内容必须由真实用户指令原意支撑；新值、相反语义或附加内容直接拒绝，低把握转待确认。 */
function requireAnchoredContent(input: ExplicitMemoryWriteInput, instruction: string, allowedTitle?: string): { pending: boolean } {
	const fields = providedFields(input);
	if (!fields.length) return { pending: false };
	let pending = false;
	for (const field of fields) {
		if (field.label === 'title' && allowedTitle !== undefined && normalized(field.value) === normalized(allowedTitle)) continue;
		const status = anchorFieldStatus(field.value, instruction, { allowEmptyAsTemplate: field.label === 'title' });
		if (status === 'reject') throw new MemoryError('invalid', '记忆内容与当前用户指令不一致。');
		if (status === 'pending') pending = true;
	}
	return { pending };
}

async function attachSource(store: MemoryStore, entry: MemoryEntry, source: MemorySourceRef): Promise<MemoryEntry> {
	if (entry.evidence.some(item => item.active && item.id === evidenceKey(source))) return entry;
	return store.addEvidence(entry.id, [source]);
}

interface DraftEvaluation {
	duplicate?: MemoryEntry;
	conflict?: MemoryEntry;
	temporary: boolean;
	pending: boolean;
	reason?: string;
}

async function evaluateDraft(store: MemoryStore, options: {
	category: MemoryCategory;
	draft: DraftContent;
	analysis: UserMemoryInstructionAnalysis;
	excludeConflictIds?: ReadonlySet<string>;
}): Promise<DraftEvaluation> {
	const comparable = await listComparable(store, options.category);
	const temporary = options.analysis.temporary || options.analysis.uncertain;
	const duplicate = findDuplicate(comparable, options.draft, options.category);
	const exclude = new Set(options.excludeConflictIds ?? []);
	if (duplicate) exclude.add(duplicate.id);
	const conflict = findConflict(comparable, options.draft, options.category, exclude);
	const pending = temporary || Boolean(conflict) || Boolean(duplicate && duplicate.status !== 'active');
	const reason = conflict ? 'conflict' : duplicate && duplicate.status !== 'active' ? 'existing-pending'
		: temporary ? 'uncertain' : undefined;
	return { duplicate, conflict, temporary, pending, ...(reason ? { reason } : {}) };
}

function pendingNotes(draft: DraftContent, conflict: boolean | undefined, reason: string | undefined, pendingReason?: string): string {
	const note = conflict ? '待确认：与现有有效记忆存在冲突。'
		: reason === 'existing-pending' ? '待确认：已有相同内容的待确认候选。'
			: pendingReason ?? '待确认：临时或尚不确定的要求不会直接生效。';
	return [draft.notes, formatSystemNote(note)].filter(Boolean).join('\n\n');
}

export interface MemoryCandidateSaveInput extends MemoryContentInput {
	category: MemoryCategory;
	source: MemorySourceRef;
	pending?: boolean;
	pendingStatus?: 'pending' | 'pending-validation';
	pendingReason?: string;
	supersedes?: string[];
}

/** 后台复盘等写入候选的共用保存逻辑：低把握先判定，去重、冲突进入待确认，同源不重复计数。 */
export async function saveMemoryCandidate(store: MemoryStore, input: MemoryCandidateSaveInput): Promise<{ entry: MemoryEntry; duplicate?: boolean; pending?: boolean; reason?: string }> {
	const source = sanitizeSourceRef(input.source);
	const draft: DraftContent = {
		title: textValue(input.title, 'title', 200),
		summary: textValue(input.summary, 'summary', 4_000),
		tags: listValue(input.tags, 'tags') ?? [],
		conditions: listValue(input.conditions, 'conditions') ?? [],
		experience: {
			success: textValue(input.experience?.success, 'experience.success'),
			steps: listValue(input.experience?.steps, 'experience.steps') ?? [],
		},
		failures: listValue(input.failures, 'failures') ?? [],
		result: textValue(input.result, 'result'),
		verification: textValue(input.verification, 'verification'),
		notes: textValue(input.notes, 'notes', 8_000),
	};
	if (!draft.title) throw new MemoryError('invalid', '请提供记忆标题。');
	if (!draft.summary) draft.summary = draft.title;
	const comparable = await listComparable(store, input.category);
	const duplicate = findDuplicate(comparable, draft, input.category);
	const exclude = new Set(input.supersedes ?? []);
	if (duplicate) exclude.add(duplicate.id);
	const conflict = findConflict(comparable, draft, input.category, exclude);
	const requestedPending = input.pending === true || input.pendingStatus !== undefined;
	const pendingStatus = input.pendingStatus ?? (input.pending ? 'pending' : undefined);
	if (duplicate) {
		const pending = duplicate.status !== 'active' || requestedPending || Boolean(conflict);
		if (!pending) {
			// 只有合格且直接生效的重复候选才可以累计到已有有效条目的有效证据上。
			const entry = await attachSource(store, duplicate, source);
			return { entry, duplicate: true };
		}
		if (duplicate.status !== 'active') {
			// 待确认候选之间可以保留新来源，但不会进入有效证据计数。
			const entry = await attachSource(store, duplicate, source);
			return { entry, duplicate: true, pending: true, reason: 'existing-pending' };
		}
		// 不合格/待验证重复候选不能把来源挂到有效条目上计证；保存为独立的待确认候选保留来源。
		const status = pendingStatus ?? 'pending';
		const notes = pendingNotes(draft, Boolean(conflict), conflict ? 'conflict' : status === 'pending-validation' ? 'uncertain' : undefined, input.pendingReason);
		const saved = await store.save({
			category: input.category,
			status,
			...contentInput({ ...draft, notes }),
			sources: [source],
			...(input.supersedes?.length ? { supersedes: input.supersedes } : {}),
		});
		return {
			entry: saved, duplicate: true, pending: true,
			reason: conflict ? 'conflict' : status === 'pending-validation' ? 'uncertain' : input.pendingReason ?? 'uncertain',
		};
	}
	const status = pendingStatus ?? (conflict ? 'pending' : undefined);
	const pending = Boolean(status);
	const notes = pending ? pendingNotes(draft, Boolean(conflict), conflict ? 'conflict' : status === 'pending-validation' ? 'uncertain' : undefined, input.pendingReason)
		: draft.notes;
	const saved = await store.save({
		category: input.category,
		status: status ?? 'active',
		...contentInput({ ...draft, notes }),
		sources: [source],
		...(input.supersedes?.length ? { supersedes: input.supersedes } : {}),
	});
	return { entry: saved, ...(pending ? { pending: true } : {}), ...(conflict ? { reason: 'conflict' } : pending ? { reason: 'uncertain' } : {}) };
}

async function loadTarget(store: MemoryStore, id: string): Promise<MemoryEntry> {
	const target = await store.get(id);
	if (!target) throw new MemoryError('not-found', '找不到指定的长期记忆。');
	if (target.status === 'deleted') throw new MemoryError('deleted', '已删除的记忆不能继续修改。');
	return target;
}

async function performRemember(
	store: MemoryStore,
	input: ExplicitMemoryWriteInput,
	instruction: string,
	source: MemorySourceRef,
	analysis: UserMemoryInstructionAnalysis,
): Promise<ExplicitMemoryWriteResult> {
	const category = input.category;
	if (category !== 'preference' && category !== 'decision') {
		throw new MemoryError('invalid', '明确写入只能保存持久偏好或项目决定。');
	}
	const anchor = requireAnchoredContent(input, instruction);
	const draft = readDraft(input);
	const evaluation = await evaluateDraft(store, { category, draft, analysis });
	const pending = evaluation.pending || anchor.pending;
	const reason = evaluation.reason ?? (anchor.pending ? 'content-uncertain' : undefined);
	if (evaluation.duplicate && evaluation.duplicate.status !== 'active') {
		const entry = await attachSource(store, evaluation.duplicate, source);
		return { action: 'remember', status: entry.status, id: entry.id, entry, duplicate: true, pending: true, reason: 'existing-pending', ...operationFields([entry]) };
	}
	if (evaluation.duplicate && !pending) {
		const entry = await attachSource(store, evaluation.duplicate, source);
		return {
			action: 'remember', status: entry.status, id: entry.id, entry, duplicate: true,
			...(reason ? { reason } : {}), ...operationFields([entry]),
		};
	}
	const notes = pending
		? pendingNotes(draft, Boolean(evaluation.conflict), reason)
		: draft.notes;
	const saved = await store.save({
		category,
		status: pending ? 'pending' : 'active',
		...contentInput({ ...draft, notes }),
		sources: [source],
	});
	return {
		action: 'remember', status: saved.status, id: saved.id, entry: saved,
		...(pending ? { pending: true } : {}),
		...(reason ? { reason } : {}), ...operationFields([saved]),
	};
}

async function performSupersede(
	store: MemoryStore,
	input: ExplicitMemoryWriteInput,
	instruction: string,
	source: MemorySourceRef,
	analysis: UserMemoryInstructionAnalysis,
	explicitCorrection: boolean,
): Promise<ExplicitMemoryWriteResult> {
	const ids = [...new Set([
		...(input.id ? [input.id] : []),
		...(input.replaces ?? []),
	])];
	if (!ids.length) throw new MemoryError('invalid', explicitCorrection ? '请指定要更正的记忆。' : '请指定要取代的记忆。');
	const targets: MemoryEntry[] = [];
	for (const id of ids) {
		const target = await loadTarget(store, id);
		if (!targetMatchesInstruction(target, instruction, { allowReplacement: true })) {
			throw new MemoryError('invalid', '当前用户指令没有指向要修改的这条记忆。');
		}
		targets.push(target);
	}
	const first = targets[0]!;
	if (targets.some(target => target.category !== first.category || !sameScope(target.scope, first.scope))) {
		throw new MemoryError('invalid', '只能取代同类同区的记忆。');
	}
	const category = input.category ?? first.category;
	if (category !== 'preference' && category !== 'decision') {
		throw new MemoryError('invalid', '明确写入只能保存持久偏好或项目决定。');
	}
	if (category !== first.category) throw new MemoryError('invalid', '更正时不能改变记忆类别。');
	const anchor = requireAnchoredContent(input, instruction, explicitCorrection ? first.title : undefined);
	const draft = readDraft(input, explicitCorrection ? first : undefined);
	const evaluation = await evaluateDraft(store, {
		category, draft, analysis,
		excludeConflictIds: new Set(targets.map(target => target.id)),
	});
	const action = explicitCorrection ? 'correct' : 'supersede';
	const targetIds = targets.map(target => target.id);
	await assertUniqueSupersedeTargets(store, targets, instruction, new Set(evaluation.duplicate ? [evaluation.duplicate.id] : []));
	const pending = evaluation.pending || anchor.pending;
	const reason = evaluation.reason ?? (anchor.pending ? 'content-uncertain' : undefined);
	if (evaluation.duplicate && evaluation.duplicate.status !== 'active') {
		const entry = await attachSource(store, evaluation.duplicate, source);
		return {
			action, status: entry.status, id: entry.id, entry, entries: targets,
			duplicate: true, pending: true, reason: 'existing-pending', ...operationFields([entry], entry.operationId),
		};
	}
	if (pending) {
		const notes = pendingNotes(draft, Boolean(evaluation.conflict), reason);
		const saved = await store.save({
			category, status: 'pending', ...contentInput({ ...draft, notes }), sources: [source], supersedes: targetIds,
		});
		return {
			action, status: saved.status, id: saved.id, entry: saved, entries: targets,
			pending: true, ...(reason ? { reason } : {}), ...operationFields([saved]),
		};
	}
	if (evaluation.duplicate) {
		const targetIdsExceptNew = targets.map(target => target.id).filter(id => id !== evaluation.duplicate!.id);
		if (!targetIdsExceptNew.length) {
			const entry = await attachSource(store, evaluation.duplicate, source);
			return { action, status: entry.status, id: entry.id, entry, entries: targets, duplicate: true, ...operationFields([entry]) };
		}
		const replaced = await store.supersedeMany(targetIdsExceptNew, evaluation.duplicate.id, {
			sources: [source], label: explicitCorrection ? '更正并取代记忆' : '取代记忆',
		});
		return { action, status: replaced.next.status, id: replaced.next.id, entry: replaced.next, entries: replaced.olds, duplicate: true, operationId: replaced.next.operationId, versions: Object.fromEntries([replaced.next, ...replaced.olds].map(item => [item.id, item.version])) };
	}
	const saveInput = {
		category, status: 'active' as const, ...contentInput(draft), sources: [source], supersedes: targetIds,
	};
	if (targetIds.length) {
		const replaced = await store.replace(targetIds, saveInput, { label: explicitCorrection ? '更正并取代记忆' : '取代记忆' });
		return { action, status: replaced.next.status, id: replaced.next.id, entry: replaced.next, entries: replaced.olds, operationId: replaced.next.operationId, versions: Object.fromEntries([replaced.next, ...replaced.olds].map(item => [item.id, item.version])) };
	}
	const saved = await store.save(saveInput);
	return { action, status: saved.status, id: saved.id, entry: saved, entries: targets, ...operationFields([saved]) };
}

function sameTargetScope(a: MemoryEntry['scope'], b: MemoryEntry['scope']): boolean {
	return a.kind === b.kind && (a.kind === 'global' || (b.kind === 'workspace' && a.workspaceId === b.workspaceId));
}

/** 不能唯一确定目标时拒绝改删；用户明确写出 ID 时直接放行。 */
async function assertUniqueTarget(store: MemoryStore, entry: MemoryEntry, instruction: string, allowReplacement: boolean): Promise<void> {
	if (targetMentionsId(entry, instruction)) return;
	const entries = await store.list({
		categories: [entry.category],
		statuses: ['active', 'disabled'],
	});
	const matches = entries.filter(other => sameTargetScope(other.scope, entry.scope)
		&& !targetMentionsId(other, instruction)
		&& targetMatchesInstruction(other, instruction, { allowReplacement }));
	if (matches.some(other => other.id !== entry.id)) {
		throw new MemoryError('invalid', '当前用户指令不能唯一确定要操作的记忆。');
	}
}

/** 排除目标本身与即将复用的重复条目后，指令不能同时指向其他未指定条目。 */
async function assertUniqueSupersedeTargets(store: MemoryStore, targets: readonly MemoryEntry[], instruction: string, excludeIds: ReadonlySet<string>): Promise<void> {
	const first = targets[0];
	if (!first || targets.some(target => targetMentionsId(target, instruction))) return;
	const entries = await store.list({
		categories: [first.category],
		statuses: ['active', 'disabled'],
	});
	const allowed = new Set([...targets.map(target => target.id), ...excludeIds]);
	const matches = entries.filter(other => sameTargetScope(other.scope, first.scope)
		&& !targetMentionsId(other, instruction)
		&& targetMatchesInstruction(other, instruction, { allowReplacement: true }));
	if (matches.some(other => !allowed.has(other.id))) {
		throw new MemoryError('invalid', '当前用户指令不能唯一确定要修改的记忆。');
	}
}

function isObjectlessUndoInstruction(instruction: string): boolean {
	let text = memoryDirectiveText(instruction).toLocaleLowerCase();
	text = text.replace(/(?:撤销|撤回|恢复|取消|刚才那条|刚才|刚刚|上一条|上条|上一次|上上次|最近一次|最近|最后一条|最后|这次|此次|一步|步骤|动作|操作|记忆|长期|偏好|决定|规则|条目|内容|变更|修改|写入|添加|更新|删除|记录|记住|记下|我的|我|的|了|吧|请|麻烦|帮我|帮忙|替我|一下|掉|这个|那个|这条|那条|该条|之前|上次|上回)/gu, ' ');
	return !text.replace(/[\s\p{P}\p{S}]+/gu, '');
}

async function performDisable(store: MemoryStore, input: ExplicitMemoryWriteInput, instruction: string): Promise<ExplicitMemoryWriteResult> {
	if (!input.id) throw new MemoryError('invalid', '请指定要停用的记忆。');
	const entry = await loadTarget(store, input.id);
	if (!targetMatchesInstruction(entry, instruction)) throw new MemoryError('invalid', '当前用户指令没有指向要停用的这条记忆。');
	await assertUniqueTarget(store, entry, instruction, false);
	if (entry.status === 'disabled') {
		return { action: 'disable', status: 'disabled', id: entry.id, entry, duplicate: true, ...operationFields([entry]) };
	}
	if (entry.status !== 'active') throw new MemoryError('invalid-transition', `当前状态 ${entry.status} 不能停用。`);
	const disabled = await store.disable(entry.id);
	return { action: 'disable', status: 'disabled', id: disabled.id, entry: disabled, ...operationFields([disabled]) };
}

async function performForget(store: MemoryStore, input: ExplicitMemoryWriteInput, instruction: string): Promise<ExplicitMemoryWriteResult> {
	if (!input.id) throw new MemoryError('invalid', '请指定要忘记的记忆。');
	const entry = await store.get(input.id);
	if (!entry) throw new MemoryError('not-found', '找不到指定的长期记忆。');
	if (!targetMatchesInstruction(entry, instruction)) throw new MemoryError('invalid', '当前用户指令没有指向要忘记的这条记忆。');
	await assertUniqueTarget(store, entry, instruction, false);
	if (entry.status === 'deleted') {
		return { action: 'forget', status: 'deleted', id: entry.id, entry, duplicate: true, ...operationFields([entry]) };
	}
	// 普通写入只能软删除并记录来源排除；彻底清除只允许记忆中心明确确认后直接调用存储层。
	await store.delete(entry.id);
	const deleted = await store.get(entry.id);
	const preview = await store.lastUndo();
	return { action: 'forget', status: 'deleted', id: entry.id, ...(deleted ? { entry: deleted } : {}), ...operationFields([deleted], preview?.operationId), ...(preview ? { versions: preview.versions } : {}) };
}

/**
 * 执行一次主 Agent 结构化记忆操作。调用方必须传入已提交会话记录中的真实用户指令与稳定来源；
 * 被召回内容、历史回放或模型自述不能作为授权依据。
 */
export async function performExplicitMemoryWrite(request: ExplicitMemoryWriteRequest): Promise<ExplicitMemoryWriteResult> {
	const { store, action } = request;
	if (!store) throw new MemoryError('invalid', '长期记忆存储不可用。');
	const instruction = typeof request.instruction === 'string' ? request.instruction : '';
	const analysis = analyzeUserMemoryInstruction(instruction);
	if (!actionAllowed(action, analysis)) {
		throw new MemoryError('invalid', '当前用户指令没有明确要求这项长期记忆操作。');
	}
	if (request.quote !== undefined) {
		const quote = textValue(request.quote, 'quote', 4_000);
		if (!quote || !quoteAppearsInInstruction(quote, instruction)) {
			throw new MemoryError('invalid', '引用片段必须来自当前用户的原始指令。');
		}
	}
	if ((action === 'disable' || action === 'forget' || action === 'undo') && (analysis.temporary || analysis.uncertain)) {
		throw new MemoryError('invalid', '临时或不确定的要求不能直接停用、删除或撤销记忆。');
	}
	const source = sanitizeSourceRef(request.source);
	if (request.now && !Number.isFinite(request.now())) throw new MemoryError('invalid', '记忆时间无效。');
	switch (action) {
		case 'remember':
			return performRemember(store, request, instruction, source, analysis);
		case 'correct':
			return performSupersede(store, request, instruction, source, analysis, true);
		case 'supersede':
			return performSupersede(store, request, instruction, source, analysis, false);
		case 'disable':
			return performDisable(store, request, instruction);
		case 'forget':
			return performForget(store, request, instruction);
		case 'undo': {
			const latest = await store.lastUndo();
			if (!latest || !latest.entries.some(entry => entry) ) throw new MemoryError('not-found', '没有可撤销的记忆操作。');
			if (!isObjectlessUndoInstruction(instruction)
				&& !latest.entries.some(entry => targetMatchesInstruction(entry, instruction))) {
				throw new MemoryError('invalid', '当前用户指令没有指向要撤销的这条记忆。');
			}
			// 撤销绑定最近一次操作编号与完成版本，并在存储层原子核对；模型不能指定任意旧操作。
			await store.undo({ operationId: latest.operationId, versions: latest.versions });
			return { action: 'undo', status: 'active', reason: 'undone', operationId: latest.operationId, versions: latest.versions };
		}
	}
}
