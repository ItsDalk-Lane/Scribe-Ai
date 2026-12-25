import assert from 'node:assert/strict';
import type { NovelStorage, NovelDrive, PrivateSection, FileText } from '../storage';
import { createNovelProject } from '../format';
import { fromFiles } from '../library';

export function testBook(root = '作品/逆时钟楼', title = '逆时钟楼') {
	const {files} = createNovelProject(root, title, 'book-100');
	return fromFiles(root, files);
}

export function memoryDrive(source: ReadonlyMap<string, string> = new Map()) {
	const files = new Map(source);
	const directories = new Set<string>();
	const storage: Partial<Record<PrivateSection, unknown>> = {};
	let writes = 0, publications = 0, failAt = 0, failSaveAt = 0;
	const store: NovelStorage = (_path, _id, section) => ({
		read: async () => structuredClone(storage[section]),
		async save(data) {
			if (++publications === failSaveAt) throw new Error('simulated disk failure');
			storage[section] = structuredClone(data);
		},
	});
	const current = (path: string) => files.get(path) ?? null;
	const check = (path: string, before: FileText) => {
		if (++writes === failAt) throw new Error('simulated interruption');
		assert.equal(current(path), before, 'refuse overwrite ' + path);
	};
	const drive: NovelDrive = {
		paths: () => Array.from(files.keys()).filter(path => path.endsWith('.md')),
		exists: path => files.has(path) || directories.has(path),
		read: async path => current(path),
		async mkdir(path) { directories.add(path); },
		async change(path, before, after) {
			check(path, before);
			if (after !== null) files.set(path, after);
			else files.delete(path);
		},
		async move(path, to, before) {
			check(path, before);
			assert.equal(current(to), null);
			files.set(to, before);
			files.delete(path);
		},
	};
	return {files, drive, store, writes: () => writes, failWrite: (n: number) => {failAt = n;},
		failPublish: (n: number) => {failSaveAt = n;}, storage};
}
