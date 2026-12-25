import { createHash, randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import { readStoredJson, writeStoredText } from '../storage/jsonFile';
import { serializeStoredFile } from '../storage/serializedFile';
import { AnnotationFailure, type Annotation, type NewAnnotation } from './model';

const broken = () => new AnnotationFailure('annotations-unavailable');
/** 笔记保存之后再把批注写盘，并留出防抖 */
const writeDelayMs = 1500;
/** 编辑器改动后一直没有等到保存事件时，不再无限期等下去 */
const holdLimitMs = 30_000;

/** 旧记录缺少字段时按默认值补齐；认不出类型、所属笔记或原始引文的记录视为文件不合法。 */
function storedAnnotation(value: unknown, index: number): Annotation {
	const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
	const text = (field: string) => typeof raw[field] === 'string' ? raw[field] : undefined;
	const count = (field: string) => typeof raw[field] === 'number' && Number.isSafeInteger(raw[field]) && Number(raw[field]) >= 0
		? Number(raw[field]) : 0;
	const { kind } = raw;
	const path = text('path'), original = text('original');
	if ((kind !== 'comment' && kind !== 'remark') || !path || original === undefined) throw broken();
	return {
		id: text('id') || 'legacy-' + createHash('sha256').update(JSON.stringify([index, value])).digest('hex'), kind, path, original,
		...(raw.applied === true && { applied: true }),
		...(count('repeatCount') > 1 && { repeatCount: count('repeatCount') }),
		quote: text('quote') ?? original, plain: text('plain') ?? '',
		before: text('before') ?? '', after: text('after') ?? '',
		from: count('from'), to: count('to'), body: text('body') ?? '',
		createdAt: count('createdAt'), updatedAt: count('updatedAt') || count('createdAt'),
	};
}

function parseRecords(data: unknown): Annotation[] {
	if (data === undefined) return [];
	const stored = data && typeof data === 'object' ? data as { version?: unknown; annotations?: unknown } : undefined;
	if (!stored || (stored.version !== undefined && stored.version !== 1) || !Array.isArray(stored.annotations)) throw broken();
	const records = stored.annotations.map(storedAnnotation);
	if (new Set(records.map(item => item.id)).size !== records.length) throw broken();
	return records;
}

const same = (a?: Annotation, b?: Annotation) => JSON.stringify(a) === JSON.stringify(b);
const byId = (items: Annotation[]) => new Map(items.map(item => [item.id, item]));

/** 三方合并以本实例上次成功读写的快照为共同版本。缺少一条记录代表删除。 */
function merge(base: Annotation[], local: Annotation[], disk: Annotation[]) {
	const original = byId(base), ours = byId(local), theirs = byId(disk);
	const merged: Annotation[] = [];
	let conflict = false;
	for (const id of new Set([...theirs.keys(), ...ours.keys()])) {
		const previous = original.get(id), left = ours.get(id), right = theirs.get(id);
		if (same(left, previous)) {
			if (right) merged.push(right);
		} else if (same(right, previous) || same(left, right)) {
			if (left) merged.push(left);
		} else {
			// 两端同时编辑时保留两条。删除与编辑冲突时保留有内容的一端。
			conflict = true;
			if (left) merged.push(left);
			if (right) merged.push(left ? { ...right, id: randomUUID() } : right);
		}
	}
	return { merged, conflict };
}

export type AnnotationStorageIssue = 'annotations-write-failed' | 'annotations-conflict';

export function createAnnotationStore(path: string, notify?: (path: string) => void) {
	let records: Annotation[] = [];
	let state: 'idle' | 'ready' | 'broken' = 'idle';
	let loading: Promise<boolean> | undefined;
	let base: Annotation[] = [];
	let dirty = false;
	let revision = 0;
	const issues = new Set<(issue: AnnotationStorageIssue) => void>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const byPath = new Map<string, Annotation[]>();
	const unsaved = new Map<string, ReturnType<typeof setTimeout>>();

	const index = () => {
		byPath.clear();
		for (const record of records) {
			const group = byPath.get(record.path);
			if (group) group.push(record);
			else byPath.set(record.path, [record]);
		}
	};
	const writable = () => { if (state !== 'ready') throw broken(); };

	const load = (): Promise<boolean> => loading ??= (async () => {
		try {
			base = parseRecords(await readStoredJson(path));
			records = base.map(item => ({ ...item }));
			state = 'ready';
			index();
		} catch {
			state = 'broken';
			records = [];
			index();
		}
		return state === 'ready';
	})();

	function publish(next: Annotation[], conflict: boolean) {
		const affected = new Set<string>();
		const previous = byId(records);
		records = next.map((item, i) => {
			const existing = previous.get(item.id);
			previous.delete(item.id);
			if (existing && same(storedAnnotation(existing, i), item)) return existing;
			if (existing) affected.add(existing.path);
			affected.add(item.path);
			return { ...item };
		});
		for (const record of previous.values()) affected.add(record.path);
		index();
		for (const note of affected) notify?.(note);
		if (conflict) for (const report of issues) report('annotations-conflict');
	}

	async function persist() {
		if (!dirty || state !== 'ready') return;
		const retry = new Error('批注文件在写入期间发生变化。');
		for (let attempt = 0; attempt < 4; attempt++) {
			const data = await readStoredJson(path);
			if (data === undefined && base.length) throw broken();
			const disk = parseRecords(data);
			const started = revision;
			const local = records.map(storedAnnotation);
			const { merged, conflict } = merge(base, local, disk);
			if (JSON.stringify(merged) !== JSON.stringify(disk)) {
				const text = JSON.stringify({ version: 1, annotations: merged }, null, 2) + '\n';
				try {
					await writeStoredText(path, text, undefined, async () => {
						if (JSON.stringify(await readStoredJson(path)) !== JSON.stringify(data)) throw retry;
					});
				} catch (error) { if (error === retry) continue; throw error; }
			}
			base = merged;
			dirty = started !== revision;
			if (dirty) {
				// 写文件的等待期间仍可编辑，基于刚保存的快照继续合并这些新改动。
				const pending = merge(local, records.map(storedAnnotation), merged);
				publish(pending.merged, conflict || pending.conflict);
			} else publish(merged, conflict);
			return;
		}
		throw retry;
	}

	async function flush(): Promise<void> {
		try { await serializeStoredFile(path, persist); }
		catch (error) {
			for (const report of issues) report('annotations-write-failed');
			throw error;
		}
	}

	const commit = () => {
		writable();
		dirty = true;
		revision++;
		index();
		if (timer) clearTimeout(timer);
		// 有未保存改动的笔记，等笔记保存后再写盘。
		if (!unsaved.size) timer = setTimeout(() => void flush().catch(() => {}), writeDelayMs);
	};

	function hold(notePath: string) {
		const pending = unsaved.get(notePath);
		if (pending) clearTimeout(pending);
		unsaved.set(notePath, setTimeout(() => release(notePath), holdLimitMs));
		if (timer) clearTimeout(timer);
	}

	function release(notePath: string) {
		const pending = unsaved.get(notePath);
		if (pending) clearTimeout(pending);
		unsaved.delete(notePath);
		if (!unsaved.size && dirty) {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => void flush().catch(() => {}), writeDelayMs);
		}
	}

	return {
		load,
		flush,
		commit,
		onIssue(report: (issue: AnnotationStorageIssue) => void) {
			issues.add(report);
			return () => { issues.delete(report); };
		},
		get broken() { return state === 'broken'; },
		/** 是否已经读过文件（成功或失败） */
		get settled() { return state !== 'idle'; },
		all: () => records,
		recordsOf: (notePath: string) => byPath.get(notePath) ?? [],
		add(record: NewAnnotation): Annotation {
			writable();
			const now = Date.now();
			const added: Annotation = { ...record, id: randomUUID(), createdAt: now, updatedAt: now };
			records = [...records, added];
			commit();
			return added;
		},
		remove(removed: Annotation | readonly Annotation[]) {
			writable();
			const targets = new Set('id' in removed ? [removed] : removed);
			const remaining = records.filter(item => !targets.has(item));
			if (remaining.length === records.length) return false;
			records = remaining;
			commit();
			return true;
		},
		/** 按旧路径或旧目录前缀整组改路径；文件夹移动时每个子项都会再通知一次，重复执行结果相同。 */
		rename(oldPath: string, newPath: string): boolean {
			if (state !== 'ready') return false;
			const affected = records.filter(record => record.path === oldPath || record.path.startsWith(oldPath + '/'));
			if (!affected.length) return false;
			for (const record of affected) record.path = newPath + record.path.slice(oldPath.length);
			commit();
			return true;
		},
	/** 编辑器里有未保存的改动：这段时间内的批注改动等笔记保存后再写盘。 */
		hold(notePath: string) { hold(notePath); },
		release,
		dispose() {
			issues.clear();
			if (timer) clearTimeout(timer);
			for (const pending of unsaved.values()) clearTimeout(pending);
			unsaved.clear();
		},
	};
}

export type AnnotationStore = ReturnType<typeof createAnnotationStore>;
