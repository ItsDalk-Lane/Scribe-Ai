import assert from 'node:assert/strict';
import { link, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { KnowledgeError, evaluateScopePath, readScopedFile, scanKnowledgeScope, type ScopeScanSuccess } from '../index';
import { fakeDirEntries, mockOpenDir, tempDir } from './helpers';

const OBSIDIAN_CONFIG_DIR = ['.', 'obsidian'].join('');

async function write(root: string, path: string, content = 'x'): Promise<void> {
	const absolute = join(root, path);
	const directory = absolute.slice(0, absolute.lastIndexOf('/'));
	await mkdir(directory, { recursive: true });
	await writeFile(absolute, content);
}

function skippedReason(result: ScopeScanSuccess, path: string): string | undefined {
	return result.skipped.find((entry) => entry.path === path)?.reason;
}

void test('整库扫描默认支持五类文档并排除隐藏、配置、插件数据、临时文件、链接与自定义项', async (t) => {
	const root = await tempDir(t, 'scribe-scope-');
	const outside = await tempDir(t, 'scribe-scope-outside-');
	await write(root, 'notes/a.md', '# A');
	await write(root, 'notes/sub/b.markdown', '# B');
	await write(root, 'notes/c.txt', '文本');
	await write(root, 'notes/d.pdf', '%PDF-1.4');
	await write(root, 'notes/e.docx', 'docx');
	await write(root, 'notes/f.xlsx', 'xlsx');
	await write(root, 'notes/ignore.md', '忽略');
	await write(root, 'notes/archive/old.md', '归档');
	await write(root, 'notes/hardbase.md', '硬链接基准');
	await write(root, 'notes/~$lock.docx', '临时');
	await write(root, 'notes/tmp.tmp', '临时');
	await write(root, 'notes/Thumbs.db', '系统');
	await write(root, 'notes/backup~', '临时');
	await write(root, 'notes/pic.png', '图片');
	await write(root, 'other/x.md', '其他');
	await write(root, '.hidden.md', '隐藏');
	await write(root, `${OBSIDIAN_CONFIG_DIR}/app.json`, '{}');
	await write(root, '.scribe-ai/knowledge/data.json', '{}');
	await write(outside, 'secret.md', '机密');
	await write(outside, 'nested/secret.md', '机密');
	await symlink(join(outside, 'secret.md'), join(root, 'notes/link.md'));
	await symlink(outside, join(root, 'notes/linkdir'));
	await link(join(root, 'notes/hardbase.md'), join(outside, 'hard.md'));
	await mkdir(join(root, 'empty'), { recursive: true });
	await mkdir(join(root, 'notes/empty-sub'), { recursive: true });

	const result = await scanKnowledgeScope(root, { kind: 'vault' }, {
		excludeDirectories: ['notes/archive'],
		excludeFiles: ['notes/ignore.md'],
		configDir: OBSIDIAN_CONFIG_DIR,
	});
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.files.map((file) => file.path), [
		'notes/a.md', 'notes/c.txt', 'notes/d.pdf', 'notes/e.docx', 'notes/f.xlsx', 'notes/sub/b.markdown', 'other/x.md',
	]);
	assert.deepEqual(result.files.map((file) => file.kind), ['markdown', 'text', 'pdf', 'docx', 'xlsx', 'markdown', 'markdown']);
	assert.ok(result.files.every((file) => !file.path.includes('secret') && !file.path.includes('linkdir')));
	assert.equal(skippedReason(result, '.hidden.md'), 'hidden');
	assert.equal(skippedReason(result, OBSIDIAN_CONFIG_DIR), 'config');
	assert.equal(skippedReason(result, '.scribe-ai'), 'plugin-data');
	assert.equal(skippedReason(result, 'notes/ignore.md'), 'excluded');
	assert.equal(skippedReason(result, 'notes/archive'), 'excluded');
	assert.equal(skippedReason(result, 'notes/~$lock.docx'), 'temp');
	assert.equal(skippedReason(result, 'notes/tmp.tmp'), 'temp');
	assert.equal(skippedReason(result, 'notes/Thumbs.db'), 'temp');
	assert.equal(skippedReason(result, 'notes/backup~'), 'temp');
	assert.equal(skippedReason(result, 'notes/pic.png'), 'unsupported-format');
	assert.equal(skippedReason(result, 'notes/link.md'), 'symlink');
	assert.equal(skippedReason(result, 'notes/linkdir'), 'symlink');
	assert.equal(skippedReason(result, 'notes/hardbase.md'), 'link');
	assert.deepEqual(result.diagnostics, []);
});

void test('目录范围递归收集且空目录可用；目录消失明确报错而不是退化为整库', async (t) => {
	const root = await tempDir(t, 'scribe-scope-dir-');
	const outside = await tempDir(t, 'scribe-scope-dir-out-');
	await write(root, 'notes/a.md');
	await write(root, 'notes/sub/b.md');
	await write(root, 'other/x.md');
	await mkdir(join(root, 'empty'), { recursive: true });
	await write(outside, 'secret.md');
	await symlink(outside, join(root, 'linkdir'));

	const notes = await scanKnowledgeScope(root, { kind: 'directory', path: 'notes' });
	assert.equal(notes.ok, true);
	if (notes.ok) {
		assert.deepEqual(notes.files.map((file) => file.path), ['notes/a.md', 'notes/sub/b.md']);
		assert.deepEqual(notes.scope, { kind: 'directory', path: 'notes' });
	}
	const empty = await scanKnowledgeScope(root, { kind: 'directory', path: 'empty' });
	assert.equal(empty.ok, true);
	if (empty.ok) assert.deepEqual(empty.files, []);
	const missing = await scanKnowledgeScope(root, { kind: 'directory', path: 'missing' });
	assert.equal(missing.ok, false);
	if (!missing.ok) {
		assert.equal(missing.diagnostics[0]?.code, 'scope-missing');
		assert.equal('files' in missing, false);
	}
	await mkdir(join(root, 'gone'), { recursive: true });
	await write(root, 'gone/note.md');
	await rm(join(root, 'gone'), { recursive: true, force: true });
	const removed = await scanKnowledgeScope(root, { kind: 'directory', path: 'gone' });
	assert.equal(removed.ok, false);
	if (!removed.ok) assert.equal(removed.diagnostics[0]?.code, 'scope-missing');
	const linked = await scanKnowledgeScope(root, { kind: 'directory', path: 'linkdir' });
	assert.equal(linked.ok, false);
	if (!linked.ok) assert.equal(linked.diagnostics[0]?.code, 'symlink-not-allowed');
});

void test('范围路径严格拒绝越界、绝对路径、点段与无效排除项', async (t) => {
	const root = await tempDir(t, 'scribe-scope-invalid-');
	await write(root, 'notes/a.md');
	for (const path of ['../outside', '/etc', 'notes/../notes', 'notes//sub', 'a\\b', '', '.', './notes']) {
		const result = await scanKnowledgeScope(root, { kind: 'directory', path });
		assert.equal(result.ok, false, `应拒绝 ${path}`);
		if (!result.ok) assert.equal(result.diagnostics[0]?.code, 'scope-invalid');
	}
	const badExclude = await scanKnowledgeScope(root, { kind: 'vault' }, { excludeDirectories: ['../bad'] });
	assert.equal(badExclude.ok, false);
	if (!badExclude.ok) assert.equal(badExclude.diagnostics[0]?.code, 'scope-invalid');
	const badFile = await scanKnowledgeScope(root, { kind: 'vault' }, { excludeFiles: ['notes/../a.md'] });
	assert.equal(badFile.ok, false);
	if (!badFile.ok) assert.equal(badFile.diagnostics[0]?.code, 'scope-invalid');
	const badConfig = await scanKnowledgeScope(root, { kind: 'vault' }, { configDir: '../x' });
	assert.equal(badConfig.ok, false);
	const relativeRoot = await scanKnowledgeScope('relative-root', { kind: 'vault' });
	assert.equal(relativeRoot.ok, false);
	if (!relativeRoot.ok) assert.equal(relativeRoot.diagnostics[0]?.code, 'scope-invalid');
	const missingRoot = await scanKnowledgeScope(join(root, 'nope'), { kind: 'vault' });
	assert.equal(missingRoot.ok, false);
	if (!missingRoot.ok) assert.equal(missingRoot.diagnostics[0]?.code, 'scope-missing');
});

void test('类别开关单独生效，自定义配置目录与插件目录也会排除', async (t) => {
	const root = await tempDir(t, 'scribe-scope-categories-');
	await write(root, 'notes/a.md');
	await write(root, 'notes/b.markdown');
	await write(root, 'notes/c.txt');
	await write(root, 'notes/d.pdf');
	await write(root, 'notes/e.docx');
	await write(root, 'notes/f.xlsx');
	await write(root, 'vault-config/vault.json', '{}');
	await write(root, 'custom-plugin/data.md');
	await write(root, '.hidden.md');

	const result = await scanKnowledgeScope(root, { kind: 'vault' }, {
		configDir: 'vault-config',
		pluginDataDir: 'custom-plugin',
		categories: { markdown: false, pdf: false },
	});
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.files.map((file) => file.kind).sort(), ['docx', 'text', 'xlsx']);
	assert.equal(skippedReason(result, 'notes/a.md'), 'category-disabled');
	assert.equal(skippedReason(result, 'notes/b.markdown'), 'category-disabled');
	assert.equal(skippedReason(result, 'notes/d.pdf'), 'category-disabled');
	assert.equal(skippedReason(result, 'vault-config'), 'config');
	assert.equal(skippedReason(result, 'custom-plugin'), 'plugin-data');
	assert.equal(skippedReason(result, '.hidden.md'), 'hidden');

	const none = await scanKnowledgeScope(root, { kind: 'vault' }, {
		categories: { markdown: false, text: false, pdf: false, docx: false, xlsx: false },
	});
	assert.equal(none.ok, true);
	if (none.ok) assert.deepEqual(none.files, []);
});

void test('所选目录自身及祖先段受保护时拒绝直接选中，正常目录不受影响', async (t) => {
	const root = await tempDir(t, 'scribe-scope-protected-');
	await write(root, '.hidden/a.md');
	await write(root, '.hidden/sub/b.md');
	await write(root, '.hidden.md');
	await write(root, 'notes/.sub/c.md');
	await write(root, 'notes/.sub/deeper/d.md');
	await write(root, 'notes/normal.md');
	await write(root, 'notes/ignore.md');
	await write(root, 'notes/archive/old.md');
	await write(root, 'notes/archive/deeper/z.md');
	await write(root, 'notes/tmp.tmp/e.md');
	await write(root, 'notes/backup~/f.md');
	await write(root, 'temp.tmp/sub/a.md');
	await write(root, `${OBSIDIAN_CONFIG_DIR}/app.json`, '{}');
	await write(root, `${OBSIDIAN_CONFIG_DIR}/sub/x.md`);
	await write(root, 'vault-config/sub/x.md');
	await write(root, '.scribe-ai/knowledge/x.md');
	await write(root, 'custom-plugin/sub/y.md');

	const options = {
		excludeDirectories: ['notes/archive'],
		excludeFiles: ['notes/ignore.md'],
		configDir: 'vault-config',
		pluginDataDir: 'custom-plugin',
	};
	const assertBlocked = async (path: string, reason: string, extra?: Record<string, unknown>) => {
		const result = await scanKnowledgeScope(root, { kind: 'directory', path }, extra ?? {});
		assert.equal(result.ok, false, `应拒绝直接选择 ${path}`);
		if (!result.ok) {
			const diagnostic = result.diagnostics[0];
			assert.equal(diagnostic?.code, 'scope-protected', `诊断码应稳定：${path}`);
			assert.equal(diagnostic?.details?.reason, reason, `原因应稳定：${path}`);
			assert.equal(diagnostic?.path, path);
		}
	};
	await assertBlocked('.hidden', 'hidden');
	await assertBlocked('.hidden/sub', 'hidden');
	await assertBlocked('.hidden.md', 'hidden');
	await assertBlocked('notes/.sub', 'hidden');
	await assertBlocked('notes/.sub/deeper', 'hidden');
	await assertBlocked('temp.tmp', 'temp');
	await assertBlocked('temp.tmp/sub', 'temp');
	await assertBlocked('notes/tmp.tmp', 'temp');
	await assertBlocked('notes/backup~', 'temp');
	await assertBlocked(OBSIDIAN_CONFIG_DIR, 'config');
	await assertBlocked(`${OBSIDIAN_CONFIG_DIR}/sub`, 'config');
	await assertBlocked('vault-config', 'config', options);
	await assertBlocked('vault-config/sub', 'config', options);
	await assertBlocked('.scribe-ai', 'plugin-data');
	await assertBlocked('.scribe-ai/knowledge', 'plugin-data');
	await assertBlocked('custom-plugin', 'plugin-data', options);
	await assertBlocked('custom-plugin/sub', 'plugin-data', options);
	await assertBlocked('notes/archive', 'excluded', options);
	await assertBlocked('notes/archive/deeper', 'excluded', options);

	const normal = await scanKnowledgeScope(root, { kind: 'directory', path: 'notes' }, options);
	assert.equal(normal.ok, true);
	if (normal.ok) {
		assert.deepEqual(normal.files.map((file) => file.path), ['notes/normal.md']);
		assert.equal(skippedReason(normal, 'notes/.sub'), 'hidden');
		assert.equal(skippedReason(normal, 'notes/tmp.tmp'), 'temp');
		assert.equal(skippedReason(normal, 'notes/backup~'), 'temp');
		assert.equal(skippedReason(normal, 'notes/archive'), 'excluded');
		assert.equal(skippedReason(normal, 'notes/ignore.md'), 'excluded');
	}

	// 统一同步判定接口：相对路径、库内绝对路径与范围配置给出相同原因和稳定诊断。
	const relativeHidden = evaluateScopePath('notes/.sub/deeper/d.md');
	assert.equal(relativeHidden.allowed, false);
	assert.equal(relativeHidden.reason, 'hidden');
	assert.equal(relativeHidden.diagnostic?.code, 'scope-protected');
	assert.equal(relativeHidden.diagnostic?.details?.reason, 'hidden');
	const absoluteHidden = evaluateScopePath(join(root, 'notes/.sub/c.md'), { vaultRoot: root });
	assert.equal(absoluteHidden.allowed, false);
	assert.equal(absoluteHidden.reason, 'hidden');
	assert.equal(absoluteHidden.path, 'notes/.sub/c.md');
	assert.equal(absoluteHidden.diagnostic?.code, 'scope-protected');
	assert.equal(evaluateScopePath('temp.tmp/sub/a.md').reason, 'temp');
	assert.equal(evaluateScopePath(`${OBSIDIAN_CONFIG_DIR}/app.json`).reason, 'config');
	assert.equal(evaluateScopePath('.scribe-ai/knowledge/x.md').reason, 'plugin-data');
	assert.equal(evaluateScopePath('notes/archive/deeper/z.md', options).reason, 'excluded');
	assert.equal(evaluateScopePath('notes/ignore.md', options).reason, 'excluded');
	assert.equal(evaluateScopePath('notes/normal.md', options).allowed, true);
	assert.equal(evaluateScopePath('notes/normal.md', options).kind, 'markdown');
	assert.equal(evaluateScopePath('notes/normal.md', { ...options, categories: { markdown: false } }).reason, 'category-disabled');
	assert.equal(evaluateScopePath('notes/normal.png', options).reason, 'unsupported-format');
	assert.equal(evaluateScopePath('notes', { ...options, isDirectory: true }).allowed, true);
	assert.equal(evaluateScopePath(join(root, 'notes'), { ...options, vaultRoot: root, isDirectory: true }).path, 'notes');
	assert.equal(evaluateScopePath(root, { ...options, vaultRoot: root, isDirectory: true }).allowed, true);
	const outside = evaluateScopePath(join(root, '..', 'outside.md'), { vaultRoot: root });
	assert.equal(outside.allowed, false);
	assert.equal(outside.reason, 'path-outside-vault');
	assert.equal(outside.diagnostic?.code, 'path-outside-vault');
	const invalid = evaluateScopePath('../outside.md');
	assert.equal(invalid.allowed, false);
	assert.equal(invalid.reason, 'invalid-path');
	assert.equal(invalid.diagnostic?.code, 'scope-invalid');
	const badRules = evaluateScopePath('notes', { configDir: '../x' });
	assert.equal(badRules.allowed, false);
	assert.equal(badRules.reason, 'invalid-path');
	assert.equal(badRules.diagnostic?.code, 'scope-invalid');
});

void test('根目录自身无法打开时整体扫描失败，整库空相对路径同样生效且真正空目录仍可扫描', async (t) => {
	const root = await tempDir(t, 'scribe-scope-root-open-');
	await write(root, 'notes/a.md');
	await write(root, 'noperms/one.txt');
	await mkdir(join(root, 'empty'), { recursive: true });
	const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
	mockOpenDir(t, (directory, original) => {
		if (directory === root || directory === join(root, 'noperms')) throw denied;
		return original(directory);
	});
	const directory = await scanKnowledgeScope(root, { kind: 'directory', path: 'noperms' });
	assert.equal(directory.ok, false);
	if (!directory.ok) {
		assert.equal(directory.diagnostics[0]?.code, 'scope-unreadable');
		assert.equal(directory.diagnostics[0]?.path, 'noperms');
		assert.match(directory.diagnostics[0]?.message ?? '', /noperms/u);
		assert.equal('files' in directory, false);
	}
	const vault = await scanKnowledgeScope(root, { kind: 'vault' });
	assert.equal(vault.ok, false);
	if (!vault.ok) {
		assert.equal(vault.diagnostics[0]?.code, 'scope-unreadable');
		assert.equal('files' in vault, false);
	}
	const empty = await scanKnowledgeScope(root, { kind: 'directory', path: 'empty' });
	assert.equal(empty.ok, true);
	if (empty.ok) {
		assert.deepEqual(empty.files, []);
		assert.deepEqual(empty.diagnostics, []);
	}
});

void test('所选根目录打开后枚举途中失败仍是整体失败，不返回半份结果', async (t) => {
	const root = await tempDir(t, 'scribe-scope-root-enumerate-');
	await write(root, 'notes/a.md');
	await write(root, 'notes/b.md');
	const failure = Object.assign(new Error('readdir failed'), { code: 'EIO' });
	mockOpenDir(t, (directory, original) => {
		if (directory === join(root, 'notes')) return fakeDirEntries([{ name: 'a.md', isFile: true }], failure);
		if (directory === root) return fakeDirEntries([{ name: 'notes', isDirectory: true }], failure);
		return original(directory);
	});
	for (const scope of [{ kind: 'directory' as const, path: 'notes' }, { kind: 'vault' as const }]) {
		const result = await scanKnowledgeScope(root, scope);
		assert.equal(result.ok, false, JSON.stringify(scope));
		if (!result.ok) {
			assert.equal(result.diagnostics[0]?.code, 'scope-unreadable');
			assert.match(result.diagnostics[0]?.message ?? '', /无法枚举/u);
			assert.equal('files' in result, false);
		}
	}
});

void test('普通子目录读取失败保持非致命诊断，其他可用资料仍正常返回', async (t) => {
	const root = await tempDir(t, 'scribe-scope-subdir-error-');
	await write(root, 'notes/good.md');
	await write(root, 'notes/also.md');
	await write(root, 'notes/bad/x.md');
	const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
	mockOpenDir(t, (directory, original) => {
		if (directory === join(root, 'notes/bad')) throw denied;
		return original(directory);
	});
	const result = await scanKnowledgeScope(root, { kind: 'directory', path: 'notes' });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.files.map((file) => file.path), ['notes/also.md', 'notes/good.md']);
	assert.equal(result.diagnostics.length, 1);
	assert.equal(result.diagnostics[0]?.code, 'scope-unreadable');
	assert.equal(result.diagnostics[0]?.path, 'notes/bad');
});

void test('安全读取拒绝链接、硬链接、越界路径与超限文件', async (t) => {
	const root = await tempDir(t, 'scribe-scope-read-');
	const outside = await tempDir(t, 'scribe-scope-read-out-');
	await write(root, 'notes/a.md', '你好');
	await write(root, 'notes/hardbase.md', '硬链接');
	await write(outside, 'secret.md', '机密');
	await symlink(join(outside, 'secret.md'), join(root, 'notes/link.md'));
	await symlink(outside, join(root, 'notes/linkdir'));
	await link(join(root, 'notes/hardbase.md'), join(outside, 'hard.md'));

	const content = await readScopedFile(root, { path: 'notes/a.md' });
	assert.equal(content.toString('utf8'), '你好');
	await assert.rejects(
		() => readScopedFile(root, { path: 'notes/link.md' }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'symlink-not-allowed',
	);
	await assert.rejects(
		() => readScopedFile(root, { path: 'notes/linkdir/secret.md' }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'symlink-not-allowed',
	);
	await assert.rejects(
		() => readScopedFile(root, { path: '../outside/secret.md' }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'scope-invalid',
	);
	await assert.rejects(
		() => readScopedFile(root, { path: 'notes/missing.md' }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'file-unreadable',
	);
	await assert.rejects(
		() => readScopedFile(root, { path: 'notes/a.md' }, 1),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'file-too-large',
	);
});