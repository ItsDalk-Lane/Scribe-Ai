import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import type { Message, RunContext } from '../../../types';
import { createContextBuilder, taskMessage } from '../../context/contextBuilder';
import { promptText } from '../../context/promptXml';
import { createTask } from '../../taskManager';
import { createReadDelivery } from '../../../runtime/readDelivery';
import { buildResidentMemory, estimateMemoryTokens, fitMemoryReminder, memoryReminderMessage } from '../render';
import { memoryDrive, undoLast } from './helpers';
import { createLongTermMemoryService } from '../runtime';

function sourceRef(index: number, conversationId = `conv-old-${index}`) {
	return {
		kind: 'message' as const,
		conversationId,
		taskId: `task-old-${index}`,
		messageId: `msg-old-${index}`,
		sourceVersion: 'version-' + index,
		branch: 'branch-' + index,
	};
}

function measureReminder(message: Message): number {
	return 32 + Buffer.byteLength(JSON.stringify({ role: message.role, content: promptText(message) }));
}

void test('阶段5性能与质量验收：大规模写入/检索耗时、剔除不相关、工作区隔离、撤销、预算与证据约束', async (t) => {
	const host = memoryDrive();
	const service = createLongTermMemoryService({
		vaultRoot: '/perf-vault', drive: host.drive, journal: host.journal, enabled: () => true,
	});
	t.after(() => service.dispose());
	const started = performance.now();
	const storeA = await service.storeFor('/工作区/甲');
	const storeB = await service.storeFor('/工作区/乙');
	for (let i = 0; i < 100; i++) {
		await storeA.save({ category: 'preference', title: `个人偏好 ${i}`, summary: `偏好内容 ${i}`, tags: ['偏好'] });
	}
	for (let i = 0; i < 100; i++) {
		await storeA.save({ category: 'decision', title: `甲项目决定 ${i}`, summary: `甲项目决定内容 ${i}` });
		await storeB.save({ category: 'decision', title: `乙项目决定 ${i}`, summary: `乙项目决定内容 ${i}` });
	}
	for (let i = 0; i < 100; i++) {
		await storeA.save({
			category: 'experience', title: `甲项目工作记录 ${i}`, summary: `园艺与烹饪记录 ${i}`,
			conditions: ['日常记录'], experience: { success: '记录每天结果', steps: ['记录', '复查'] },
			failures: [], result: '记录完成', verification: '已复查', sources: [sourceRef(1000 + i)],
		});
		await storeB.save({
			category: 'experience', title: `乙项目工作记录 ${i}`, summary: `园艺与烹饪记录 ${i}`,
			conditions: ['日常记录'], experience: { success: '记录每天结果', steps: ['记录', '复查'] },
			failures: [], result: '记录完成', verification: '已复查', sources: [sourceRef(2000 + i)],
		});
	}
	for (let i = 0; i < 6; i++) {
		await storeA.save({
			category: 'experience', title: `仙后座发布检查清单 ${i}`, summary: '仙后座发布前检查依赖并运行测试',
			conditions: ['仙后座发布前'], experience: { success: '检查依赖后运行完整测试', steps: ['检查依赖', '运行测试'] },
			failures: ['跳过检查'], result: '发布检查通过', verification: '命令输出显示全部通过', sources: [sourceRef(3000 + i)],
		});
	}
	// 证据约束样本：只有已验证、有效、来自其他会话的经验可被召回。
	const evidenceBase = {
		category: 'experience' as const, title: '证据约束星云', summary: '证据约束星云的处理方法',
		conditions: ['证据约束'], experience: { success: '按证据处理', steps: ['检查证据'] },
		failures: [], result: '证据通过', verification: '命令输出确认',
	};
	const allowed = await storeA.save({ ...evidenceBase, sources: [sourceRef(4000, 'conv-old-evidence')] });
	const pendingValidation = await storeA.save({ ...evidenceBase, title: '证据约束星云 待验证', status: 'pending-validation', sources: [sourceRef(4001, 'conv-old-evidence-2')] });
	const noVerification = await storeA.save({ ...evidenceBase, title: '证据约束星云 无验证', result: '', verification: '', sources: [sourceRef(4002, 'conv-old-evidence-3')] });
	const currentConversation = await storeA.save({ ...evidenceBase, title: '证据约束星云 当前会话', sources: [sourceRef(4003, 'conv-current')] });
	const withdrawn = await storeA.save({ ...evidenceBase, title: '证据约束星云 已撤回', sources: [sourceRef(4004, 'conv-old-evidence-4')] });
	await storeA.withdrawSource(sourceRef(4004, 'conv-old-evidence-4'), 'withdrawn');
	const populateMs = performance.now() - started;

	const listStarted = performance.now();
	const entriesA = await storeA.list({ includeDeleted: true });
	const entriesB = await storeB.list();
	const listMs = performance.now() - listStarted;
	assert.equal(entriesA.length, 100 + 100 + 100 + 6 + 5, '甲工作区只看到共享偏好和本区条目');
	assert.equal(entriesB.length, 100 + 100 + 100, '乙工作区看不到甲区决定与经验');
	assert.equal(entriesA.some(entry => entry.title.startsWith('乙项目')), false);

	const runA = service.createRun({ workspacePath: '/工作区/甲', conversationId: 'conv-current', taskId: 'task-live' });
	t.after(() => runA.dispose());
	const recallStarted = performance.now();
	const recalled = await runA.recall({ key: 'perf', query: '仙后座发布检查清单 发布前检查依赖', conversationId: 'conv-current' });
	const recallMs = performance.now() - recallStarted;
	assert.ok(recalled.length > 0 && recalled.length <= 6, '召回数量受预算与上限约束');
	assert.ok(recalled.every(item => item.entry.title.includes('仙后座')), '不相关记录被剔除');
	assert.ok(recalled.every(item => !item.entry.title.startsWith('乙项目')), '跨工作区条目不会混入');
	const none = await runA.recall({ key: 'none', query: '今天晚餐吃什么', conversationId: 'conv-current' });
	assert.equal(none.length, 0, '无关问题不召回任何记忆');

	const evidence = await runA.recall({ key: 'evidence', query: '证据约束星云', conversationId: 'conv-current' });
	assert.deepEqual(evidence.map(item => item.entry.id), [allowed.id], '未验证、当前会话、已撤回与待验证证据均被排除');
	assert.ok(![pendingValidation.id, noVerification.id, currentConversation.id, withdrawn.id].some(id => evidence.some(item => item.entry.id === id)));

	const resident = buildResidentMemory(entriesA, { budgetTokens: 500 });
	const residentBlocks = (resident.text ?? '').split('\n\n').slice(1);
	const residentTokens = residentBlocks.reduce((sum, block) => sum + estimateMemoryTokens(block), 0);
	assert.ok(residentTokens <= 500, `常驻记忆遵守 500 token 预算（实际 ${residentTokens}）`);
	const limited = fitMemoryReminder(recalled, { excludeIds: new Set(), maxBytes: 100_000, measure: measureReminder, maxEntries: 3 });
	assert.ok(limited.selected.length <= 3, '经验提醒条数不超过设置上限');
	const tight = fitMemoryReminder(recalled, { excludeIds: new Set(), maxBytes: 120, measure: measureReminder, maxEntries: 3 });
	assert.equal(tight.message, undefined);
	assert.ok(tight.trace.some(item => item.reason === 'budget'), '预算不足时给出省略原因');
	const brief = memoryReminderMessage(limited.selected, 'brief');
	assert.ok(Buffer.byteLength(JSON.stringify(brief)) < Buffer.byteLength(JSON.stringify(memoryReminderMessage(limited.selected, 'full'))));

	// 组装真实请求：数量、预算与召回来源受控。
	const task = createTask({ conversationId: 'conv-current', instruction: '仙后座发布检查清单', refs: [] });
	task.request.workspace = { mode: 'vault', path: '/工作区/甲' };
	const ctx = {
		cwd: '/工作区/甲', vaultRoot: '/工作区/甲', model: { providerId: 'p', model: 'm' }, task, observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(), memory: runA,
	} as unknown as RunContext;
	const buildStarted = performance.now();
	const request = await createContextBuilder({ all: () => [], find: () => undefined }).build(ctx, [taskMessage(task.request)], 100_000);
	const buildMs = performance.now() - buildStarted;
	const syntheticMessages = request.messages.filter(message => message.role === 'user'
		&& message.promptSections?.some(section => section.nested?.some(child => child.tag === 'memories')));
	assert.equal(syntheticMessages.length, 1);
	const payload = JSON.parse(syntheticMessages[0]!.promptSections![0]!.nested![0]!.text) as unknown[];
	assert.ok(payload.length <= 3, '上下文组装遵守召回条数上限');
	assert.ok(estimateMemoryTokens(promptText(request.messages[0]!)) > 0);

	// 撤销与彻底清除：撤销恢复删除，彻底清除不可复活。
	const undoStarted = performance.now();
	const restorable = await storeA.save({ category: 'preference', title: '可撤销偏好', summary: '撤销测试' });
	await storeA.delete(restorable.id);
	assert.equal((await storeA.get(restorable.id))?.status, 'deleted');
	await undoLast(storeA);
	assert.equal((await storeA.get(restorable.id))?.status, 'active', '撤销回复软删');
	const purgeStarted = performance.now();
	const purged = await storeA.save({ category: 'preference', title: '彻底清除偏好', summary: '清除测试' });
	await storeA.purge(purged.id);
	const undoMs = purgeStarted - undoStarted;
	assert.equal(await storeA.get(purged.id), undefined);
	await assert.rejects(storeA.save({ id: purged.id, category: 'preference', title: '复活', summary: '不应成功' }), /已存在或已删除/u);

	const timings = {
		scale: `606 writes + 5 evidence entries`,
		populateMs: Math.round(populateMs), listMs: Math.round(listMs), recallMs: Math.round(recallMs),
		contextBuildMs: Math.round(buildMs), undoPurgeMs: Math.round(undoMs), residentTokens,
	};
	t.diagnostic('stage5 acceptance timings ' + JSON.stringify(timings));
	assert.ok(populateMs < 15_000, `写入耗时 ${Math.round(populateMs)}ms`);
	assert.ok(listMs < 1_500, `列表耗时 ${Math.round(listMs)}ms`);
	assert.ok(recallMs < 1_500, `召回耗时 ${Math.round(recallMs)}ms`);
	assert.ok(buildMs < 1_500, `请求组装耗时 ${Math.round(buildMs)}ms`);
	assert.ok(undoMs < 500, `撤销与清除耗时 ${Math.round(undoMs)}ms`);
});