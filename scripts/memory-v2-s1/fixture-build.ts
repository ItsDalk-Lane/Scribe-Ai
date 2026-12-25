// S1 第一阶段：用完全虚构的数据生成旧会话与旧记忆库只读夹具的原始快照。
// 本脚本只写目标夹具目录（默认 docs/agent-memory-v2/s1-impl/fixtures/legacy-vault-readonly）。
import assert from 'node:assert/strict';
import { cp, mkdir, rm, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createConversationStore } from '../../src/orchestration/storage/conversationStore';
import { createLongTermMemoryService } from '../../src/orchestration/memory/runtime';
import { createConversationSourceRef } from '../../src/orchestration/memory/sources';
import { createFileConsolidationStateStore, emptyConsolidationState } from '../../src/orchestration/memory/consolidationState';
import { createFileRetrospectiveStateStore, emptyRetrospectiveState } from '../../src/orchestration/memory/retrospectiveState';
import { previewLegacyTopics } from '../../src/orchestration/memory/legacyImport';

const REPO = process.cwd();
const FIXTURE_ROOT = join(REPO, 'docs/agent-memory-v2/s1-impl/fixtures');
const DEFAULT_TARGET = join(FIXTURE_ROOT, 'legacy-vault-readonly');
const WORK_ROOT = join(REPO, 'docs/agent-memory-v2/s1-impl/.work');
const args = process.argv.slice(2);
const force = args.includes('--force');
const positional = args.filter((arg) => arg !== '--force');
const unknown = positional.find((arg) => arg.startsWith('--'));
if (unknown) throw new Error('不支持的参数：' + unknown);
if (positional.length > 1) throw new Error('最多只能指定一个目标夹具目录');
const target = resolve(positional[0] ?? DEFAULT_TARGET);
const ALPHA = '/虚构库/工作区/Alpha';
const BETA = '/虚构库/工作区/Beta';
const SCOPE = 'fixture-scope';
const CREATED = 1767225600000;

async function exists(path: string) {
	try { await readdir(path); return true; } catch { return false; }
}

async function build(staging: string) {
	await mkdir(staging, { recursive: true });
	await mkdir(join(staging, '.scribe-ai'), { recursive: true });
	const store = createConversationStore(join(staging, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);

	// 两条完全虚构的旧会话：普通完成态对话与带明确完成态的经验来源对话。
	const conversations = [
		{
			id: 'legacy-conv-alpha',
			taskId: 'task-legacy-alpha',
			instruction: '虚构旧会话：整理蓝色便签归档流程。',
			reply: '虚构旧回复：先按颜色分类，再按日期归档。',
			title: '虚构旧会话 Alpha',
		},
		{
			id: 'legacy-conv-exp',
			taskId: 'task-legacy-exp',
			instruction: '虚构旧会话：记录一次导出核对流程。',
			reply: '虚构旧回复：先备份，再导出，最后逐项核对。',
			title: '虚构旧会话 经验来源',
		},
	] as const;
	for (const item of conversations) {
		await store.createEmpty(item.id, item.title);
		await store.append(item.id, [
			{
				type: 'start',
				task: {
					id: item.taskId,
					request: { conversationId: item.id, instruction: item.instruction, refs: [], workspace: { mode: 'vault', path: '/虚构库' } },
					status: 'pending',
					createdAt: CREATED,
					updatedAt: CREATED,
				},
				model: { providerId: 'fixture-provider', model: 'fixture-model' },
			},
			{
				type: 'messages',
				taskId: item.taskId,
				messages: [
					{ role: 'user', content: item.instruction },
					{ role: 'assistant', content: item.reply },
				],
			},
			{ type: 'finish', taskId: item.taskId, status: 'done', turn: 1, finishedAt: CREATED + 1000 },
		]);
	}

	const sourceTask = await createConversationSourceRef(store, { conversationId: 'legacy-conv-exp', kind: 'task', taskId: 'task-legacy-exp' });
	const sourceConversation = await createConversationSourceRef(store, { conversationId: 'legacy-conv-alpha', kind: 'conversation' });
	const service = createLongTermMemoryService({
		vaultRoot: staging,
		enabled: () => true,
		conversationStore: store,
		now: () => CREATED,
	});
	const alphaStore = await service.storeFor(ALPHA);
	const betaStore = await service.storeFor(BETA);

	await alphaStore.save({
		id: 'fixture-pref-global',
		category: 'preference',
		title: '虚构偏好：周报先写结论',
		summary: '虚构测试偏好：周报开头先写一句结论。',
		conditions: ['仅用于虚构测试环境'],
		tags: ['虚构', '偏好'],
		createdAt: CREATED,
		updatedAt: CREATED,
	});
	await alphaStore.save({
		id: 'fixture-dec-alpha',
		category: 'decision',
		scope: { kind: 'workspace', workspaceId: alphaStore.workspaceScope!.workspaceId },
		title: '虚构决定：Alpha 使用蓝色便签',
		summary: '虚构测试决定：Alpha 工作区的归档便签统一为蓝色。',
		conditions: ['仅限虚构 Alpha 工作区'],
		sources: [sourceConversation],
		createdAt: CREATED + 10,
		updatedAt: CREATED + 10,
	});
	await betaStore.save({
		id: 'fixture-dec-beta',
		category: 'decision',
		scope: { kind: 'workspace', workspaceId: betaStore.workspaceScope!.workspaceId },
		title: '虚构决定：Beta 使用绿色便签',
		summary: '虚构测试决定：Beta 工作区的归档便签统一为绿色。',
		conditions: ['仅限虚构 Beta 工作区'],
		createdAt: CREATED + 20,
		updatedAt: CREATED + 20,
	});
	await alphaStore.save({
		id: 'fixture-exp-alpha',
		category: 'experience',
		scope: { kind: 'workspace', workspaceId: alphaStore.workspaceScope!.workspaceId },
		title: '虚构经验：蓝色便签导出核对流程',
		summary: '先备份，再导出，最后逐项核对。',
		conditions: ['虚拟导出核对任务'],
		experience: { success: '先备份再导出并核对', steps: ['备份', '导出', '逐项核对'] },
		result: '虚构核对通过',
		verification: '虚构测试已核对结果',
		sources: [sourceTask],
		createdAt: CREATED + 30,
		updatedAt: CREATED + 30,
	});
	service.dispose();

	// 旧版主题文件：只作为只读预览材料，格式与旧实现一致。
	await mkdir(join(staging, '.scribe-ai', 'memory', SCOPE), { recursive: true });
	const topicHeader = JSON.stringify({ topic: 'blue-note', summary: '虚构旧主题摘要：蓝色便签', updatedAt: '2026-01-02T03:04:05.000Z', workspace: ALPHA });
	await writeFile(join(staging, '.scribe-ai', 'memory', SCOPE, 'blue-note.txt'), `${topicHeader}\n虚构旧主题正文：蓝色便签按日期归档。\n`);
	await writeFile(join(staging, '.scribe-ai', 'memory', SCOPE, 'ignore-me.txt'), 'not a legacy topic\n');

	// 旧整理与复盘状态文件保留为空状态，确认读取不会改写它们。
	await createFileConsolidationStateStore(staging).save(emptyConsolidationState());
	await createFileRetrospectiveStateStore(staging).save(emptyRetrospectiveState(CREATED));

	// 一个旧的、没有 session 头与消息编号的扁平格式记录，用于核对旧格式兼容读取。
	const legacyDir = join(staging, '.scribe-ai', 'conversations');
	await mkdir(legacyDir, { recursive: true });
	const legacyLines = [
		{
			type: 'start',
			task: {
				id: 'task-legacy-flat',
				request: { conversationId: 'legacy-conv-flat', instruction: '虚构无编号旧会话：核对旧格式。', refs: [] },
				status: 'pending', createdAt: CREATED, updatedAt: CREATED,
			},
			model: { providerId: 'fixture-provider', model: 'fixture-model' },
		},
		{ type: 'messages', taskId: 'task-legacy-flat', messages: [{ role: 'user', content: '虚构无编号旧会话：核对旧格式。' }, { role: 'assistant', content: '虚构旧回复：旧格式可读。' }] },
		{ type: 'finish', taskId: 'task-legacy-flat', status: 'done', turn: 1 },
	];
	await writeFile(join(legacyDir, 'legacy-conv-flat.jsonl'), legacyLines.map((line) => JSON.stringify(line)).join('\n') + '\n');

	// 构建时自检：旧读取链路应能打开这些材料，且旧主题只读预览只看到 1 条有效主题。
	const reRead = createConversationStore(join(staging, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
	const snapshot = await reRead.load('legacy-conv-alpha');
	assert.equal(snapshot.runs.length, 1);
	assert.equal(snapshot.runs[0]!.request.instruction, conversations[0].instruction);
	const topics = await previewLegacyTopics(staging, SCOPE);
	assert.equal(topics.topics.length, 1);
	assert.equal(topics.skipped, 1);
	const checkService = createLongTermMemoryService({ vaultRoot: staging, enabled: () => true, conversationStore: reRead });
	const run = checkService.createRun({ workspacePath: ALPHA, conversationId: 'read-check', taskId: 'read-check' });
	const resident = await run.resident();
	assert.match(resident.text ?? '', /fixture-pref-global|周报先写结论/u);
	assert.match(resident.text ?? '', /蓝色便签/u);
	assert.doesNotMatch(resident.text ?? '', /绿色便签/u);
	checkService.dispose();
}

async function main() {
	// 只允许写入本次虚构夹具目录，或 .work/fixture-rebuild 下的独立重建目录（避免覆盖静态证据）。
	const allowedPrefixes = [FIXTURE_ROOT + '/', join(WORK_ROOT, 'fixture-rebuild') + '/'];
	if (!allowedPrefixes.some((prefix) => target.startsWith(prefix) && target.length > prefix.length)) {
		throw new Error('拒绝写入指定虚构夹具目录以外的路径：' + target);
	}
	if (await exists(target)) {
		const entries = await readdir(target);
		if (entries.length && !force) throw new Error('目标夹具目录已存在且非空，使用 --force 才会重建：' + target);
		if (force) await rm(target, { recursive: true, force: true });
	}
	const staging = join(WORK_ROOT, 'fixture-build-' + process.pid);
	await rm(staging, { recursive: true, force: true });
	try {
		await build(staging);
		await mkdir(dirname(target), { recursive: true });
		await cp(staging, target, { recursive: true });
		console.log(JSON.stringify({ ok: true, target: target.slice(REPO.length + 1) }, null, 2));
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
