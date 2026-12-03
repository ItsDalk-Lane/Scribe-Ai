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