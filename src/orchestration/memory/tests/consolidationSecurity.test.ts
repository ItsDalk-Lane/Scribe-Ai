import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { createConversationStore } from '../../storage/conversationStore';
import { openMemoryStore } from '../store';
import { normalizeWorkspacePath } from '../paths';
import { createMemoryConsolidationService } from '../consolidation';
import { createMemoryConsolidationStateStore } from '../consolidationState';
import { createMemorySkillPort } from '../skillPort';
import { saveMemoryCandidate } from '../writes';
import type { MemoryEntry, MemorySourceRef } from '../types';
import { memoryDrive, tempVault } from './helpers';
import {
	BASE_EXPERIENCE, TEST_CONFIG_DIR, appendVerifiedTask, factTextFor, pendingSuggestions, setupRegression, skillDoc, sourceFor,
} from './consolidationFixture';

void test('第4类：全部状态的建议在原条目彻底清除时移除正文副本；停用/撤回不可见且不可用，清除流程可调用', async (t) => {
	const h = await setupRegression(t, { fileState: true });
	const entries: MemoryEntry[] = [];
	for (const suffix of ['a', 'b', 'c', 'd']) {
		await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `cleanup-${suffix}-task`, undefined, { memoryGrant: true });
		const entry = await h.store.save({
			category: 'experience', title: `cleanup-${suffix}-alpha`, summary: `unique-${suffix}-summary-omega`, tags: [`tag-${suffix}`],
			conditions: [`condition-${suffix}-alpha`], experience: { success: `method-${suffix}-omega`, steps: [`step-${suffix}-alpha`] },
			failures: [], result: `result-${suffix}-omega`, verification: `verify-${suffix}-alpha`, notes: `UNIQUE_NOTE_${suffix}`,
			sources: [await h.source(`conv-${suffix}`, `task-${suffix}`)],
		});
		entries.push(entry);
	}
	const run = await h.service.run({ workspacePath: h.root });
	const suggestions = entries.map(entry => pendingSuggestions(run.suggestions, 'distill').find(item => item.originEntries[0]?.id === entry.id));
	assert.ok(suggestions.every(Boolean));
	const confirmedSuggestion = suggestions[0];
	const ignoredSuggestion = suggestions[1];
	const expiredSuggestion = suggestions[2];
	const pendingSuggestion = suggestions[3];
	assert.ok(confirmedSuggestion && ignoredSuggestion && expiredSuggestion && pendingSuggestion);
	const confirmed = await h.service.confirmSuggestion(confirmedSuggestion.id, {
		workspacePath: h.root, expectedRevision: confirmedSuggestion.revision, expectedDraftHash: confirmedSuggestion.draftHash,
	});
	assert.equal(confirmed.ok, true);
	const ignored = await h.service.ignoreSuggestion(ignoredSuggestion.id, ignoredSuggestion.revision, h.root);
	assert.equal(ignored.ok, true);
	h.clock.now += 30 * 24 * 60 * 60 * 1000;
	const listedExpired = await h.service.listSuggestions({ workspacePath: h.root });
	const expiredNow = listedExpired.suggestions.find(item => item.id === expiredSuggestion.id);
	assert.equal(expiredNow?.status, 'expired');
	// 过期建议不再返回草稿/差异正文。
	assert.equal(expiredNow?.memoryDraft, undefined);
	assert.equal(expiredNow?.diff, undefined);

	for (const entry of entries) await h.store.purge(entry.id);
	const cleanup = await h.service.cleanup({ workspacePath: h.root });
	for (const suggestion of [confirmedSuggestion, ignoredSuggestion, expiredSuggestion, pendingSuggestion]) {
		assert.ok(suggestion);
		assert.equal(cleanup.removed.includes(suggestion.id), true);
		assert.equal(await h.service.getSuggestion(suggestion.id, { workspacePath: h.root }), undefined);
	}
	const afterCleanup = await h.service.listSuggestions({ workspacePath: h.root });
	assert.equal(afterCleanup.suggestions.length, 0);
	const rawState = JSON.stringify(await h.stateStore.load());
	for (const marker of ['UNIQUE_NOTE_a', 'UNIQUE_NOTE_b', 'UNIQUE_NOTE_c', 'UNIQUE_NOTE_d', '"memoryDraft"', '"diff"']) {
		assert.equal(rawState.includes(marker), false, '彻底清除后持久状态不能保留正文、差异或草稿副本');
	}
	const rawText = await import('node:fs/promises').then(fs => fs.readFile(join(h.root, '.scribe-ai', 'long-term-memory', 'consolidation.json'), 'utf8'));
	assert.equal(/UNIQUE_NOTE_[abcd]/u.test(rawText), false);

	// 合并记录在相关条目彻底清除后也必须移除标题与来源副本。
	const mergeEntries = [];
	for (const suffix of ['m1', 'm2']) {
		await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `合并清理${suffix}`, undefined, { memoryGrant: true });
		mergeEntries.push(await h.store.save({
			category: 'experience', title: 'UNIQUE_MERGE_TITLE', summary: '合并清理摘要', tags: ['合并'],
			conditions: ['合并清理条件'], experience: { success: '合并清理方法', steps: ['合并清理步骤'] },
			failures: [], result: '合并清理结果', verification: '合并清理验证', notes: 'UNIQUE_MERGE_NOTE',
			sources: [await h.source(`conv-${suffix}`, `task-${suffix}`)],
		}));
	}
	const mergeRun = await h.service.run({ workspacePath: h.root });
	assert.equal(mergeRun.merged.length, 1);
	for (const entry of mergeEntries) await h.store.purge(entry.id);
	await h.service.cleanup({ workspacePath: h.root });
	const merges = await h.service.listMerges({ workspacePath: h.root });
	assert.equal(merges[0]?.title, '已清除的合并记录');
	assert.equal(merges[0]?.evidence.length, 0);
	const mergeState = JSON.stringify(await h.stateStore.load());
	assert.equal(mergeState.includes('UNIQUE_MERGE_TITLE'), false);
	assert.equal(mergeState.includes('UNIQUE_MERGE_NOTE'), false);

	// 停用条目后建议不可见、不可用；恢复后重新可见。撤回来源后不可见且持久副本清除。
	await appendVerifiedTask(h.conversations, 'conv-disable', 'task-disable', '停用流程', undefined, { memoryGrant: true });
	const tempEntry = await h.store.save({
		category: 'experience', title: '停用恢复流程', summary: '停用恢复摘要', tags: ['停用'],
		conditions: ['停用条件'], experience: { success: '停用方法', steps: ['停用步骤'] }, failures: [],
		result: '停用结果', verification: '停用验证', notes: 'UNIQUE_DISABLE_NOTE', sources: [await h.source('conv-disable', 'task-disable')],
	});
	const tempRun = await h.service.run({ workspacePath: h.root });
	const tempSuggestion = pendingSuggestions(tempRun.suggestions, 'distill').find(item => item.originEntries[0]?.id === tempEntry.id)!;
	assert.ok(tempSuggestion);
	await h.store.disable(tempEntry.id);
	assert.equal((await h.service.listSuggestions({ workspacePath: h.root })).suggestions.some(item => item.id === tempSuggestion.id), false);
	assert.equal(await h.service.getSuggestion(tempSuggestion.id, { workspacePath: h.root }), undefined);
	const hiddenConfirm = await h.service.confirmSuggestion(tempSuggestion.id, { workspacePath: h.root, expectedRevision: tempSuggestion.revision });
	assert.equal(hiddenConfirm.ok, false);
	assert.equal(JSON.stringify(hiddenConfirm).includes('UNIQUE_DISABLE_NOTE'), false);
	await h.store.restore(tempEntry.id);
	const restoredList = await h.service.listSuggestions({ workspacePath: h.root });
	const restoredSuggestion = restoredList.suggestions.find(item => item.id === tempSuggestion.id);
	assert.equal(restoredSuggestion?.status, 'pending', '临时停用恢复后建议重新可见');
	await h.store.withdrawSource(await h.source('conv-disable', 'task-disable'), 'source-deleted');
	const withdrawnList = await h.service.listSuggestions({ workspacePath: h.root });
	assert.equal(withdrawnList.suggestions.some(item => item.id === tempSuggestion.id), false);
	assert.equal(await h.service.getSuggestion(tempSuggestion.id, { workspacePath: h.root }), undefined);
	const postWithdrawLoaded = await h.stateStore.load();
	assert.equal(postWithdrawLoaded?.suggestions[tempSuggestion.id], undefined);
	assert.equal(JSON.stringify(postWithdrawLoaded).includes('UNIQUE_DISABLE_NOTE'), false);
});

void test('第5类：技能最终保存前重验开关、来源数量、目标名称/版本、接收范围与最终审核草稿', async (t) => {
	let action: (content: string, save: (text: string, target?: string) => Promise<void>) => Promise<boolean> = async (content, save) => {
		await save(content);
		return true;
	};
	const h = await setupRegression(t, { withSkills: true, review: { draft: (content, save) => action(content, save) } });
	const library = h.library!;
	const makeSkillSources = async (prefix: string, title: string) => {
		const sources: MemorySourceRef[] = [];
		const fields = {
			category: 'experience' as const, title, summary: `${title}摘要`, tags: ['技能'],
			conditions: [`${title}条件`], experience: { success: `${title}方法`, steps: [`${title}步骤一`, `${title}步骤二`] },
			failures: [], result: `${title}结果`, verification: `${title}验证通过`,
		};
		const factText = factTextFor(fields);
		for (const suffix of ['1', '2', '3']) {
			await appendVerifiedTask(h.conversations, `conv-${prefix}-${suffix}`, `task-${prefix}-${suffix}`, `${title}任务${suffix}`, undefined, { memoryGrant: true, factText });
			sources.push(await h.source(`conv-${prefix}-${suffix}`, `task-${prefix}-${suffix}`));
		}
		let entryId = '';
		for (const [index, source] of sources.entries()) {
			const result = await saveMemoryCandidate(h.store, { ...fields, source });
			if (index === 0) entryId = result.entry.id;
		}
		return { sources, entryId };
	};

	// 审核期间关闭记忆：最终保存回调必须实时拦截，恢复后可正常保存。
	const first = await makeSkillSources('review-disable', '审核关闭记忆流程');
	const firstRun = await h.service.run({ workspacePath: h.root });
	const firstSkill = pendingSuggestions(firstRun.suggestions, 'skill').find(item => item.title === '审核关闭记忆流程')!;
	assert.ok(firstSkill);
	const firstTarget = firstSkill.skillTarget!.name;
	action = async (content, save) => {
		h.controls.memoryEnabled = false;
		await save(content);
		return true;
	};
	const disabledSave = await h.service.confirmSuggestion(firstSkill.id, {
		workspacePath: h.root, expectedRevision: firstSkill.revision, expectedDraftHash: firstSkill.draftHash,
		expectedTarget: { mode: 'create', name: firstTarget, destination: '' },
	});
	assert.equal(disabledSave.ok, false);
	if (!disabledSave.ok) assert.equal(disabledSave.reason, 'disabled');
	assert.equal((await library.list()).some(item => item.name === firstTarget), false, '审核期间关闭记忆不能落盘技能');
	h.controls.memoryEnabled = true;
	action = async (content, save) => { await save(content); return true; };
	const firstRetry = await h.service.confirmSuggestion(firstSkill.id, {
		workspacePath: h.root, expectedRevision: firstSkill.revision, expectedDraftHash: firstSkill.draftHash,
	});
	assert.equal(firstRetry.ok, true);
	assert.equal((await library.list()).some(item => item.name === firstTarget), true);
	void first;

	// 审核期间撤回第三个来源：数量不足时最终保存必须拦截。
	const second = await makeSkillSources('review-source', '审核撤源流程');
	const secondRun = await h.service.run({ workspacePath: h.root });
	const secondSkill = pendingSuggestions(secondRun.suggestions, 'skill').find(item => item.title === '审核撤源流程')!;
	assert.ok(secondSkill);
	const secondTarget = secondSkill.skillTarget!.name;
	action = async (content, save) => {
		await h.store.withdrawSource(second.sources[2]!, 'source-deleted');
		await save(content);
		return true;
	};
	const sourceSave = await h.service.confirmSuggestion(secondSkill.id, {
		workspacePath: h.root, expectedRevision: secondSkill.revision, expectedDraftHash: secondSkill.draftHash,
	});
	assert.equal(sourceSave.ok, false);
	if (!sourceSave.ok) assert.equal(sourceSave.reason, 'invalidated');
	assert.equal((await library.list()).some(item => item.name === secondTarget), false, '审核期间撤掉来源不能落盘技能');
	assert.equal((await h.store.get(second.entryId))?.evidence.filter(item => item.active).length, 2);
	assert.equal(await h.service.getSuggestion(secondSkill.id, { workspacePath: h.root }), undefined);

	// 更新既有技能时审核草稿改名：不得覆盖/改名既有技能。
	await library.install(await library.previewDraft(skillDoc('existing-flow', '已有流程', '已有正文。\n')));
	const existingBefore = await library.readFile('existing-flow', 'SKILL.md');
	const third = await makeSkillSources('review-rename', '审核改名流程');
	const thirdRun = await h.service.run({ workspacePath: h.root });
	const thirdSkill = pendingSuggestions(thirdRun.suggestions, 'skill').find(item => item.title === '审核改名流程')!;
	assert.ok(thirdSkill);
	const chosen = await h.service.setSkillTarget(thirdSkill.id, { mode: 'update', name: 'existing-flow' }, thirdSkill.revision, h.root);
	assert.equal(chosen.ok, true);
	if (!chosen.ok) return;
	action = async (content, save) => {
		await save(content.replace('name: existing-flow', 'name: renamed-flow'));
		return true;
	};
	const renameSave = await h.service.confirmSuggestion(thirdSkill.id, {
		workspacePath: h.root, expectedRevision: chosen.suggestion.revision, expectedDraftHash: chosen.suggestion.draftHash,
		expectedTarget: { mode: 'update', name: 'existing-flow', destination: '' },
	});
	assert.equal(renameSave.ok, false);
	if (!renameSave.ok) assert.equal(renameSave.reason, 'invalid-draft');
	const names = (await library.list()).map(item => item.name);
	assert.equal(names.includes('existing-flow'), true);
	assert.equal(names.includes('renamed-flow'), false, '不能通过审核草稿改名另建技能');
	assert.equal(await library.readFile('existing-flow', 'SKILL.md'), existingBefore);
	assert.equal((await h.service.getSuggestion(thirdSkill.id, { workspacePath: h.root }))?.status, 'pending');
	void third;

	// 审核中编辑但保持目标名：真实受审并写回最终内容，建议记录与实际一致。
	await makeSkillSources('review-edit', '审核编辑生效流程');
	const fourthRun = await h.service.run({ workspacePath: h.root });
	const fourthSkill = pendingSuggestions(fourthRun.suggestions, 'skill').find(item => item.title === '审核编辑生效流程')!;
	assert.ok(fourthSkill);
	const fourthTarget = fourthSkill.skillTarget!.name;
	action = async (content, save) => {
		await save(content + '\n审核追加内容\n');
		return true;
	};
	const reviewEdit = await h.service.confirmSuggestion(fourthSkill.id, {
		workspacePath: h.root, expectedRevision: fourthSkill.revision, expectedDraftHash: fourthSkill.draftHash,
	});
	assert.equal(reviewEdit.ok, true);
	if (!reviewEdit.ok) return;
	const actual = await library.readFile(fourthTarget, 'SKILL.md');
	assert.ok(actual.includes('审核追加内容'));
	assert.equal(reviewEdit.suggestion.skillDraft, actual, '保存记录必须与实际落盘内容一致');
	assert.ok(h.skillChanges.length > 0, '保存后应通知技能列表刷新');

	// 审核返回成功但未真正保存：不能标记确认成功。
	await makeSkillSources('review-nosave', '审核未保存流程');
	const fifthRun = await h.service.run({ workspacePath: h.root });
	const fifthSkill = pendingSuggestions(fifthRun.suggestions, 'skill').find(item => item.title === '审核未保存流程')!;
	assert.ok(fifthSkill);
	action = async () => true;
	const noSave = await h.service.confirmSuggestion(fifthSkill.id, {
		workspacePath: h.root, expectedRevision: fifthSkill.revision, expectedDraftHash: fifthSkill.draftHash,
	});
	assert.equal(noSave.ok, false);
	assert.equal((await library.list()).some(item => item.name === fifthSkill.skillTarget!.name), false);

});

void test('第5类补充：共享接收目录拒绝配置目录，未配置范围审批时仅本地库', async (t) => {
	const h = await setupRegression(t, { withSkills: true, createConfigDir: true });
	const configDir = join(h.root, TEST_CONFIG_DIR);
	const library = h.library!;
	const sharedPort = createMemorySkillPort({
		library,
		review: { async draft(content, save) { await save(content); return true; } },
		sharedDirectories: () => [configDir],
		vaultRoot: h.root,
		configDir: TEST_CONFIG_DIR,
	});
	await assert.rejects(sharedPort.validateDestination(configDir), /配置目录|共享/u);
	const localOnly = createMemorySkillPort({
		library,
		review: { async draft(content, save) { await save(content); return true; } },
		sharedDirectories: () => [configDir],
	});
	await assert.rejects(localOnly.validateDestination(configDir), /仅支持本地技能库|共享目录/u);
	const external = await tempVault(t);
	void external;
});

void test('第8类：跨区/越界调用与失败响应不泄漏其他工作区的草稿、标题、来源或差异', async (t) => {
	const root = await tempVault(t);
	const conversations = createConversationStore(join(root, 'transcripts'));
	const host = memoryDrive();
	const pathA = join(root, 'ws-a');
	const pathB = join(root, 'ws-b');
	const storeA = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: pathA });
	const storeB = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: pathB });
	const stateStore = createMemoryConsolidationStateStore();
	const normalizedA = normalizeWorkspacePath(pathA);
	const service = createMemoryConsolidationService({
		vaultRoot: root,
		memory: { storeFor: async (workspacePath) => normalizeWorkspacePath(workspacePath) === normalizedA ? storeA : storeB },
		conversationStore: conversations,
		state: stateStore,
		enabled: () => true,
		skillsEnabled: () => true,
	});
	const skillFields = {
		category: 'experience' as const, title: 'A区技能标题', summary: 'A_SKILL_SUMMARY', tags: ['A'],
		conditions: ['A_SKILL_CONDITION'], experience: { success: 'A_SKILL_METHOD', steps: ['A_SKILL_STEP'] },
		failures: [], result: 'A_SKILL_RESULT', verification: 'A_SKILL_VERIFY',
	};
	const skillFactText = factTextFor(skillFields);
	for (const suffix of ['1', '2', '3', '4', '5', '6']) {
		await appendVerifiedTask(conversations, `conv-${suffix}`, `task-${suffix}`, `跨区任务${suffix}`, undefined, {
			memoryGrant: true, ...(['4', '5', '6'].includes(suffix) ? { factText: skillFactText } : {}),
		});
	}
	const sources = await Promise.all(['1', '2', '3', '4', '5', '6'].map(suffix => sourceFor(conversations, `conv-${suffix}`, `task-${suffix}`)));
	const mergeA = await storeA.save({
		category: 'experience', title: 'A区独有合并标题', summary: 'A_SECRET_MERGE_SUMMARY', tags: ['A'],
		conditions: ['A_MERGE_CONDITION'], experience: { success: 'A_MERGE_METHOD', steps: ['A_MERGE_STEP'] },
		failures: [], result: 'A_MERGE_RESULT', verification: 'A_MERGE_VERIFY', notes: 'A_SECRET_MERGE_NOTE', sources: [sources[0]!],
	});
	await storeA.save({
		category: 'experience', title: 'A区独有合并标题', summary: 'A_SECRET_MERGE_SUMMARY', tags: ['A'],
		conditions: ['A_MERGE_CONDITION'], experience: { success: 'A_MERGE_METHOD', steps: ['A_MERGE_STEP'] },
		failures: [], result: 'A_MERGE_RESULT', verification: 'A_MERGE_VERIFY', notes: 'A_SECRET_MERGE_NOTE', sources: [sources[1]!],
	});
	const privateEntry = await storeA.save({
		category: 'experience', title: 'A区私密标题', summary: 'A_SECRET_SUMMARY', tags: ['A'],
		conditions: ['A_SECRET_CONDITION'], experience: { success: 'A_SECRET_METHOD', steps: ['A_SECRET_STEP'] },
		failures: [], result: 'A_SECRET_RESULT', verification: 'A_SECRET_VERIFY', notes: 'A_SECRET_NOTE', sources: [sources[2]!],
	});
	void mergeA;
	for (const source of sources.slice(3)) await saveMemoryCandidate(storeA, { ...skillFields, source });
	const runA = await service.run({ workspacePath: pathA });
	const mergeRecord = runA.merged[0]!;
	assert.ok(mergeRecord);
	const privateSuggestion = pendingSuggestions(runA.suggestions, 'distill').find(item => item.originEntries[0]?.id === privateEntry.id)!;
	assert.ok(privateSuggestion);
	const skillSuggestion = pendingSuggestions(runA.suggestions, 'skill')[0]!;
	assert.ok(skillSuggestion);
	const markers = /A_SECRET|A_SKILL|A_MERGE|A区私密标题|A区技能标题|A区独有合并标题/u;
	const assertNoLeak = (value: unknown, label: string) => {
		const text = JSON.stringify(value);
		assert.equal(markers.test(text), false, `${label} 不得携带跨区内容`);
	};

	const edit = await service.editDraft(privateSuggestion.id, { memoryDraft: privateSuggestion.memoryDraft }, privateSuggestion.revision, pathB);
	assert.equal(edit.ok, false);
	if (!edit.ok) assert.equal(edit.reason, 'not-found');
	assertNoLeak(edit, '跨区 editDraft');
	const target = await service.setSkillTarget(skillSuggestion.id, { mode: 'update', name: 'whatever' }, skillSuggestion.revision, pathB);
	assert.equal(target.ok, false);
	if (!target.ok) assert.equal(target.reason, 'not-found');
	assertNoLeak(target, '跨区 setSkillTarget');
	const ignore = await service.ignoreSuggestion(privateSuggestion.id, privateSuggestion.revision, pathB);
	assert.equal(ignore.ok, false);
	if (!ignore.ok) assert.equal(ignore.reason, 'not-found');
	assertNoLeak(ignore, '跨区 ignore');
	const confirm = await service.confirmSuggestion(privateSuggestion.id, { workspacePath: pathB, expectedRevision: privateSuggestion.revision });
	assert.equal(confirm.ok, false);
	if (!confirm.ok) assert.equal(confirm.reason, 'not-found');
	assert.deepEqual(Object.keys(confirm).sort(), ['message', 'ok', 'reason']);
	assertNoLeak(confirm, '跨区 confirm');
	const skillConfirm = await service.confirmSuggestion(skillSuggestion.id, { workspacePath: pathB, expectedRevision: skillSuggestion.revision });
	assert.equal(skillConfirm.ok, false);
	if (!skillConfirm.ok) assert.equal(skillConfirm.reason, 'not-found');
	assertNoLeak(skillConfirm, '跨区技能 confirm');
	assert.equal(await service.getSuggestion(privateSuggestion.id, { workspacePath: pathB }), undefined);
	assert.equal((await service.listSuggestions({ workspacePath: pathB })).suggestions.length, 0);
	const undo = await service.undoMerge(mergeRecord.id, { workspacePath: pathB });
	assert.equal(undo.ok, false);
	assert.equal(undo.reason, 'not-found');
	assert.deepEqual(Object.keys(undo).sort(), ['message', 'ok', 'reason']);
	assertNoLeak(undo, '跨区 undoMerge');
	const missingEdit = await service.editDraft('missing-id', { memoryDraft: privateSuggestion.memoryDraft }, 1, pathB);
	assert.equal(missingEdit.ok, false);
	if (!missingEdit.ok) assert.equal(missingEdit.reason, 'not-found');
	assertNoLeak(missingEdit, '不存在 editDraft');
	const missingConfirm = await service.confirmSuggestion('missing-id', { workspacePath: pathA, expectedRevision: 1 });
	assert.equal(missingConfirm.ok, false);
	if (!missingConfirm.ok) assert.equal(missingConfirm.reason, 'not-found');
	assert.deepEqual(Object.keys(missingConfirm).sort(), ['message', 'ok', 'reason']);
	const missingUndo = await service.undoMerge('missing-merge', { workspacePath: pathA });
	assert.equal(missingUndo.ok, false);
	assert.equal(missingUndo.reason, 'not-found');
	assert.deepEqual(Object.keys(missingUndo).sort(), ['message', 'ok', 'reason']);

	// 同区失败响应也不能携带无效正文或越界数据。
	const inScopeStale = await service.confirmSuggestion(privateSuggestion.id, { workspacePath: pathA, expectedRevision: 999 });
	assert.equal(inScopeStale.ok, false);
	if (!inScopeStale.ok) assert.equal(inScopeStale.reason, 'revision-conflict');
	assertNoLeak(inScopeStale, '同区 revision-conflict');
	await storeA.addEvidence(mergeRecord.targetEntryId, [sources[2]!]);
	const undoConflict = await service.undoMerge(mergeRecord.id, { workspacePath: pathA });
	assert.equal(undoConflict.ok, false);
	assert.equal(undoConflict.reason, 'conflict');
	assertNoLeak(undoConflict, '同区 undo 冲突');
	assert.equal('merge' in undoConflict, false);
});

void test('第9类：临时排除权限恢复后原建议有效；忽略保持忽略不重复，永久删除彻底清理', async (t) => {
	let allowed = true;
	const h = await setupRegression(t, {
		authorizeSource: async () => allowed ? { allowed: true } : { allowed: false, permanent: false, reason: 'temporarily-excluded' },
	});
	await appendVerifiedTask(h.conversations, 'conv-temp', 'task-temp', '临时权限流程', undefined, { memoryGrant: true });
	const source = await h.source('conv-temp', 'task-temp');
	const entry = (await saveMemoryCandidate(h.store, {
		category: 'experience', title: '临时权限流程', ...BASE_EXPERIENCE, summary: '临时权限摘要', notes: 'TEMP_UNIQUE_NOTE', source,
	})).entry;
	const run = await h.service.run({ workspacePath: h.root });
	const suggestion = pendingSuggestions(run.suggestions, 'distill').find(item => item.originEntries[0]?.id === entry.id)!;
	assert.ok(suggestion);
	allowed = false;
	const hiddenList = await h.service.listSuggestions({ workspacePath: h.root });
	assert.equal(hiddenList.suggestions.some(item => item.id === suggestion.id), false, '临时排除权限时建议不可见');
	assert.equal(await h.service.getSuggestion(suggestion.id, { workspacePath: h.root }), undefined);
	const hiddenConfirm = await h.service.confirmSuggestion(suggestion.id, {
		workspacePath: h.root, expectedRevision: suggestion.revision, expectedDraftHash: suggestion.draftHash,
	});
	assert.equal(hiddenConfirm.ok, false);
	if (!hiddenConfirm.ok) assert.equal(hiddenConfirm.reason, 'disabled');
	const preserved = await h.stateStore.load();
	const stored = preserved?.suggestions[suggestion.id];
	assert.ok(stored, '临时排除不能永久删除或失效原建议');
	assert.equal(stored.status, 'pending');
	allowed = true;
	const restored = await h.service.listSuggestions({ workspacePath: h.root });
	const revived = restored.suggestions.find(item => item.id === suggestion.id);
	assert.equal(revived?.status, 'pending', '恢复权限后原建议重新有效');
	const restoredConfirm = await h.service.confirmSuggestion(suggestion.id, {
		workspacePath: h.root, expectedRevision: revived.revision, expectedDraftHash: revived.draftHash,
	});
	assert.equal(restoredConfirm.ok, true);

	// 关闭记忆总开关属暂时排除：恢复后原建议仍可重新核对使用。
	await appendVerifiedTask(h.conversations, 'conv-off', 'task-off', '关闭记忆流程', undefined, { memoryGrant: true });
	const offEntity = (await saveMemoryCandidate(h.store, {
		category: 'experience', title: '关闭记忆流程', ...BASE_EXPERIENCE, summary: '关闭记忆摘要', notes: 'OFF_UNIQUE_NOTE', source: await h.source('conv-off', 'task-off'),
	})).entry;
	const offRun = await h.service.run({ workspacePath: h.root });
	const offSuggestion = pendingSuggestions(offRun.suggestions, 'distill').find(item => item.originEntries[0]?.id === offEntity.id)!;
	h.controls.memoryEnabled = false;
	assert.equal((await h.service.listSuggestions({ workspacePath: h.root })).suggestions.length, 0);
	assert.equal((await h.stateStore.load())?.suggestions[offSuggestion.id]?.status, 'pending');
	h.controls.memoryEnabled = true;
	const offList = await h.service.listSuggestions({ workspacePath: h.root });
	assert.equal(offList.suggestions.some(item => item.id === offSuggestion.id && item.status === 'pending'), true);

	// 已忽略：保持忽略、清空正文副本、不幂等重复生成；原条目永久清除后移除记录。
	await appendVerifiedTask(h.conversations, 'conv-ignore', 'task-ignore', '忽略生命周期流程', undefined, { memoryGrant: true });
	const ignoreSource = await h.source('conv-ignore', 'task-ignore');
	const ignoreEntry = (await saveMemoryCandidate(h.store, {
		category: 'experience', title: '忽略生命周期流程', ...BASE_EXPERIENCE, summary: '忽略生命周期摘要', notes: 'IGNORE_UNIQUE_NOTE', source: ignoreSource,
	})).entry;
	const ignoreRun = await h.service.run({ workspacePath: h.root });
	const ignoreSuggestion = pendingSuggestions(ignoreRun.suggestions, 'distill').find(item => item.originEntries[0]?.id === ignoreEntry.id)!;
	assert.ok(ignoreSuggestion);
	const ignored = await h.service.ignoreSuggestion(ignoreSuggestion.id, ignoreSuggestion.revision, h.root);
	assert.equal(ignored.ok, true);
	if (ignored.ok) {
		assert.equal(ignored.suggestion.status, 'ignored');
		assert.equal(ignored.suggestion.memoryDraft, undefined);
	}
	const ignoredAgain = await h.service.ignoreSuggestion(ignoreSuggestion.id, ignoreSuggestion.revision, h.root);
	assert.equal(ignoredAgain.ok, true);
	const ignoredRun = await h.service.run({ workspacePath: h.root });
	assert.equal(pendingSuggestions(ignoredRun.suggestions, 'distill').some(item => item.originEntries[0]?.id === ignoreEntry.id), false);
	const ignoredState = JSON.stringify(await h.stateStore.load());
	assert.equal(ignoredState.includes('IGNORE_UNIQUE_NOTE'), false, '忽略记录不能保留为失效正文副本');
	const currentIgnored = await h.service.getSuggestion(ignoreSuggestion.id, { workspacePath: h.root });
	assert.equal(currentIgnored?.status, 'ignored');
	await h.store.purge(ignoreEntry.id);
	const cleanup = await h.service.cleanup({ workspacePath: h.root });
	assert.equal(cleanup.removed.includes(ignoreSuggestion.id), true);
	assert.equal(await h.service.getSuggestion(ignoreSuggestion.id, { workspacePath: h.root }), undefined);
	const finalState = await h.stateStore.load();
	assert.equal(finalState?.suggestions[ignoreSuggestion.id], undefined);
	assert.equal(JSON.stringify(finalState).includes('IGNORE_UNIQUE_NOTE'), false);
});