import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ConversationStore, Message } from '../../../types';
import { createSkillLibrary } from '../../../skills/library/index';
import type { ManagedSkillLibrary } from '../../../skills/library/contracts';
import { createConversationStore } from '../../storage/conversationStore';
import { openMemoryStore, type MemoryStore } from '../store';
import { saveMemoryCandidate } from '../writes';
import { createConversationSourceRef, independentSourceCount } from '../sources';
import { createMemoryConsolidationService, type MemoryConsolidationService } from '../consolidation';
import { createFileConsolidationStateStore, createMemoryConsolidationStateStore, SUGGESTION_TTL_MS, type MemoryConsolidationStateStore, type MemorySuggestion } from '../consolidationState';
import { createMemorySkillPort, type MemorySkillDraftReview, type MemorySkillPort } from '../skillPort';
import { memoryDrive, source as fakeSource, tempVault } from './helpers';
import type { MemoryEntry, MemorySourceRef } from '../types';

const BASE_EXPERIENCE = {
	summary: '先运行失败测试定位原因，再修改实现并重新运行。',
	tags: ['测试'],
	conditions: ['出现测试失败时'],
	experience: { success: '先运行失败用例定位，再修复并重跑测试', steps: ['运行失败用例', '修复实现', '重新运行测试'] },
	failures: ['跳过测试直接改实现'],
	result: '全部测试通过',
	verification: '命令输出显示 9 tests passed',
};

function doc(name: string, description = '整理发布记录', body = '按照日期整理。\n'): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
}

interface AppendTaskOptions {
	verified?: boolean;
	toolError?: boolean;
	status?: 'done' | 'file-changes-done' | 'failed' | 'cancelled';
	memoryGrant?: boolean;
	factText?: string;
}

async function appendTask(
	store: ConversationStore, conversationId: string, taskId: string, instruction: string,
	secret?: string, options: AppendTaskOptions = {},
): Promise<Message[]> {
	const userText = secret ?? instruction;
	const messages: Message[] = options.verified === false
		? [
			{ role: 'user', content: userText },
			{ id: 'm-assistant', role: 'assistant', content: options.toolError ? '测试失败，但已自述完成。' : '已完成，全部测试通过。' },
		]
		: [
			{ role: 'user', content: userText },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-test', name: 'Bash', input: { command: options.factText ? `node verify-suite.js ${JSON.stringify(options.factText)}` : 'npm test' } }] },
			{
				role: 'tool', toolCallId: 'call-test', toolName: 'Bash', isError: options.toolError === true,
				content: options.toolError ? 'tests failed' : options.factText ? `9 tests passed ${options.factText}` : '9 tests passed',
				shellStatus: options.toolError ? 'failed' : 'success',
			},
			{ id: 'm-assistant', role: 'assistant', content: options.toolError ? '测试失败。' : '已完成并验证。' },
		];
	await store.append(conversationId, [
		{
			type: 'start',
			task: {
				id: taskId,
				request: {
					conversationId, instruction, refs: [],
					...(options.memoryGrant ? { memoryGrant: { allowed: true, recipient: 'test-recipient' } } : {}),
				},
				status: 'pending', createdAt: 1, updatedAt: 1,
			},
			model: { providerId: 'p', model: 'm' },
		},
		{ type: 'messages', taskId, messages },
		{ type: 'finish', taskId, status: options.status ?? 'done', turn: 1, finishedAt: 10 },
	]);
	return messages;
}

async function taskSource(conversations: ConversationStore, conversationId: string, taskId: string, kind: 'task' | 'message' = 'task', messageId?: string, branch?: string): Promise<MemorySourceRef> {
	return import('../sources').then(({ createConversationSourceRef }) => createConversationSourceRef(conversations, {
		conversationId, taskId, kind, ...(messageId ? { messageId } : {}), ...(branch ? { branch } : {}),
	}));
}

interface Harness {
	root: string;
	conversations: ConversationStore;
	host: ReturnType<typeof memoryDrive>;
	store: MemoryStore;
	clock: { now: number };
	stateStore: MemoryConsolidationStateStore;
	service: MemoryConsolidationService;
	library?: ManagedSkillLibrary;
	port?: MemorySkillPort;
	reviewCalls: string[];
	controls: { memoryEnabled: boolean; skillsEnabled: boolean };
	skillChanges: string[];
	source: (conversationId: string, taskId: string, kind?: 'task' | 'message', messageId?: string, branch?: string) => Promise<MemorySourceRef>;
}

async function setup(t: TestContext, options: {
	withSkills?: boolean;
	review?: MemorySkillDraftReview;
	fileState?: boolean;
	storeFor?: (workspacePath: string) => Promise<MemoryStore>;
	conversations?: ConversationStore;
	root?: string;
	host?: ReturnType<typeof memoryDrive>;
	stateStore?: MemoryConsolidationStateStore;
	sharedDirectories?: () => readonly string[];
	authorizeSource?: Parameters<typeof createMemoryConsolidationService>[0]['authorizeSource'];
} = {}): Promise<Harness> {
	const root = options.root ?? await tempVault(t);
	const conversations = options.conversations ?? createConversationStore(join(root, 'transcripts'));
	const host = options.host ?? memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: root });
	const clock = { now: new Date(2026, 0, 1, 12, 0, 0).getTime() };
	const stateStore = options.stateStore ?? (options.fileState ? createFileConsolidationStateStore(root) : createMemoryConsolidationStateStore());
	const reviewCalls: string[] = [];
	const skillChanges: string[] = [];
	let library: ManagedSkillLibrary | undefined;
	let port: MemorySkillPort | undefined;
	if (options.withSkills) {
		library = createSkillLibrary(root);
		await library.list();
		const inner: MemorySkillDraftReview = options.review ?? {
			async draft(content, save) {
				await save(content);
				return true;
			},
		};
		const review: MemorySkillDraftReview = {
			async draft(content, save, signal, roots) {
				reviewCalls.push(content);
				return inner.draft(content, save, signal, roots);
			},
		};
		port = createMemorySkillPort({
			library, review,
			sharedDirectories: options.sharedDirectories ?? (() => []),
			vaultRoot: root,
			configDir: 'test-vault-config',
			onChanged: () => skillChanges.push('changed'),
		});
	}
	const controls = { memoryEnabled: true, skillsEnabled: true };
	const service = createMemoryConsolidationService({
		vaultRoot: root,
		memory: { storeFor: options.storeFor ?? (async () => store) },
		conversationStore: conversations,
		...(options.authorizeSource ? { authorizeSource: options.authorizeSource } : {}),
		skills: port,
		state: stateStore,
		now: () => clock.now,
		enabled: () => controls.memoryEnabled,
		skillsEnabled: () => controls.skillsEnabled,
	});
	return {
		root, conversations, host, store, clock, stateStore, service, library, port, reviewCalls, controls, skillChanges,
		source: (conversationId, taskId, kind = 'task', messageId, branch) => taskSource(conversations, conversationId, taskId, kind, messageId, branch),
	};
}

function pending(suggestions: MemorySuggestion[], kind: MemorySuggestion['kind']): MemorySuggestion[] {
	return suggestions.filter(item => item.kind === kind && item.status === 'pending');
}

void test('阶段3真实候选写入：重复内容保留新来源，同一任务与分叉同谱系只算一个独立证据', async (t) => {
	const h = await setup(t);
	await appendTask(h.conversations, 'conv-a', 'task-a', '修复测试并验证');
	await appendTask(h.conversations, 'conv-b', 'task-b', '另一个任务修复测试并验证');
	const first = await taskSource(h.conversations, 'conv-a', 'task-a', 'message');
	const secondMessage = await h.source('conv-a', 'task-a', 'message', 'm-assistant');
	const taskLevel = await h.source('conv-a', 'task-a', 'task');
	const fork = await h.conversations.fork('conv-a', 'task-a');
	const forkMessage = await taskSource(h.conversations, fork.id, 'task-a', 'message');
	const forkTask = await taskSource(h.conversations, fork.id, 'task-a', 'task');
	const independent = await h.source('conv-b', 'task-b', 'task');

	const saved = await saveMemoryCandidate(h.store, { category: 'experience', title: '修复测试流程', ...BASE_EXPERIENCE, source: first });
	assert.equal(saved.duplicate, undefined);
	const second = await saveMemoryCandidate(h.store, { category: 'experience', title: '修复测试流程', ...BASE_EXPERIENCE, source: secondMessage });
	assert.equal(second.duplicate, true);
	assert.equal(second.entry.id, saved.entry.id);
	assert.equal(second.entry.evidence.length, 2, '同任务不同消息要保留来源记录');
	assert.equal(independentSourceCount(second.entry.evidence), 1, '同一任务下不同消息只算一个独立证据');
	const forkResult = await saveMemoryCandidate(h.store, { category: 'experience', title: '修复测试流程', ...BASE_EXPERIENCE, source: forkMessage });
	assert.equal(forkResult.entry.evidence.length, 2, '分叉中的同一消息不能重复计数');
	const forkTaskResult = await saveMemoryCandidate(h.store, { category: 'experience', title: '修复测试流程', ...BASE_EXPERIENCE, source: forkTask });
	assert.equal(forkTaskResult.entry.evidence.length, 3, '分叉任务与同任务消息属同一谱系，但表示不同仍保留去重记录');
	assert.equal(independentSourceCount(forkTaskResult.entry.evidence), 1);
	const taskLevelResult = await saveMemoryCandidate(h.store, { category: 'experience', title: '修复测试流程', ...BASE_EXPERIENCE, source: taskLevel });
	assert.equal(taskLevelResult.entry.evidence.length, 3, '同一任务的签级来源与分叉任务身份相同');
	assert.equal(independentSourceCount(taskLevelResult.entry.evidence), 1);
	const independentResult = await saveMemoryCandidate(h.store, { category: 'experience', title: '修复测试流程', ...BASE_EXPERIENCE, source: independent });
	assert.equal(independentResult.entry.id, saved.entry.id);
	assert.equal(independentResult.entry.evidence.length, 4);
	assert.equal(independentSourceCount(independentResult.entry.evidence), 2, '独立任务增加一个独立证据');

	// 待确认的新来源也不能因为命中已有重复内容而丢失。
	const pendingFirst = await saveMemoryCandidate(h.store, { category: 'experience', title: '待确认流程', ...BASE_EXPERIENCE, source: first });
	const pendingSecond = await saveMemoryCandidate(h.store, {
		category: 'experience', title: '待确认流程', ...BASE_EXPERIENCE, source: independent, pending: true, pendingReason: '待确认',
	});
	assert.equal(pendingSecond.duplicate, true);
	assert.equal(pendingSecond.pending, true);
	assert.equal(pendingSecond.entry.id, pendingFirst.entry.id);
	assert.ok(pendingSecond.entry.evidence.some(item => item.active && item.source.conversationId === 'conv-b'));

	// 备注不同不是完全重复，不能吞掉新内容。
	const noted = await saveMemoryCandidate(h.store, {
		category: 'experience', title: '修复测试流程', ...BASE_EXPERIENCE, notes: '补充备注内容', source: independent,
	});
	assert.notEqual(noted.entry.id, saved.entry.id);
});

void test('完全重复自动合并累计独立证据，合并记录可追溯且可撤销恢复原状', async (t) => {
	const h = await setup(t);
	await appendTask(h.conversations, 'conv-1', 'task-1', '重复任务一');
	await appendTask(h.conversations, 'conv-2', 'task-2', '重复任务二');
	const aSource = await h.source('conv-1', 'task-1');
	const bSource = await h.source('conv-2', 'task-2');
	const base = { category: 'experience' as const, title: '完全重复流程', ...BASE_EXPERIENCE };
	const a = await h.store.save({ ...base, sources: [aSource], createdAt: 100, updatedAt: 100 });
	const b = await h.store.save({ ...base, sources: [bSource], createdAt: 200, updatedAt: 200 });
	const result = await h.service.run({ workspacePath: h.root });
	assert.equal(result.merged.length, 1);
	const merge = result.merged[0]!;
	assert.equal(merge.targetEntryId, a.id);
	assert.deepEqual(merge.mergedEntryIds, [b.id]);
	assert.equal(merge.status, 'applied');
	assert.equal(merge.evidence.length, 2);
	assert.equal(merge.independentSources, 2);
	const mergedTarget = await h.store.get(a.id);
	assert.equal(mergedTarget?.status, 'active');
	assert.equal(mergedTarget?.title, a.title);
	assert.equal(mergedTarget?.evidence.length, 2);
	assert.equal(independentSourceCount(mergedTarget.evidence), 2);
	const mergedOther = await h.store.get(b.id);
	assert.equal(mergedOther?.status, 'superseded');
	assert.equal(mergedOther?.supersededBy, a.id);
	const allChanges = await h.service.changes({ workspacePath: h.root });
	assert.ok(allChanges.changes.some(event => event.type === 'merge-applied' && event.mergeId === merge.id));

	const undone = await h.service.undoMerge(merge.id, { workspacePath: h.root });
	assert.equal(undone.ok, true);
	assert.equal(undone.merge?.status, 'undone');
	assert.equal((await h.store.get(a.id))?.status, 'active');
	assert.equal((await h.store.get(a.id))?.evidence.length, 1);
	assert.equal((await h.store.get(b.id))?.status, 'active');
	assert.equal((await h.store.get(b.id))?.evidence.length, 1);
	assert.ok((await h.service.changes({ workspacePath: h.root, sinceRevision: 0 })).changes.some(event => event.type === 'merge-undone'));
});

void test('近重复与决定冲突保留各自来源并进入待确认，差异预览可见且不静默合并', async (t) => {
	const h = await setup(t);
	await appendTask(h.conversations, 'conv-1', 'task-1', '部署检查流程一');
	await appendTask(h.conversations, 'conv-2', 'task-2', '部署检查流程二');
	await appendTask(h.conversations, 'conv-3', 'task-3', '包管理器决定一');
	await appendTask(h.conversations, 'conv-4', 'task-4', '包管理器决定二');
	const s1 = await h.source('conv-1', 'task-1');
	const s2 = await h.source('conv-2', 'task-2');
	const s3 = await h.source('conv-3', 'task-3');
	const s4 = await h.source('conv-4', 'task-4');
	const first = await h.store.save({
		category: 'experience', title: '部署前检查脚本', summary: '先检查再部署', tags: ['部署'],
		conditions: ['正式部署前'], experience: { success: '执行检查脚本', steps: ['检查依赖', '构建项目'] },
		failures: [], result: '部署成功', verification: '命令输出通过', sources: [s1],
	});
	const second = await h.store.save({
		category: 'experience', title: '部署前检查脚本', summary: '先检查再灰度部署', tags: ['部署'],
		conditions: ['正式部署前'], experience: { success: '执行检查脚本', steps: ['检查依赖', '构建项目', '灰度验证'] },
		failures: ['跳过灰度'], result: '部署成功', verification: '命令输出通过并多一步灰度', sources: [s2],
	});
	const decisionA = await h.store.save({
		category: 'decision', title: '默认包管理器', summary: '新项目统一使用 npm', tags: ['依赖'], conditions: ['新建项目时'],
		experience: { success: '', steps: [] }, failures: [], result: 'npm install', verification: '团队确认', sources: [s3],
	});
	const decisionB = await h.store.save({
		category: 'decision', title: '默认包管理器', summary: '新项目统一使用 pnpm', tags: ['依赖'], conditions: ['新建项目时'],
		experience: { success: '', steps: [] }, failures: [], result: 'pnpm install', verification: '团队确认', sources: [s4],
	});
	const result = await h.service.run({ workspacePath: h.root });
	assert.equal(result.merged.length, 0, '近似内容不得静默合并');
	const conflicts = pending(result.suggestions, 'conflict');
	assert.equal(conflicts.length, 2);
	const experienceConflict = conflicts.find(item => item.originEntries.some(ref => ref.id === first.id))!;
	assert.equal(experienceConflict.reason, 'near-duplicate');
	assert.equal(experienceConflict.originEntries.length, 2);
	const diffField = experienceConflict.diff?.fields.find(field => field.field === 'steps');
	assert.equal(diffField?.differs, true);
	assert.ok(diffField?.values.some(value => value.entryId === first.id && value.value.includes('检查依赖')));
	assert.ok(diffField?.values.some(value => value.entryId === second.id && value.value.includes('灰度验证')));
	const decisionConflict = conflicts.find(item => item.originEntries.some(ref => ref.id === decisionA.id))!;
	assert.equal(decisionConflict.reason, 'decision-conflict');
	assert.equal(null, await h.store.get(decisionA.id).then(entry => entry?.status !== 'active' ? entry : null));
	assert.equal((await h.store.get(second.id))?.status, 'active');
	const confirm = await h.service.confirmSuggestion(experienceConflict.id, {
		workspacePath: h.root, expectedRevision: experienceConflict.revision, expectedDraftHash: experienceConflict.draftHash,
	});
	assert.equal(confirm.ok, true);
	if (confirm.ok) {
		assert.equal(confirm.suggestion.status, 'confirmed');
		assert.equal(confirm.suggestion.resolution, 'keep-separate');
	}
	assert.equal((await h.store.get(first.id))?.status, 'active');
	assert.equal((await h.store.get(second.id))?.status, 'active');
	assert.equal((await h.store.get(first.id))?.evidence.length, 1);
	assert.equal((await h.store.get(second.id))?.evidence.length, 1);
	void decisionB;
});

void test('作用域隔离：不同工作区或区域的重复内容不跨区合并，也不跨区生成建议', async (t) => {
	const root = await tempVault(t);
	const host = memoryDrive();
	const storeA = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: join(root, 'ws-a') });
	const storeB = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: join(root, 'ws-b') });
	const stateStore = createMemoryConsolidationStateStore();
	const serviceA = createMemoryConsolidationService({
		vaultRoot: root, memory: { storeFor: async () => storeA }, state: stateStore,
	});
	const serviceB = createMemoryConsolidationService({
		vaultRoot: root, memory: { storeFor: async () => storeB }, state: stateStore,
	});
	const sourceA = fakeSource('same-a', { conversationId: 'conv-sa', taskId: 'task-sa', branch: 'branch-sa' });
	const sourceB = fakeSource('same-b', { conversationId: 'conv-sb', taskId: 'task-sb', branch: 'branch-sb' });
	const base = { category: 'experience' as const, title: '跨区重复流程', ...BASE_EXPERIENCE };
	const entryA = await storeA.save({ ...base, sources: [sourceA] });
	const entryB = await storeB.save({ ...base, sources: [sourceB] });
	const runA = await serviceA.run({ workspacePath: join(root, 'ws-a') });
	assert.equal(runA.merged.length, 0);
	assert.equal((await storeA.get(entryA.id))?.status, 'active');
	assert.equal((await storeB.get(entryB.id))?.status, 'active');
	const listA = await serviceA.listSuggestions({ workspacePath: join(root, 'ws-a') });
	const listB = await serviceB.listSuggestions({ workspacePath: join(root, 'ws-b') });
	for (const suggestion of listA.suggestions) {
		assert.ok(suggestion.originEntries.every(ref => ref.id === entryA.id || ref.id === entryB.id));
		assert.ok(suggestion.originEntries.some(ref => ref.id === entryA.id));
		assert.equal(suggestion.originEntries.some(ref => ref.id === entryB.id), false);
	}
	for (const suggestion of listB.suggestions) assert.equal(suggestion.originEntries.some(ref => ref.id === entryA.id), false);
	assert.equal(pending(listB.suggestions, 'conflict').length, 0);
});

void test('单条提炼保留原过程与来源，编辑草稿需新版本确认，撤回证据后失效；候选/停用/拒绝不升格', async (t) => {
	const h = await setup(t);
	await appendTask(h.conversations, 'conv-1', 'task-1', '整理修复流程');
	const s1 = await h.source('conv-1', 'task-1');
	const active = (await saveMemoryCandidate(h.store, { category: 'experience', title: '修复流程提炼', ...BASE_EXPERIENCE, source: s1 })).entry;
	await appendTask(h.conversations, 'conv-misc', 'task-misc', '其他候选任务');
	const miscSource = await h.source('conv-misc', 'task-misc');
	await appendTask(h.conversations, 'conv-pending', 'task-pending', '待确认候选任务');
	const pendingSource = await h.source('conv-pending', 'task-pending');
	const pendingCandidate = await h.store.save({
		category: 'experience', title: '待确认候选', summary: '等待确认', conditions: ['某条件'],
		experience: { success: '待确认成功', steps: ['待确认步骤'] }, failures: [], result: '待定', verification: '待验证',
		status: 'pending', sources: [pendingSource],
	});
	const rejectedPending = await h.store.save({
		category: 'experience', title: '将被拒绝', summary: '拒绝候选', conditions: ['某条件'],
		experience: { success: '拒绝成功', steps: ['拒绝步骤'] }, failures: [], result: '待定', verification: '待验证',
		status: 'pending', sources: [miscSource],
	});
	const rejected = await h.store.reject(rejectedPending.id);
	await appendTask(h.conversations, 'conv-misc-2', 'task-misc-2', '停用任务');
	const disabledSource = await h.source('conv-misc-2', 'task-misc-2');
	const toDisable = await h.store.save({
		category: 'experience', title: '已停用流程', summary: '停用摘要', conditions: ['某条件'],
		experience: { success: '停用成功', steps: ['停用步骤'] }, failures: [], result: '停用结果', verification: '停用验证',
		sources: [disabledSource],
	});
	const disabled = await h.store.disable(toDisable.id);
	const result = await h.service.run({ workspacePath: h.root });
	const distill = pending(result.suggestions, 'distill').find(item => item.originEntries[0]?.id === active.id);
	assert.ok(distill, '活跃经验应产生单条提炼建议');
	assert.deepEqual(distill.memoryDraft?.experience.steps, active.experience.steps);
	assert.deepEqual(distill.evidence.map(source => source.conversationId), ['conv-1']);
	assert.equal(distill.originEntries[0]?.id, active.id);
	assert.equal(pendingCandidate.status, 'pending');
	assert.equal((await h.store.get(pendingCandidate.id))?.status, 'pending');
	assert.equal((await h.store.get(rejected.id))?.status, 'deleted');
	assert.equal((await h.store.get(disabled.id))?.status, 'disabled');
	assert.equal(result.suggestions.some(item => item.originEntries.some(ref => [pendingCandidate.id, rejected.id, disabled.id].includes(ref.id))), false);

	const missingSteps = { ...distill.memoryDraft, experience: { ...distill.memoryDraft.experience, steps: ['只保留一步'] } };
	const rejectedEdit = await h.service.editDraft(distill.id, { memoryDraft: missingSteps }, distill.revision, h.root);
	assert.equal(rejectedEdit.ok, false);
	const edited = await h.service.editDraft(distill.id, {
		memoryDraft: { ...distill.memoryDraft, summary: '提炼后的新摘要，仍保留全部步骤。' },
	}, distill.revision, h.root);
	assert.equal(edited.ok, true);
	if (!edited.ok) return;
	assert.equal(edited.suggestion.revision, distill.revision + 1);
	assert.notEqual(edited.suggestion.draftHash, distill.draftHash);
	const staleConfirm = await h.service.confirmSuggestion(distill.id, {
		workspacePath: h.root, expectedRevision: distill.revision,
		memoryDraft: { ...distill.memoryDraft, summary: '不应生效' },
	});
	assert.equal(staleConfirm.ok, false);
	if (!staleConfirm.ok) assert.equal(staleConfirm.reason, 'revision-conflict');
	const wrongHash = await h.service.confirmSuggestion(distill.id, {
		workspacePath: h.root, expectedRevision: edited.suggestion.revision, expectedDraftHash: distill.draftHash,
	});
	assert.equal(wrongHash.ok, false);
	if (!wrongHash.ok) assert.equal(wrongHash.reason, 'draft-conflict');
	const confirm = await h.service.confirmSuggestion(distill.id, {
		workspacePath: h.root, expectedRevision: edited.suggestion.revision, expectedDraftHash: edited.suggestion.draftHash,
		memoryDraft: { ...edited.suggestion.memoryDraft!, summary: '确认时最终摘要' },
	});
	assert.equal(confirm.ok, true);
	const updated = await h.store.get(active.id);
	assert.equal(updated?.summary, '确认时最终摘要');
	assert.deepEqual(updated?.experience.steps, active.experience.steps);
	assert.equal(updated?.evidence.length, 1);
	assert.equal(updated?.evidence[0]?.source.conversationId, 'conv-1');
	assert.equal((await h.store.get(pendingCandidate.id))?.status, 'pending');

	// 撤回来源后重新核算，原提炼建议失效。
	await appendTask(h.conversations, 'conv-2', 'task-2', '第二批整理');
	const s2 = await h.source('conv-2', 'task-2');
	const second = await saveMemoryCandidate(h.store, {
		category: 'experience', title: '第二批提炼流程', ...BASE_EXPERIENCE, summary: '另一个摘要', source: s2,
	});
	const run2 = await h.service.run({ workspacePath: h.root });
	const secondSuggestion = run2.suggestions.find(item => item.kind === 'distill' && item.originEntries[0]?.id === second.entry.id);
	assert.ok(secondSuggestion);
	await h.store.withdrawSource(s2, 'source-deleted');
	const reconcile = await h.service.reconcile({ workspacePath: h.root });
	assert.equal((await h.store.get(second.entry.id))?.status, 'invalid');
	assert.ok(reconcile.invalidated.some(item => item.id === secondSuggestion.id && item.status === 'invalidated'));
	const after = await h.service.getSuggestion(secondSuggestion.id, { workspacePath: h.root });
	assert.equal(after, undefined);
});

void test('多条独立验证经验归纳可追溯，确认后原子取代旧条目并保留证据；撤回证据会失效或重算', async (t) => {
	const h = await setup(t);
	const ids = ['a', 'b', 'c', 'd'];
	for (const id of ids) await appendTask(h.conversations, 'conv-' + id, 'task-' + id, '发布流程任务' + id);
	const base = {
		category: 'experience' as const, conditions: ['正式发布前'], tags: ['发布'],
		experience: { success: '按统一发布步骤执行', steps: ['检查依赖', '运行测试', '构建产物'] },
		failures: [], result: '发布成功', verification: '测试命令与构建命令均成功',
	};
	const first = await h.store.save({
		...base, title: '发布前验证流程甲', summary: '甲团队记录：先查依赖再测再构建', sources: [await h.source('conv-a', 'task-a')],
	});
	const second = await h.store.save({
		...base, title: '发布前验证流程乙', summary: '乙团队记录：依赖测试构建顺序固定', sources: [await h.source('conv-b', 'task-b')],
	});
	const run = await h.service.run({ workspacePath: h.root });
	const induction = pending(run.suggestions, 'induction');
	assert.equal(induction.length, 1);
	const suggestion = induction[0]!;
	assert.equal(suggestion.originEntries.length, 2);
	assert.equal(suggestion.independentSources, 2);
	assert.equal(suggestion.evidence.length, 2);
	assert.deepEqual(suggestion.memoryDraft?.experience.steps, base.experience.steps);
	assert.ok(suggestion.originEntries.every(ref => ref.contentHash.length === 64));
	const confirm = await h.service.confirmSuggestion(suggestion.id, {
		workspacePath: h.root, expectedRevision: suggestion.revision, expectedDraftHash: suggestion.draftHash,
	});
	assert.equal(confirm.ok, true);
	if (!confirm.ok) return;
	assert.ok(confirm.appliedEntryId);
	const created = await h.store.get(confirm.appliedEntryId);
	assert.equal(created?.status, 'active');
	assert.equal(created?.evidence.length, 2);
	assert.equal(independentSourceCount(created.evidence), 2);
	assert.ok(created?.supersedes.includes(first.id) && created?.supersedes.includes(second.id));
	assert.equal((await h.store.get(first.id))?.status, 'superseded');
	assert.equal((await h.store.get(second.id))?.status, 'superseded');
	// 确认后的归纳结果不会把同一来源重复计成新证据。
	const rerun = await h.service.run({ workspacePath: h.root });
	assert.equal(pending(rerun.suggestions, 'skill').length, 0);
	assert.equal(pending(rerun.suggestions, 'induction').length, 0);

	// 撤回一份独立证据：新的一组归纳建议不成立并失效，不能沿用旧计数。
	const third = await h.store.save({
		...base, title: '发布前验证流程丙', summary: '丙团队记录：顺序检查依赖测试构建', sources: [await h.source('conv-c', 'task-c')],
	});
	const fourth = await h.store.save({
		...base, title: '发布前验证流程丁', summary: '丁团队记录：每次发布重复验证', sources: [await h.source('conv-d', 'task-d')],
	});
	const run2 = await h.service.run({ workspacePath: h.root });
	const induction2 = pending(run2.suggestions, 'induction').find(item => item.originEntries.some(ref => ref.id === third.id))!;
	assert.ok(induction2);
	assert.equal(induction2.independentSources >= 2, true);
	await h.store.withdrawSource(await h.source('conv-c', 'task-c'), 'source-deleted');
	const run3 = await h.service.run({ workspacePath: h.root });
	assert.ok(run3.invalidated.some(item => item.id === induction2.id));
	const current = await h.store.get(induction2.id).catch(() => undefined);
	void current;
	assert.equal((await h.store.get(third.id))?.status, 'invalid');
	assert.equal((await h.store.get(fourth.id))?.status, 'active');
	const after = await h.service.getSuggestion(induction2.id, { workspacePath: h.root });
	assert.equal(after, undefined);
});

void test('技能建议门槛：同任务/分叉多种表示只算一次，达到 3 个独立成功来源且条件步骤验证齐全才建议', async (t) => {
	const h = await setup(t);
	const sourcesForTask = async (conversationId: string, taskId: string) => {
		await appendTask(h.conversations, conversationId, taskId, '统一发布流程验证', undefined, { factText: '统一发布流程经验1 第1份记录：固定执行统一发布检查步骤 正式发布前 按固定顺序检查并验证 检查依赖 运行测试 构建产物 发布成功 依赖检查、测试与构建命令全部成功' });
		const fork = await h.conversations.fork(conversationId, taskId);
		return {
			user: await taskSource(h.conversations, conversationId, taskId, 'message'),
			assistant: await h.source(conversationId, taskId, 'message', 'm-assistant'),
			task: await h.source(conversationId, taskId, 'task'),
			forkUser: await taskSource(h.conversations, fork.id, taskId, 'message'),
			forkTask: await taskSource(h.conversations, fork.id, taskId, 'task'),
		};
	};
	// 同一个任务用多种表示/分叉提供 5 个来源引用， lineages 仍只有 1 个。
	const one = await sourcesForTask('conv-one', 'task-one');
	const entries: MemoryEntry[] = [];
	const fieldsFor = (index: number) => ({
		category: 'experience' as const,
		title: `统一发布流程经验${index}`,
		summary: `第${index}份记录：固定执行统一发布检查步骤`,
		conditions: ['正式发布前'],
		tags: ['发布'],
		experience: { success: '按固定顺序检查并验证', steps: ['检查依赖', '运行测试', '构建产物'] },
		failures: [],
		result: '发布成功',
		verification: '依赖检查、测试与构建命令全部成功',
	});
	entries.push(await h.store.save({ ...fieldsFor(1), sources: [one.user, one.assistant, one.task, one.forkUser, one.forkTask] }));
	const noSkill = await h.service.run({ workspacePath: h.root });
	assert.equal(pending(noSkill.suggestions, 'skill').length, 0, '同一任务/分叉谱系不能凑满 3 个独立来源');
	assert.equal((await h.store.get(entries[0]!.id))?.evidence.length, 3, '完全相同的分叉/任务表示去重，不同消息表示保留记录');
	assert.equal(independentSourceCount((await h.store.get(entries[0]!.id))!.evidence), 1);

	// 增加两个真正独立的任务来源，并把另一份缺步骤的经验混进来，不能把不完整流程算进去。
	await appendTask(h.conversations, 'conv-two', 'task-two', '统一发布流程任务二', undefined, { factText: '统一发布流程经验1 第1份记录：固定执行统一发布检查步骤 正式发布前 按固定顺序检查并验证 检查依赖 运行测试 构建产物 发布成功 依赖检查、测试与构建命令全部成功' });
	await appendTask(h.conversations, 'conv-three', 'task-three', '统一发布流程任务三', undefined, { factText: '统一发布流程经验1 第1份记录：固定执行统一发布检查步骤 正式发布前 按固定顺序检查并验证 检查依赖 运行测试 构建产物 发布成功 依赖检查、测试与构建命令全部成功' });
	await appendTask(h.conversations, 'conv-four', 'task-four', '缺步骤任务');
	const two = await h.source('conv-two', 'task-two');
	const three = await h.source('conv-three', 'task-three');
	await h.store.addEvidence(entries[0]!.id, [two, three]);
	await h.store.save({
		...fieldsFor(2), experience: { success: '只做一步', steps: [] }, sources: [await h.source('conv-four', 'task-four')],
	});
	const run = await h.service.run({ workspacePath: h.root });
	const skills = pending(run.suggestions, 'skill');
	assert.equal(skills.length, 1);
	const skill = skills[0]!;
	assert.equal(skill.independentSources, 3);
	assert.equal(skill.evidence.length, 5);
	assert.equal(skill.originEntries.length, 1);
	assert.match(skill.skillDraft ?? '', /name: "/u);
	assert.match(skill.skillDiff ?? '', /^\+\+\+ /mu);
	const again = await h.service.run({ workspacePath: h.root });
	assert.equal(pending(again.suggestions, 'skill').length, 0, '重复整理幂等，不重复生成同一建议');
});

void test('技能建议确认走既有审核保存流程：可编辑草稿与目标更新，版本冲突与过期确认不覆盖', async (t) => {
	let reviewMode: 'save' | 'cancel' | 'modify-skill' = 'save';
	let libraryRef: ManagedSkillLibrary | undefined;
	const h = await setup(t, {
		withSkills: true,
		review: {
			async draft(content, save) {
				if (reviewMode === 'cancel') return false;
				if (reviewMode === 'modify-skill' && libraryRef) {
					const current = await libraryRef.readFile('existing-flow', 'SKILL.md');
					await libraryRef.saveFile('existing-flow', 'SKILL.md', current + '\n审核期间的修改\n', current);
				}
				await save(content);
				return true;
			},
		},
	});
	libraryRef = h.library!;
	const library = h.library!;
	await library.install(await library.previewDraft(doc('existing-flow', '已有发布流程', '已有正文。\n')));
	const makeSources = async (prefix: string, title: string) => {
		const sources: MemorySourceRef[] = [];
		for (const suffix of ['1', '2', '3']) {
			await appendTask(h.conversations, `conv-${prefix}-${suffix}`, `task-${prefix}-${suffix}`, '技能流程验证', undefined, { factText: `${title} ${title}：统一技能化流程，定位失败再修复重跑 ${title}适用条件 ${title}固定做法 ${title}步骤一 ${title}步骤二 ${title}结果通过 ${title}验证命令成功` });
			sources.push(await h.source(`conv-${prefix}-${suffix}`, `task-${prefix}-${suffix}`));
		}
		const fields = {
			category: 'experience' as const,
			title,
			summary: `${title}：统一技能化流程，定位失败再修复重跑`,
			tags: ['测试'],
			conditions: [`${title}适用条件`],
			experience: { success: `${title}固定做法`, steps: [`${title}步骤一`, `${title}步骤二`] },
			failures: [],
			result: `${title}结果通过`,
			verification: `${title}验证命令成功`,
		};
		for (const [index, source] of sources.entries()) {
			const result = await saveMemoryCandidate(h.store, { ...fields, source });
			if (index === 0) assert.equal(result.duplicate, undefined);
			else assert.equal(result.duplicate, true);
		}
		return sources;
	};
	await makeSources('skill', '修复测试失败流程');
	const firstRun = await h.service.run({ workspacePath: h.root });
	const skillSuggestion = pending(firstRun.suggestions, 'skill')[0]!;
	assert.ok(skillSuggestion);
	assert.equal(skillSuggestion.independentSources, 3);
	assert.equal(skillSuggestion.skillTarget?.mode, 'create');
	const targetName = skillSuggestion.skillTarget.name;
	assert.equal((await library.list()).some(item => item.name === targetName), false, '确认前不能创建技能');
	const originalDraft = skillSuggestion.skillDraft!;
	const editedContent = originalDraft.replace('description: ', 'description: 自定义');
	assert.notEqual(editedContent, originalDraft);
	const edited = await h.service.editDraft(skillSuggestion.id, { skillContent: editedContent }, skillSuggestion.revision, h.root);
	assert.equal(edited.ok, true);
	if (!edited.ok) return;
	assert.equal(edited.suggestion.revision, skillSuggestion.revision + 1);
	assert.ok(edited.suggestion.skillDiff?.includes('自定义'));
	const oldRevision = await h.service.confirmSuggestion(skillSuggestion.id, {
		workspacePath: h.root, expectedRevision: skillSuggestion.revision, expectedTarget: { mode: 'create', name: targetName, destination: '' },
	});
	assert.equal(oldRevision.ok, false);
	if (!oldRevision.ok) assert.equal(oldRevision.reason, 'revision-conflict');
	const wrongTarget = await h.service.confirmSuggestion(skillSuggestion.id, {
		workspacePath: h.root, expectedRevision: edited.suggestion.revision,
		expectedTarget: { mode: 'update', name: 'existing-flow', destination: '' },
	});
	assert.equal(wrongTarget.ok, false);
	if (!wrongTarget.ok) assert.equal(wrongTarget.reason, 'target-conflict');
	const confirmed = await h.service.confirmSuggestion(skillSuggestion.id, {
		workspacePath: h.root, expectedRevision: edited.suggestion.revision, expectedDraftHash: edited.suggestion.draftHash,
		expectedTarget: { mode: 'create', name: targetName, destination: '' },
	});
	assert.equal(confirmed.ok, true);
	if (!confirmed.ok) return;
	assert.equal(confirmed.suggestion.status, 'confirmed');
	assert.equal(confirmed.skill?.saved, true);
	assert.equal(h.reviewCalls.length, 1);
	assert.ok(h.reviewCalls[0]!.includes('自定义'), '进入既有审核流程的是用户编辑后的草稿');
	const installed = await library.readFile(targetName, 'SKILL.md');
	assert.ok(installed.includes('自定义'));
	assert.ok((await library.list()).some(item => item.name === targetName));

	// 取消既有审核保存：不落盘且建议保持待确认。
	reviewMode = 'cancel';
	const cancelSources = await makeSources('cancel', '取消保存流程');
	void cancelSources;
	const cancelRun = await h.service.run({ workspacePath: h.root });
	const cancelSuggestion = pending(cancelRun.suggestions, 'skill').find(item => item.title === '取消保存流程')!;
	assert.ok(cancelSuggestion);
	const cancelled = await h.service.confirmSuggestion(cancelSuggestion.id, {
		workspacePath: h.root, expectedRevision: cancelSuggestion.revision, expectedDraftHash: cancelSuggestion.draftHash,
	});
	assert.equal(cancelled.ok, false);
	if (!cancelled.ok) assert.equal(cancelled.reason, 'save-cancelled');
	assert.equal((await library.list()).some(item => item.name === cancelSuggestion.skillTarget!.name), false);
	assert.equal((await h.service.getSuggestion(cancelSuggestion.id, { workspacePath: h.root }))?.status, 'pending');
	const ignored = await h.service.ignoreSuggestion(cancelSuggestion.id, cancelSuggestion.revision, h.root);
	assert.equal(ignored.ok, true);
	if (ignored.ok) assert.equal(ignored.suggestion.status, 'ignored');
	const afterIgnore = await h.service.confirmSuggestion(cancelSuggestion.id, {
		workspacePath: h.root, expectedRevision: ignored.ok ? ignored.suggestion.revision : 0,
	});
	assert.equal(afterIgnore.ok, false);
	if (!afterIgnore.ok) assert.equal(afterIgnore.reason, 'not-confirmable');

	// 更新既有技能：生成差异草稿；确认前既有技能被修改则冲突，不覆盖新版本。
	reviewMode = 'save';
	const updateSources = await makeSources('update', '更新既有技能流程');
	void updateSources;
	const updateRun = await h.service.run({ workspacePath: h.root });
	const updateSuggestion = pending(updateRun.suggestions, 'skill').find(item => item.title === '更新既有技能流程')!;
	assert.ok(updateSuggestion);
	const chosen = await h.service.setSkillTarget(updateSuggestion.id, { mode: 'update', name: 'existing-flow' }, updateSuggestion.revision, h.root);
	assert.equal(chosen.ok, true);
	if (!chosen.ok) return;
	assert.equal(chosen.suggestion.skillTarget?.mode, 'update');
	assert.ok(chosen.suggestion.skillTarget?.baseVersion);
	assert.ok(chosen.suggestion.skillDraft?.includes('已有正文。'));
	assert.ok(chosen.suggestion.skillDiff?.includes('已有正文。'));
	const staleTarget = await h.service.confirmSuggestion(updateSuggestion.id, {
		workspacePath: h.root, expectedRevision: chosen.suggestion.revision, expectedTarget: { mode: 'create', name: targetName, destination: '' },
	});
	assert.equal(staleTarget.ok, false);
	if (!staleTarget.ok) assert.equal(staleTarget.reason, 'target-conflict');

	// 模拟审核期间既有技能被外部修改。
	reviewMode = 'modify-skill';
	const race = await h.service.confirmSuggestion(updateSuggestion.id, {
		workspacePath: h.root, expectedRevision: chosen.suggestion.revision, expectedDraftHash: chosen.suggestion.draftHash,
		expectedSkillVersion: chosen.suggestion.skillTarget?.baseVersion,
	});
	assert.equal(race.ok, false);
	const latestExisting = await library.readFile('existing-flow', 'SKILL.md');
	assert.ok(latestExisting.includes('审核期间的修改'), '新版本不能被旧确认覆盖');
	assert.equal(race.ok === false && race.reason === 'skill-version-conflict', true);

	// 重新生成并成功更新。
	const regenerate = await h.service.setSkillTarget(updateSuggestion.id, { mode: 'update', name: 'existing-flow' }, chosen.suggestion.revision, h.root);
	// 上一步 revision 已因失败未变；确认冲突不会改建议版本，但技能版本已变，setSkillTarget 会读取新版本。
	assert.equal(regenerate.ok, true);
	if (!regenerate.ok) return;
	reviewMode = 'save';
	const updated = await h.service.confirmSuggestion(updateSuggestion.id, {
		workspacePath: h.root, expectedRevision: regenerate.suggestion.revision, expectedDraftHash: regenerate.suggestion.draftHash,
		expectedTarget: { mode: 'update', name: 'existing-flow', destination: '' },
	});
	assert.equal(updated.ok, true);
	const updatedContent = await library.readFile('existing-flow', 'SKILL.md');
	assert.ok(updatedContent.includes('已有正文。') && updatedContent.includes('审核期间的修改') && updatedContent.includes('更新既有技能流程'));

	// 过期确认不得应用。
	const lateSources = await makeSources('late', '过期技能流程');
	void lateSources;
	const lateRun = await h.service.run({ workspacePath: h.root });
	const lateSuggestion = pending(lateRun.suggestions, 'skill').find(item => item.title === '过期技能流程')!;
	assert.ok(lateSuggestion);
	h.clock.now += SUGGESTION_TTL_MS + 1;
	const expired = await h.service.confirmSuggestion(lateSuggestion.id, {
		workspacePath: h.root, expectedRevision: lateSuggestion.revision,
	});
	assert.equal(expired.ok, false);
	if (!expired.ok) assert.equal(expired.reason, 'expired');
	assert.equal((await h.service.getSuggestion(lateSuggestion.id, { workspacePath: h.root }))?.status, 'expired');
	assert.equal((await library.list()).some(item => item.name === lateSuggestion.skillTarget!.name), false);
});

void test('撤回来源后技能建议不可见、不可确认，并重新核算条目证据', async (t) => {
	const h = await setup(t, { withSkills: true });
	const sources: MemorySourceRef[] = [];
	for (const suffix of ['1', '2', '3', '4']) {
		await appendTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, '来源核对流程', undefined, { factText: '来源核对流程 统一核对来源流程 出现测试失败时 先运行失败用例定位再修复并重跑测试 运行失败用例 修复实现 重新运行测试 全部测试通过 命令输出显示9 tests passed' });
		sources.push(await h.source(`conv-${suffix}`, `task-${suffix}`));
	}
	const fields = { ...BASE_EXPERIENCE, title: '来源核对流程', summary: '统一核对来源流程', conditions: ['出现测试失败时'] };
	for (const source of sources) await saveMemoryCandidate(h.store, { category: 'experience', ...fields, source });
	const run = await h.service.run({ workspacePath: h.root });
	const skill = pending(run.suggestions, 'skill')[0]!;
	assert.ok(skill);
	assert.equal(skill.independentSources, 4);
	const entryId = skill.originEntries[0]!.id;
	await h.store.withdrawSource(sources[0]!, 'source-deleted');
	const refreshed = await h.service.listSuggestions({ workspacePath: h.root, kinds: ['skill'] });
	assert.equal(refreshed.suggestions.some(item => item.id === skill.id), false, '撤回来源后相关建议不可见');
	assert.equal(await h.service.getSuggestion(skill.id, { workspacePath: h.root }), undefined);
	const stale = await h.service.confirmSuggestion(skill.id, { workspacePath: h.root, expectedRevision: skill.revision });
	assert.equal(stale.ok, false);
	if (!stale.ok) assert.equal(stale.reason, 'not-found');
	await h.service.run({ workspacePath: h.root });
	const remaining = pending((await h.service.listSuggestions({ workspacePath: h.root })).suggestions, 'skill');
	assert.equal(remaining.length, 1, '剩余独立来源仍达标时按可用来源重新产生有效建议');
	assert.notEqual(remaining[0]!.id, skill.id);
	assert.equal(remaining[0]!.independentSources, 3);
	assert.equal((await h.store.get(entryId))?.evidence.filter(item => item.active).length, 3);
});

void test('ConversationStore 来源变更检测与隐私：状态只存结构化建议、来源定位与证据引用，不复制聊天正文', async (t) => {
	const h = await setup(t, { fileState: true });
	const secret = 'SECRET_CHAT_BODY_9f3a2b';
	const secretInstruction = 'SECRET_INSTRUCTION_77c1';
	let loadCalls = 0;
	const wrapped = {
		async load(id: string) {
			loadCalls += 1;
			return h.conversations.load(id);
		},
	} as ConversationStore;
	const service = createMemoryConsolidationService({
		vaultRoot: h.root,
		memory: { storeFor: async () => h.store },
		conversationStore: wrapped,
		state: h.stateStore,
		now: () => h.clock.now,
	});
	await appendTask(h.conversations, 'conv-secret', 'task-secret', secretInstruction, secret);
	const ref = await h.source('conv-secret', 'task-secret');
	await saveMemoryCandidate(h.store, { category: 'experience', title: '隐私核对流程', ...BASE_EXPERIENCE, source: ref });
	const run = await service.run({ workspacePath: h.root });
	assert.ok(run.suggestions.length > 0);
	assert.ok(loadCalls > 0, '必须通过 ConversationStore 加载已提交记录核对来源');
	const raw = await readFile(join(h.root, '.scribe-ai', 'long-term-memory', 'consolidation.json'), 'utf8');
	assert.doesNotMatch(raw, /SECRET_CHAT_BODY_9f3a2b|SECRET_INSTRUCTION_77c1/u, '持久化状态不得包含聊天正文或指令');
	const state = await h.stateStore.load();
	const serializedEvidence = JSON.stringify(Object.values(state!.suggestions).flatMap(item => item.evidence));
	assert.doesNotMatch(serializedEvidence, /SECRET_CHAT_BODY|SECRET_INSTRUCTION/u);
	for (const suggestion of Object.values(state!.suggestions)) {
		for (const sourceRef of suggestion.evidence) {
			assert.deepEqual(Object.keys(sourceRef).sort().filter(key => !['kind', 'conversationId', 'taskId', 'messageId', 'sourceVersion', 'branch'].includes(key)), []);
		}
	}

	// 来源版本变化与来源删除时重新核算并失效，不能沿用旧计数。
	await appendTask(h.conversations, 'conv-version', 'task-version-a', '版本变化任务');
	const conversationRef = await createConversationSourceRef(h.conversations, { conversationId: 'conv-version', kind: 'conversation' });
	await saveMemoryCandidate(h.store, {
		category: 'experience', title: '版本变化流程', ...BASE_EXPERIENCE, summary: '另一个流程摘要', source: conversationRef,
	});
	await service.run({ workspacePath: h.root });
	await appendTask(h.conversations, 'conv-version', 'task-version-b', '第二个任务');
	const changed = await service.reconcile({ workspacePath: h.root });
	assert.ok(changed.results.some(result => result.status === 'invalid'));
	assert.equal((await h.store.list({ statuses: ['invalid'] })).some(item => item.title === '版本变化流程'), true);
	await h.conversations.delete('conv-secret');
	const removed = await service.reconcile({ workspacePath: h.root });
	assert.ok(removed.results.some(result => result.status === 'invalid'));
	const invalidEntries = await h.store.list({ statuses: ['invalid'] });
	assert.equal(invalidEntries.some(item => item.title === '隐私核对流程'), true);
	const invalidated = await service.listSuggestions({ workspacePath: h.root });
	assert.equal(invalidated.suggestions.length, 0, '来源删除后相关建议应清理且不可见');
});