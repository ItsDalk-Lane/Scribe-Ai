import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
	createFileMemoryJournal,
	createMemoryFileDrive,
	createMemoryVaultDrive,
	memoryIndexExclusion,
	normalizeWorkspacePath,
	openMemoryStore,
	shouldExcludeMemoryFromNoteIndex,
	workspaceScopeId,
	type MemoryVaultLike,
} from '..';
import { MEMORY_PRIVATE_DIRECTORY } from '../paths';
import { rejectsMemory, undoLast } from './helpers';

void test('工作区范围 ID 规范化且不泄露真实路径', () => {
	const a = workspaceScopeId('/Users/Alice/Projects/示例/');
	const b = workspaceScopeId('/Users/Alice/Projects/示例');
	const c = workspaceScopeId('/Users/Alice/Projects/示例/.');
	const d = workspaceScopeId('\\Users\\Alice\\Projects\\示例');
	assert.equal(a, b);
	assert.equal(a, c);
	assert.equal(a, d);
	assert.notEqual(a, workspaceScopeId('/Users/Alice/Projects/另一个'));
	assert.match(a, /^ws-[a-f0-9]{32}$/u);
	assert.ok(!a.includes('Alice') && !a.includes('示例'));
	assert.equal(normalizeWorkspacePath('/a/b/'), '/a/b');
	assert.throws(() => normalizeWorkspacePath(''));
});

void test('知识库笔记索引排除判定覆盖记忆根目录、隐藏与私有元数据', () => {
	const root = 'Scribe 记忆/规则.md';
	assert.equal(shouldExcludeMemoryFromNoteIndex(root), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('Scribe 记忆'), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('Scribe 记忆/工作区/ws-0123456789abcdef0123456789abcdef/决定.md'), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex(`${MEMORY_PRIVATE_DIRECTORY}/state.json`), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('.config/plugins/x.md'), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('普通笔记/索引.md'), false);
	assert.equal(shouldExcludeMemoryFromNoteIndex('Scribe 记忆副本/笔记.md'), false);
	assert.equal(shouldExcludeMemoryFromNoteIndex('../escape.md'), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('自定义记忆/条目.md', { memoryRoot: '自定义记忆' }), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('普通.md', { memoryRoot: '自定义记忆' }), false);
	const rules = memoryIndexExclusion({ memoryRoot: '自定义记忆' });
	assert.deepEqual(rules.excludeDirectories, ['自定义记忆', MEMORY_PRIVATE_DIRECTORY]);
	assert.equal(rules.isExcluded('自定义记忆/a.md'), true);
});

async function vaultEnvironment(t: TestContext) {
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-vault-')));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const root = join(directory, '库');
	await mkdir(root);
	const files = new Map<string, { path: string; extension?: string }>();
	const folders = new Set<string>();
	const hooks: { beforeProcess?: () => Promise<void> } = {};
	const calls = { removes: 0, trashes: 0 };
	const abs = (path: string) => join(root, path);
	const vault: MemoryVaultLike = {
		configDir: '配置',
		adapter: {
			getBasePath: () => root,
			remove: async (path: string) => {
				calls.removes++;
				await rm(abs(path));
				files.delete(path);
			},
		},
		getMarkdownFiles: () => [...files.values()],
		getFileByPath: path => files.get(path) ?? null,
		getAbstractFileByPath: path => files.get(path) ?? (folders.has(path) ? { path } : null),
		async read(file) {
			return readFile(abs(file.path), 'utf8');
		},
		async create(path, data) {
			await mkdir(dirname(abs(path)), { recursive: true });
			await writeFile(abs(path), data, { flag: 'wx' });
			const file = { path, extension: 'md' };
			files.set(path, file);
			return file;
		},
		async createFolder(path) {
			await mkdir(abs(path), { recursive: false });
			folders.add(path);
		},
		async process(file, apply) {
			await hooks.beforeProcess?.();
			const current = await readFile(abs(file.path), 'utf8');
			const post = apply(current);
			await writeFile(abs(file.path), post);
			return post;
		},
		async rename(file, path) {
			await mkdir(dirname(abs(path)), { recursive: true });
			await (await import('node:fs/promises')).rename(abs(file.path), abs(path));
			files.delete(file.path);
			file.path = path;
			files.set(path, file);
		},
		async trash(file, system) {
			calls.trashes++;
			assert.equal(system, true);
			await (await import('node:fs/promises')).rename(abs(file.path), join(directory, '回收站'));
			files.delete(file.path);
		},
	};
	return { directory, root, files, folders, hooks, calls, abs, drive: createMemoryVaultDrive(vault) };
}

void test('Obsidian Vault 适配：读写、条件更新、冲突、移动与安全边界', async t => {
	const env = await vaultEnvironment(t);
	const path = 'Scribe 记忆/偏好/测试.md';
	await env.drive.change(path, null, '第一版');
	assert.equal(await env.drive.read(path), '第一版');
	assert.deepEqual(await env.drive.listMarkdown('Scribe 记忆'), [path]);
	await env.drive.change(path, '第一版', '第二版');
	assert.equal(await env.drive.read(path), '第二版');
	await rejectsMemory(env.drive.change(path, '第一版', '第三版'), 'conflict');
	// 宿主处理器内再次核对
	env.hooks.beforeProcess = () => writeFile(env.abs(path), '外部写入');
	await rejectsMemory(env.drive.change(path, '第二版', '第四版'), 'conflict');
	assert.equal(await env.drive.read(path), '外部写入');
	env.hooks.beforeProcess = undefined;
	// 移动与不存在目标
	await env.drive.move(path, 'Scribe 记忆/偏好/改名.md', '外部写入');
	assert.equal(await env.drive.read(path), null);
	assert.equal(await env.drive.read('Scribe 记忆/偏好/改名.md'), '外部写入');
	await writeFile(env.abs('已有.md'), '普通');
	env.files.set('已有.md', { path: '已有.md', extension: 'md' });
	await rejectsMemory(env.drive.move('Scribe 记忆/偏好/改名.md', '已有.md', '外部写入'), 'conflict');
	// 拒绝隐藏文件、配置目录与普通文件覆盖
	for (const bad of ['配置/a.md', '.hidden/a.md', '../escape.md', '/绝对.md', 'a.txt']) {
		await rejectsMemory(env.drive.change(bad, null, 'X'), 'unsafe-path');
	}
	await rejectsMemory(env.drive.change('已有.md', null, '覆盖'), 'conflict');
	assert.equal(await readFile(env.abs('已有.md'), 'utf8'), '普通');
	// 链接与硬链接
	await mkdir(join(env.directory, '外部'));
	await writeFile(join(env.directory, '外部', 'a.md'), '外部内容');
	await symlink(join(env.directory, '外部'), env.abs('Scribe 记忆/链接'), 'junction');
	env.files.set('Scribe 记忆/链接/a.md', { path: 'Scribe 记忆/链接/a.md', extension: 'md' });
	await rejectsMemory(env.drive.read('Scribe 记忆/链接/a.md'), 'unsafe-path');
	await rejectsMemory(env.drive.change('Scribe 记忆/链接/新.md', null, '不要写出'), 'unsafe-path');
	const hard = 'Scribe 记忆/偏好/硬链接.md';
	await writeFile(env.abs(hard), '原文件');
	env.files.set(hard, { path: hard, extension: 'md' });
	await link(env.abs(hard), env.abs('Scribe 记忆/偏好/另一个.md'));
	await rejectsMemory(env.drive.read(hard), 'unsafe-path');
	// 彻底删除走 adapter.remove
	const removePath = 'Scribe 记忆/偏好/待删除.md';
	await env.drive.change(removePath, null, '删除我');
	await env.drive.change(removePath, '删除我', null);
	assert.equal(env.calls.removes, 1);
	assert.equal(env.calls.trashes, 0);
	assert.equal(await env.drive.read(removePath), null);
});

void test('临时目录驱动：路径安全、条件写入、链接防护与普通文件保护', async t => {
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-drive-')));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const drive = createMemoryFileDrive(directory);
	const path = 'Scribe 记忆/偏好/条目.md';
	await drive.change(path, null, '甲');
	assert.equal(await drive.read(path), '甲');
	assert.deepEqual(await drive.listMarkdown('Scribe 记忆'), [path]);
	await drive.change(path, '甲', '乙');
	await rejectsMemory(drive.change(path, '甲', '丙'), 'conflict');
	await drive.move(path, 'Scribe 记忆/偏好/新条目.md', '乙');
	assert.equal(await drive.read(path), null);
	assert.equal(await drive.read('Scribe 记忆/偏好/新条目.md'), '乙');
	assert.deepEqual(await drive.listMarkdown('Scribe 记忆'), ['Scribe 记忆/偏好/新条目.md']);
	assert.equal(await drive.read('Scribe 记忆/偏好/缺失.md'), null);
	// 不安全的路径
	for (const bad of ['../逃逸.md', '/绝对.md', '.hidden/条目.md', 'a/../b.md', 'a//b.md', 'a\\b.md', 'C:/x.md', '.scribe-ai/条目.md', '普通.txt', '']) {
		await rejectsMemory(drive.change(bad, null, 'X'), 'unsafe-path');
	}
	// 不覆盖普通文件与已有目标
	const ordinary = 'Scribe 记忆/偏好/普通文件.md';
	await mkdir(dirname(join(directory, ordinary)), { recursive: true });
	await writeFile(join(directory, ordinary), '普通内容');
	await rejectsMemory(drive.change(ordinary, null, '覆盖'), 'conflict');
	assert.equal(await readFile(join(directory, ordinary), 'utf8'), '普通内容');
	// 符号链接与硬链接
	const outside = join(directory, '外部目录');
	await mkdir(outside);
	await writeFile(join(outside, 'x.md'), '外部');
	await symlink(outside, join(directory, 'Scribe 记忆/链接'), 'junction');
	await rejectsMemory(drive.read('Scribe 记忆/链接/x.md'), 'unsafe-path');
	await rejectsMemory(drive.change('Scribe 记忆/链接/新.md', null, 'X'), 'unsafe-path');
	assert.ok(!(await drive.listMarkdown('Scribe 记忆')).some(item => item.includes('链接')));
	const hardPath = 'Scribe 记忆/偏好/硬链接.md';
	await drive.change(hardPath, null, '硬链接内容');
	await link(join(directory, hardPath), join(directory, 'Scribe 记忆/偏好/硬链接副本.md'));
	await rejectsMemory(drive.read(hardPath), 'unsafe-path');
	await rejectsMemory(drive.change(hardPath, '硬链接内容', '改'), 'unsafe-path');
	// 移动不覆盖目标
	await drive.change('Scribe 记忆/偏好/源.md', null, '源');
	await rejectsMemory(drive.move('Scribe 记忆/偏好/源.md', 'Scribe 记忆/偏好/普通文件.md', '源'), 'conflict');
});

void test('文件日志与临时目录驱动：重启恢复、撤销、彻底清除无原文残留', async t => {
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-store-')));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const drive = createMemoryFileDrive(directory);
	const journal = createFileMemoryJournal(directory);
	const options = { drive, journal, workspacePath: '/工作区/文件' };
	const store = await openMemoryStore(options);
	const saved = await store.save({
		category: 'preference',
		title: '文件持久化',
		summary: '原始摘要',
		experience: { success: '原始做法', steps: ['一', '二'] },
	});
	const updated = await store.update(saved.id, { summary: '改后摘要' });
	assert.equal(updated.summary, '改后摘要');
	const journalFile = join(directory, ...MEMORY_PRIVATE_DIRECTORY.split('/'), 'state.json');
	const rawJournal = JSON.parse(await readFile(journalFile, 'utf8')) as { entries: Record<string, unknown> };
	assert.ok(rawJournal.entries[saved.id]);
	// 重启后状态与撤销记录仍在
	const reopened = await openMemoryStore(options);
	assert.equal((await reopened.get(saved.id))?.summary, '改后摘要');
	await undoLast(reopened);
	assert.equal((await reopened.get(saved.id))?.summary, '原始摘要');
	await reopened.purge(saved.id);
	assert.equal(await reopened.get(saved.id), undefined);
	await assert.rejects(readFile(join(directory, saved.path), 'utf8'));
	const afterPurge = await readFile(journalFile, 'utf8');
	assert.ok(!afterPurge.includes('原始摘要'));
	assert.ok(!afterPurge.includes('原始做法'));
	assert.ok(!afterPurge.includes('改后摘要'));
	// 普通文件保护
	const ordinaryId = 'ordinary-note';
	const ordinaryPath = `Scribe 记忆/偏好/${ordinaryId}.md`;
	await mkdir(dirname(join(directory, ordinaryPath)), { recursive: true });
	await writeFile(join(directory, ordinaryPath), '这是一篇普通笔记');
	await assert.rejects(reopened.save({ id: ordinaryId, category: 'preference', title: '不能覆盖' }), (error: unknown) => {
		return error instanceof Error && 'code' in error && error.code === 'conflict';
	});
	assert.equal(await readFile(join(directory, ordinaryPath), 'utf8'), '这是一篇普通笔记');
	// 自定义根目录与不安全根目录
	const custom = await openMemoryStore({ drive, journal, memoryRoot: '自定义/记忆', workspacePath: '/工作区/文件' });
	const customEntry = await custom.save({ category: 'preference', title: '自定义目录' });
	assert.ok(customEntry.path.startsWith('自定义/记忆/'));
	await assert.rejects(openMemoryStore({ drive, journal, memoryRoot: '../越界' }), /记忆根目录/u);
	await assert.rejects(openMemoryStore({ drive, journal, memoryRoot: '/绝对目录' }), /记忆根目录/u);
	await assert.rejects(openMemoryStore({ drive, journal, memoryRoot: '.hidden' }), /记忆根目录/u);
});