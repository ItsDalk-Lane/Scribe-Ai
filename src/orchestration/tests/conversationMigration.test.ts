import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { ConversationEntry } from '../../types';
import { scribeDataPaths } from '../storage/paths';
import { createConversationStore } from '../storage/conversationStore';
import { migrateConversationDirectories } from '../storage/conversationMigration';
import { retainedImagePaths } from '../storage/retainedImages';
import { sweepSpillFiles } from '../../tools/support/spillCleanup';

const id = 'source-chat';
const taskId = 'original-task';
const model = { providerId: 'local', model: 'test' };
const oldImage = `.scribe-ai/cache/${id}/root/scribe-ai-image-ABC123/screenshot.png`;
const oldBackup = `.scribe-ai/backups/${taskId}/${'a'.repeat(64)}.bak`;
const oldSpill = `.scribe-ai/cache/${id}/root/scribe-ai-tools-ABC123/result.txt`;

void test('升级验证会话和旧引用，分支带走独立副本，删除原聊天同时删除其备份', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-layout-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const paths = scribeDataPaths(root);
	const legacy = createConversationStore(paths.conversations);
	const start: ConversationEntry = { type: 'start', task: { id: taskId,
		// 技能授权范围是目录，迁移和分叉都不能把它当成附件文件。
		request: { conversationId: id, instruction: '看看截图', refs: [{ path: oldImage, pastedImage: true }], skillScope: [dirname(oldImage)] },
		status: 'pending', createdAt: 1, updatedAt: 1,
	}, model };
	await legacy.append(id, [
		start,
		{ type: 'messages', taskId, messages: [{ role: 'tool', toolCallId: 'one', toolName: 'Output', content: oldSpill,
			execution: { spillPath: oldSpill, spillBytes: 8 } }] },
		{ type: 'request', taskId, snapshot: { taskId, requestId: 'request', attempt: 0, send: 0, at: 1,
			api: 'test', ...model, address: 'https://local.invalid', baseUrl: 'https://local.invalid', method: 'POST', headers: {},
			source: 'wire', body: { oldSpill }, bodyBytes: 100 } },
		{ type: 'file-change', taskId, receipt: { path: 'Note.md', operation: 'modified', backup: oldBackup } },
		{ type: 'finish', taskId, status: 'done', turn: 1 },
	]);
	await legacy.rename(id, '测试聊天');
	for (const [path, bytes] of [[oldImage, 'image'], [oldSpill, 'long log'], [oldBackup, 'backup']]) {
		const file = join(root, path!);
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		await writeFile(file, bytes!);
	}
	await mkdir(paths.logs, { mode: 0o700 });
	await writeFile(join(paths.logs, id + '.jsonl'), '{}\n');

	const store = createConversationStore(paths.conversations, undefined, paths.conversations, undefined, true);
	await migrateConversationDirectories(root, store);
	await migrateConversationDirectories(root, store);
	for (const path of [oldImage, oldSpill, oldBackup]) await assert.rejects(stat(join(root, path)), /ENOENT/u);
	const headerPath = join(paths.conversations, id, id + '.jsonl');
	assert.ok((await readFile(headerPath, 'utf8')).includes(oldSpill));
	assert.equal(await readFile(join(paths.conversations, id, 'diagnostics.jsonl'), 'utf8'), '{}\n');
	assert.equal((await store.list())[0]?.title, '测试聊天');
	const current = (await store.load(id)).runs[0]!;
	const ref = current.request.refs[0]!.path;
	assert.match(ref, /^\.scribe-ai\/conversations\/source-chat\/cache\//u);
	assert.equal(await readFile(join(root, ref), 'utf8'), 'image');
	const spill = current.state.messages[0]!.execution!.spillPath!;
	await sweepSpillFiles({ baseDir: join(root, 'unused'), cacheDirectory: paths.conversations,
		cleanupPeriodDays: 1, now: Date.now() + 3 * 86_400_000 }, () => retainedImagePaths(store));
	assert.equal(await readFile(join(root, spill), 'utf8'), 'long log');

	const branch = await store.fork(id, taskId);
	await store.delete(id);
	await assert.rejects(stat(join(paths.conversations, id)), /ENOENT/u);
	const saved = (await store.load(branch.id)).runs[0]!;
	assert.equal(await readFile(join(root, saved.request.refs[0]!.path), 'utf8'), 'image');
	assert.equal(await readFile(join(root, saved.state.messages[0]!.execution!.spillPath!), 'utf8'), 'long log');
	assert.equal(await readFile(join(paths.conversations, branch.id, 'backups', taskId, 'a'.repeat(64) + '.bak'), 'utf8'), 'backup');
});

void test('遇到与原数据不同的同名目标时保留旧目录', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-layout-conflict-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const paths = scribeDataPaths(root);
	const directory = join(paths.conversations, id);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await writeFile(join(paths.conversations, id + '.title'), '原始标题');
	await writeFile(join(directory, id + '.title'), '不同的标题');
	const store = createConversationStore(paths.conversations, undefined, paths.conversations, undefined, true);
	await assert.rejects(migrateConversationDirectories(root, store), /保留原文件/u);
	assert.equal(await readFile(join(paths.conversations, id + '.title'), 'utf8'), '原始标题');
});

void test('对话权限从本机旧索引移入对话目录，重开后仍按相同设备授权', async (t) => {
	const { initializeLocalState } = await import('../storage/localState');
	const { testSecretStorage } = await import('./testSecretStorage');
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-local-mode-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const paths = scribeDataPaths(root);
	await mkdir(join(paths.conversations, id), { recursive: true, mode: 0o700 });
	const app = { secretStorage: testSecretStorage(), loadLocalStorage: () => null, saveLocalStorage: () => {} };
	const old = await initializeLocalState(paths.state, app, [id]);
	await old.saveExecutionMode('full-access', id);
	const state = await initializeLocalState(paths.state, app, [id], paths.conversations);
	assert.equal(state.loadExecutionMode(id), 'full-access');
	assert.doesNotMatch(await readFile(paths.state, 'utf8'), /conversationModes/u);
	assert.match(await readFile(join(paths.conversations, id, 'local-state.json'), 'utf8'), /full-access/u);
	await state.saveExecutionMode('auto-review', id);
	const reopened = await initializeLocalState(paths.state, app, [id], paths.conversations);
	assert.equal(reopened.loadExecutionMode(id), 'auto-review');
	const newDevice = { ...app, secretStorage: testSecretStorage() };
	assert.equal((await initializeLocalState(paths.state, newDevice, [id], paths.conversations)).loadExecutionMode(id), 'ask');
});
