import { strict as assert } from 'node:assert';
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App, EditorTransaction } from 'obsidian';
import { bookRoots, createBook, exportManuscript, readBook } from '../../../../orchestration/novel/library';
import { createNovelDrive } from '..';

type LocalFile = {path: string; extension: string; stat: {mtime: number; size: number}};

/** Only the API subset the workbench uses. The Vault, its recycle bin and all links are disposable. */
async function environment(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), 'scribe-book-'));
	t.after(() => rm(dir, {recursive: true, force: true}));
	const root = join(dir, '库');
	await mkdir(root);
	const files = new Map<string, LocalFile>();
	const folders = new Set<string>();
	const leaves: {view: ReturnType<typeof editor>}[] = [];
	const calls = {reads: 0, transactions: 0, saves: 0, process: 0, trash: 0, localTrash: 0, moves: 0};
	const overrides: {beforeProcess?: () => Promise<void>; trashSystem?: () => Promise<boolean>} = {};
	const abs = (p: string) => join(root, p);
	const disk = (p: string) => readFile(abs(p), 'utf8');

	async function track(path: string) {
		const s = await stat(abs(path));
		const file = files.get(path) ?? {path, extension: path.split('.').pop()!, stat: {size: 0, mtime: 0}};
		file.stat = {size: s.size, mtime: s.mtimeMs};
		files.set(path, file);
		return file;
	}
	function editor(file: LocalFile, value: string, data: string) {
		return {
			file, data, getMode: () => 'source',
			editor: {
				getValue: () => value, type: (s: string) => value = s,
				offsetToPos: (offset: number) => ({line: 0, ch: offset}),
				transaction(tx: EditorTransaction) {
					const change = tx.changes![0]!;
					assert.equal(tx.changes!.length, 1);
					value = value.slice(0, change.from.ch) + change.text + value.slice(change.to!.ch);
					calls.transactions++;
				},
			},
			async save() {
				calls.saves++;
				await writeFile(abs(file.path), value);
				this.data = value;
				await track(file.path);
			},
		};
	}
	const vault = {
		configDir: '配置',
		adapter: {
			getBasePath: () => root,
			async trashSystem(path: string) {
				calls.trash++;
				if (overrides.trashSystem) return overrides.trashSystem();
				await rename(abs(path), join(dir, '回收站'));
				files.delete(path);
				return true;
			},
			async trashLocal(path: string) {
				calls.localTrash++;
				await mkdir(abs('.trash'), {recursive: true});
				await rename(abs(path), abs('.trash/' + path));
				files.delete(path);
			},
		},
		getFileByPath: (path: string) => files.get(path) ?? null,
		getAbstractFileByPath: (path: string) => files.get(path) ?? (folders.has(path) ? {path} : null),
		getMarkdownFiles: () => [...files.values()].filter(f => f.extension === 'md'),
		async createFolder(path: string) { await mkdir(abs(path)); folders.add(path); },
		async create(path: string, value: string) {
			await writeFile(abs(path), value, {flag: 'wx'});
			return track(path);
		},
		read(file: LocalFile) { calls.reads++; return disk(file.path); },
		async process(file: LocalFile, apply: (s: string) => string) {
			calls.process++;
			await overrides.beforeProcess?.();
			const post = apply(await disk(file.path));
			await writeFile(abs(file.path), post);
			await track(file.path);
			return post;
		},
		async rename(file: LocalFile, path: string) {
			calls.moves++;
			await rename(abs(file.path), abs(path));
			files.delete(file.path);
			file.path = path;
			files.set(path, file);
		},
	};
	const app = {vault, workspace: {getLeavesOfType: () => leaves}} as unknown as App;
	return {dir, drive: createNovelDrive(app), calls, overrides, disk, abs, files, leaves, track,
		open(this: void, path: string, value: string, data = value) {
			const view = editor(files.get(path)!, value, data);
			leaves.push({view});
			return view;
		}};
}

void test('在临时库创建完整项目，二次打开复用缓存，导出稿件不会被识别为新书', async t => {
	const {drive, calls, disk} = await environment(t);
	const root = '作品/逆时钟楼';
	await createBook(drive, root, '逆时钟楼');
	assert.deepEqual(bookRoots(drive), [root]);
	const first = await readBook(drive, root);
	assert.equal(first.book.title, '逆时钟楼');
	const count = calls.reads;
	assert.ok(count > 0);
	assert.equal(await readBook(drive, root, first), first);
	assert.equal(calls.reads, count);
	await exportManuscript(drive, first.book, 'txt', '稿件/小说.txt');
	assert.ok((await disk('稿件/小说.txt')).startsWith('逆时钟楼\n'));
	assert.deepEqual(bookRoots(drive), [root]);
});

void test('递归建立项目目录，精确区分空笔记、缺失、目录、大小写和非 Markdown 产物', async t => {
	const {drive, calls, disk} = await environment(t);
	const path = '小说/章节/首章.md';
	assert.equal(await drive.read(path), null);
	await drive.change(path, null, '');
	assert.ok(drive.exists('小说/章节'));
	assert.ok(drive.exists(path));
	assert.ok(!drive.exists('小说/章节/首章.MD'));
	assert.equal(await drive.read(path), '');
	assert.equal(await drive.read(path), '');
	assert.equal(calls.reads, 1);
	await drive.change('小说/角色/总览.base', null, 'views: []');
	await drive.change('导出/小说.txt', null, '预览');
	assert.equal(await disk('导出/小说.txt'), '预览');
	assert.deepEqual(drive.paths(), [path]);
	await assert.rejects(drive.change(path, null, '冲突'));
	await assert.rejects(drive.change('小说/章节', null, '冲突'));
	await drive.change(path, '', '手写');
	assert.equal(await disk(path), '手写');
	assert.equal(calls.process, 1);
});

void test('关闭的笔记须在宿主处理回调中复核，写入排队时新打开的编辑器阻断双通道写入', async t => {
	const {drive, disk, overrides, abs, open} = await environment(t);
	const path = '旧章.md';
	await drive.change(path, null, '版本一');
	overrides.beforeProcess = () => writeFile(abs(path), '他处修改');
	await assert.rejects(drive.change(path, '版本一', '版本二'));
	assert.equal(await disk(path), '他处修改');
	overrides.beforeProcess = () => { open(path, '他处修改'); return Promise.resolve(); };
	await assert.rejects(drive.change(path, '他处修改', '版本二'));
	assert.equal(await disk(path), '他处修改');
});

void test('编辑缓冲区优先，单次事务保存后复核；不同窗口出现不同内容时拒绝修改', async t => {
	const {drive, open, calls, disk} = await environment(t);
	const path = '林舟.md';
	await drive.change(path, null, '表');
	const first = open(path, '怀表🕰️。', '表');
	assert.equal(await drive.read(path), '怀表🕰️。');
	await assert.rejects(drive.change(path, '表', '已过期'));
	await drive.change(path, '怀表🕰️。', '怀表🕐。');
	assert.equal(calls.transactions, 1);
	assert.equal(calls.saves, 1);
	assert.equal(calls.process, 0);
	assert.equal(first.editor.getValue(), '怀表🕐。');
	assert.equal(await disk(path), '怀表🕐。');
	open(path, '第二个窗口');
	await assert.rejects(drive.read(path));
	await assert.rejects(drive.change(path, '怀表🕐。', '不要覆盖'));
	await assert.rejects(drive.move(path, '配角.md', '怀表🕐。'));
	assert.equal(calls.transactions, 1);
});

void test('编辑器保留未保存文本时，外部改写原文件应阻止覆盖', async t => {
	const {drive, abs, open, disk} = await environment(t);
	const path = '一章.md';
	await drive.change(path, null, '甲');
	open(path, '本地草稿', '甲');
	assert.equal(await drive.read(path), '本地草稿');
	await writeFile(abs(path), '外部草稿');
	await assert.rejects(drive.change(path, '本地草稿', '修改'));
	assert.equal(await disk(path), '外部草稿');
});

void test('本地改名与回收不会覆盖目标，保留未落盘的正文', async t => {
	const {drive, open, calls, disk, dir} = await environment(t);
	await drive.change('草稿.md', null, 'A');
	await drive.change('第一卷/开场.md', null, 'B');
	open('草稿.md', '作者刚写完', 'A');
	await assert.rejects(drive.move('草稿.md', '第一卷/开场.md', '作者刚写完'));
	await drive.move('草稿.md', '第二卷/开场.md', '作者刚写完');
	assert.equal(await disk('第二卷/开场.md'), '作者刚写完');
	assert.equal(await drive.read('草稿.md'), null);
	assert.equal(calls.moves, 1);
	await assert.rejects(drive.change('第二卷/开场.md', 'A', null));
	await drive.change('第二卷/开场.md', '作者刚写完', null);
	assert.equal(calls.trash, 1);
	assert.equal(calls.localTrash, 0);
	assert.equal(await readFile(join(dir, '回收站'), 'utf8'), '作者刚写完');
	assert.equal(await drive.read('第二卷/开场.md'), null);
});

void test('系统回收站不可用时，先保存编辑中的正文再移到库内回收站', async t => {
	const {drive, open, calls, disk, overrides} = await environment(t);
	await drive.change('章.md', null, '原文');
	open('章.md', '新稿', '原文');
	overrides.trashSystem = async () => false;
	await drive.change('章.md', '新稿', null);
	assert.equal(calls.trash, 1);
	assert.equal(calls.localTrash, 1);
	assert.equal(await disk('.trash/章.md'), '新稿');
	assert.equal(await drive.read('章.md'), null);
});

void test('系统回收异常或等待时原文发生变化，不继续移除文件', async t => {
	const {drive, abs, calls, disk, overrides, open} = await environment(t);
	const path = '章.md';
	await drive.change(path, null, '原文');
	overrides.trashSystem = async () => { throw new Error('系统回收失败'); };
	await assert.rejects(drive.change(path, '原文', null), /系统回收失败/u);
	assert.equal(await disk(path), '原文');
	overrides.trashSystem = async () => { await writeFile(abs(path), '外部修改'); return false; };
	await assert.rejects(drive.change(path, '原文', null), /笔记已变动/u);
	assert.equal(await disk(path), '外部修改');
	const view = open(path, '外部修改');
	overrides.trashSystem = async () => { view.editor.type('新草稿'); return false; };
	await assert.rejects(drive.change(path, '外部修改', null), /笔记已变动/u);
	assert.equal(view.editor.getValue(), '新草稿');
	assert.equal(await disk(path), '外部修改');
	assert.equal(calls.localTrash, 0);
});

void test('拒绝隐藏目录、配置目录、越界目标、目录链接和普通硬链接', async t => {
	const {drive, dir, abs, track, calls} = await environment(t);
	for (const path of ['配置/私有.md', '.hidden/个人.md', 'x/../秘密.md', 'folder//a.md', '/root.md', 'a.js']) {
		await assert.rejects(drive.change(path, null, 'X'));
	}
	await drive.change('普通.md', null, 'A');
	await link(abs('普通.md'), abs('另一个.md'));
	await assert.rejects(drive.read('普通.md'));
	await assert.rejects(drive.change('普通.md', 'A', 'B'));
	await mkdir(join(dir, '外部'));
	await writeFile(join(dir, '外部', '不读.md'), '外部内容');
	await symlink(join(dir, '外部'), abs('链接'), 'junction');
	await track('链接/不读.md');
	await assert.rejects(drive.read('链接/不读.md'));
	await assert.rejects(drive.change('链接/新建.md', null, '不要写出'));
	assert.equal(calls.reads, 0);
});
