import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { MemoryDrive, MemoryFileText } from '../drive';
import { createMemoryJournalStore } from '../journal';
import { MemoryError, MemoryConflictError, type MemorySourceRef } from '../types';
import type { MemoryStore } from '../store';

export interface DriveWrite {
	path: string;
	before: MemoryFileText;
	after: MemoryFileText;
	number: number;
}

export function memoryDrive(initial: Record<string, string> = {}) {
	const files = new Map(Object.entries(initial));
	const folders = new Set<string>();
	const events: DriveWrite[] = [];
	let onWrite: ((write: DriveWrite) => void) | undefined;
	const current = (path: string) => files.get(path) ?? null;
	const drive: MemoryDrive = {
		async listMarkdown(folder) {
			return [...files.keys()].filter(path => path.endsWith('.md') && path.startsWith(folder + '/')).sort();
		},
		async exists(path) {
			return files.has(path) || folders.has(path);
		},
		async read(path) {
			return current(path);
		},
		async mkdir(path) {
			folders.add(path);
		},
		async change(path, before, after) {
			const write = { path, before, after, number: events.length + 1 };
			events.push(write);
			onWrite?.(write);
			if (current(path) !== before) throw new MemoryConflictError('测试驱动：内容与预期不一致。', { path });
			if (after === null) files.delete(path);
			else files.set(path, after);
		},
		async move(path, to, before) {
			if (current(path) !== before) throw new MemoryConflictError('测试驱动：源内容与预期不一致。', { path });
			if (files.has(to)) throw new MemoryConflictError('测试驱动：目标已存在。', { path: to });
			files.set(to, before);
			files.delete(path);
		},
	};
	return {
		drive,
		files,
		folders,
		events,
		journal: createMemoryJournalStore(),
		setOnWrite(hook: ((write: DriveWrite) => void) | undefined) {
			onWrite = hook;
		},
	};
}

export async function tempVault(t: TestContext) {
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-')));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

export function source(id: string, overrides: Partial<MemorySourceRef> = {}): MemorySourceRef {
	return {
		kind: 'message',
		conversationId: 'conv-' + id,
		taskId: 'task-' + id,
		messageId: 'msg-' + id,
		sourceVersion: 'version-' + id,
		branch: 'branch-' + id,
		...overrides,
	};
}

export async function rejectsMemory(promise: Promise<unknown>, code: MemoryError['code']): Promise<void> {
	await assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof MemoryError, '应抛出记忆错误');
		assert.equal(error.code, code);
		return true;
	});
}
/** 绑定最近一次操作编号与版本执行撤销；旧的无参数撤销已禁止。 */
export async function undoLast(store: Pick<MemoryStore, 'lastUndo' | 'undo'>): Promise<void> {
	const preview = await store.lastUndo();
	assert.ok(preview, '应存在可撤销操作');
	await store.undo({ operationId: preview.operationId, versions: preview.versions });
}
