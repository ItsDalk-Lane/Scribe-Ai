import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { emptyModelResponse } from '../../../runtime/tests/agentFixture';
import { createConversationStore } from '../../storage/conversationStore';
import { createLongTermMemoryService } from '../runtime';
import { createMemoryRetrospectiveService, withMemoryCommitObserver, type RetrospectiveModels } from '../retrospective';
import { createMemoryRetrospectiveStateStore } from '../retrospectiveState';
import { normalizeMemoryConsolidationSettings, normalizeMemoryRetrospectiveSettings, normalizeMemorySettings } from '../settings';
import { createMemoryConsolidationStateStore } from '../consolidationState';
import { createMemoryConsolidationService } from '../consolidation';
import { createMemoryConsolidationTrigger } from '../consolidationTrigger';
import { saveMemoryCandidate } from '../writes';
import type { MemoryEntry, MemorySourceRef } from '../types';
import { memoryDrive, tempVault } from './helpers';
import {
	BASE_EXPERIENCE, appendVerifiedTask, pendingSuggestions, setupRegression,
} from './consolidationFixture';

void test('第1类：精确重复区分大小写、实际路径、步骤顺序与备注，只有完全一致才自动合并', async (t) => {
	const h = await setupRegression(t);
	for (const suffix of ['a', 'b', 'c', 'd']) await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `同步流程${suffix}`);
	const sa = await h.source('conv-a', 'task-a');
	const sb = await h.source('conv-b', 'task-b');
	const sc = await h.source('conv-c', 'task-c');
	const sd = await h.source('conv-d', 'task-d');
	const first = await saveMemoryCandidate(h.store, {
		category: 'experience', title: '文件同步流程', ...BASE_EXPERIENCE,
		experience: { success: '使用同步命令', steps: ['执行 rsync -a /Doc/Foo 同步'] }, source: sa,
	});
	assert.equal(first.entry.status, 'active');
	const second = await saveMemoryCandidate(h.store, {
		category: 'experience', title: '文件同步流程', ...BASE_EXPERIENCE,
		experience: { success: '使用同步命令', steps: ['执行 rsync -A /Doc/foo 同步'] }, source: sb,
	});
	assert.notEqual(second.entry.id, first.entry.id, '大小写与路径不同的候选不能当作完全重复');
	assert.equal(second.pending, true);
	assert.equal(second.entry.status, 'pending');

	const activeBase = {
		category: 'experience' as const, summary: '完全重复边界测试', tags: ['测试'], conditions: ['需要同步时'],
		experience: { success: '同步做法', steps: ['执行 rsync -a /Doc/Foo 同步'] }, failures: [], result: '同步成功',
		verification: '同步命令输出成功', notes: '',
	};
	const caseA = await h.store.save({ ...activeBase, title: '大小写流程', sources: [sc] });
	const caseB = await h.store.save({
		...activeBase, title: '大小写流程', sources: [sd],
		experience: { success: '同步做法', steps: ['执行 rsync -A /Doc/foo 同步'] },
	});
	const run = await h.service.run({ workspacePath: h.root });
	assert.equal(run.merged.length, 0, '大小写/路径不同不能自动合并');
	assert.equal((await h.store.get(caseA.id))?.status, 'active');
	assert.equal((await h.store.get(caseB.id))?.status, 'active');
	const conflicts = pendingSuggestions(run.suggestions, 'conflict');
	const pairConflict = conflicts.find(item => item.originEntries.some(ref => ref.id === caseA.id) && item.originEntries.some(ref => ref.id === caseB.id));
	assert.ok(pairConflict, '差异内容应进入待确认冲突与差异预览');
	const stepsField = pairConflict.diff?.fields.find(field => field.field === 'steps');
	assert.equal(stepsField?.differs, true);
	assert.ok(stepsField?.values.some(item => item.value.includes('rsync -a /Doc/Foo')));
	assert.ok(stepsField?.values.some(item => item.value.includes('rsync -A /Doc/foo')));
});

void test('第1类补充：步骤顺序与备注不同必须保留差异并待确认', async (t) => {
	const h = await setupRegression(t);
	await appendVerifiedTask(h.conversations, 'conv-a', 'task-a', '顺序任务一');
	await appendVerifiedTask(h.conversations, 'conv-b', 'task-b', '顺序任务二');
	await appendVerifiedTask(h.conversations, 'conv-c', 'task-c', '备注任务一');
	await appendVerifiedTask(h.conversations, 'conv-d', 'task-d', '备注任务二');
	const base = {
		category: 'decision' as const, summary: '规则不同', tags: ['规则'], conditions: ['固定条件'],
		experience: { success: '', steps: [] as string[] }, failures: [], result: '执行结果', verification: '人工核对',
	};
	const orderA = await h.store.save({
		...base, title: '步骤顺序规则', experience: { success: '逐步执行', steps: ['第一步', '第二步'] },
		sources: [await h.source('conv-a', 'task-a')],
	});
	const orderB = await h.store.save({
		...base, title: '步骤顺序规则', experience: { success: '逐步执行', steps: ['第二步', '第一步'] },
		sources: [await h.source('conv-b', 'task-b')],
	});
	const noteA = await h.store.save({ ...base, title: '备注规则', notes: '备注甲', sources: [await h.source('conv-c', 'task-c')] });
	const noteB = await h.store.save({ ...base, title: '备注规则', notes: '备注乙', sources: [await h.source('conv-d', 'task-d')] });
	const run = await h.service.run({ workspacePath: h.root });
	assert.equal(run.merged.length, 0);
	assert.ok(pendingSuggestions(run.suggestions, 'conflict').some(item => item.originEntries.some(ref => ref.id === orderA.id) && item.originEntries.some(ref => ref.id === orderB.id)));
	assert.ok(pendingSuggestions(run.suggestions, 'conflict').some(item => item.originEntries.some(ref => ref.id === noteA.id) && item.originEntries.some(ref => ref.id === noteB.id)));
});

void test('第2类：不合格重复候选不能计入有效证据；自述失败任务与伪造 branch 不能达到技能门槛', async (t) => {
	const h = await setupRegression(t);
	for (const suffix of ['a', 'b', 'c', 'd']) await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `验证流程${suffix}`, undefined, { memoryGrant: true });
	const fields = { ...BASE_EXPERIENCE, title: '有效流程验证', summary: '有效流程摘要', conditions: ['出现测试失败时'] };
	const activeResult = await saveMemoryCandidate(h.store, { category: 'experience', ...fields, source: await h.source('conv-a', 'task-a') });
	const active = activeResult.entry;
	assert.equal(active.status, 'active');
	for (const suffix of ['b', 'c']) {
		const pending = await saveMemoryCandidate(h.store, {
			category: 'experience', ...fields, source: await h.source(`conv-${suffix}`, `task-${suffix}`),
			pendingStatus: 'pending-validation', pendingReason: '待验证',
		});
		assert.equal(pending.pending, true);
		assert.equal(pending.entry.status, 'pending-validation');
		assert.notEqual(pending.entry.id, active.id);
	}
	const activeNow = await h.store.get(active.id);
	assert.equal(activeNow?.evidence.filter(item => item.active).length, 1, '待验证候选不能追加到有效条目证据');
	assert.equal(activeNow?.evidence.filter(item => item.active)[0]?.source.conversationId, 'conv-a');
	const run = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(run.suggestions, 'skill').length, 0, '一条有效记录加待验证候选不能生成技能建议');
	for (const suggestion of run.suggestions) {
		assert.equal(suggestion.originEntries.some(ref => ref.id === active.id), true);
		assert.equal(suggestion.evidence.length, 1);
	}

	// 三条只有用户和助手自述的失败任务，或 done 但无真实工具验证的任务，都不能作为经验证据。
	const selfFailedSources: MemorySourceRef[] = [];
	const selfDoneSources: MemorySourceRef[] = [];
	for (const index of ['1', '2', '3']) {
		await appendVerifiedTask(h.conversations, `conv-self-fail-${index}`, `task-self-fail-${index}`, '自述失败任务', undefined, {
			verified: false, toolError: true, status: 'failed', memoryGrant: true,
		});
		await appendVerifiedTask(h.conversations, `conv-self-done-${index}`, `task-self-done-${index}`, '自述完成任务', undefined, {
			verified: false, memoryGrant: true,
		});
		selfFailedSources.push(await h.source(`conv-self-fail-${index}`, `task-self-fail-${index}`));
		selfDoneSources.push(await h.source(`conv-self-done-${index}`, `task-self-done-${index}`));
	}
	const selfFailed = (await saveMemoryCandidate(h.store, {
		category: 'experience', title: '自述失败流程', ...BASE_EXPERIENCE, summary: '自述失败摘要', source: selfFailedSources[0]!,
	})).entry;
	await h.store.addEvidence(selfFailed.id, selfFailedSources.slice(1));
	const selfDone = (await saveMemoryCandidate(h.store, {
		category: 'experience', title: '自述完成流程', ...BASE_EXPERIENCE, summary: '自述完成摘要', source: selfDoneSources[0]!,
	})).entry;
	await h.store.addEvidence(selfDone.id, selfDoneSources.slice(1));
	const run2 = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(run2.suggestions, 'skill').length, 0, '用户/助手自述不能反查为真实成功验证');
	assert.equal((await h.store.get(selfFailed.id))?.status, 'invalid');
	assert.notEqual((await h.store.get(selfDone.id))?.status, 'active');
	assert.equal((await h.store.get(selfFailed.id))?.evidence.filter(item => item.active).length, 3, '资格不足不全局撤回来源');

	// 同一真实任务伪造三个不同 branch，真实任务身份去重后只有 1 个独立来源。
	await appendVerifiedTask(h.conversations, 'conv-forge', 'task-forge', '同任务伪造分支', undefined, { memoryGrant: true });
	const forged = [
		await h.source('conv-forge', 'task-forge', 'task', undefined, 'fake-branch-1'),
		await h.source('conv-forge', 'task-forge', 'task', undefined, 'fake-branch-2'),
		await h.source('conv-forge', 'task-forge', 'task', undefined, 'fake-branch-3'),
	];
	const forgeEntry = await h.store.save({
		category: 'experience', title: '伪造分支独立流程', summary: '伪造分支独立摘要', tags: ['独立'],
		conditions: ['伪造独立条件'], experience: { success: '伪造独立做法', steps: ['伪造独立步骤'] },
		failures: [], result: '伪造独立结果', verification: '伪造独立验证', sources: forged,
	});
	const run3 = await h.service.run({ workspacePath: h.root });
	assert.equal(forgeEntry.evidence.length, 3, '条目仍保留不同来源表示记录');
	const forgeSuggestions = run3.suggestions.filter(item => item.originEntries.some(ref => ref.id === forgeEntry.id));
	assert.ok(forgeSuggestions.length > 0);
	for (const suggestion of forgeSuggestions) assert.equal(suggestion.independentSources <= 1, true);
	assert.equal(pendingSuggestions(run3.suggestions, 'skill').length, 0, '同任务伪造 branch 不能凑够独立来源门槛');
});

void test('第2类补充：真实复盘成功样本从复盘写入到技能建议保持可用', async (t) => {
	const root = await tempVault(t);
	const conversations = createConversationStore(join(root, 'transcripts'));
	const host = memoryDrive();
	const memory = createLongTermMemoryService({
		vaultRoot: root, drive: host.drive, journal: host.journal, enabled: () => true, conversationStore: conversations,
	});
	const clock = { now: new Date(2026, 0, 15, 12, 0, 0).getTime() };
	let trigger: ReturnType<typeof createMemoryConsolidationTrigger> | undefined;
	const consolidation = createMemoryConsolidationService({
		vaultRoot: root, memory, conversationStore: conversations,
		state: createMemoryConsolidationStateStore(), now: () => clock.now,
		enabled: () => true, skillsEnabled: () => true,
	});
	trigger = createMemoryConsolidationTrigger({ service: consolidation, enabled: () => true });
	const candidate = {
		kind: 'experience', title: '修复测试失败前先定位失败用例', summary: '先运行失败测试定位原因，再修改实现并重新运行。',
		tags: ['测试'], conditions: ['出现测试失败时'], success: '先运行失败用例定位，再修复并重跑测试',
		steps: ['运行失败用例', '修复实现', '重新运行测试'], failures: ['跳过测试直接改实现'], result: '全部测试通过',
		verification: '命令输出显示 9 tests passed', verificationRefs: ['V1'],
	};
	const models: RetrospectiveModels = {
		async send(request) {
			await request.beforeSend?.('https://p.example/v1/chat/completions');
			return emptyModelResponse(JSON.stringify({ candidates: [candidate] }));
		},
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://p.example/v1', source: 'configured' }),
		modelType: () => 'text',
	};
	const settings = normalizeMemoryRetrospectiveSettings({ enabled: true, authorized: true, dailyLimit: 10, monthlyLimit: 100, maxInputBytes: 2_000 });
	const stateStore = createMemoryRetrospectiveStateStore();
	const retrospective = createMemoryRetrospectiveService({
		vaultRoot: root, memory, conversationStore: conversations,
		masterEnabled: () => true, settings: () => settings, models, state: stateStore, now: () => clock.now,
		onCandidatesSaved: (event) => trigger?.notifyRetrospectiveSaved(event),
	});
	t.after(() => { retrospective.dispose(); trigger?.dispose(); });
	await retrospective.refresh();
	const observed = withMemoryCommitObserver(conversations, retrospective);
	const startedAt = clock.now;
	for (const index of [1, 2, 3]) {
		await appendVerifiedTask(observed, `conv-real-${index}`, `task-real-${index}`, '修复测试失败并验证', undefined, {
			memoryGrant: true, createdAt: startedAt + 100 + index, finishedAt: startedAt + 110 + index,
		});
	}
	await retrospective.flush();
	await trigger.flush();
	const store = await memory.storeFor(root);
	const active = await store.list({ statuses: ['active'] });
	assert.equal(active.length, 1);
	assert.equal(active[0]!.evidence.filter(item => item.active).length, 3);
	const listed = await consolidation.listSuggestions({ workspacePath: root });
	const skill = pendingSuggestions(listed.suggestions, 'skill');
	assert.equal(skill.length, 1, '真实成功的复盘候选应能触发技能建议');
	assert.equal(skill[0]!.independentSources, 3);
});

void test('第3类：真实写入冲突路径保留两条与来源差异，确认不升格 pending', async (t) => {
	const h = await setupRegression(t);
	await appendVerifiedTask(h.conversations, 'conv-a', 'task-a', '生产部署策略', undefined, { memoryGrant: true });
	await appendVerifiedTask(h.conversations, 'conv-b', 'task-b', '测试环境部署策略', undefined, { memoryGrant: true });
	const first = await saveMemoryCandidate(h.store, {
		category: 'experience', title: '部署环境策略', summary: '生产环境先检查配置再部署', tags: ['部署'],
		conditions: ['生产环境部署时'], experience: { success: '检查生产配置后再发布', steps: ['检查生产配置', '发布'] },
		failures: [], result: '生产部署成功', verification: '生产检查命令成功', source: await h.source('conv-a', 'task-a'),
	});
	const second = await saveMemoryCandidate(h.store, {
		category: 'experience', title: '部署环境策略', summary: '测试环境先跑冒烟再部署', tags: ['部署'],
		conditions: ['测试环境部署时'], experience: { success: '运行测试环境检查再发布', steps: ['检查测试配置', '运行冒烟', '发布'] },
		failures: [], result: '测试部署成功', verification: '测试检查命令成功', source: await h.source('conv-b', 'task-b'),
	});
	assert.equal(second.pending, true);
	assert.equal(second.reason, 'conflict');
	assert.equal(second.entry.status, 'pending');
	assert.notEqual(second.entry.id, first.entry.id);
	const run = await h.service.run({ workspacePath: h.root });
	const conflict = pendingSuggestions(run.suggestions, 'conflict').find(item =>
		item.originEntries.some(ref => ref.id === first.entry.id) && item.originEntries.some(ref => ref.id === second.entry.id));
	assert.ok(conflict, '真实写入产生的待确认冲突候选也应进入冲突决策');
	assert.equal(conflict.originEntries.length, 2);
	assert.deepEqual(new Set(conflict.evidence.map(item => item.conversationId)), new Set(['conv-a', 'conv-b']));
	const conditions = conflict.diff?.fields.find(field => field.field === 'conditions');
	assert.equal(conditions?.differs, true);
	assert.ok(conditions?.values.some(item => item.value.includes('生产环境部署时')));
	assert.ok(conditions?.values.some(item => item.value.includes('测试环境部署时')));
	assert.equal((await h.store.get(second.entry.id))?.status, 'pending', '整理不得把 pending 候选升格');
	assert.equal((await h.store.get(first.entry.id))?.status, 'active');
	const confirmed = await h.service.confirmSuggestion(conflict.id, {
		workspacePath: h.root, expectedRevision: conflict.revision, expectedDraftHash: conflict.draftHash,
	});
	assert.equal(confirmed.ok, true);
	if (confirmed.ok) {
		assert.equal(confirmed.suggestion.status, 'confirmed');
		assert.equal(confirmed.suggestion.resolution, 'keep-separate');
	}
	assert.equal((await h.store.get(second.entry.id))?.status, 'pending', '确认保留两条后 pending 仍保持 pending');
	assert.equal((await h.store.get(first.entry.id))?.status, 'active');
});

void test('第3类补充：整理与技能开关、事件异步触发与销毁', async () => {
	const calls: string[] = [];
	let enabled = true;
	const trigger = createMemoryConsolidationTrigger({
		service: { run: async (input) => { calls.push(input?.workspacePath ?? ''); await Promise.resolve(); return { workspacePath: input?.workspacePath ?? '', merged: [], suggestions: [], invalidated: [], revision: 0 }; } },
		enabled: () => enabled,
	});
	trigger.notifyMemoryWrite('ws-a');
	trigger.notifyRetrospectiveSaved({ workspacePath: 'ws-a', saved: 1 });
	trigger.notifyMemoryWrite({ workspacePath: 'ws-b' });
	assert.equal(calls.length, 0, '触发必须异步，不能阻塞当前调用');
	await trigger.flush();
	assert.deepEqual([...calls].sort(), ['ws-a', 'ws-b']);
	assert.equal(calls.length, 2, '同一工作区事件合并，不按轮次重复扫描');
	enabled = false;
	trigger.notifyMemoryWrite('ws-a');
	await trigger.flush();
	assert.equal(calls.length, 2, '关闭开关不触发');
	enabled = true;
	trigger.dispose();
	trigger.notifyMemoryWrite('ws-a');
	await trigger.flush();
	assert.equal(calls.length, 2, '销毁后不再触发');

	assert.deepEqual(normalizeMemoryConsolidationSettings(undefined), { enabled: true, skillsEnabled: true });
	assert.deepEqual(normalizeMemoryConsolidationSettings({ enabled: true, skillsEnabled: false }), { enabled: true, skillsEnabled: false });
	assert.deepEqual(normalizeMemoryConsolidationSettings({ enabled: false, skillsEnabled: true }), { enabled: false, skillsEnabled: false });
	const normalized = normalizeMemorySettings({ enabled: true, consolidation: { enabled: true, skillsEnabled: false } });
	assert.deepEqual(normalized.consolidation, { enabled: true, skillsEnabled: false });
});

void test('第3类补充：服务独立开关停用不永久失效，恢复后可用', async (t) => {
	const h = await setupRegression(t);
	const sources: MemorySourceRef[] = [];
	for (const suffix of ['1', '2', '3']) {
		await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, '开关流程', undefined, { memoryGrant: true, factText: '开关验证流程 开关验证摘要 出现测试失败时 先运行失败用例定位再修复并重跑测试 运行失败用例 修复实现 重新运行测试 全部测试通过 命令输出显示9 tests passed' });
		sources.push(await h.source(`conv-${suffix}`, `task-${suffix}`));
	}
	const fields = { ...BASE_EXPERIENCE, title: '开关验证流程', summary: '开关验证摘要' };
	for (const source of sources) await saveMemoryCandidate(h.store, { category: 'experience', ...fields, source });
	h.controls.skillsEnabled = false;
	const noSkillRun = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(noSkillRun.suggestions, 'skill').length, 0);
	assert.ok(pendingSuggestions(noSkillRun.suggestions, 'distill').length > 0);
	h.controls.skillsEnabled = true;
	const skillRun = await h.service.run({ workspacePath: h.root });
	const skillSuggestion = pendingSuggestions(skillRun.suggestions, 'skill')[0]!;
	assert.ok(skillSuggestion);
	h.controls.memoryEnabled = false;
	const disabledRun = await h.service.run({ workspacePath: h.root });
	assert.equal(disabledRun.skipped, 'memory-disabled');
	assert.equal((await h.service.listSuggestions({ workspacePath: h.root })).suggestions.length, 0);
	const disabledConfirm = await h.service.confirmSuggestion(skillSuggestion.id, { workspacePath: h.root, expectedRevision: skillSuggestion.revision });
	assert.equal(disabledConfirm.ok, false);
	if (!disabledConfirm.ok) assert.equal(disabledConfirm.reason, 'disabled');
	h.controls.memoryEnabled = true;
	const restored = await h.service.getSuggestion(skillSuggestion.id, { workspacePath: h.root });
	assert.equal(restored?.status, 'pending');
});

void test('第6类：冲突或真实验证失败不提供技能；归纳撤回后派生失效并移除内容；提炼与归纳有实质结论', async (t) => {
	const h = await setupRegression(t);
	// 三条同标题同步骤但条件不同：必须进入冲突待确认，不能同时生成技能建议。
	const conflictSources: MemorySourceRef[] = [];
	for (const index of ['1', '2', '3']) {
		await appendVerifiedTask(h.conversations, `conv-conflict-${index}`, `task-conflict-${index}`, `冲突流程${index}`, undefined, { memoryGrant: true });
		conflictSources.push(await h.source(`conv-conflict-${index}`, `task-conflict-${index}`));
	}
	const conflictEntries: MemoryEntry[] = [];
	for (const [index, source] of conflictSources.entries()) {
		conflictEntries.push(await h.store.save({
			category: 'experience', title: '同标题测试流程', summary: `第${index}份冲突记录`, conditions: [`条件${index}`],
			tags: ['测试'], experience: { success: '运行测试', steps: ['运行 npm test'] }, failures: ['测试失败'],
			result: '测试通过', verification: '命令输出通过', sources: [source],
		}));
	}
	const conflictRun = await h.service.run({ workspacePath: h.root });
	assert.ok(pendingSuggestions(conflictRun.suggestions, 'conflict').some(item => item.originEntries.some(ref => ref.id === conflictEntries[0]!.id)));
	assert.equal(pendingSuggestions(conflictRun.suggestions, 'skill').length, 0, '存在冲突时不能提供技能建议');

	// 三条真实测试失败的任务不能提供技能，来源被撤回并条目失效。
	const failedSources: MemorySourceRef[] = [];
	for (const index of ['1', '2', '3']) {
		await appendVerifiedTask(h.conversations, `conv-test-fail-${index}`, `task-test-fail-${index}`, `失败测试任务${index}`, undefined, {
			verified: false, toolError: true, memoryGrant: true,
		});
		failedSources.push(await h.source(`conv-test-fail-${index}`, `task-test-fail-${index}`));
	}
	const failedEntry = await h.store.save({
		category: 'experience', title: '失败测试流程', summary: '失败测试摘要', conditions: ['出现测试失败时'],
		tags: ['测试'], experience: { success: '运行测试', steps: ['运行 npm test'] }, failures: ['测试失败'],
		result: '测试失败', verification: '测试命令失败', sources: failedSources,
	});
	const failedRun = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(failedRun.suggestions, 'skill').some(item => item.originEntries.some(ref => ref.id === failedEntry.id)), false);
	assert.equal((await h.store.get(failedEntry.id))?.status, 'invalid');

	// 归纳派生：两份独立经验确认后，撤回一份证据必须重新计算派生，来源不足则失效并移除独有备注。
	await appendVerifiedTask(h.conversations, 'conv-ind-a', 'task-ind-a', '归纳流程甲', undefined, { memoryGrant: true });
	await appendVerifiedTask(h.conversations, 'conv-ind-b', 'task-ind-b', '归纳流程乙', undefined, { memoryGrant: true });
	const indSourceA = await h.source('conv-ind-a', 'task-ind-a');
	const indSourceB = await h.source('conv-ind-b', 'task-ind-b');
	const indBase = {
		category: 'experience' as const, conditions: ['正式发布前'], tags: ['发布'],
		experience: { success: '按统一发布步骤执行', steps: ['检查依赖', '运行测试', '构建产物'] },
		failures: [], result: '发布成功', verification: '测试命令与构建命令均成功',
	};
	const indA = await h.store.save({
		...indBase, title: '归纳发布流程甲', summary: '甲团队记录发布顺序', notes: '甲独有备注ONLY_A', sources: [indSourceA],
	});
	await h.store.save({
		...indBase, title: '归纳发布流程乙', summary: '乙团队记录发布步骤', notes: '乙独有备注ONLY_B', sources: [indSourceB],
	});
	const indRun = await h.service.run({ workspacePath: h.root });
	const induction = pendingSuggestions(indRun.suggestions, 'induction').find(item => item.originEntries.some(ref => ref.id === indA.id))!;
	assert.ok(induction);
	assert.match(induction.memoryDraft?.summary ?? '', /^共性规律：/u);
	assert.doesNotMatch(induction.memoryDraft?.summary ?? '', /甲团队记录发布顺序|乙团队记录发布步骤/u);
	assert.equal(induction.memoryDraft?.notes.includes('ONLY_A'), false);
	assert.equal(induction.memoryDraft?.notes.includes('ONLY_B'), false);
	assert.ok((induction.memoryDraft?.verification ?? '').length > 0, '归纳不能丢失验证');
	const indConfirm = await h.service.confirmSuggestion(induction.id, {
		workspacePath: h.root, expectedRevision: induction.revision, expectedDraftHash: induction.draftHash,
	});
	assert.equal(indConfirm.ok, true);
	if (!indConfirm.ok) return;
	const derived = await h.store.get(indConfirm.appliedEntryId!);
	assert.equal(derived?.status, 'active');
	assert.equal(derived?.notes.includes('ONLY_A'), false);
	await h.store.withdrawSource(indSourceA, 'source-deleted');
	await h.service.reconcile({ workspacePath: h.root });
	const afterDerived = await h.store.get(indConfirm.appliedEntryId!);
	assert.notEqual(afterDerived?.status, 'active', '归纳派生在来源不足时必须失效');
	assert.equal(afterDerived?.notes.includes('ONLY_A'), false, '派生必须移除撤出来源的独有内容');
	assert.equal(await h.service.getSuggestion(induction.id, { workspacePath: h.root }), undefined, '确认后的归纳建议不能保持 confirmed');
	assert.equal(JSON.stringify(await h.stateStore.load()).includes('ONLY_A'), false);

	// 单条提炼必须有实质短结论，倒序或删空方法/条件/结果/验证/照抄均被拒绝。
	await appendVerifiedTask(h.conversations, 'conv-distill', 'task-distill', '单条提炼流程', undefined, { memoryGrant: true });
	const distillEntry = await h.store.save({
		category: 'experience', title: '单条提炼原经验', ...BASE_EXPERIENCE, notes: '提炼备注', sources: [await h.source('conv-distill', 'task-distill')],
	});
	const distillRun = await h.service.run({ workspacePath: h.root });
	const distill = pendingSuggestions(distillRun.suggestions, 'distill').find(item => item.originEntries[0]?.id === distillEntry.id)!;
	assert.ok(distill);
	assert.notEqual(distill.memoryDraft?.summary, distillEntry.summary, '提炼不能原样照抄原摘要');
	assert.ok((distill.memoryDraft?.summary ?? '').length >= 4);
	assert.deepEqual(distill.memoryDraft?.experience.steps, distillEntry.experience.steps);
	assert.deepEqual(distill.memoryDraft?.conditions, distillEntry.conditions);
	assert.equal(distill.memoryDraft?.experience.success, distillEntry.experience.success);
	assert.equal(distill.memoryDraft?.result, distillEntry.result);
	assert.equal(distill.memoryDraft?.verification, distillEntry.verification);
	const baseDraft = distill.memoryDraft;
	const badDrafts = [
		{ ...baseDraft, experience: { ...baseDraft.experience, steps: [...baseDraft.experience.steps].reverse() } },
		{ ...baseDraft, experience: { ...baseDraft.experience, success: '' } },
		{ ...baseDraft, conditions: [] },
		{ ...baseDraft, result: '' },
		{ ...baseDraft, verification: '' },
		{ ...baseDraft, summary: distillEntry.summary },
	];
	for (const bad of badDrafts) {
		const edited = await h.service.editDraft(distill.id, { memoryDraft: bad }, distill.revision, h.root);
		assert.equal(edited.ok, false, '不合格提炼草稿必须被拒绝');
	}
	const goodEdit = await h.service.editDraft(distill.id, {
		memoryDraft: { ...baseDraft, summary: '可复用短结论：出现测试失败时先定位再修复重跑，验证命令通过。' },
	}, distill.revision, h.root);
	assert.equal(goodEdit.ok, true);
	if (!goodEdit.ok) return;
	const distillConfirm = await h.service.confirmSuggestion(distill.id, {
		workspacePath: h.root, expectedRevision: goodEdit.suggestion.revision, expectedDraftHash: goodEdit.suggestion.draftHash,
	});
	assert.equal(distillConfirm.ok, true);
	const updatedOrigin = await h.store.get(distillEntry.id);
	assert.equal(updatedOrigin?.summary.includes('可复用短结论'), true);
	assert.deepEqual(updatedOrigin?.experience.steps, distillEntry.experience.steps);
	assert.equal(updatedOrigin?.evidence.length, 1);
});

void test('第7类：忽略幂等不重复生成，21 条冲突有界持久化不中断服务', async (t) => {
	const h = await setupRegression(t);
	for (const suffix of ['a', 'b', 'c']) await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `忽略流程${suffix}`, undefined, { memoryGrant: true });
	const entry = (await saveMemoryCandidate(h.store, {
		category: 'experience', title: '忽略验证流程', ...BASE_EXPERIENCE, summary: '忽略验证摘要', source: await h.source('conv-a', 'task-a'),
	})).entry;
	const run1 = await h.service.run({ workspacePath: h.root });
	const first = pendingSuggestions(run1.suggestions, 'distill').find(item => item.originEntries[0]?.id === entry.id)!;
	assert.ok(first);
	const ignored1 = await h.service.ignoreSuggestion(first.id, first.revision, h.root);
	assert.equal(ignored1.ok, true);
	if (ignored1.ok) {
		assert.equal(ignored1.suggestion.status, 'ignored');
		assert.equal(ignored1.suggestion.memoryDraft, undefined, '忽略记录不应保留为失效正文');
	}
	const ignoredAgain = await h.service.ignoreSuggestion(first.id, first.revision, h.root);
	assert.equal(ignoredAgain.ok, true, '重复忽略应幂等');
	const runSame = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(runSame.suggestions, 'distill').some(item => item.originEntries[0]?.id === entry.id), false, '同一依据下忽略后不再反复生成');

	await h.store.addEvidence(entry.id, [await h.source('conv-b', 'task-b')]);
	const run2 = await h.service.run({ workspacePath: h.root });
	const second = pendingSuggestions(run2.suggestions, 'distill').find(item => item.originEntries[0]?.id === entry.id)!;
	assert.ok(second, '新增证据后产生新依据的建议');
	assert.notEqual(second.id, first.id);
	const ignored2 = await h.service.ignoreSuggestion(second.id, second.revision, h.root);
	assert.equal(ignored2.ok, true);
	const runAgain = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(runAgain.suggestions, 'distill').some(item => item.originEntries[0]?.id === entry.id), false, '新增证据后的忽略不能每轮重复生成');
	const keptIgnored = await h.service.getSuggestion(first.id, { workspacePath: h.root });
	assert.equal(keptIgnored?.status, 'ignored');

	// 21 条真实写入冲突：有界批处理与持久化校验不能整体失败。
	for (let index = 0; index < 21; index += 1) {
		await appendVerifiedTask(h.conversations, 'conv-many', `task-many-${index}`, `批量冲突任务${index}`, undefined, { memoryGrant: true });
		const source = await h.source('conv-many', `task-many-${index}`);
		await saveMemoryCandidate(h.store, {
			category: 'experience', title: '批量冲突流程', summary: `批量冲突记录${index}`, conditions: [`批量条件${index}`],
			tags: ['批量'], experience: { success: '批量做法', steps: ['批量步骤'] }, failures: [],
			result: '批量成功', verification: '批量验证通过', source,
		});
	}
	const manyRun = await h.service.run({ workspacePath: h.root });
	const bulkConflict = pendingSuggestions(manyRun.suggestions, 'conflict').find(item => item.originEntries.length >= 21);
	assert.ok(bulkConflict, '21 条冲突应形成有界冲突建议');
	assert.equal(bulkConflict.originEntries.length, 21);
	assert.equal(bulkConflict.diff?.fields.find(field => field.field === 'conditions')?.values.length, 21);
	const persisted = await h.stateStore.load();
	assert.ok(persisted && Object.keys(persisted.suggestions).length >= 1);
	const secondRun = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(secondRun.suggestions, 'conflict').filter(item => item.originEntries.length >= 21).length, 0, '重复整理不崩溃且幂等');
});