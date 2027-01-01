import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { Workspace } from '../../workspace';
import type { ConversationStore } from '../../../types';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages, ownerContext, startEntry, tempVault, TEST_OWNER,
} from './fixtures';
import { libraryIdForVault } from '../scope';
import { withRetrievalPriority, yieldToRetrieval } from '../retrievalPriority';
import { memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey } from '../quickVectors';
import * as contextDeliveryModule from '../../context/contextDelivery';
import { describeDispatch } from '../dispatchAudit';
import { allMemoryV2ReceiptsAt, serializeMemoryV2ReceiptParts } from '../toolReceipts';
import { commitDeliveries, flushDeliveries, restoreDeliveryState, type DeliveryHost, type SavedContextDelivery } from '../../context/contextDelivery';
import { collectMemoryV2Selection, serializeMemoryV2DeliveryParts } from '../quickDelivery';
import type { MemoryV2Service } from '../service';
import type { MemoryV2QuickSelection } from '../quickTypes';
import type { MemoryV2RecipientBinding, MemoryV2RecipientInput, MemoryV2TaskGrant } from '../types';

const RECIPIENT: MemoryV2RecipientInput = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

function agentContext(workspace: Workspace, extra: Record<string, unknown> = {}) {
	return ownerContext({
		entry: 'agent', workspace, conversationId: 'conv-fix2', taskId: 'task-fix2', targetVersion: 'tv-fix2',
		recipient: RECIPIENT, ...extra,
	});
}

async function grantFor(t: TestContext, service: MemoryV2Service, ctx: ReturnType<typeof agentContext>, instruction: string): Promise<MemoryV2TaskGrant> {
	void t;
	const request: Record<string, unknown> = { conversationId: ctx.conversationId!, instruction, refs: [] };
	if (ctx.entry === 'dialog' || ctx.conversationKind === 'dialog') request.conversationKind = 'dialog';
	return service.captureGrant(ctx, {
		request: request as never,
		entry: ctx.entry ?? 'agent',
		capturedBy: 'submit',
		recipient: RECIPIENT,
		...(ctx.workspace ? { workspace: ctx.workspace } : {}),
		...(ctx.taskId ? { taskId: ctx.taskId } : {}),
		...(ctx.targetVersion ? { targetVersion: ctx.targetVersion } : {}),
	});
}

async function seedReceiptConversation(store: ConversationStore, vault: string, conversationId: string, taskId: string, instruction: string): Promise<void> {
	await store.append(conversationId, [
		startEntry(conversationId, taskId, instruction, { workspace: vaultWorkspace(vault) }),
		messagesEntry(taskId, ordinaryMessages(instruction)),
		finishEntry(taskId),
	]);
}

function rawSelection(overrides: Partial<MemoryV2QuickSelection> = {}): MemoryV2QuickSelection {
	return {
		format: 1, templateVersion: '2.0.0', budgetVersion: 'byte-estimate-v2',
		queryHash: 'a'.repeat(64),
		binding: {
			ownerContext: 'owner-fixture', libraryId: 'lib-fixture', workspaceKey: 'ws-fixture', workspaceKind: 'vault-root',
			conversationId: 'conv-delivery', entry: 'agent', taskId: 'task-delivery', targetVersion: 'tv-delivery',
			recipient: { ...RECIPIENT, protocol: 'openai-completions', baseUrl: 'https://model.example/v1' } as MemoryV2RecipientBinding,
			grantId: 'g-fixture',
		},
		configVersion: 1, pinConfigVersion: 1, recallLimit: 3,
		resident: { enabled: true, budgetTokens: 1200, tokens: 0, items: [], overflow: [] },
		recall: { enabled: true, budgetTokens: 800, tokens: 0, items: [], overflow: [] },
		residentCount: 0, recallCount: 0,
		...overrides,
	};
}

void test('S3-FIX2 2：异步来源核验后复核开关与授权，缺少会话读取时无法核验的非手工来源被拒绝', async t => {
	const vault = await tempVault(t);
	const workspace = vaultWorkspace(vault);
	const store = conversationStore(vault);
	const conversationId = 'conv-fix2-src';
	const taskId = 'task-fix2-src';
	await seedReceiptConversation(store, vault, conversationId, taskId, '执行虚构验证并记录经验');
	let arm: 'none' | 'close' | 'correct' = 'none';
	let correctTarget: string | undefined;
	let service: MemoryV2Service;
	const authorizeSource = async () => {
		if (arm === 'close') {
			arm = 'none';
			await service.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: false });
		} else if (arm === 'correct' && correctTarget) {
			arm = 'none';
			await service.correctRecord({ actor: TEST_OWNER }, {
				id: correctTarget, expectedVersion: 1, summary: '回执来源条目：已被并发更正的新版本。',
			});
		}
		return { allowed: true };
	};
	service = makeService(t, vault, { conversations: store, authorizeSource });
	await service.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ctx = agentContext(workspace, { conversationId, taskId, targetVersion: 'tv-fix2-src' });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	const receiptA = await service.createRecord(ctx, {
		summary: '回执来源条目甲：验证回执要求先列风险。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [receipt.id], scopeType: 'workspace',
	});
	const receiptB = await service.createRecord(ctx, {
		summary: '回执来源条目乙：验证回执要求再列回滚。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [receipt.id], scopeType: 'workspace',
	});
	const manual = await service.createRecord(ctx, {
		summary: '手工来源条目丙：验证回执要求先列清单。', conditions: '', scopeType: 'workspace',
	});
	const instruction = '验证回执来源条目 风险 回滚 清单';
	const grant = await grantFor(t, service, ctx, instruction);
	const prepared = await service.quickPrepare(ctx, { instruction, grant });
	assert.ok(prepared.recallCards.some(card => card.recordId === receiptA.record.id));
	assert.ok(prepared.recallCards.some(card => card.recordId === receiptB.record.id));
	assert.ok(prepared.recallCards.some(card => card.recordId === manual.record.id));

	// 重开记忆库：不提供会话读取与授权适配器，非手工来源无法核验，必须拒绝；手工来源与正常聊天继续。
	await service.dispose();
	const reopened = makeService(t, vault);
	const afterReopen = await reopened.quickPrepare(ctx, { instruction, grant });
	assert.equal(afterReopen.recallCards.some(card => card.recordId === receiptA.record.id || card.recordId === receiptB.record.id), false,
		'缺少会话读取与授权适配器时不得放行非手工来源');
	assert.ok(afterReopen.recallCards.some(card => card.recordId === manual.record.id), '手工来源仍可正常参与');
	const validateReopen = await reopened.quickValidate(ctx, { selection: prepared.selection!, instruction, grant });
	assert.equal(validateReopen.valid, false, '无法核验原来源的旧选择派发前必须拒绝');
	await reopened.dispose();

	// 新开库：来源授权回调执行期间关闭总开关并等待关闭完成，核验后必须再次确认并拒绝内容。
	const store2 = conversationStore(vault);
	const conv2 = 'conv-fix2-switch';
	const task2 = 'task-fix2-switch';
	await seedReceiptConversation(store2, vault, conv2, task2, '执行虚构验证并记录经验');
	let switchService: MemoryV2Service;
	let mode: 'none' | 'close' = 'none';
	switchService = makeService(t, vault, {
		conversations: store2,
		authorizeSource: async () => {
			if (mode === 'close') {
				mode = 'none';
				await switchService.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: false });
			}
			return { allowed: true };
		},
	});
	await switchService.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ctx2 = agentContext(workspace, { conversationId: conv2, taskId: task2, targetVersion: 'tv-fix2-switch' });
	const receipt2 = await switchService.createSource(ctx2, { kind: 'receipt', conversationId: conv2, taskId: task2, callId: 'call-1' });
	const target2 = await switchService.createRecord(ctx2, {
		summary: '开关核验条目：发布检查期间关闭总开关。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [receipt2.id], scopeType: 'workspace',
	});
	const instruction2 = '开关核验条目 发布检查';
	const grant2 = await grantFor(t, switchService, ctx2, instruction2);
	mode = 'close';
	const closedDuringPrepare = await switchService.quickPrepare(ctx2, { instruction: instruction2, grant: grant2 });
	assert.equal(closedDuringPrepare.recallCards.length, 0, '异步核验期间关闭总开关后不得再返回可发送内容');
	assert.equal(closedDuringPrepare.allowed, false, '关闭总开关后结果必须体现不再授权');
	assert.equal(closedDuringPrepare.selection?.recall.items.length ?? 0, 0);

	// 重新打开后新任务重新捕获授权；在派发前来源回调中关闭总开关，复核必须失效。
	await switchService.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true });
	const reopenedGrant = await grantFor(t, switchService, ctx2, instruction2);
	const normal = await switchService.quickPrepare(ctx2, { instruction: instruction2, grant: reopenedGrant });
	assert.ok(normal.recallCards.some(card => card.recordId === target2.record.id));
	mode = 'close';
	const validateClosed = await switchService.quickValidate(ctx2, { selection: normal.selection!, instruction: instruction2, grant: reopenedGrant });
	assert.equal(validateClosed.valid, false, '派发前来源核验期间关闭总开关必须使选择失效');
	const afterClosed = await switchService.quickPrepare(ctx2, { instruction: instruction2, grant: reopenedGrant });
	assert.equal(afterClosed.allowed, false, '总开关应已关闭');
	await switchService.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true });

	// 异步核验期间记录版本被更正：不得把核验前的旧版本正文当有效内容返回。
	let versionService: MemoryV2Service;
	let versionArm = false;
	versionService = makeService(t, vault, {
		conversations: store2,
		authorizeSource: async () => {
			if (versionArm && correctTarget) {
				versionArm = false;
				await versionService.correctRecord(ctx3, {
					id: correctTarget, expectedVersion: 1, summary: '版本一致条目：并发更正后的新正文。',
				});
			}
			return { allowed: true };
		},
	});
	await versionService.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ctx3 = agentContext(workspace, { conversationId: conv2, taskId: task2, targetVersion: 'tv-fix2-switch' });
	const receipt3 = await versionService.createSource(ctx3, { kind: 'receipt', conversationId: conv2, taskId: task2, callId: 'call-1' });
	const versioned = await versionService.createRecord(ctx3, {
		summary: '版本一致条目：核验前的旧正文不得外发。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [receipt3.id], scopeType: 'workspace',
	});
	await versionService.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	correctTarget = versioned.record.id;
	const grant3 = await grantFor(t, versionService, ctx3, '版本一致条目 旧正文');
	versionArm = true;
	const versionResult = await versionService.quickPrepare(ctx3, { instruction: '版本一致条目 旧正文', grant: grant3 });
	assert.equal(versionResult.recallCards.some(card => card.text.includes('核验前的旧正文')), false,
		'异步核验期间记录版本变化后不得返回旧版本正文');
	void arm;
});

void test('S3-FIX2 4：事件日期独立于生效时间，指定日期筛选统一作用于常驻与动态，未知日期安全省略', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const workspace = vaultWorkspace(vault);
	const ctx = agentContext(workspace);
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const undatedPin = await service.createRecord(ctx, {
		summary: '会议信息常驻无日期条目：先列议程。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const datedPin = await service.createRecord(ctx, {
		summary: '会议信息常驻已知日期条目：核对决议。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition', eventDate: '2024-02-01',
	} as never);
	const datedRecall = await service.createRecord(ctx, {
		summary: '会议信息动态已知日期条目：记录行动项。', conditions: '', scopeType: 'workspace', eventDate: '2024-02-01',
	} as never);
	const otherRecall = await service.createRecord(ctx, {
		summary: '会议信息动态另一天条目：不属于指定日期。', conditions: '', scopeType: 'workspace', eventDate: '2024-02-02',
	} as never);
	const casualRecall = await service.createRecord(ctx, {
		summary: '会议信息动态正文偶然日期条目：正文提到2024-02-01。', body: '正文里的 2024-02-01 只是引用示例。',
		conditions: '', scopeType: 'workspace',
	} as never);
	const validityOnly = await service.createRecord(ctx, {
		summary: '会议信息手工生效起点条目：不是事件日期。', conditions: '', scopeType: 'workspace',
		validity: { from: Date.parse('2024-02-01T00:00:00Z') },
	});
	const datedInstruction = '请只看2024年02月01日会议信息';
	const datedGrant = await grantFor(t, service, ctx, datedInstruction);
	const prepared = await service.quickPrepare(ctx, { instruction: datedInstruction, grant: datedGrant });
	assert.equal(prepared.residentCards.some(card => card.refs.some(ref=>ref.startsWith(undatedPin.record.id+'@'))), true, '主题目录与动态事件日期筛选独立');
	assert.equal(prepared.residentCards.some(card => card.refs.some(ref=>ref.startsWith(datedPin.record.id+'@'))), true, '事件日期匹配的常驻条目应保留');
	assert.equal(prepared.recallCards.some(card => card.recordId === datedRecall.record.id), true, '事件日期匹配的动态条目应保留');
	assert.equal(prepared.recallCards.some(card => card.recordId === otherRecall.record.id), false, '另一事件日期的条目不得命中');
	assert.equal(prepared.recallCards.some(card => card.recordId === casualRecall.record.id), false, '正文偶然出现的日期不得当作事件日期');
	assert.equal(prepared.recallCards.some(card => card.recordId === validityOnly.record.id), false, '生效时间起点不能冒充事件日期');
	const datedCard = prepared.recallCards.find(card => card.recordId === datedRecall.record.id);
	assert.equal(datedCard?.at, '2024-02-01', '卡片事件日期来自独立事件日期字段');
	// 准备与派发前复核必须一致，不能因常驻日期过滤不同反复失败。
	const validated = await service.quickValidate(ctx, { selection: prepared.selection!, instruction: datedInstruction, grant: datedGrant });
	assert.equal(validated.valid, true, '准备与复核的日期过滤必须一致');
	// 普通查询仍能看见无日期与正文偶然日期条目。
	const plainInstruction = '会议信息 动态正文偶然日期条目';
	const plainGrant = await grantFor(t, service, ctx, plainInstruction);
	const plain = await service.quickPrepare(ctx, { instruction: plainInstruction, grant: plainGrant });
	const plainCard = plain.recallCards.find(card => card.recordId === casualRecall.record.id);
	assert.ok(plainCard, '正文偶然日期条目在普通查询中可见');
	assert.equal(plainCard?.at, null, '无事件日期时卡片日期保持为空');
	assert.ok(plain.residentCards.some(card => card.refs.some(ref=>ref.startsWith(undatedPin.record.id+'@'))));
});

void test('S3-FIX2 5：无“取消”的目标替换、无关请求不借近期对话召回，事实去重保护符号条件与来源', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const workspace = vaultWorkspace(vault);
	const ctx = agentContext(workspace);
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 1 });
	const warship = await service.createRecord(ctx, {
		summary: '军舰任务检查：核对甲板和雷达。', conditions: '', subject: '军舰', scopeType: 'workspace',
	});
	const bird = await service.createRecord(ctx, {
		summary: '海鸟任务检查：核对翼展和航线。', conditions: '', subject: '海鸟', scopeType: 'workspace',
	});
	const grant = await grantFor(t, service, ctx, '查军舰');
	const first = await service.quickPrepare(ctx, { instruction: '查军舰', grant });
	assert.deepEqual(first.recallCards.map(card => card.recordId), [warship.record.id]);
	const replaced = await service.quickPrepare(ctx, {
		instruction: '查军舰', steeringTexts: ['目标改为海鸟'], grant,
		previous: { selection: first.selection!, deltaTexts: ['目标改为海鸟'] },
	});
	assert.deepEqual(replaced.recallCards.map(card => card.recordId), [bird.record.id], '不带“取消”的目标替换必须撤销旧目标摘要');

	// 必要消解：显式指代才结合近期对话；无关计算与拼写请求不借用上一轮主题。
	const birdCtx = agentContext(vaultWorkspace(vault), { conversationId: 'conv-fix2-recent', taskId: 'task-fix2-recent', targetVersion: 'tv-fix2-recent' });
	await service.updateLibrarySettings(ctx, { recallLimit: 3 });
	const birdGrant = await grantFor(t, service, birdCtx, '先做海鸟研究');
	const firstBird = await service.quickPrepare(birdCtx, { instruction: '先做海鸟研究', grant: birdGrant });
	assert.ok(firstBird.recallCards.some(card => card.recordId === bird.record.id), '首轮应命中海鸟研究');
	const recent = ['先做海鸟研究', '已完成海鸟研究。'];
	const math = await service.quickPrepare(birdCtx, { instruction: '计算 8 + 6', grant: birdGrant, recentTexts: recent, cache: {} });
	assert.equal(math.recallCards.length, 0, '无关计算请求不得因近期对话召回海鸟记忆');
	const spelling = await service.quickPrepare(birdCtx, { instruction: '只输出单词 apple 的拼写', grant: birdGrant, recentTexts: recent, cache: {} });
	assert.equal(spelling.recallCards.length, 0, '无关拼写请求不得因近期对话召回海鸟记忆');
	const pronoun = await service.quickPrepare(birdCtx, { instruction: '接下来它有什么风险', grant: birdGrant, recentTexts: recent, cache: {} });
	assert.ok(pronoun.recallCards.some(card => card.recordId === bird.record.id), '含指代时仍结合近期对话消解并召回');

	// 符号、数值、条件、范围与来源均须受保护；同源仅标点不同仍去重（已有 S3-FIX1 用例继续覆盖）。
	const winterPin = await service.createRecord(ctx, {
		summary: '电压阈值 -5V', conditions: '冬季', subject: '电压阈值', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const summerPin = await service.createRecord(ctx, {
		summary: '电压阈值 +5V', conditions: '夏季', subject: '电压阈值', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const winterDynamic = await service.createRecord(ctx, {
		summary: '动态电压阈值 -5V', conditions: '冬季', subject: '电压阈值', scopeType: 'workspace',
	});
	const summerDynamic = await service.createRecord(ctx, {
		summary: '动态电压阈值 +5V', conditions: '夏季', subject: '电压阈值', scopeType: 'workspace',
	});
	const conditionA = await service.createRecord(ctx, {
		summary: '温度阈值 20℃', conditions: '冬季', scopeType: 'workspace',
	});
	const conditionB = await service.createRecord(ctx, {
		summary: '温度阈值 20℃', conditions: '夏季', scopeType: 'workspace',
	});
	await service.updateLibrarySettings(ctx, { recallLimit: 10 });
	const dedupeInstruction = '冬季 夏季 电压 电流 温度 阈值';
	const dedupeGrant = await grantFor(t, service, ctx, dedupeInstruction);
	const both = await service.quickPrepare(ctx, { instruction: dedupeInstruction, grant: dedupeGrant });
	assert.equal(both.residentCards.some(card => card.refs.some(ref=>ref.startsWith(winterPin.record.id+'@'))), true);
	assert.equal(both.residentCards.some(card => card.refs.some(ref=>ref.startsWith(summerPin.record.id+'@'))), true, '常驻条目不得把 -5V 与 +5V 合并');
	const voltage=await service.quickPrepare(ctx,{instruction:'冬季 夏季 动态电压阈值',grant:dedupeGrant});
	const temperature=await service.quickPrepare(ctx,{instruction:'冬季 夏季 温度阈值',grant:dedupeGrant});
	const dynamicIds = new Set([...voltage.recallCards,...temperature.recallCards].map(card => card.recordId));
	assert.equal(dynamicIds.has(winterDynamic.record.id), true, '动态块不得把 -5V 与 +5V 合并');
	assert.equal(dynamicIds.has(summerDynamic.record.id), true);
	assert.equal(dynamicIds.has(conditionA.record.id), true, '条件不同的相同文本不得合并');
	assert.equal(dynamicIds.has(conditionB.record.id), true);

	// 来源不同、正文与条件相同的两条记录不得合并；同源仅标点不同的去重由 S3-FIX1 用例继续覆盖。
	const sourceVault = await tempVault(t);
	const sourceStore = conversationStore(sourceVault);
	const sourceService = makeService(t, sourceVault, { conversations: sourceStore, authorizeSource: async () => ({ allowed: true }) });
	const sourceWorkspace = vaultWorkspace(sourceVault);
	await sourceService.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const sourceIds: string[] = [];
	for (const suffix of ['a', 'b']) {
		const conversationId = `conv-fix2-src-${suffix}`;
		const taskId = `task-fix2-src-${suffix}`;
		await seedReceiptConversation(sourceStore, sourceVault, conversationId, taskId, `执行虚构验证并记录来源${suffix}`);
		const sourceCtx = agentContext(sourceWorkspace, { conversationId, taskId, targetVersion: `tv-fix2-src-${suffix}` });
		const receipt = await sourceService.createSource(sourceCtx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
		const created = await sourceService.createRecord(sourceCtx, {
			summary: '电流阈值 3A', conditions: '冬季', kind: 'experience', evidenceKind: 'verified',
			sourceIds: [receipt.id], scopeType: 'workspace',
		});
		sourceIds.push(created.record.id);
	}
	const sourceCtx = agentContext(sourceWorkspace, { conversationId: 'conv-fix2-src-query', taskId: 'task-fix2-src-query', targetVersion: 'tv-fix2-src-query' });
	const sourceInstruction = '冬季 电流 阈值';
	const sourceGrant = await grantFor(t, sourceService, sourceCtx, sourceInstruction);
	const sourceResult = await sourceService.quickPrepare(sourceCtx, { instruction: sourceInstruction, grant: sourceGrant });
	for (const id of sourceIds) {
		assert.equal(sourceResult.recallCards.some(card => card.recordId === id), true, '不同来源的同文同条件记录不得合并');
	}
});

void test('S3-FIX2 6：向量同步超时与取消不接纳迟到结果，无关来源并发核验不再串行', async t => {
	// (a) 同步阻塞计算超过截止时间：到期后不得接纳或写缓存。
	const syncVault = await tempVault(t);
	const syncService = makeService(t, syncVault, {
		quick: {
			optionalTimeoutMs: 120,
			embedder: {
				identity: () => 'sync-bge/v1', dimensions: () => 4,
				available: async () => true,
				embed: async () => {
					const end = performance.now() + 180;
					while (performance.now() < end) { /* 模拟同步耗时计算 */ }
					return [new Float32Array([1, 0, 0, 0])];
				},
			},
		},
	});
	const syncCtx = agentContext(vaultWorkspace(syncVault), { conversationId: 'conv-fix2-sync', taskId: 'task-fix2-sync', targetVersion: 'tv-fix2-sync' });
	await syncService.updateLibrarySettings(syncCtx, { masterEnabled: true, recallBudgetTokens: 20_000 });
	const syncTarget = await syncService.createRecord(syncCtx, { summary: '向量同步迟到目标：归档前复核。', conditions: '', scopeType: 'workspace' });
	const syncLibraryId = await libraryIdForVault(syncVault);
	const syncKey = memoryV2VectorKey({
		libraryId: syncLibraryId, scopeType: 'workspace', scopeKey: syncTarget.record.scope.key,
		recordId: syncTarget.record.id, version: syncTarget.record.version, contentHash: memoryV2VectorContentHash(syncTarget.record),
		identity: 'sync-bge/v1', dimensions: 4,
	});
	await mkdir(join(syncVault, '.scribe-ai', 'memory-v2'), { recursive: true });
	await writeFile(memoryV2VectorCachePath(syncVault), JSON.stringify({
		version: 1, identity: 'sync-bge/v1', dimensions: 4, rows: [{ key: syncKey, vector: [1, 0, 0, 0] }],
	}));
	const syncGrant = await grantFor(t, syncService, syncCtx, '完全无关的新问题');
	const syncCache: { queryVector?: Float32Array; queryVectorAttempted?: boolean; queryVectorSpace?: string } = {};
	const syncResult = await syncService.quickPrepare(syncCtx, { instruction: '完全无关的新问题', grant: syncGrant, cache: syncCache });
	assert.equal(syncResult.diagnostics.vector, 'timeout', '同步计算跨过截止时间后必须按超时降级');
	assert.equal(syncResult.recallCards.length, 0, '迟到的同步向量不得产生召回');
	assert.equal(syncCache.queryVector, undefined, '超时向量不得写入缓存');

	// (b) 可用性检测期间取消：检测返回后不得继续计算或写缓存。
	const cancelVault = await tempVault(t);
	let embedCalls = 0;
	const cancelService = makeService(t, cancelVault, {
		quick: {
			optionalTimeoutMs: 1_000,
			embedder: {
				identity: () => 'cancel-bge/v1', dimensions: () => 4, isolated: true,
				available: async () => { await sleep(60); return true; },
				embed: async () => { embedCalls += 1; return [new Float32Array([1, 0, 0, 0])]; },
			},
		},
	});
	const cancelCtx = agentContext(vaultWorkspace(cancelVault), { conversationId: 'conv-fix2-cancel', taskId: 'task-fix2-cancel', targetVersion: 'tv-fix2-cancel' });
	await cancelService.updateLibrarySettings(cancelCtx, { masterEnabled: true, recallBudgetTokens: 20_000 });
	const cancelTarget = await cancelService.createRecord(cancelCtx, { summary: '向量取消目标：归档前复核。', conditions: '', scopeType: 'workspace' });
	const cancelLibraryId = await libraryIdForVault(cancelVault);
	const cancelKey = memoryV2VectorKey({
		libraryId: cancelLibraryId, scopeType: 'workspace', scopeKey: cancelTarget.record.scope.key,
		recordId: cancelTarget.record.id, version: cancelTarget.record.version, contentHash: memoryV2VectorContentHash(cancelTarget.record),
		identity: 'cancel-bge/v1', dimensions: 4,
	});
	await mkdir(join(cancelVault, '.scribe-ai', 'memory-v2'), { recursive: true });
	await writeFile(memoryV2VectorCachePath(cancelVault), JSON.stringify({
		version: 1, identity: 'cancel-bge/v1', dimensions: 4, rows: [{ key: cancelKey, vector: [1, 0, 0, 0] }],
	}));
	const cancelGrant = await grantFor(t, cancelService, cancelCtx, '完全无关的新问题');
	const cancelCache: { queryVector?: Float32Array; queryVectorAttempted?: boolean; queryVectorSpace?: string } = {};
	const controller = new AbortController();
	const pending = cancelService.quickPrepare(cancelCtx, {
		instruction: '完全无关的新问题', grant: cancelGrant, cache: cancelCache, signal: controller.signal,
	});
	await sleep(10);
	controller.abort();
	const cancelled = await pending;
	assert.equal(embedCalls, 0, '可用性检测期间取消后不得再启动向量计算');
	assert.equal(cancelCache.queryVector, undefined, '取消后不得写入向量缓存');
	assert.notEqual(cancelled.diagnostics.vector, 'used');

	// (c) 10 个无关会话来源各延迟 20ms：权限先行后并发核验，不得串行读取。
	const concurrencyVault = await tempVault(t);
	const storage = conversationStore(concurrencyVault);
	const sourceService = makeService(t, concurrencyVault, {
		conversations: storage,
		authorizeSource: async () => ({ allowed: true }),
	});
	await sourceService.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const workspace = vaultWorkspace(concurrencyVault);
	for (let index = 0; index < 10; index++) {
		const conversationId = `conv-fix2-par-${index}`;
		const taskId = `task-fix2-par-${index}`;
		await seedReceiptConversation(storage, concurrencyVault, conversationId, taskId, `无关会话样本${index}`);
		const ctx = agentContext(workspace, { conversationId, taskId, targetVersion: `tv-fix2-par-${index}` });
		const receipt = await sourceService.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
		await sourceService.createRecord(ctx, {
			summary: `无关会话来源条目${index}：仅涉及其他主题${index}。`, kind: 'experience', evidenceKind: 'verified',
			sourceIds: [receipt.id], scopeType: 'workspace',
		});
	}
	let active = 0;
	let peak = 0;
	let loads = 0;
	const originalLoad = storage.load.bind(storage);
	storage.load = async (id: string) => {
		active += 1;
		loads += 1;
		if (active > peak) peak = active;
		try {
			await sleep(20);
			return await originalLoad(id);
		} finally {
			active -= 1;
		}
	};
	const queryCtx = agentContext(workspace, { conversationId: 'conv-fix2-par-query', taskId: 'task-fix2-par-query', targetVersion: 'tv-fix2-par-query' });
	const queryGrant = await grantFor(t, sourceService, queryCtx, '量子谐振');
	const started = performance.now();
	const zero = await sourceService.quickPrepare(queryCtx, { instruction: '量子谐振', grant: queryGrant, cache: {} });
	const elapsed = performance.now() - started;
	assert.equal(zero.recallCards.length, 0, '无关查询应零召回');
	assert.ok(loads >= 1);
	assert.ok(peak >= 2, `来源核验不得串行，实际峰值并发 ${peak}`);
	assert.ok(elapsed < 150, `并发核验应显著缩短耗时，实际 ${elapsed.toFixed(1)}ms`);
	assert.equal(loads, 10, '零召回仍须核验全部十个来源');

	loads = peak = 0;
	await sourceService.revokeGrant(queryCtx, { grantId: queryGrant.id, purposes: ['read'] });
	assert.equal(loads, 10, '撤权逐会话核验，不能漏掉或重复读取来源');
	assert.ok(peak >= 2 && peak <= 8, `撤权时读取并发须受限，实际峰值 ${peak}`);
	const denied = await sourceService.quickPrepare(queryCtx, { instruction: '量子谐振', grant: queryGrant, cache: {} });
	assert.equal(denied.allowed, false);
	assert.equal(loads, 10, '拒绝检索后不能再加载会话');
});

void test('S3-FIX2 7：同锚点重复提交恢复去重、按最新提交边界取选择、续做继承已提交签名', async () => {
	const item = (id: string, order: number) => ({
		recordId: id, alias: id, version: 1, scope: 'workspace' as const,
		sourceFingerprints: ['f'.repeat(64)], order,
	});
	const selection = rawSelection({
		resident: { enabled: true, budgetTokens: 1200, tokens: 50, items: [item('M1', 0), item('M2', 1)], overflow: [] },
		recall: { enabled: true, budgetTokens: 800, tokens: 40, items: [item('R1', 0)], overflow: [] },
		residentCount: 2, recallCount: 1, recallLimit: 10,
	});
	const parts = serializeMemoryV2DeliveryParts(selection, 1);
	assert.ok(parts.length >= 1);
	// 同锚点同一组写了两份完整记录：按分段去重，不得误判缺段。
	const duplicated = [...parts, ...parts.map(part => structuredClone(part))];
	const collected = collectMemoryV2Selection(duplicated);
	assert.equal(collected.complete, true, '同锚点同组重复完整记录不得误判缺段');
	assert.equal(collected.selection?.resident.items.length, 2);
	assert.equal(collected.selection?.recall.items.length, 1);
	// 同一锚点独立提交：最新提交为空时恢复为空选择，禁止拼接旧提交条目。
	const emptySelection = rawSelection({
		resident: { enabled: true, budgetTokens: 1200, tokens: 0, items: [], overflow: [] },
		recall: { enabled: true, budgetTokens: 800, tokens: 0, items: [], overflow: [] },
		residentCount: 0, recallCount: 0,
	});
	const emptyParts = serializeMemoryV2DeliveryParts(emptySelection, 1);
	const latestEmpty = collectMemoryV2Selection([...parts, ...emptyParts]);
	assert.equal(latestEmpty.complete, true);
	assert.equal(latestEmpty.selection?.resident.items.length, 0, '最新提交的空选择必须覆盖旧选择');
	assert.equal(latestEmpty.selection?.recall.items.length, 0);
	// 最新提交缺段时整份失效，不回退到旧提交。
	const fragmented = serializeMemoryV2DeliveryParts(selection, 2, { maxPartBytes: 400 });
	assert.ok(fragmented.length > 1);
	const brokenLatest = collectMemoryV2Selection([...parts, fragmented[0]!]);
	assert.equal(brokenLatest.complete, false, '最新提交缺段时不得回退旧提交');
	// 续做继承已提交签名：同内容同锚点再次提交不重复写盘。
	const committedState = (contextDeliveryModule as unknown as {
		committedMemoryV2State?: (deliveries: unknown) => { signature?: string; attemptKeys: string[] };
	}).committedMemoryV2State;
	assert.equal(typeof committedState, 'function', '应提供续做继承已提交签名的入口');
	const inherited = committedState!(duplicated);
	assert.ok(inherited.signature, '重复记录仍应能计算已提交签名');
	let writes = 0;
	const host: DeliveryHost = {
		saved: new Map(),
		record: async () => { writes += 1; },
		...(inherited.signature ? { committed: { 'memory-v2': inherited.signature } } : {}),
		committedAttempts: new Set(inherited.attemptKeys),
	};
	await commitDeliveries(host, parts);
	assert.equal(writes, 0, '续做继承已提交签名后相同选择不得重复写盘');
});

void test('检索与空闲维护重叠时，全部前台核验结束后才登记维护，且不会丢失待办', { timeout: 10_000 }, async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const vault = await tempVault(t);
	const storage = conversationStore(vault);
	const service = makeService(t, vault, {
		conversations: storage, authorizeSource: async () => ({ allowed: true }),
		background: { idleDelayMs: 50 },
	});
	const ctx = agentContext(vaultWorkspace(vault));
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const conversationId = ctx.conversationId!;
	const taskId = ctx.taskId!;
	await seedReceiptConversation(storage, vault, conversationId, taskId, '发布清单');
	const source = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	await service.createRecord(ctx, {
		summary: '发布清单需要复核回滚计划。', scopeType: 'workspace', topic: '发布流程',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [source.id],
	});
	const instruction = '量子谐振';
	const grant = await grantFor(t, service, ctx, instruction);
	let entered!: () => void;
	let resume!: () => void;
	const started = new Promise<void>(resolve => { entered = resolve; });
	const hold = new Promise<void>(resolve => { resume = resolve; });
	const load = storage.load.bind(storage);
	let first = true;
	storage.load = async id => {
		if (first) {
			first = false;
			entered();
			await hold;
		}
		return load(id);
	};
	const scheduled = new Promise<void>(resolve => {
		const unsubscribe = service.subscribe(change => {
			if (change.kind === 'record') { unsubscribe(); resolve(); }
		});
	});
	const pending = service.quickPrepare(ctx, { instruction, grant, cache: {} });
	await started;
	try {
		// 在实际来源读取挂起时触发自动调度，再完整跑完另一条请求，不能由它提前解除第一条的优先权。
		t.mock.timers.tick(50);
		const other = await service.quickPrepare(ctx, { instruction, grant, cache: {} });
		assert.equal(other.allowed, true);
		assert.deepEqual(await service.backgroundListJobs(ctx), []);
	} finally {
		resume();
	}
	assert.equal((await pending).allowed, true);
	await scheduled;
	await service.backgroundDrain();
	const jobs = await service.backgroundListJobs(ctx);
	assert.deepEqual(jobs.map(job => job.kind).sort(), ['index']);
});

void test('检索抛错立即让出优先权，单个挂起的会话也不能无限期阻止后台维护', { timeout: 5_000 }, async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	await assert.rejects(withRetrievalPriority(async () => { throw new Error('读取失败'); }), /读取失败/);
	await yieldToRetrieval();
	let finish!: () => void;
	const pending = withRetrievalPriority(() => new Promise<void>(resolve => { finish = resolve; }));
	let resumed = false;
	const waiting = yieldToRetrieval().then(() => { resumed = true; });
	t.mock.timers.tick(999);
	await Promise.resolve();
	assert.equal(resumed, false);
	t.mock.timers.tick(1);
	await waiting;
	finish();
	await pending;
});

void test('多次派发写盘失败后完整补写不同选择、回执和尝试，重开后不重复追加早先的回执组', async () => {
	const disk: SavedContextDelivery[] = [];
	let fail = true;
	const host: DeliveryHost = { saved: new Map(), record: async items => {
		if (fail) throw new Error('模拟不可写');
		disk.push(...items);
	} };
	const make = (send: number) => {
		const selection = rawSelection({ queryHash: String(send).repeat(64) });
		const parts = serializeMemoryV2DeliveryParts(selection, 1);
		const receipts = serializeMemoryV2ReceiptParts([{ version: 1, tool: 'SearchMemory', token: 'r_test_' + send,
			mode: 'fast', status: 'empty', items: [] }], 1);
		const attempt = { kind: 'memory-v2-attempt' as const, after: 1, group: parts[0]!.group, requestId: 'req-1', attempt: 0, send };
		const audit = describeDispatch(selection, true, 0, [], [], () => undefined);
		return { parts, receipts, attempt, audit };
	};
	const first = make(1);
	const next = make(2);
	for (const { parts, receipts, attempt, audit } of [first, next]) {
		await commitDeliveries(host, [...parts, ...receipts, attempt]);
		await commitDeliveries(host, [{ ...attempt, audit }]);
	}
	assert.equal(disk.length, 0);
	fail = false;
	await flushDeliveries(host);
	assert.deepEqual(disk.filter(item => item.kind === 'memory-v2-attempt').map(item => item.send), [1, 2]);
	assert.deepEqual(disk.filter(item => item.kind === 'memory-v2'), [...first.parts, ...next.parts]);
	assert.deepEqual([...allMemoryV2ReceiptsAt(disk).keys()], ['r_test_1', 'r_test_2']);
	const count = disk.length;
	const reopened: DeliveryHost = { saved: new Map(), record: items => host.record(items) };
	restoreDeliveryState(reopened, disk);
	await commitDeliveries(reopened, [...next.parts, ...first.receipts, { ...first.attempt, audit: first.audit }]);
	assert.equal(disk.length, count);
	assert.equal(allMemoryV2ReceiptsAt(disk).size, 2);
});
