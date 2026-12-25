import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ensureStoredDirectory, readStoredJson, writeStoredText } from '../storage/jsonFile';
import { scribeDataRoot } from '../storage/paths';
import { novelFingerprint } from './format/schema';

export type FileText = string | null;

/** A missing note and a real empty note are different. The host must compare again AT the write. */
export interface NovelDrive {
	paths(): string[];
	exists(path: string): boolean;
	read(path: string): Promise<FileText>;
	mkdir(path: string): Promise<void>;
	change(path: string, before: FileText, after: FileText): Promise<void>;
	move(path: string, to: string, before: string): Promise<void>;
}

export interface PrivateSlot {
	read(): Promise<unknown>;
	save(data: unknown): Promise<void>;
}

export type PrivateSection = 'desk' | 'journal' | 'recovery';
export type NovelStorage = (root: string, id: string, section: PrivateSection) => PrivateSlot;

function revision(record: unknown): string | undefined {
	if (record === undefined) return;
	if (record && typeof record === 'object' && 'revision' in record && typeof record.revision === 'string'
		&& 'version' in record && record.version === 1 && 'data' in record) return record.revision;
	throw new Error('无法识别小说私有数据的版本，未覆盖原文件。');
}

/** Keep unaccepted material out of Markdown files, the public history and the embedding source set. */
export function novelStorage(vaultRoot: string): NovelStorage {
	const root = scribeDataRoot(vaultRoot);
	const folder = join(root, 'novels');
	return (path, id, section) => {
		// A copied book can share every Snowflake ID. A copy must not inherit prompts or undo privileges.
		const directory = join(folder, novelFingerprint(JSON.stringify([path, id])));
		const file = join(directory, section + '.json');
		let expected: string | undefined;
		const prepare = async () => {
			for (const item of [root, folder, directory]) await ensureStoredDirectory(item);
		};
		return {
			async read() {
				await prepare();
				const state = await readStoredJson(file);
				expected = revision(state);
				return state && typeof state === 'object' && 'data' in state ? state.data : undefined;
			},
			async save(data) {
				await prepare();
				const next = randomUUID();
				const content = JSON.stringify({version: 1, revision: next, data});
				await writeStoredText(file, content, undefined, async () => {
					if (revision(await readStoredJson(file)) !== expected) throw new Error('其他窗口或设备已修改本书记录，请重新打开工作台。');
				});
				expected = next;
			},
		};
	};
}

/** Serialize Vault and private journal publication for this window. Never strand queued saves after a failure. */
export class NovelQueue {
	private tail = Promise.resolve();

	run<T>(task: () => Promise<T>): Promise<T> {
		const next = this.tail.then(task);
		this.tail = next.then(() => {}, () => {});
		return next;
	}
}
