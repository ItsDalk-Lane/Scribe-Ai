import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryConflictError, type MemorySourceRef } from '../types';
import { independentSourceCount } from '../sources';
import { saveMemoryCandidate } from '../writes';
import {
	BASE_EXPERIENCE, appendVerifiedTask, factTextFor, pendingSuggestions, setupRegression, type RegressionHarness,
} from './consolidationFixture';

function uniqueInductionWords(index: number) {
	return [
		{ title: 'aardvark xray', summary: 'xylophone quokka', success: 'walrus technique', result: 'vulture outcome', verification: 'VERIFY_UNIQUE_A' },
		{ title: 'bumblebee yak', summary: 'zebra wiggle', success: 'otter approach', result: 'octopus finish', verification: 'VERIFY_UNIQUE_B' },
		{ title: 'caterpillar zebu', summary: 'narwhal puffin', success: 'pelican maneuver', result: 'panther completion', verification: 'VERIFY_UNIQUE_C' },
	][index]!;
}

async function createInductionScenario(h: RegressionHarness, label: string) {
	const originIds: string[] = [];
	const sources: MemorySourceRef[] = [];
	for (const index of [0, 1]) {
		const suffix = `${label}-${index}`;
		await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `归纳删除任务${suffix}`, undefined, { memoryGrant: true });
		const source = await h.source(`conv-${suffix}`, `task-${suffix}`);
		sources.push(source);
		const words = uniqueInductionWords(index);
		const entry = await h.store.save({
			category: 'experience', title: words.title, summary: words.summary, tags: ['归纳'],
			conditions: ['release-before'], experience: { success: words.success, steps: ['check-deps', 'run-tests'] },
			failures: [], result: words.result, verification: words.verification, sources: [source],
		});
		originIds.push(entry.id);
	}
	const run = await h.service.run({ workspacePath: h.root });
	const suggestion = pendingSuggestions(run.suggestions, 'induction').find(item => item.originEntries.some(ref => ref.id === originIds[0]))!;
	assert.ok(suggestion);
	const confirmed = await h.service.confirmSuggestion(suggestion.id, {
		workspacePath: h.root, expectedRevision: suggestion.revision, expectedDraftHash: suggestion.draftHash,
	});
	assert.equal(confirmed.ok, true);
	if (!confirmed.ok) throw new Error('归纳确认失败');
	const derivedId = confirmed.appliedEntryId!;
	const derived = await h.store.get(derivedId);
	assert.equal(derived?.status, 'active');
	assert.ok(derived?.verification.includes('VERIFY_UNIQUE_A'));
	assert.ok(derived?.verification.includes('VERIFY_UNIQUE_B'));
	return { originIds, sources, suggestionId: suggestion.id, derivedId };
}

async function createThreeInductionScenario(h: RegressionHarness, label: string) {
	const originIds: string[] = [];
	for (const index of [0, 1, 2]) {
		const suffix = `${label}-${index}`;
		await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `归纳连续删除任务${suffix}`, undefined, { memoryGrant: true });
		const source = await h.source(`conv-${suffix}`, `task-${suffix}`);
		const words = uniqueInductionWords(index);
		const entry = await h.store.save({
			category: 'experience', title: words.title, summary: words.summary, tags: ['归纳'],
			conditions: ['release-before'], experience: { success: words.success, steps: ['check-deps', 'run-tests'] },
			failures: [], result: words.result, verification: words.verification, sources: [source],
		});
		originIds.push(entry.id);
	}
	const run = await h.service.run({ workspacePath: h.root });
	const suggestion = pendingSuggestions(run.suggestions, 'induction').find(item => item.originEntries.some(ref => ref.id === originIds[0]))!;
	assert.ok(suggestion);
	const confirmed = await h.service.confirmSuggestion(suggestion.id, {
		workspacePath: h.root, expectedRevision: suggestion.revision, expectedDraftHash: suggestion.draftHash,
	});
	assert.equal(confirmed.ok, true);
	if (!confirmed.ok) throw new Error('归纳连续删除确认失败');
	const derivedId = confirmed.appliedEntryId!;
	const derived = await h.store.get(derivedId);
	assert.equal(derived?.status, 'active');
	assert.ok(derived?.verification.includes('VERIFY_UNIQUE_A'));
	assert.ok(derived?.verification.includes('VERIFY_UNIQUE_B'));
	assert.ok(derived?.verification.includes('VERIFY_UNIQUE_C'));
	return { originIds, suggestionId: suggestion.id, derivedId };
}

for (const mode of ['delete', 'purge'] as const) {
	void test(`删除回归③：连续 ${mode === 'delete' ? 'delete' : '彻底清除'} 归纳 3→2→1 保留追溯、重启可用并在不足时失效清理`, async (t) => {
		const h = await setupRegression(t);
		const scenario = await createThreeInductionScenario(h, `continuous-${mode}`);
		if (mode === 'delete') await h.store.delete(scenario.originIds[0]!);
		else await h.store.purge(scenario.originIds[0]!);
		const cleanup1 = await h.service.cleanup({ workspacePath: h.root, entryIds: [scenario.originIds[0]!] });
		assert.equal(cleanup1.removed.includes(scenario.suggestionId), false, '3→2 剩余来源足够时必须保留追溯记录');
		await h.service.reconcile({ workspacePath: h.root });
		const run1 = await h.service.run({ workspacePath: h.root });
		const derived1 = await h.store.get(scenario.derivedId);
		assert.equal(derived1?.status, 'active');
		assert.equal(derived1?.verification.includes('VERIFY_UNIQUE_A'), false, '第一次删除后已删文字必须清除');
		assert.ok(derived1?.verification.includes('VERIFY_UNIQUE_B'));
		assert.ok(derived1?.verification.includes('VERIFY_UNIQUE_C'));
		assert.equal(derived1?.evidence.filter(item => item.active).length, 2);
		assert.equal(independentSourceCount(derived1.evidence), 2);
		const confirmed1 = await h.service.getSuggestion(scenario.suggestionId, { workspacePath: h.root });
		assert.equal(confirmed1?.status, 'confirmed');
		assert.deepEqual(confirmed1?.originEntries.map(ref => ref.id), [scenario.originIds[1], scenario.originIds[2]]);
		assert.equal(confirmed1?.evidence.length, 2);
		assert.equal(JSON.stringify(confirmed1).includes('VERIFY_UNIQUE_A'), false);
		assert.equal(JSON.stringify(run1.suggestions).includes('VERIFY_UNIQUE_A'), false, '新建议不得残留已删文字');

		const restarted = await setupRegression(t, {
			root: h.root, host: h.host, conversations: h.conversations, stateStore: h.stateStore,
		});
		const listed = await restarted.service.listSuggestions({ workspacePath: h.root });
		const reloaded = listed.suggestions.find(item => item.id === scenario.suggestionId);
		assert.equal(reloaded?.status, 'confirmed');
		assert.deepEqual(reloaded?.originEntries.map(ref => ref.id), [scenario.originIds[1], scenario.originIds[2]], '重启后剩余来源关联仍可用');
		assert.equal(reloaded?.evidence.length, 2);
		assert.equal(JSON.stringify(reloaded).includes('VERIFY_UNIQUE_A'), false);
		const trail = await restarted.service.changes({ workspacePath: h.root });
		assert.equal(trail.changes.some(event => JSON.stringify(event).includes(scenario.originIds[1]!) && JSON.stringify(event).includes(scenario.originIds[2]!)), true, '重启后仍可追溯剩余来源变更记录');

		if (mode === 'delete') await restarted.store.delete(scenario.originIds[1]!);
		else await restarted.store.purge(scenario.originIds[1]!);
		const cleanup2 = await restarted.service.cleanup({ workspacePath: h.root, entryIds: [scenario.originIds[1]!] });
		assert.equal(cleanup2.removed.includes(scenario.suggestionId), true, '低于门槛后必须移除关联');
		await restarted.service.reconcile({ workspacePath: h.root });
		const run2 = await restarted.service.run({ workspacePath: h.root });
		const derived2 = await restarted.store.get(scenario.derivedId);
		assert.notEqual(derived2?.status, 'active', '低于门槛后派生必须失效');
		assert.equal(derived2?.verification.includes('VERIFY_UNIQUE_B'), false, '第二次删除后已删文字必须清除');
		assert.equal(derived2?.verification.includes('VERIFY_UNIQUE_C'), true);
		assert.equal(derived2?.evidence.filter(item => item.active).length, 1);
		assert.equal(independentSourceCount(derived2.evidence), 1);
		assert.equal(await restarted.service.getSuggestion(scenario.suggestionId, { workspacePath: h.root }), undefined);
		const suggestionsAfter = await restarted.service.listSuggestions({ workspacePath: h.root });
		assert.equal(suggestionsAfter.suggestions.some(item => item.originEntries.some(ref => ref.id === scenario.derivedId)), false);
		assert.equal(run2.suggestions.some(item => item.originEntries.some(ref => ref.id === scenario.derivedId)), false, '失效派生不得再生成提炼或技能建议');
		assert.equal(JSON.stringify(derived2).includes('VERIFY_UNIQUE_B'), false);
		const finalState = await h.stateStore.load();
		assert.equal(JSON.stringify(finalState?.suggestions ?? {}).includes('VERIFY_UNIQUE_A'), false);
		assert.equal(JSON.stringify(finalState?.suggestions ?? {}).includes('VERIFY_UNIQUE_B'), false);
	});
}

for (const mode of ['delete', 'purge'] as const) {
	void test(`删除回归①：归纳原条目 ${mode === 'delete' ? 'store.delete' : '彻底清除'} 后重算派生并清除已删验证文字与提炼建议`, async (t) => {
		const h = await setupRegression(t);
		const scenario = await createInductionScenario(h, mode);
		if (mode === 'delete') await h.store.delete(scenario.originIds[0]!);
		else await h.store.purge(scenario.originIds[0]!);
		const cleanup = await h.service.cleanup({ workspacePath: h.root, entryIds: [scenario.originIds[0]!] });
		assert.equal(cleanup.removed.includes(scenario.suggestionId), true);
		await h.service.reconcile({ workspacePath: h.root });
		const run = await h.service.run({ workspacePath: h.root });
		const derived = await h.store.get(scenario.derivedId);
		assert.notEqual(derived?.status, 'active', '剩余来源不足时派生必须失效');
		assert.equal(derived?.verification.includes('VERIFY_UNIQUE_A'), false, '已删来源独有验证文字必须移除');
		assert.equal(derived?.verification.includes('VERIFY_UNIQUE_B'), true);
		assert.equal(derived?.evidence.filter(item => item.active).length, 1);
		assert.equal(independentSourceCount(derived.evidence), 1);
		assert.equal(await h.service.getSuggestion(scenario.suggestionId, { workspacePath: h.root }), undefined);
		const allSuggestions = await h.service.listSuggestions({ workspacePath: h.root });
		assert.equal(allSuggestions.suggestions.some(item => item.originEntries.some(ref => ref.id === scenario.derivedId)), false, '失效派生不得再产生提炼或技能建议');
		assert.equal(run.suggestions.some(item => item.originEntries.some(ref => ref.id === scenario.derivedId)), false);
		const remaining = await h.store.get(scenario.originIds[1]!);
		assert.equal(remaining?.status, 'superseded');
		assert.equal(remaining?.evidence.filter(item => item.active).length, 1, '仍有效来源不受影响');
		const rawDerived = await h.store.get(scenario.derivedId);
		assert.equal(JSON.stringify(rawDerived).includes('VERIFY_UNIQUE_A'), false);
	});
}

void test('删除回归①补充：派生写失败时保留关联与溯源，重试成功后再清理', async (t) => {
	const h = await setupRegression(t);
	const scenario = await createInductionScenario(h, 'write-fail');
	await h.store.delete(scenario.originIds[0]!);
	const originalUpdate = h.store.update.bind(h.store);
	h.store.update = async () => { throw new MemoryConflictError('模拟派生写冲突'); };
	try {
		const failedCleanup = await h.service.cleanup({ workspacePath: h.root, entryIds: [scenario.originIds[0]!] });
		assert.equal(failedCleanup.removed.includes(scenario.suggestionId), false, '写失败时不能丢掉溯源建议');
		const state = await h.stateStore.load();
		assert.equal(state?.suggestions[scenario.suggestionId]?.status, 'confirmed');
		assert.equal(state?.suggestions[scenario.suggestionId]?.originEntries.length, 2);
		const derivedStillTracked = await h.store.get(scenario.derivedId);
		assert.equal(derivedStillTracked?.status, 'active');
	} finally {
		h.store.update = originalUpdate;
	}
	const retry = await h.service.cleanup({ workspacePath: h.root, entryIds: [scenario.originIds[0]!] });
	assert.equal(retry.removed.includes(scenario.suggestionId), true);
	const derived = await h.store.get(scenario.derivedId);
	assert.notEqual(derived?.status, 'active');
	assert.equal(derived?.verification.includes('VERIFY_UNIQUE_A'), false);
});

async function createMergeScenario(h: RegressionHarness, label: string) {
	const fields = { title: `合并删除流程${label}`, ...BASE_EXPERIENCE, summary: `合并删除摘要${label}` };
	const factText = factTextFor(fields);
	const entryIds: string[] = [];
	const sources: MemorySourceRef[] = [];
	for (const suffix of ['1', '2', '3']) {
		const conversationId = `conv-${label}-${suffix}`;
		const taskId = `task-${label}-${suffix}`;
		await appendVerifiedTask(h.conversations, conversationId, taskId, `合并删除任务${label}-${suffix}`, undefined, { memoryGrant: true, factText });
		const source = await h.source(conversationId, taskId);
		sources.push(source);
		const entry = await h.store.save({ category: 'experience', ...fields, sources: [source], createdAt: 10 + Number(suffix), updatedAt: 10 + Number(suffix) });
		entryIds.push(entry.id);
	}
	const run = await h.service.run({ workspacePath: h.root });
	const merge = run.merged[0]!;
	assert.ok(merge);
	assert.equal(merge.mergedEntryIds.length, 2);
	assert.equal(merge.independentSources, 3);
	const skill = pendingSuggestions(run.suggestions, 'skill').find(item => item.originEntries[0]?.id === merge.targetEntryId);
	assert.ok(skill, '初始 3 个独立来源应产生技能建议');
	return { entryIds, sources, merge, targetId: merge.targetEntryId, deletedId: merge.mergedEntryIds[0]! };
}

for (const mode of ['delete', 'purge'] as const) {
	void test(`删除回归②：合并原条目 ${mode === 'delete' ? 'store.delete' : '彻底清除'} 后重算目标来源、清除技能建议与合并历史旧计数`, async (t) => {
		const h = await setupRegression(t);
		const scenario = await createMergeScenario(h, mode);
		const deletedEntry = await h.store.get(scenario.deletedId);
		assert.ok(deletedEntry);
		const deletedSourceConversation = deletedEntry.evidence[0]?.source.conversationId;
		if (mode === 'delete') await h.store.delete(scenario.deletedId);
		else await h.store.purge(scenario.deletedId);
		const cleanup = await h.service.cleanup({ workspacePath: h.root, entryIds: [scenario.deletedId] });
		assert.equal(cleanup.removed.length >= 1, true);
		await h.service.reconcile({ workspacePath: h.root });
		const run = await h.service.run({ workspacePath: h.root });
		const target = await h.store.get(scenario.targetId);
		assert.equal(target?.status, 'active');
		assert.equal(target?.evidence.filter(item => item.active).length, 2);
		assert.equal(independentSourceCount(target.evidence), 2);
		const listed = await h.service.listSuggestions({ workspacePath: h.root });
		assert.equal(listed.suggestions.some(item => item.kind === 'skill' && item.originEntries.some(ref => ref.id === scenario.targetId)), false, '不足 3 个来源不得继续展示技能建议');
		assert.equal(run.suggestions.some(item => item.kind === 'skill' && item.originEntries.some(ref => ref.id === scenario.targetId)), false);
		for (const suggestion of [...listed.suggestions, ...run.suggestions]) {
			if (suggestion.originEntries.some(ref => ref.id !== scenario.targetId)) continue;
			assert.equal(suggestion.evidence.some(source => source.conversationId === deletedSourceConversation), false, '新建建议不得引用已删来源');
		}
		const merges = await h.service.listMerges({ workspacePath: h.root });
		const record = merges.find(item => item.id === scenario.merge.id)!;
		assert.ok(record);
		assert.equal(record.title, '已清除的合并记录');
		assert.equal(record.evidence.length, 0);
		assert.equal(record.independentSources, 0, '合并历史清空后不得保留旧来源计数');
		const status = await h.service.status({ workspacePath: h.root });
		assert.equal(status.merges, 0, '已清空历史的合并记录不再计入统计');
	});
}

void test('删除清理补充：统计过滤临时隐藏项', async (t) => {
	let denied = false;
	const h = await setupRegression(t, {
		authorizeSource: async () => denied ? { allowed: false, permanent: false, reason: 'excluded-temp' } : { allowed: true },
	});
	await appendVerifiedTask(h.conversations, 'conv-stat', 'task-stat', '统计隐藏任务', undefined, { memoryGrant: true });
	const saved = await saveMemoryCandidate(h.store, {
		category: 'experience', title: '统计隐藏流程', ...BASE_EXPERIENCE, summary: '统计隐藏摘要', source: await h.source('conv-stat', 'task-stat'),
	});
	assert.equal(saved.entry.status, 'active');
	const run = await h.service.run({ workspacePath: h.root });
	assert.ok(pendingSuggestions(run.suggestions, 'distill').length > 0);
	assert.equal((await h.service.status({ workspacePath: h.root })).pending >= 1, true);
	denied = true;
	assert.equal((await h.service.listSuggestions({ workspacePath: h.root })).suggestions.length, 0);
	assert.equal((await h.service.status({ workspacePath: h.root })).pending, 0, '临时隐藏的建议不得计入状态统计');
	denied = false;
	assert.equal((await h.service.status({ workspacePath: h.root })).pending >= 1, true);
});

void test('删除回收：不存在或已删除引用不影响正常清理', async (t) => {
	const h = await setupRegression(t);
	const cleanup = await h.service.cleanup({ workspacePath: h.root, entryIds: ['missing-id'] });
	assert.equal(cleanup.removed.length, 0);
	assert.equal(cleanup.revision >= 0, true);
});