import { randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import { readStoredJson, writeStoredJson } from '../storage/jsonFile';
import { AnnotationFailure, type Annotation, type NewAnnotation } from './model';

const broken = () => new AnnotationFailure('annotations-unavailable');
/** 笔记保存之后再把批注写盘，并留出防抖 */
const writeDelayMs = 1500;
/** 编辑器改动后一直没有等到保存事件时，不再无限期等下去 */
const holdLimitMs = 30_000;

/** 旧记录缺少字段时按默认值补齐；认不出类型、所属笔记或原始引文的记录视为文件不合法。 */
function storedAnnotation(value: unknown): Annotation {
	const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
	const text = (field: string) => typeof raw[field] === 'string' ? raw[field] : undefined;
	const count = (field: string) => typeof raw[field] === 'number' && Number.isSafeInteger(raw[field]) && Number(raw[field]) >= 0
		? Number(raw[field]) : 0;
	const { kind } = raw;
	const path = text('path'), original = text('original');
	if ((kind !== 'comment' && kind !== 'remark') || !path || original === undefined) throw broken();
	return {
		id: text('id') || randomUUID(), kind, path, original,
		...(raw.applied === true && { applied: true }),
		...(count('repeatCount') > 1 && { repeatCount: count('repeatCount') }),
		quote: text('quote') ?? original, plain: text('plain') ?? '',
		before: text('before') ?? '', after: text('after') ?? '',
		from: count('from'), to: count('to'), body: text('body') ?? '',
		createdAt: count('createdAt'), updatedAt: count('updatedAt') || count('createdAt'),
	};
}

export function createAnnotationStore(path: string) {
	let records: Annotation[] = [];
	let state: 'idle' | 'ready' | 'broken' = 'idle';
	let loading: Promise<boolean> | undefined;
	let persisted = '';
	let dirty = false;
	let writes: Promise<void> = Promise.resolve();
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
	const serialized = () => JSON.stringify({ version: 1, annotations: records.map(({ lost, fuzzy, ...stored }) => stored) });
	const writable = () => { if (state !== 'ready') throw broken(); };

	const load = (): Promise<boolean> => loading ??= (async () => {
		try {
			const data = await readStoredJson(path);
			if (data === undefined) state = 'ready';
			else {
				const stored = data && typeof data === 'object' ? data as { version?: unknown; annotations?: unknown } : undefined;
				if (!stored || (stored.version !== undefined && stored.version !== 1) || !Array.isArray(stored.annotations)) throw broken();
				records = stored.annotations.map(storedAnnotation);
				state = 'ready';
			}
			index();
			persisted = serialized();
		} catch {
			state = 'broken';
			records = [];
			index();
		}
		return state === 'ready';
	})();

	function flush(): Promise<void> {
		const result = writes.then(async () => {
			if (!dirty || state !== 'ready') return;
			const data = { version: 1, annotations: records.map(({ lost, fuzzy, ...stored }) => stored) };
			const text = JSON.stringify(data);
			dirty = false;
			if (text === persisted) return;
			try { await writeStoredJson(path, data); }
			catch (error) { dirty = true; throw error; }
			persisted = text;
		});
		writes = result.catch(() => {});
		return result;
	}

	const commit = () => {
		writable();
		dirty = true;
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
			if (timer) clearTimeout(timer);
			for (const pending of unsaved.values()) clearTimeout(pending);
			unsaved.clear();
		},
	};
}

export type AnnotationStore = ReturnType<typeof createAnnotationStore>;
