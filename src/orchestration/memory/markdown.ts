import { createHash } from 'node:crypto';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { assertCategoryScope, MEMORY_MARKER_KEY, MEMORY_MARKER_VERSION, validateEntryId, validateScope } from './paths';
import { evidenceKey, sanitizeSourceRef } from './sources';
import {
	MemoryError,
	type MemoryCategory,
	type MemoryEntry,
	type MemoryEvidence,
	type MemoryExperience,
	type MemoryScope,
	type MemoryStatus,
} from './types';

export type MemoryEntryContent = Omit<MemoryEntry, 'path' | 'fileHash' | 'coreHash'>;

const statuses: readonly MemoryStatus[] = ['pending', 'active', 'pending-validation', 'conflict', 'superseded', 'disabled', 'deleted', 'invalid'];
const categories: readonly MemoryCategory[] = ['preference', 'decision', 'experience'];
const knownHeadings = new Set(['摘要', '适用条件', '经验做法', '失败', '结果', '验证', '备注']);

export function sha256Text(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, fallback = ''): string {
	return typeof value === 'string' ? value : fallback;
}

function textList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const values: string[] = [];
	for (const item of value) {
		if (typeof item !== 'string') throw new MemoryError('invalid', '列表字段只能包含文本。');
		const trimmed = item.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		values.push(trimmed);
	}
	return values;
}

function timestamp(value: unknown, fallback: number, field: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new MemoryError('invalid', `记忆字段 ${field} 的时间无效。`);
	return value;
}

export function coreHashOf(content: Pick<MemoryEntryContent, 'experience' | 'failures' | 'result' | 'verification'>): string {
	return sha256Text(JSON.stringify([
		content.experience.success,
		content.experience.steps,
		content.failures,
		content.result,
		content.verification,
	]));
}

function parseScope(value: unknown): MemoryScope {
	if (!record(value)) throw new MemoryError('invalid', '记忆范围格式无效。');
	if (value.kind === 'global') return validateScope({ kind: 'global' });
	if (value.kind === 'workspace' && typeof value.workspaceId === 'string') {
		return validateScope({ kind: 'workspace', workspaceId: value.workspaceId });
	}
	throw new MemoryError('invalid', '记忆范围无效。');
}

function parseEvidenceList(value: unknown, now: number): MemoryEvidence[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new MemoryError('invalid', '记忆证据必须是列表。');
	const seen = new Set<string>();
	const evidence: MemoryEvidence[] = [];
	for (const item of value) {
		if (!record(item)) throw new MemoryError('invalid', '记忆证据格式无效。');
		const source = sanitizeSourceRef(item.source);
		const id = evidenceKey(source);
		if (seen.has(id)) continue;
		seen.add(id);
		const entry: MemoryEvidence = {
			id,
			source,
			active: item.active !== false,
			addedAt: timestamp(item.addedAt, now, 'evidence.addedAt'),
		};
		if (typeof item.withdrawnAt === 'number' && Number.isFinite(item.withdrawnAt)) entry.withdrawnAt = item.withdrawnAt;
		if (typeof item.withdrawnReason === 'string' && item.withdrawnReason.trim()) entry.withdrawnReason = item.withdrawnReason.trim();
		evidence.push(entry);
	}
	return evidence;
}

function parseFrontmatter(raw: string): { values: Record<string, unknown>; body: string } | undefined {
	const head = /^\uFEFF?---[ \t]*\r?\n/u.exec(raw);
	if (!head) return undefined;
	const rest = raw.slice(head[0].length);
	const closeMatch = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/mu.exec(rest);
	if (!closeMatch) throw new MemoryError('invalid', '记忆属性缺少结束行。');
	const yamlText = rest.slice(0, closeMatch.index);
	let values: unknown;
	try {
		values = parseYaml(yamlText);
	} catch {
		throw new MemoryError('invalid', '记忆属性格式无效。');
	}
	if (!record(values)) throw new MemoryError('invalid', '记忆属性必须为键值表。');
	return { values, body: rest.slice(closeMatch.index + closeMatch[0].length) };
}

interface SectionLine {
	heading: string;
	lines: string[];
}

function splitBody(body: string): { preamble: string[]; sections: SectionLine[] } {
	const preamble: string[] = [];
	const sections: SectionLine[] = [];
	let current: SectionLine | undefined;
	let rawRest = false;
	for (const line of body.replace(/\r\n?/gu, '\n').split('\n')) {
		const heading = rawRest ? null : /^##[ \t]+(.+?)[ \t]*$/u.exec(line);
		if (heading) {
			const name = heading[1]!.trim();
			current = { heading: name, lines: [] };
			sections.push(current);
			// 备注区段之后的全部内容原样保留，避免备注内自定义标题被误拆进其他字段。
			if (name === '备注') rawRest = true;
		} else if (current) {
			current.lines.push(line);
		} else {
			preamble.push(line);
		}
	}
	return { preamble, sections };
}

function nonEmptyLines(lines: string[]): string[] {
	return lines.map(line => line.trimEnd()).filter(line => line.trim());
}

function parseList(lines: string[]): string[] {
	return nonEmptyLines(lines).map(line => line.trim().replace(/^[-*+]\s+/u, '').trim()).filter(Boolean);
}

function parseSteps(lines: string[]): string[] {
	return nonEmptyLines(lines).map(line => line.trim().replace(/^(?:\d+[.)]|[-*+])\s+/u, '').trim()).filter(Boolean);
}

function parseExperience(lines: string[]): MemoryExperience {
	let success: string[] = [];
	let steps: string[] = [];
	let current: 'success' | 'steps' | 'head' = 'head';
	const head: string[] = [];
	for (const line of lines) {
		const heading = /^###[ \t]+(.+?)[ \t]*$/u.exec(line);
		if (heading) {
			const name = heading[1]!.trim();
			if (name === '成功') current = 'success';
			else if (name === '步骤') current = 'steps';
			else current = 'head';
			continue;
		}
		if (current === 'success') success.push(line);
		else if (current === 'steps') steps.push(line);
		else head.push(line);
	}
	return { success: success.join('\n').trim(), steps: parseSteps(steps) };
}

function trimOuterNewlines(value: string): string {
	return value.replace(/^\n+|\n+$/gu, '');
}

/** 解析记忆 Markdown；文件没有记忆标记时返回 undefined，标记损坏时抛出错误由调用方报告。 */
export function parseMemoryMarkdown(raw: string, now = Date.now()): MemoryEntryContent | undefined {
	const parsed = parseFrontmatter(raw);
	if (!parsed) return undefined;
	const { values, body } = parsed;
	if (!(MEMORY_MARKER_KEY in values)) return undefined;
	if (values[MEMORY_MARKER_KEY] !== MEMORY_MARKER_VERSION) throw new MemoryError('invalid', '记忆文件版本不受支持。');
	const id = validateEntryId(text(values.id));
	const category = values.category;
	if (typeof category !== 'string' || !categories.includes(category as MemoryCategory)) throw new MemoryError('invalid', '记忆类别无效。');
	const scope = parseScope(values.scope);
	assertCategoryScope(category as MemoryCategory, scope);
	const status = values.status;
	if (typeof status !== 'string' || !statuses.includes(status as MemoryStatus)) throw new MemoryError('invalid', '记忆状态无效。');
	const version = values.version;
	if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new MemoryError('invalid', '记忆版本无效。');
	const title = text(values.title).trim();
	if (!title) throw new MemoryError('invalid', '记忆标题不能为空。');
	const createdAt = timestamp(values.createdAt, now, 'createdAt');
	const updatedAt = timestamp(values.updatedAt, createdAt, 'updatedAt');
	if (updatedAt < createdAt) throw new MemoryError('invalid', '记忆更新时间早于创建时间。');
	const supersedes = textList(values.supersedes ?? []);
	const supersededBy = values.supersededBy === undefined ? undefined : text(values.supersededBy).trim();
	if (supersededBy !== undefined && !supersededBy) throw new MemoryError('invalid', '取代关系格式无效。');
	const pausedFrom = values.sourcePausedFrom;
	if (pausedFrom !== undefined && (typeof pausedFrom !== 'string' || !statuses.includes(pausedFrom as MemoryStatus))) {
		throw new MemoryError('invalid', '来源暂停状态无效。');
	}
	const disabledFrom = values.disabledFrom;
	if (disabledFrom !== undefined && (typeof disabledFrom !== 'string' || !statuses.includes(disabledFrom as MemoryStatus))) {
		throw new MemoryError('invalid', '停用前状态无效。');
	}

	const { preamble, sections } = splitBody(body);
	const fields = new Map<string, string[]>();
	const extraChunks: string[] = [];
	const preambleText = trimOuterNewlines(preamble.join('\n'));
	if (preambleText) extraChunks.push(preambleText);
	for (const section of sections) {
		if (knownHeadings.has(section.heading)) {
			if (fields.has(section.heading)) throw new MemoryError('invalid', `记忆正文包含重复区段：${section.heading}`);
			fields.set(section.heading, section.lines);
		} else {
			const chunk = trimOuterNewlines(`## ${section.heading}\n${section.lines.join('\n')}`);
			if (chunk) extraChunks.push(chunk);
		}
	}
	const notesSection = fields.get('备注') === undefined ? '' : trimOuterNewlines(fields.get('备注')!.join('\n'));
	const notes = [notesSection, ...extraChunks].filter(Boolean).join('\n\n');
	const experience = parseExperience(fields.get('经验做法') ?? []);
	const content: MemoryEntryContent = {
		id,
		version,
		category: category as MemoryCategory,
		scope,
		status: status as MemoryStatus,
		title,
		summary: (fields.get('摘要') ?? []).join('\n').trim(),
		tags: textList(values.tags ?? []),
		conditions: parseList(fields.get('适用条件') ?? []),
		experience,
		failures: parseList(fields.get('失败') ?? []),
		result: (fields.get('结果') ?? []).join('\n').trim(),
		verification: (fields.get('验证') ?? []).join('\n').trim(),
		evidence: parseEvidenceList(values.evidence, now),
		supersedes,
		notes,
		createdAt,
		updatedAt,
	};
	if (values.pinned === true) {
		if ((category as MemoryCategory) === 'experience') throw new MemoryError('invalid', '经验不能设为常驻。');
		content.pinned = true;
	}
	if (supersededBy) content.supersededBy = supersededBy;
	if (pausedFrom) content.sourcePausedFrom = pausedFrom as MemoryStatus;
	if (disabledFrom) content.disabledFrom = disabledFrom as MemoryStatus;
	return content;
}

function renderBody(content: MemoryEntryContent): string {
	const list = (items: string[]) => items.map(item => '- ' + item).join('\n');
	const steps = content.experience.steps.map((step, index) => `${index + 1}. ${step}`).join('\n');
	const blocks = [
		`## 摘要\n${content.summary}`,
		`## 适用条件\n${list(content.conditions)}`,
		`## 经验做法\n### 成功\n${content.experience.success}\n\n### 步骤\n${steps}`,
		`## 失败\n${list(content.failures)}`,
		`## 结果\n${content.result}`,
		`## 验证\n${content.verification}`,
	];
	blocks.push(`## 备注\n${content.notes.trimEnd()}`);
	return blocks.join('\n\n').trimEnd() + '\n';
}

/** 序列化完整记忆文件；所有用户可编辑内容都落在 Markdown 本体里。 */
export function serializeMemoryMarkdown(content: MemoryEntryContent): string {
	const attrs: Record<string, unknown> = {
		[MEMORY_MARKER_KEY]: MEMORY_MARKER_VERSION,
		id: content.id,
		category: content.category,
		scope: content.scope,
		status: content.status,
		version: content.version,
		title: content.title,
		tags: content.tags,
		evidence: content.evidence,
		supersedes: content.supersedes,
		createdAt: content.createdAt,
		updatedAt: content.updatedAt,
	};
	if (content.pinned) attrs.pinned = true;
	if (content.supersededBy) attrs.supersededBy = content.supersededBy;
	if (content.sourcePausedFrom) attrs.sourcePausedFrom = content.sourcePausedFrom;
	if (content.disabledFrom) attrs.disabledFrom = content.disabledFrom;
	const yaml = stringifyYaml(attrs, { lineWidth: 0 }).trimEnd();
	return `---\n${yaml}\n---\n${renderBody(content)}`;
}

/** 把解析结果补上位置与哈希，生成对外返回的条目。 */
export function completeEntry(content: MemoryEntryContent, path: string, fileHash: string): MemoryEntry {
	return { ...content, path, fileHash, coreHash: coreHashOf(content) };
}

export function cloneEntry(entry: MemoryEntry): MemoryEntry {
	return {
		...entry,
		scope: { ...entry.scope },
		tags: [...entry.tags],
		conditions: [...entry.conditions],
		experience: { success: entry.experience.success, steps: [...entry.experience.steps] },
		failures: [...entry.failures],
		evidence: entry.evidence.map(item => ({ ...item, source: { ...item.source } })),
		supersedes: [...entry.supersedes],
	};
}

export function entryContent(entry: MemoryEntry): MemoryEntryContent {
	const { path: _path, fileHash: _fileHash, coreHash: _coreHash, operationId: _operationId, ...content } = entry;
	return content;
}

/** 核心经验是否变化：变化后必须重新回到待验证状态。 */
export function coreChanged(before: MemoryEntryContent, after: MemoryEntryContent): boolean {
	return coreHashOf(before) !== coreHashOf(after);
}