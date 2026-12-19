import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { App } from 'obsidian';
import { createReadDelivery } from '../../runtime/readDelivery';
import type { ToolContext } from '../../types';
import { saveFileBackup } from '../support/fileBackups';
import { readBackup, restoreBackup } from '../support/fileRestore';
import { resolveToolPath } from '../support/pathUtils';
import { createToolRegistry } from '../index';
import { createToolExecutor } from '../executor';
import { backupTools, restoreToolName } from '../backupTools';
import type { RollbackRecord } from '../../types';

async function fixture(context: TestContext) {
	const cwd = await mkdtemp(join(tmpdir(), 'scribe-restore-'));
	context.after(() => rm(cwd, { recursive: true, force: true }));
	const ctx: ToolContext = {
		cwd, signal: new AbortController().signal,
		app: { vault: { configDir: 'fixture-vault-config', adapter: { getBasePath: () => cwd } } } as unknown as App,
		task: { id: 'task', request: { conversationId: 'c', instruction: '恢复', refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 },
		readFiles: new Map(), readDelivery: createReadDelivery(),
		permissions: {
			executionMode: 'full-access', canRead: () => true, canWrite: () => true,
			canCallTool: () => true, canSendOutbound: () => true,
		},
	};
	return { cwd, ctx };
}

void test('回退把备份写回原处，并先备份当前内容使回退可再撤销', async (t) => {
	const { cwd, ctx } = await fixture(t);
	await writeFile(join(cwd, 'note.md'), '原始内容');
	const path = await resolveToolPath(ctx, 'note.md', 'write');
	const { backup } = await saveFileBackup(ctx, path);

	await writeFile(join(cwd, 'note.md'), '被改坏的内容');
	const target = await resolveToolPath(ctx, 'note.md', 'write');
	const content = await readBackup(ctx, backup, target);
	assert.equal(content.checkpoint, 'task');
	assert.equal(content.bytes.toString('utf8'), '原始内容');

	const outcome = await restoreBackup(ctx, target, content);
	assert.equal(outcome.result, 'restored');
	assert.equal(await readFile(join(cwd, 'note.md'), 'utf8'), '原始内容');
	// 回退本身可逆：恢复前的版本被另存了一份。
	assert.ok(outcome.undo);
	const undoTarget = await resolveToolPath(ctx, 'note.md', 'write');
	assert.equal((await readBackup(ctx, outcome.undo, undoTarget)).bytes.toString('utf8'), '被改坏的内容');
});

void test('内容相同就不动文件，也不产生多余的撤销备份', async (t) => {
	const { cwd, ctx } = await fixture(t);
	await writeFile(join(cwd, 'note.md'), '一样的内容');
	const path = await resolveToolPath(ctx, 'note.md', 'write');
	const { backup } = await saveFileBackup(ctx, path);
	const outcome = await restoreBackup(ctx, await resolveToolPath(ctx, 'note.md', 'write'), await readBackup(ctx, backup, path));
	assert.equal(outcome.result, 'unchanged');
	assert.equal(outcome.undo, undefined);
	assert.equal(await readFile(join(cwd, 'note.md'), 'utf8'), '一样的内容');
});

void test('备份belongs to another file或内容被改动时拒绝恢复', async (t) => {
	const { cwd, ctx } = await fixture(t);
	await writeFile(join(cwd, 'note.md'), '甲的内容');
	await writeFile(join(cwd, 'other.md'), '乙的内容');
	const path = await resolveToolPath(ctx, 'note.md', 'write');
	const { backup } = await saveFileBackup(ctx, path);
	const other = await resolveToolPath(ctx, 'other.md', 'write');
	// 同一份备份换个目标文件：寻址哈希对不上，必须拒绝。
	await assert.rejects(readBackup(ctx, backup, other), /belongs to another file/u);
	// 备份内容被篡改：指纹变了，同样拒绝。
	await writeFile(join(cwd, backup), '被篡改');
	await assert.rejects(readBackup(ctx, backup, path), /belongs to another file|内容已变化/u);
	await assert.rejects(readBackup(ctx, '../../outside.bak', path), /Invalid backup path/u);
});
void test('RestoreFile 留下回退记录，仅恢复写作规则需要人工审批', async (t) => {
	const { cwd, ctx } = await fixture(t);
	const registry = createToolRegistry([backupTools]);
	assert.ok(registry.find(restoreToolName));
	const executor = createToolExecutor(registry);
	for (const filename of ['note.md', 'AGENTS.md']) {
		await writeFile(join(cwd, filename), '原始内容');
		const { backup } = await saveFileBackup(ctx, await resolveToolPath(ctx, filename, 'write'));
		await writeFile(join(cwd, filename), '改坏了');
		const rollbacks: RollbackRecord[] = [];
		const approvals: string[] = [];
		const result = await executor.execute(
			{ id: `restore-${filename}`, name: restoreToolName, input: { file_path: filename, backup_path: backup } },
			{ ...ctx, toolName: restoreToolName, recordRollback: async (record) => { rollbacks.push(record); },
				recordApproval: async (record) => { approvals.push(record.phase); },
				approve: async ({ humanRequired }) => { assert.equal(humanRequired, true); return true; } });
		assert.equal(result.isError, false, result.content);
		assert.equal(await readFile(join(cwd, filename), 'utf8'), '原始内容');
		assert.deepEqual(approvals, filename === 'AGENTS.md' ? ['request', 'decision'] : []);
		assert.equal(rollbacks.length, 1);
		assert.equal(rollbacks[0]!.result, 'restored');
		assert.equal(rollbacks[0]!.checkpoint, 'task');
		assert.equal(rollbacks[0]!.target, backup);
		assert.equal(rollbacks[0]!.path, filename);
		assert.ok(rollbacks[0]!.undo);
		assert.equal(result.execution?.destructive, true);
	}
});
