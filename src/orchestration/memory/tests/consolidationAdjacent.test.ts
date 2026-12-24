import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { createConversationStore } from '../../storage/conversationStore';
import { createLongTermMemoryService } from '../runtime';
import { createMemoryConsolidationService } from '../consolidation';
import { createMemoryConsolidationStateStore } from '../consolidationState';
import { createMemoryConsolidationTrigger } from '../consolidationTrigger';
import { saveMemoryCandidate } from '../writes';
import { skillDraftForUpdate } from '../consolidationRules';
import type { ConsolidationEntryView } from '../consolidationRules';
import type { SkillPlan } from '../consolidationRules';
import type { MemoryEntry, MemorySourceRef } from '../types';
import { memoryDrive, tempVault } from './helpers';
import {
	BASE_EXPERIENCE, appendVerifiedTask, factTextFor, pendingSuggestions, setupRegression, skillDoc, sourceFor,
} from './consolidationFixture';

void test('① 运行中显式记住偏好/决定保持有效；未结束来源不永久撤回，同源缺验证经验不连带偏好', async (t) => {
	const root = await tempVault(t);
	const conversations = createConversationStore(join(root, 'transcripts'));
	const host = memoryDrive();
	const instruction = '记住：以后项目都用 pnpm';
	await conversations.append('conv-runtime', [
		{
			type: 'start',
			task: {
				id: 'task-runtime', request: { conversationId: 'conv-runtime', instruction, refs: [] }, status: 'pending',
				createdAt: 10, updatedAt: 10,
			},
			model: { providerId: 'p', model: 'm' },
		},
		{ type: 'messages', taskId: 'task-runtime', messages: [{ role: 'user', content: instruction }, { role: 'assistant', content: '好的' }] },
	]);
	let trigger: ReturnType<typeof createMemoryConsolidationTrigger> | undefined;
	const memory = createLongTermMemoryService({
		vaultRoot: root, drive: host.drive, journal: host.journal, enabled: () => true, conversationStore: conversations,
		onMemoryWrite: (event) => trigger?.notifyMemoryWrite(event),
	});
	const consolidation = createMemoryConsolidationService({
		vaultRoot: root, memory, conversationStore: conversations, state: createMemoryConsolidationStateStore(),
		enabled: () => true, skillsEnabled: () => true,
	});
	trigger = createMemoryConsolidationTrigger({ service: consolidation, enabled: () => true });
	t.after(() => trigger?.dispose());
	const run = memory.createRun({ workspacePath: '/工作区/甲', conversationId: 'conv-runtime', taskId: 'task-runtime' });
	const result = await run.explicit({
		action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '项目统一使用 pnpm', quote: '以后项目都用 pnpm',
	});
	assert.equal(result.status, 'active');
	const entry = result.entry!;
	const unfinished = await conversations.load('conv-runtime');
	assert.equal(unfinished.runs[0]?.state.status, 'interrupted', '未 finish 记录应还原为 interrupted');
	await trigger.flush();
	const store = await memory.storeFor('/工作区/甲');
	const during = await store.get(entry.id);
	assert.equal(during?.status, 'active', '运行中触发整理不得把明确写入的决定置为失效');
	assert.equal(during?.evidence.filter(item => item.active).length, 1);
	await conversations.append('conv-runtime', [{ type: 'finish', taskId: 'task-runtime', status: 'done', turn: 1, finishedAt: 20 }]);
	trigger.notifyMemoryWrite({ workspacePath: '/工作区/甲' });
	await trigger.flush();
	const afterFinish = await store.get(entry.id);
	assert.equal(afterFinish?.status, 'active', '任务结束后决定仍有效');
	assert.equal(afterFinish?.evidence.filter(item => item.active).length, 1);

	// 同来源缺验证经验只让该经验失效，不全局撤回同来源偏好/决定。
	await appendVerifiedTask(conversations, 'conv-missing-verify', 'task-missing-verify', '同源缺验证任务', undefined, { verified: false, status: 'done' });
	const sharedSource = await sourceFor(conversations, 'conv-missing-verify', 'task-missing-verify', 'message');
	const missingVerify = await store.save({
		category: 'experience', title: '缺验证经验', summary: '缺验证摘要', tags: [], conditions: ['条件'],
		experience: { success: '做法', steps: ['步骤'] }, failures: [], result: '结果', verification: '无工具验证',
		sources: [sharedSource],
	});
	const sharedDecision = await store.save({
		category: 'decision', title: '同源决定', summary: '同源决定摘要', tags: [], conditions: ['条件'],
		experience: { success: '', steps: [] }, failures: [], result: '决定结果', verification: '用户原话确认',
		sources: [sharedSource],
	});
	await consolidation.run({ workspacePath: '/工作区/甲' });
	assert.equal((await store.get(missingVerify.id))?.status, 'invalid', '不满足成功资格的经验应失效');
	assert.equal((await store.get(sharedDecision.id))?.status, 'active', '同源偏好/决定不受经验资格失败影响');
	assert.equal((await store.get(sharedDecision.id))?.evidence.filter(item => item.active).length, 1);
});

void test('② 任务级来源去重、无法确定任务的整会话来源与无关成功命令都不抬高技能资格', async (t) => {
	const h = await setupRegression(t);
	await appendVerifiedTask(h.conversations, 'conv-d1', 'task-d1', '修复测试失败并验证', undefined, { memoryGrant: true });
	await appendVerifiedTask(h.conversations, 'conv-d2', 'task-d2', '修复测试失败并验证二', undefined, { memoryGrant: true });
	const task1 = await h.source('conv-d1', 'task-d1');
	const task2 = await h.source('conv-d2', 'task-d2');
	const conversation1 = await h.source('conv-d1', 'task-d1', 'conversation');
	for (const source of [task1, task2, conversation1]) {
		await saveMemoryCandidate(h.store, {
			category: 'experience', title: '任务级去重流程', ...BASE_EXPERIENCE, summary: '任务级去重摘要', source,
		});
	}
	const dedupRun = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(dedupRun.suggestions, 'skill').length, 0, '同任务整会话与任务来源只计一个任务谱系');

	// 无法确定任何真实验证任务的整会话来源不得充作独立成功来源。
	await appendVerifiedTask(h.conversations, 'conv-unverified', 'task-unverified', '只有自述的整会话', undefined, {
		verified: false, status: 'done', memoryGrant: true,
	});
	const unverifiedConversation = await h.source('conv-unverified', 'task-unverified', 'conversation');
	const unverifiedEntry = (await saveMemoryCandidate(h.store, {
		category: 'experience', title: '无法确定任务整会话流程', ...BASE_EXPERIENCE, summary: '无法确定任务摘要', source: unverifiedConversation,
	})).entry;
	const convRun = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(convRun.suggestions, 'skill').length, 0);
	assert.equal((await h.store.get(unverifiedEntry.id))?.status, 'invalid');

	// 无关的成功命令不能抬高资格：数据库备份经验即使有 3 个成功 npm test 任务也不能生成技能。
	await appendVerifiedTask(h.conversations, 'conv-u1', 'task-u1', '运行测试', undefined, { memoryGrant: true });
	await appendVerifiedTask(h.conversations, 'conv-u2', 'task-u2', '运行测试二', undefined, { memoryGrant: true });
	await appendVerifiedTask(h.conversations, 'conv-u3', 'task-u3', '运行测试三', undefined, { memoryGrant: true });
	const unrelatedFields = {
		category: 'experience' as const, title: '备份数据库', summary: '备份数据库避免丢失', tags: ['数据库'],
		conditions: ['数据库维护时'], experience: { success: '先备份数据库', steps: ['导出数据库备份'] },
		failures: [], result: '数据库备份成功', verification: '备份文件已生成',
	};
	for (const suffix of ['1', '2', '3']) {
		await saveMemoryCandidate(h.store, { ...unrelatedFields, source: await h.source(`conv-u${suffix}`, `task-u${suffix}`) });
	}
	const unrelatedRun = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(unrelatedRun.suggestions, 'skill').some(item => item.title === '备份数据库'), false, '无关成功命令不能抬高技能资格');
});

void test('③ 查询只复核不覆盖用户编辑；来源变化时保留外部编辑并停用派生', async (t) => {
	const h = await setupRegression(t);
	for (const suffix of ['a', 'b']) await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `发布验证${suffix}`, undefined, { memoryGrant: true });
	const base = {
		category: 'experience' as const, conditions: ['正式发布前'], tags: ['发布'],
		experience: { success: '按统一发布步骤执行', steps: ['检查依赖', '运行测试', '构建产物'] },
		failures: [], result: '发布成功', verification: '测试命令与构建命令均成功',
	};
	const first = await h.store.save({
		...base, title: '查询保留流程甲', summary: '甲团队记录发布顺序', sources: [await h.source('conv-a', 'task-a')],
	});
	const second = await h.store.save({
		...base, title: '查询保留流程乙', summary: '乙团队记录发布步骤', sources: [await h.source('conv-b', 'task-b')],
	});
	const run = await h.service.run({ workspacePath: h.root });
	const induction = pendingSuggestions(run.suggestions, 'induction').find(item => item.originEntries.some(ref => ref.id === first.id))!;
	assert.ok(induction);
	const edited = await h.service.editDraft(induction.id, {
		memoryDraft: { ...induction.memoryDraft!, summary: '用户自改归纳摘要_UNIQUE' },
	}, induction.revision, h.root);
	assert.equal(edited.ok, true);
	if (!edited.ok) return;
	const confirmed = await h.service.confirmSuggestion(induction.id, {
		workspacePath: h.root, expectedRevision: edited.suggestion.revision, expectedDraftHash: edited.suggestion.draftHash,
	});
	assert.equal(confirmed.ok, true);
	if (!confirmed.ok) return;
	const derivedId = confirmed.appliedEntryId!;
	assert.equal((await h.store.get(derivedId))?.summary, '用户自改归纳摘要_UNIQUE');
	// 仅查询不得把确认稿重写为默认稿。
	await h.service.listSuggestions({ workspacePath: h.root });
	assert.equal((await h.store.get(derivedId))?.summary, '用户自改归纳摘要_UNIQUE');
	const confirmedView = await h.service.getSuggestion(induction.id, { workspacePath: h.root });
	assert.equal(confirmedView?.memoryDraft?.summary, '用户自改归纳摘要_UNIQUE');
	// 用户直接编辑派生 Markdown 后再查询，不能被默认稿覆盖。
	await h.store.update(derivedId, { summary: '用户直接编辑摘要_UNIQUE' });
	await h.service.listSuggestions({ workspacePath: h.root });
	assert.equal((await h.store.get(derivedId))?.summary, '用户直接编辑摘要_UNIQUE');
	// 来源变化时同样保留外部编辑并停用派生，不冲掉人工内容。
	await h.store.withdrawSource(await h.source('conv-a', 'task-a'), 'source-deleted');
	await h.service.reconcile({ workspacePath: h.root });
	const afterChange = await h.store.get(derivedId);
	assert.equal(afterChange?.summary, '用户直接编辑摘要_UNIQUE');
	assert.notEqual(afterChange?.status, 'active');
	assert.equal(await h.service.getSuggestion(induction.id, { workspacePath: h.root }), undefined);
	assert.ok(second.id);
});

void test('③补充：3→2→1 连续撤源保留追溯关联，低于门槛失效且用户手工稿始终不被覆盖', async (t) => {
	const h = await setupRegression(t);
	const originIds: string[] = [];
	const sources: MemorySourceRef[] = [];
	const wordSets = [
		{ title: 'aardvark xray', summary: 'xylophone quokka', success: 'walrus technique', result: 'vulture outcome', verification: 'nestor verify' },
		{ title: 'bumblebee yak', summary: 'zebra wiggle', success: 'otter approach', result: 'octopus finish', verification: 'platypus check' },
		{ title: 'cuttlefish newt', summary: 'jellyfish vortex', success: 'badger strategy', result: 'heron ending', verification: 'falcon confirmation' },
	];
	for (const [index, suffix] of ['a', 'b', 'c'].entries()) {
		await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `连续撤源${suffix}`, undefined, { memoryGrant: true });
		const source = await h.source(`conv-${suffix}`, `task-${suffix}`);
		sources.push(source);
		const words = wordSets[index]!;
		const entry = await h.store.save({
			category: 'experience', title: words.title, summary: words.summary, tags: ['发布'],
			conditions: ['release-before'], experience: { success: words.success, steps: ['check-deps', 'run-tests'] },
			failures: [], result: words.result, verification: words.verification, sources: [source],
		});
		originIds.push(entry.id);
	}
	const run = await h.service.run({ workspacePath: h.root });
	const induction = pendingSuggestions(run.suggestions, 'induction').find(item => item.originEntries.some(ref => ref.id === originIds[0]))!;
	assert.ok(induction);
	assert.equal(induction.independentSources, 3);
	const edited = await h.service.editDraft(induction.id, {
		memoryDraft: { ...induction.memoryDraft!, summary: '用户手工归纳稿_NEVER_OVERWRITE' },
	}, induction.revision, h.root);
	assert.equal(edited.ok, true);
	if (!edited.ok) return;
	const confirmed = await h.service.confirmSuggestion(induction.id, {
		workspacePath: h.root, expectedRevision: edited.suggestion.revision, expectedDraftHash: edited.suggestion.draftHash,
	});
	assert.equal(confirmed.ok, true);
	if (!confirmed.ok) return;
	const derivedId = confirmed.appliedEntryId!;
	assert.equal((await h.store.get(derivedId))?.summary, '用户手工归纳稿_NEVER_OVERWRITE');

	// 3 -> 2：仍满足门槛，保留剩余来源关联与追溯记录，不覆盖用户手工稿。
	await h.store.withdrawSource(sources[0]!, 'source-deleted');
	const afterFirst = await h.service.listSuggestions({ workspacePath: h.root });
	const trace = afterFirst.suggestions.find(item => item.id === induction.id);
	assert.equal(trace?.status, 'confirmed');
	assert.equal(trace?.originEntries.length, 2, '第一次撤回后追溯记录必须保留剩余来源');
	assert.equal(trace?.evidence.length, 2);
	const remainingIds = new Set([originIds[1]!, originIds[2]!]);
	assert.equal(trace?.originEntries.every(ref => remainingIds.has(ref.id)), true);
	const changes = await h.service.changes({ workspacePath: h.root });
	const recomputed = changes.changes.find(event => event.suggestionId === induction.id && event.reason === 'derived-recomputed');
	assert.ok(recomputed);
	assert.deepEqual(new Set(recomputed.entryIds), new Set([originIds[1], originIds[2]]));
	const derivedAfterFirst = await h.store.get(derivedId);
	assert.equal(derivedAfterFirst?.status, 'active');
	assert.equal(derivedAfterFirst?.summary, '用户手工归纳稿_NEVER_OVERWRITE');

	// 2 -> 1：低于门槛，派生不再生效、建议不再 confirmed，用户手工稿仍保留，剩余有效来源不受影响。
	await h.store.withdrawSource(sources[1]!, 'source-deleted');
	const afterSecond = await h.service.listSuggestions({ workspacePath: h.root });
	assert.equal(afterSecond.suggestions.some(item => item.id === induction.id), false);
	const derivedAfterSecond = await h.store.get(derivedId);
	assert.notEqual(derivedAfterSecond?.status, 'active');
	assert.equal(derivedAfterSecond?.summary, '用户手工归纳稿_NEVER_OVERWRITE', '低于门槛停用也不得冲掉人工内容');
	assert.equal(await h.service.getSuggestion(induction.id, { workspacePath: h.root }), undefined);
	const stillValidOrigin = await h.store.get(originIds[2]!);
	assert.equal(stillValidOrigin?.status, 'superseded');
	assert.equal(stillValidOrigin?.evidence.filter(item => item.active).length, 1, '仍有效来源不受影响');
});

void test('④ 临时排除导致不足时隐藏可恢复，保留用户编辑与忽略决定；永久撤源才清除', async (t) => {
	const denied = new Set<string>();
	const h = await setupRegression(t, {
		withSkills: true,
		authorizeSource: async (ref) => denied.has(ref.conversationId)
			? { allowed: false, permanent: false, reason: 'temporarily-excluded' }
			: { allowed: true },
	});
	const makeSources = async (prefix: string, title: string) => {
		const fields = {
			category: 'experience' as const, title, summary: `${title}摘要`, tags: ['技能'],
			conditions: [`${title}条件`], experience: { success: `${title}方法`, steps: [`${title}步骤一`, `${title}步骤二`] },
			failures: [], result: `${title}结果`, verification: `${title}验证通过`,
		};
		const factText = factTextFor(fields);
		const sources: MemorySourceRef[] = [];
		for (const suffix of ['1', '2', '3']) {
			await appendVerifiedTask(h.conversations, `conv-${prefix}-${suffix}`, `task-${prefix}-${suffix}`, `${title}任务${suffix}`, undefined, { memoryGrant: true, factText });
			sources.push(await h.source(`conv-${prefix}-${suffix}`, `task-${prefix}-${suffix}`));
		}
		for (const source of sources) await saveMemoryCandidate(h.store, { ...fields, source });
		return { sources, fields };
	};
	const pendingScenario = await makeSources('temp-hide', '临时不足隐藏流程');
	const pendingRun = await h.service.run({ workspacePath: h.root });
	const pendingSkill = pendingSuggestions(pendingRun.suggestions, 'skill').find(item => item.title === '临时不足隐藏流程')!;
	assert.ok(pendingSkill);
	const edited = await h.service.editDraft(pendingSkill.id, {
		skillContent: (pendingSkill.skillDraft ?? '') + '\n用户编辑保留_UNIQUE\n',
	}, pendingSkill.revision, h.root);
	assert.equal(edited.ok, true);
	if (!edited.ok) return;
	const editedDraft = edited.suggestion.skillDraft;
	denied.add('conv-temp-hide-1');
	assert.equal(await h.service.getSuggestion(pendingSkill.id, { workspacePath: h.root }), undefined);
	assert.equal((await h.service.listSuggestions({ workspacePath: h.root })).suggestions.some(item => item.id === pendingSkill.id), false);
	denied.delete('conv-temp-hide-1');
	const restored = await h.service.listSuggestions({ workspacePath: h.root });
	const restoredSkill = restored.suggestions.find(item => item.id === pendingSkill.id);
	assert.equal(restoredSkill?.status, 'pending', '临时排除恢复后原建议与编辑必须回来');
	assert.equal(restoredSkill?.skillDraft, editedDraft);
	assert.equal(restoredSkill?.skillDraft?.includes('用户编辑保留_UNIQUE'), true);

	// 已忽略保持忽略，临时排除隐藏后恢复仍是忽略，不重复生成。
	await makeSources('temp-ignore', '临时忽略流程');
	const ignoreRun = await h.service.run({ workspacePath: h.root });
	const ignoreSkill = pendingSuggestions(ignoreRun.suggestions, 'skill').find(item => item.title === '临时忽略流程')!;
	assert.ok(ignoreSkill);
	const ignored = await h.service.ignoreSuggestion(ignoreSkill.id, ignoreSkill.revision, h.root);
	assert.equal(ignored.ok, true);
	denied.add('conv-temp-ignore-1');
	assert.equal((await h.service.listSuggestions({ workspacePath: h.root })).suggestions.some(item => item.id === ignoreSkill.id), false);
	denied.delete('conv-temp-ignore-1');
	const restoredIgnored = (await h.service.listSuggestions({ workspacePath: h.root })).suggestions.find(item => item.id === ignoreSkill.id);
	assert.equal(restoredIgnored?.status, 'ignored');
	const rerun = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(rerun.suggestions, 'skill').some(item => item.title === '临时忽略流程'), false);

	// 永久撤源后才清除建议。
	await h.store.withdrawSource(pendingScenario.sources[0]!, 'source-deleted');
	const afterPermanent = await h.service.listSuggestions({ workspacePath: h.root });
	assert.equal(afterPermanent.suggestions.some(item => item.id === pendingSkill.id), false);
	assert.equal(await h.service.getSuggestion(pendingSkill.id, { workspacePath: h.root }), undefined);
});

void test('⑤ 只剥离真实系统待确认说明；用户以“待确认：”开头的不同备注仍进入冲突', async (t) => {
	const h = await setupRegression(t);
	for (const suffix of ['a', 'b', 'c', 'd']) await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `备注任务${suffix}`, undefined, { memoryGrant: true });
	const base = {
		category: 'experience' as const, title: '备注冲突流程', summary: '仅用户备注不同', tags: ['测试'],
		conditions: ['出现测试失败时'], experience: { success: '运行测试', steps: ['运行测试'] },
		failures: [], result: '测试通过', verification: '命令通过',
	};
	const first = await h.store.save({ ...base, notes: '待确认：用户自定义备注甲', sources: [await h.source('conv-a', 'task-a')] });
	const second = await h.store.save({ ...base, notes: '待确认：用户自定义备注乙', sources: [await h.source('conv-b', 'task-b')] });
	const run = await h.service.run({ workspacePath: h.root });
	assert.equal(run.merged.length, 0);
	const conflict = pendingSuggestions(run.suggestions, 'conflict').find(item =>
		item.originEntries.some(ref => ref.id === first.id) && item.originEntries.some(ref => ref.id === second.id));
	assert.ok(conflict, '仅用户备注不同也必须进入冲突');
	const notesField = conflict.diff?.fields.find(field => field.field === 'notes');
	assert.equal(notesField?.differs, true);
	assert.ok(notesField?.values.some(item => item.value.includes('待确认：用户自定义备注甲')));
	assert.ok(notesField?.values.some(item => item.value.includes('待确认：用户自定义备注乙')));

	const candidateFirst = await saveMemoryCandidate(h.store, { ...base, title: '候选备注流程', notes: '待确认：用户候选备注甲', source: await h.source('conv-c', 'task-c') });
	const candidateSecond = await saveMemoryCandidate(h.store, { ...base, title: '候选备注流程', notes: '待确认：用户候选备注乙', source: await h.source('conv-d', 'task-d') });
	assert.notEqual(candidateSecond.entry.id, candidateFirst.entry.id);
	assert.equal(candidateSecond.pending, true);
	assert.equal(candidateSecond.duplicate, undefined);
	assert.ok(candidateSecond.entry.notes.includes('待确认：用户候选备注乙'));

	// 真实系统生成的待确认说明仍可正确去重。
	await appendVerifiedTask(h.conversations, 'conv-e', 'task-e', '系统说明去重一', undefined, { memoryGrant: true });
	await appendVerifiedTask(h.conversations, 'conv-f', 'task-f', '系统说明去重二', undefined, { memoryGrant: true });
	const pendingFields = { ...base, title: '系统说明去重流程', notes: '用户真实备注' };
	const pendingFirst = await saveMemoryCandidate(h.store, {
		...pendingFields, source: await h.source('conv-e', 'task-e'),
		pendingStatus: 'pending-validation', pendingReason: '待验证',
	});
	const pendingSecond = await saveMemoryCandidate(h.store, {
		...pendingFields, source: await h.source('conv-f', 'task-f'),
		pendingStatus: 'pending-validation', pendingReason: '待验证',
	});
	assert.equal(pendingSecond.duplicate, true);
	assert.equal(pendingSecond.entry.id, pendingFirst.entry.id);
	assert.ok(pendingSecond.entry.notes.includes('用户真实备注'));
	assert.equal(pendingSecond.entry.notes.includes('scribe-memory-system-note'), true);
});

void test('⑥ 51 条同组冲突覆盖全部条目，尾部不落成错误提炼建议', async (t) => {
	const h = await setupRegression(t);
	await appendVerifiedTask(h.conversations, 'conv-many-conflict', 'task-many-conflict', '批量冲突任务', undefined, { memoryGrant: true });
	const source = await h.source('conv-many-conflict', 'task-many-conflict');
	const entries: MemoryEntry[] = [];
	for (let index = 0; index < 51; index += 1) {
		entries.push(await h.store.save({
			category: 'experience', title: '五十一项冲突流程', summary: `冲突记录${index}`, tags: ['冲突'],
			conditions: [`冲突条件${index}`], experience: { success: '冲突方法', steps: ['冲突步骤'] },
			failures: [], result: '冲突结果', verification: '冲突验证', sources: [source],
		}));
	}
	const run = await h.service.run({ workspacePath: h.root });
	const conflicts = pendingSuggestions(run.suggestions, 'conflict');
	const covered = new Set(conflicts.flatMap(item => item.originEntries.map(ref => ref.id)));
	for (const entry of entries) assert.equal(covered.has(entry.id), true, `条目 ${entry.id} 必须归入冲突组`);
	const entryIds = new Set(entries.map(entry => entry.id));
	assert.equal(pendingSuggestions(run.suggestions, 'distill').some(item => entryIds.has(item.originEntries[0]?.id ?? '')), false);
	const persisted = await h.stateStore.load();
	assert.ok(persisted && Object.keys(persisted.suggestions).length > 0);
});

void test('⑦ 最终确认与保存实时拦截新增冲突、取消信号、过期；更新草稿保留用户追加内容', async (t) => {
	let reviewImpl: (content: string, save: (text: string, target?: string) => Promise<void>, signal?: AbortSignal) => Promise<boolean> = async (content, save) => {
		await save(content);
		return true;
	};
	const h = await setupRegression(t, { withSkills: true, review: { draft: (content, save, signal) => reviewImpl(content, save, signal) } });
	const library = h.library!;
	const makeSkill = async (prefix: string, title: string) => {
		const fields = {
			category: 'experience' as const, title, summary: `${title}摘要`, tags: ['技能'],
			conditions: [`${title}条件`], experience: { success: `${title}方法`, steps: [`${title}步骤一`, `${title}步骤二`] },
			failures: [], result: `${title}结果`, verification: `${title}验证通过`,
		};
		const factText = factTextFor(fields);
		const sources: MemorySourceRef[] = [];
		for (const suffix of ['1', '2', '3']) {
			await appendVerifiedTask(h.conversations, `conv-${prefix}-${suffix}`, `task-${prefix}-${suffix}`, `${title}任务${suffix}`, undefined, { memoryGrant: true, factText });
			sources.push(await h.source(`conv-${prefix}-${suffix}`, `task-${prefix}-${suffix}`));
		}
		for (const source of sources) await saveMemoryCandidate(h.store, { ...fields, source });
		return { fields, sources };
	};

	// 审核期间新增同标题条件冲突待确认候选：最终保存必须阻止创建。
	await appendVerifiedTask(h.conversations, 'conv-new-conflict', 'task-new-conflict', '新增冲突任务', undefined, { memoryGrant: true });
	const newConflictSource = await h.source('conv-new-conflict', 'task-new-conflict');
	const conflictSkill = await makeSkill('review-conflict', '审核新增冲突技能');
	const conflictRun = await h.service.run({ workspacePath: h.root });
	const conflictSuggestion = pendingSuggestions(conflictRun.suggestions, 'skill').find(item => item.title === '审核新增冲突技能')!;
	assert.ok(conflictSuggestion);
	reviewImpl = async (content, save) => {
		await saveMemoryCandidate(h.store, {
			...conflictSkill.fields, conditions: ['新增冲突条件'], summary: '审核期间新增冲突摘要', source: newConflictSource,
		});
		await save(content);
		return true;
	};
	const blockedCreate = await h.service.confirmSuggestion(conflictSuggestion.id, {
		workspacePath: h.root, expectedRevision: conflictSuggestion.revision, expectedDraftHash: conflictSuggestion.draftHash,
	});
	assert.equal(blockedCreate.ok, false);
	assert.equal((await library.list()).some(item => item.name === conflictSuggestion.skillTarget!.name), false);

	// 审核期间先 abort 再提交：更新既有技能必须拒绝且原技能不变。
	await library.install(await library.previewDraft(skillDoc('abort-flow', '取消流程', '原正文。\n')));
	const abortBefore = await library.readFile('abort-flow', 'SKILL.md');
	await makeSkill('review-abort', '审核取消更新流程');
	const abortRun = await h.service.run({ workspacePath: h.root });
	const abortSuggestion = pendingSuggestions(abortRun.suggestions, 'skill').find(item => item.title === '审核取消更新流程')!;
	assert.ok(abortSuggestion);
	const chosen = await h.service.setSkillTarget(abortSuggestion.id, { mode: 'update', name: 'abort-flow' }, abortSuggestion.revision, h.root);
	assert.equal(chosen.ok, true);
	if (!chosen.ok) return;
	const controller = new AbortController();
	reviewImpl = async (content, save) => {
		controller.abort();
		await save(content);
		return true;
	};
	const aborted = await h.service.confirmSuggestion(abortSuggestion.id, {
		workspacePath: h.root, expectedRevision: chosen.suggestion.revision, expectedDraftHash: chosen.suggestion.draftHash,
		expectedTarget: { mode: 'update', name: 'abort-flow', destination: '' }, signal: controller.signal,
	});
	assert.equal(aborted.ok, false);
	assert.equal(await library.readFile('abort-flow', 'SKILL.md'), abortBefore);
	// 过期后的最终保存也拒绝（审核期间跨过 TTL 由校验回调拦截）。
	reviewImpl = async (content, save) => { await save(content); return true; };

	// 审核期间过期：最终保存回调必须拒绝，不得创建技能。
	await makeSkill('review-expire', '审核过期流程');
	const expireRun = await h.service.run({ workspacePath: h.root });
	const expireSuggestion = pendingSuggestions(expireRun.suggestions, 'skill').find(item => item.title === '审核过期流程')!;
	assert.ok(expireSuggestion);
	reviewImpl = async (content, save) => {
		h.clock.now += 30 * 24 * 60 * 60 * 1000;
		await save(content);
		return true;
	};
	const expiredSave = await h.service.confirmSuggestion(expireSuggestion.id, {
		workspacePath: h.root, expectedRevision: expireSuggestion.revision, expectedDraftHash: expireSuggestion.draftHash,
	});
	assert.equal(expiredSave.ok, false);
	if (!expiredSave.ok) assert.equal(expiredSave.reason, 'expired');
	assert.equal((await library.list()).some(item => item.name === expireSuggestion.skillTarget!.name), false);
	reviewImpl = async (content, save) => { await save(content); return true; };

	// 新增冲突后旧归纳建议直接确认与重新 run 都不能继续确认或取代冲突方。
	for (const suffix of ['i1', 'i2']) await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `归纳冲突${suffix}`, undefined, { memoryGrant: true });
	const indBase = {
		category: 'experience' as const, conditions: ['release-before'], tags: ['发布'],
		experience: { success: 'walrus technique', steps: ['check-deps', 'run-tests'] },
		failures: [], result: 'vulture outcome', verification: 'nestor verify',
	};
	const indA = await h.store.save({ ...indBase, title: 'aardvark xray', summary: 'xylophone quokka', sources: [await h.source('conv-i1', 'task-i1')] });
	await h.store.save({
		...indBase, title: 'bumblebee yak', summary: 'zebra wiggle',
		experience: { success: 'otter approach', steps: ['check-deps', 'run-tests'] },
		result: 'octopus finish', verification: 'platypus check', sources: [await h.source('conv-i2', 'task-i2')],
	});
	const indRun = await h.service.run({ workspacePath: h.root });
	const indSuggestion = pendingSuggestions(indRun.suggestions, 'induction').find(item => item.originEntries.some(ref => ref.id === indA.id))!;
	assert.ok(indSuggestion);
	await appendVerifiedTask(h.conversations, 'conv-ind-conflict', 'task-ind-conflict', '归纳新增冲突', undefined, { memoryGrant: true });
	await saveMemoryCandidate(h.store, {
		...indBase, title: 'aardvark xray', summary: 'conflict candidate summary unique', conditions: ['conflict-condition'],
		source: await h.source('conv-ind-conflict', 'task-ind-conflict'),
	});
	const directIndConfirm = await h.service.confirmSuggestion(indSuggestion.id, {
		workspacePath: h.root, expectedRevision: indSuggestion.revision, expectedDraftHash: indSuggestion.draftHash,
	});
	assert.equal(directIndConfirm.ok, false);
	assert.equal((await h.store.get(indA.id))?.status, 'active', '冲突时不得取代原条目');
	await h.service.run({ workspacePath: h.root });
	const afterConflictRun = await h.service.listSuggestions({ workspacePath: h.root });
	assert.equal(afterConflictRun.suggestions.some(item => item.id === indSuggestion.id), false, '新增冲突后旧归纳建议应失效');

	// 更新草稿使用成对标记，保留用户追加内容；旧版缺结束标记也不能截断用户正文。
	await library.install(await library.previewDraft(skillDoc('keep-flow', '保留流程', '已有正文。\n')));
	const keepSkill = await makeSkill('review-keep', '审核保留追加流程');
	const keepRun = await h.service.run({ workspacePath: h.root });
	const keepSuggestion = pendingSuggestions(keepRun.suggestions, 'skill').find(item => item.title === '审核保留追加流程')!;
	assert.ok(keepSuggestion);
	const keepChosen = await h.service.setSkillTarget(keepSuggestion.id, { mode: 'update', name: 'keep-flow' }, keepSuggestion.revision, h.root);
	assert.equal(keepChosen.ok, true);
	if (!keepChosen.ok) return;
	const firstUpdate = await h.service.confirmSuggestion(keepSuggestion.id, {
		workspacePath: h.root, expectedRevision: keepChosen.suggestion.revision, expectedDraftHash: keepChosen.suggestion.draftHash,
	});
	assert.equal(firstUpdate.ok, true);
	const beforeAppend = await library.readFile('keep-flow', 'SKILL.md');
	await library.saveFile('keep-flow', 'SKILL.md', beforeAppend + '\nUSER_APPENDED_KEEP\n', beforeAppend);
	await appendVerifiedTask(h.conversations, 'conv-review-keep-4', 'task-review-keep-4', '审核保留追加流程任务4', undefined, {
		memoryGrant: true, factText: factTextFor(keepSkill.fields),
	});
	await saveMemoryCandidate(h.store, {
		...keepSkill.fields, source: await h.source('conv-review-keep-4', 'task-review-keep-4'),
	});
	const keepRun2 = await h.service.run({ workspacePath: h.root });
	const keepSuggestion2 = pendingSuggestions(keepRun2.suggestions, 'skill').find(item => item.title === '审核保留追加流程')!;
	assert.ok(keepSuggestion2);
	const keepTarget2 = await h.service.setSkillTarget(keepSuggestion2.id, { mode: 'update', name: 'keep-flow' }, keepSuggestion2.revision, h.root);
	assert.equal(keepTarget2.ok, true);
	if (!keepTarget2.ok) return;
	assert.ok(keepTarget2.suggestion.skillDraft?.includes('USER_APPENDED_KEEP'), '有界标记更新草稿必须保留用户追加内容');
	assert.equal((keepTarget2.suggestion.skillDraft?.match(/:start -->/gu) ?? []).length, 1);

	const entryView: ConsolidationEntryView = {
		entry: keepSuggestion.originEntries.length ? (await h.store.get(keepSuggestion.originEntries[0]!.id))! : undefined as never,
		evidence: [], lineages: ['x'], qualifiedLineages: ['x'], independentSources: 1,
	};
	const legacyPlan: SkillPlan = {
		kind: 'skill', category: 'experience', scope: { kind: 'global' }, key: 'legacy-key', entries: [entryView],
		title: keepSkill.fields.title, evidence: [], independentSources: 1, lineages: ['x'],
	};
	const legacyBase = skillDoc('keep-flow', '保留流程', '已有正文。\n') + '\n<!-- scribe-memory-skill:oldlegacy -->\n旧生成段落\nUSER_LEGACY_KEEP\n';
	const legacyDraft = skillDraftForUpdate('keep-flow', legacyBase, legacyPlan);
	assert.ok(legacyDraft.includes('USER_LEGACY_KEEP'), '缺少结束标记的旧标记不能截掉用户内容');
});

void test('⑧ 101 条相同项有界合并可完整撤销；永久撤权清除合并记录标题与来源', async (t) => {
	const h = await setupRegression(t);
	await appendVerifiedTask(h.conversations, 'conv-merge-many', 'task-merge-many', '批量合并任务', undefined, { memoryGrant: true });
	const source = await h.source('conv-merge-many', 'task-merge-many');
	const base = {
		category: 'experience' as const, title: '百条合并流程', summary: '百条合并摘要', tags: ['合并'],
		conditions: ['合并条件'], experience: { success: '合并方法', steps: ['合并步骤'] },
		failures: [], result: '合并结果', verification: '合并验证', notes: '合并备注',
	};
	for (let index = 0; index < 101; index += 1) await h.store.save({ ...base, sources: [source] });
	const run = await h.service.run({ workspacePath: h.root });
	assert.equal(run.merged.length, 1);
	const merge = run.merged[0]!;
	assert.equal(merge.mergedEntryIds.length, 100);
	assert.equal((await h.store.list({ statuses: ['active'] })).length, 1);
	const changes = await h.service.changes({ workspacePath: h.root });
	const mergeChanges = changes.changes.filter(event => event.mergeId === merge.id && event.type === 'merge-applied');
	assert.ok(mergeChanges.length >= 1);
	assert.equal(mergeChanges.every(event => (event.entryIds?.length ?? 0) <= 100), true);
	const persisted = await h.stateStore.load();
	assert.ok(persisted?.merges[merge.id]);
	const undone = await h.service.undoMerge(merge.id, { workspacePath: h.root });
	assert.equal(undone.ok, true);
	assert.equal((await h.store.list({ statuses: ['active'] })).length, 101);
	assert.equal((await h.service.listMerges({ workspacePath: h.root })).find(item => item.id === merge.id)?.status, 'undone');

	// 永久撤权：合并记录不得继续展示原标题与来源。
	let revoked = false;
	const secured = await setupRegression(t, {
		authorizeSource: async () => revoked
			? { allowed: false, permanent: true, reason: 'permanently-revoked' }
			: { allowed: true },
	});
	await appendVerifiedTask(secured.conversations, 'conv-secure-1', 'task-secure-1', '撤权合并任务一', undefined, { memoryGrant: true });
	await appendVerifiedTask(secured.conversations, 'conv-secure-2', 'task-secure-2', '撤权合并任务二', undefined, { memoryGrant: true });
	const secureBase = {
		category: 'experience' as const, title: '永久撤权合并标题', summary: '撤权合并摘要', tags: ['撤权'],
		conditions: ['撤权条件'], experience: { success: '撤权方法', steps: ['撤权步骤'] },
		failures: [], result: '撤权结果', verification: '撤权验证', notes: '永久撤权备注',
	};
	await secured.store.save({ ...secureBase, sources: [await secured.source('conv-secure-1', 'task-secure-1')] });
	await secured.store.save({ ...secureBase, sources: [await secured.source('conv-secure-2', 'task-secure-2')] });
	const secureRun = await secured.service.run({ workspacePath: secured.root });
	const secureMerge = secureRun.merged[0]!;
	assert.ok(secureMerge);
	assert.equal(secureMerge.evidence.length, 2);
	revoked = true;
	await secured.service.reconcile({ workspacePath: secured.root });
	const listed = await secured.service.listMerges({ workspacePath: secured.root });
	const scrubbed = listed.find(item => item.id === secureMerge.id);
	assert.ok(scrubbed);
	assert.equal(scrubbed.title, '已清除的合并记录');
	assert.equal(scrubbed.evidence.length, 0);
	const stateJson = JSON.stringify(await secured.stateStore.load());
	assert.equal(stateJson.includes('永久撤权合并标题'), false);
	assert.equal(stateJson.includes('永久撤权备注'), false);
});