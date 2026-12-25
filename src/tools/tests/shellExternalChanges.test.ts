import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ToolContext } from '../../types';
import { shellVaultChanges, snapshotShellVault } from '../external/shellAudit';

async function fixture(t: TestContext) {
	const directory = await mkdtemp(join(await realpath(tmpdir()), 'scribe-shell-ext-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const vault = join(directory, 'vault');
	const outside = join(directory, 'project');
	await Promise.all([mkdir(vault), mkdir(outside)]);
	const ctx = {
		cwd: vault,
		app: { vault: { configDir: 'test-config' } } as unknown as App,
		permissions: { canRead: () => true },
	} as unknown as ToolContext;
	return { vault, outside, ctx };
}

void test('库内并发校验与串行快照一致，保留受限文件的未知状态，收齐末批再比较', async t => {
	const { vault, ctx } = await fixture(t);
	await mkdir(join(vault, 'nested'));
	for (let i = 0; i < 11; i++) await writeFile(join(vault, i % 2 ? 'nested' : '', i + '.md'), String(i));
	const blocked = join(vault, 'nested', '1.md');
	const guarded = { ...ctx, permissions: { ...ctx.permissions, canRead: (path: string) => path !== blocked } };
	const parallel = { ...guarded, programmaticConcurrency: 4 };
	const before = await snapshotShellVault(parallel);
	const serial = await snapshotShellVault(guarded);
	assert.deepEqual([...before.files], [...serial.files]);
	assert.equal(before.files.size, 11);
	assert.equal(before.incomplete, true);
	assert.equal(before.files.get('nested/1.md'), undefined);
	await writeFile(blocked, 'unreadable');
	await writeFile(join(vault, 'nested', '9.md'), 'updated');
	await unlink(join(vault, '4.md'));
	const changes = shellVaultChanges(before, await snapshotShellVault(parallel), 'Bash');
	assert.deepEqual(changes.map(c => [c.path, c.operation]).sort(), [['4.md', 'deleted'], ['nested/9.md', 'modified']]);
});

void test('shell snapshot of an external working directory reports absolute created/modified/deleted paths', async (t) => {
	const { vault, outside, ctx } = await fixture(t);
	await writeFile(join(outside, 'keep.txt'), 'same');
	await writeFile(join(outside, 'edit.txt'), 'before');
	await writeFile(join(outside, 'gone.txt'), 'bye');
	await writeFile(join(vault, 'note.md'), 'vault body');
	const before = await snapshotShellVault(ctx, outside);
	await writeFile(join(outside, 'edit.txt'), 'after');
	await unlink(join(outside, 'gone.txt'));
	await writeFile(join(outside, 'new.txt'), 'fresh');
	const after = await snapshotShellVault(ctx, outside);
	const changes = shellVaultChanges(before, after, 'Bash', 'call1', outside);
	const byPath = new Map(changes.map((change) => [change.path, change.operation]));
	assert.equal(byPath.get(join(outside, 'edit.txt')), 'modified');
	assert.equal(byPath.get(join(outside, 'gone.txt')), 'deleted');
	assert.equal(byPath.get(join(outside, 'new.txt')), 'created');
	// 未改动文件与库内文件都不在库外比对结果里。
	assert.equal(byPath.has(join(outside, 'keep.txt')), false);
	assert.equal(changes.some((change) => change.path.includes('note.md')), false);
	assert.ok(changes.every((change) => isAbsolute(change.path)));
	// 库外路径拿不到前后全文，只留元数据。
	assert.ok(changes.every((change) => change.change === undefined && change.omittedReason));
});

void test('external snapshot over the file budget is incomplete and never invents created/deleted files', async (t) => {
	const { outside, ctx } = await fixture(t);
	for (let i = 0; i < 6; i++) await writeFile(join(outside, `f${i}.txt`), 'x');
	const before = await snapshotShellVault(ctx, outside, 2);
	assert.equal(before.incomplete, true);
	await writeFile(join(outside, 'f0.txt'), 'changed');
	await unlink(join(outside, 'f5.txt'));
	const after = await snapshotShellVault(ctx, outside, 2);
	assert.equal(after.incomplete, true);
	const changes = shellVaultChanges(before, after, 'Bash', 'call1', outside);
	// 超预算只会漏计：抽样缺失不能被误报成新建或删除，被删的 f5 不出现。
	assert.ok(changes.every((change) => change.operation === 'modified'));
	assert.equal(changes.some((change) => change.path.endsWith('f5.txt')), false);
});
void test('bounded command observation in a general workspace excludes private trees and records incomplete coverage', async (t) => {
	const { vault, outside, ctx } = await fixture(t);
	const dependencies = join(outside, 'node_modules');
	await mkdir(dependencies);
	await writeFile(join(dependencies, 'dependency.txt'), 'old dependency');
	await writeFile(join(outside, 'observed.txt'), 'first');
	await writeFile(join(vault, 'vault-only.txt'), 'outside the command workspace');
	const general = {
		...ctx, cwd: outside, vaultRoot: vault, signal: new AbortController().signal,
		task: { request: { workspace: { mode: 'directory', path: outside } } } as ToolContext['task'],
	};
	const before = await snapshotShellVault(general);
	await writeFile(join(dependencies, 'dependency.txt'), 'new dependency');
	await writeFile(join(outside, 'observed.txt'), 'second');
	const after = await snapshotShellVault(general);
	assert.equal(before.incomplete, true);
	assert.equal(after.incomplete, true);
	assert.ok(after.unreadableFolders.includes('node_modules'));
	assert.deepEqual(shellVaultChanges(before, after, 'Bash').map(({ path, operation }) => [path, operation]),
		[['observed.txt', 'modified']]);
});

void test('命令改动只为当前工作区完整授权的普通文本留差异', async t => {
	const { vault, ctx } = await fixture(t);
	const limited = { ...ctx, permissions: { ...ctx.permissions, readLines: (path: string): [number, number] | undefined =>
		path.endsWith('limited.txt') ? [1, 1] : undefined } };
	const files = ['index.ts', 'limited.txt', '.env.local', 'bin'];
	for (const path of files) await writeFile(join(vault, path), 'before\n');
	const before = await snapshotShellVault(limited);
	for (const path of files) await writeFile(join(vault, path), path === 'bin' ? 'after\0' : 'after\n');
	const changes = shellVaultChanges(before, await snapshotShellVault(limited), 'Bash', 'c');
	assert.equal(changes.length, files.length);
	for (const change of changes) {
		assert.deepEqual(change.diff?.[0]?.lines, change.path === 'index.ts' ? ['-before\n', '+after\n'] : undefined);
		assert.equal(change.change, undefined);
	}
});
