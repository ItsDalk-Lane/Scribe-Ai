import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { Workspace } from '../../workspace';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages, ownerContext, startEntry, tempVault,
} from './fixtures';
import { libraryIdForVault } from '../scope';
import { memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey } from '../quickVectors';
import { contextComposition } from '../../../communication/contextComposition';
import { promptMessage, promptText } from '../../context/promptXml';
import {
	commitDeliveries, flushDeliveries, isSavedContextDelivery, type DeliveryHost,
} from '../../context/contextDelivery';
import {
	collectMemoryV2Selection, serializeMemoryV2DeliveryParts,
} from '../quickDelivery';
import { recallSectionText, residentSectionText } from '../budget';
import type { MemoryV2Service } from '../service';
import type { MemoryV2QuickSelection } from '../quickTypes';
import type { MemoryV2Context, MemoryV2RecipientBinding, MemoryV2RecipientInput, MemoryV2TaskGrant } from '../types';

const RECIPIENT: MemoryV2RecipientInput = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

function agentContext(workspace: Workspace, extra: Partial<MemoryV2Context> = {}): MemoryV2Context {
	return ownerContext({
		entry: 'agent', workspace, conversationId: 'conv-fix1', taskId: 'task-fix1', targetVersion: 'tv-fix1',
		recipient: RECIPIENT, ...extra,
	});
}

async function grantFor(t: TestContext, service: MemoryV2Service, ctx: MemoryV2Context, instruction: string): Promise<MemoryV2TaskGrant> {
	const entry = ctx.entry ?? 'agent';
	const request: Record<string, unknown> = { conversationId: ctx.conversationId!, instruction, refs: [] };
	if (entry === 'dialog' || ctx.conversationKind === 'dialog') request.conversationKind = 'dialog';
	if (entry === 'plan') request.intent = 'plan';
	return service.captureGrant(ctx, {
		request: request as never,
		entry,
		capturedBy: 'submit',
		recipient: RECIPIENT,
		...(ctx.conversationKind === 'dialog' || entry === 'dialog' ? {} : { workspace: ctx.workspace }),
		...(ctx.taskId ? { taskId: ctx.taskId } : {}),
		...(ctx.targetVersion ? { targetVersion: ctx.targetVersion } : {}),
	});
}

function rawSelection(overrides: Partial<MemoryV2QuickSelection> = {}): MemoryV2QuickSelection {
	return {
		format: 1, templateVersion: '2.0.0', budgetVersion: 'byte-estimate-v2',
		queryHash: 'a'.repeat(64),
		binding: {
			ownerContext: 'owner-fixture', libraryId: 'lib-fixture', workspaceKey: 'ws-fixture', workspaceKind: 'vault-root',
			conversationId: 'conv-delivery', entry: 'agent', taskId: 'task-delivery', targetVersion: 'tv-delivery',
			recipient: { ...RECIPIENT, protocol: 'openai-completions', baseUrl: 'https://model.example/v1' } as MemoryV2RecipientBinding, grantId: 'g-fixture',
		},
		configVersion: 1, pinConfigVersion: 1, recallLimit: 3,
		resident: { enabled: true, budgetTokens: 1200, tokens: 0, items: [], overflow: [] },
		recall: { enabled: true, budgetTokens: 800, tokens: 0, items: [], overflow: [] },
		residentCount: 0, recallCount: 0,
		...overrides,
	};
}

void test('S3-FIX1 1：来源授权回调、授权编号与查询绑定在准备、恢复、复核时实时生效', async t => {
	const vault = await tempVault(t);
	const workspace = vaultWorkspace(vault);
	const store = conversationStore(vault);
	const conversationId = 'conv-fix1-source';
	const taskId = 'task-fix1-source';
	await store.append(conversationId, [
		startEntry(conversationId, taskId, '执行验证并记录虚构经验', { workspace }),
		messagesEntry(taskId, ordinaryMessages('执行验证并记录虚构经验')),
		finishEntry(taskId),
	]);
	let allowed = true;
	let authCalls = 0;
	const service = makeService(t, vault, {
		conversations: store,
		authorizeSource: async () => {
			authCalls += 1;
			return allowed ? { allowed: true } : { allowed: false, permanent: false, reason: 'live-source-revoked' };
		},
	});
	await service.updateLibrarySettings({ workspace }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ctx = agentContext(workspace, { conversationId, taskId, targetVersion: 'tv-fix1-source' });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	const first = await service.createRecord(ctx, {
		summary: '验证回执经验一：发布检查先列风险。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [receipt.id], scopeType: 'workspace',
	});
	const second = await service.createRecord(ctx, {
		summary: '验证回执经验二：发布检查先列回滚计划。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [receipt.id], scopeType: 'workspace',
	});
	const instruction = '验证回执经验 发布检查 风险 回滚';
	const grant = await grantFor(t, service, ctx, instruction);
	const prepared = await service.quickPrepare(ctx, { instruction, grant });
	assert.equal(prepared.recallCards.some(card => card.recordId === first.record.id), true);
	assert.equal(prepared.recallCards.some(card => card.recordId === second.record.id), true);
	assert.ok(prepared.selection);
	const selection = prepared.selection;

	// 替换授权编号：同任务同接收方的另一张授权不能复用旧选择。
	const otherGrant = await grantFor(t, service, ctx, instruction);
	assert.notEqual(otherGrant.id, grant.id);
	const swapped = await service.quickValidate(ctx, { selection, instruction, grant: otherGrant });
	assert.equal(swapped.valid, false, '授权编号变化必须使旧选择失效');

	// 改变插话内容：旧选择绑定原查询，不能按原版本恢复。
	const changedSteering = await service.quickRestore(ctx, {
		selection, instruction, steeringTexts: ['改为核对另一项内容'], grant,
	});
	assert.equal(changedSteering.recallCards.length, 0, '插话内容变化后不得恢复原选择');

	// 来源授权回调明确拒绝后尚未异步失效通知，准备/恢复/复核都必须自行实时核对。
	allowed = false;
	const callsBefore = authCalls;
	const fresh = await service.quickPrepare(ctx, { instruction, grant });
	assert.ok(authCalls > callsBefore, '准备阶段必须调用当前来源授权回调');
	assert.equal(fresh.recallCards.length, 0, '来源撤权后新检索不得再返回原经验');
	const restored = await service.quickRestore(ctx, { selection, instruction, grant });
	assert.equal(restored.recallCards.length, 0, '来源撤权后恢复不得再返回原经验');
	const validated = await service.quickValidate(ctx, { selection, instruction, grant });
	assert.equal(validated.valid, false, '来源撤权后派发前复核必须失败');
	assert.ok(authCalls > callsBefore + 1, '恢复与派发复核都要实时调用来源授权');
});

void test('S3-FIX1 2：常驻更正与动态单条按预算整条重规划并保留溢出原因', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = agentContext(vaultWorkspace(vault));
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 200, recallBudgetTokens: 200, recallLimit: 1 });
	const instruction = '发布预算更正检查';
	const grant = await grantFor(t, service, ctx, instruction);
	const pinned = await service.createRecord(ctx, {
		summary: '预算更正条目：先列风险。', conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const first = await service.quickPrepare(ctx, { instruction, grant });
	assert.equal(first.residentCards.length, 1);
	assert.equal(first.residentCards[0]!.recordId, pinned.record.id);
	assert.ok(first.selection!.resident.tokens <= 200);
	await service.correctRecord(ctx, {
		id: pinned.record.id, expectedVersion: 1,
		summary: '预算更正条目：' + '更正后的很长规则必须整条装入。'.repeat(6),
	});
	const corrected = await service.quickPrepare(ctx, { instruction, grant, previous: { selection: first.selection!, deltaTexts: [] } });
	assert.equal(corrected.residentCards.length, 0, '更正后超过 200 Token 的常驻必须整条移除');
	assert.equal(corrected.selection!.resident.items.length, 0);
	assert.ok(corrected.selection!.resident.tokens <= 200, `实际 ${corrected.selection!.resident.tokens}`);
	assert.ok(corrected.selection!.resident.overflow.some(item => item.id === pinned.record.id && item.reason.length > 0), '被移除条目必须保留溢出原因');

	// 单条动态卡片超过独立预算：候选 1、选入 0、溢出原因必须保留。
	const long = await service.createRecord(ctx, {
		summary: '超长动态单条：' + '这条动态内容故意超过二百 Token 预算。'.repeat(6),
		conditions: '', scopeType: 'workspace',
	});
	const recall = await service.quickPrepare(ctx, { instruction: '超长动态单条', grant });
	assert.equal(recall.recallCards.length, 0);
	assert.equal(recall.selection!.recall.items.length, 0);
	assert.ok(recall.selection!.recall.tokens <= 200);
	assert.ok(recall.selection!.recall.overflow.some(item => item.id === long.record.id && item.reason.length > 0), '动态超额原因不能丢失');
});

void test('S3-FIX1 3：有效期跨边界重建常驻缓存，先判条件再按同等依据裁决冲突', async t => {
	const vault = await tempVault(t);
	let now = 100;
	const service = makeService(t, vault, { now: () => now });
	const ctx = agentContext(vaultWorkspace(vault));
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 2_000, recallBudgetTokens: 2_000, recallLimit: 10 });
	const oldRecord = await service.createRecord(ctx, {
		summary: '军舰期限规则甲：先核对旧期限。', conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const newRecord = await service.createRecord(ctx, {
		summary: '军舰期限规则乙：从新期限开始生效。', conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const raw = new DatabaseSync(service.dbPath);
	try {
		raw.prepare('UPDATE record_versions SET valid_until = ? WHERE record_id = ? AND version = 1').run(200, oldRecord.record.id);
		raw.prepare('UPDATE record_versions SET valid_from = ? WHERE record_id = ? AND version = 1').run(200, newRecord.record.id);
	} finally { raw.close(); }
	const grant = await grantFor(t, service, ctx, '军舰期限规则');
	const at100 = await service.quickPrepare(ctx, { instruction: '军舰期限规则', grant });
	assert.ok(at100.residentCards.some(card => card.recordId === oldRecord.record.id));
	assert.equal(at100.residentCards.some(card => card.recordId === newRecord.record.id), false);
	now = 200;
	const at200 = await service.quickPrepare(ctx, { instruction: '军舰期限规则', grant });
	assert.equal(at200.residentCards.some(card => card.recordId === oldRecord.record.id), false, '到期时刻不含，旧常驻必须退出');
	assert.ok(at200.residentCards.some(card => card.recordId === newRecord.record.id), '新有效期开始后必须重建常驻快照');

	// 条件先于冲突：默认规则与仅“机密项目”适用的例外不能互相误杀。
	const defaultRule = await service.createRecord(ctx, {
		summary: '发布检查普通规则：先列风险。', conditions: '', subject: '发布检查', scopeType: 'workspace',
	});
	const exceptionRule = await service.createRecord(ctx, {
		summary: '机密项目发布检查规则：先列内部风险。', conditions: '仅机密项目', subject: '发布检查', scopeType: 'workspace',
	});
	await service.addRelation(ctx, { fromId: defaultRule.record.id, toId: exceptionRule.record.id, kind: 'conflict' });
	const ordinary = await service.quickPrepare(ctx, { instruction: '发布检查风险', grant });
	assert.ok(ordinary.recallCards.some(card => card.recordId === defaultRule.record.id), '普通查询应保留默认规则');
	assert.equal(ordinary.recallCards.some(card => card.recordId === exceptionRule.record.id), false);
	const secret = await service.quickPrepare(ctx, { instruction: '机密项目 发布检查风险', grant });
	assert.ok(secret.recallCards.some(card => card.recordId === exceptionRule.record.id), '命中例外条件时应保留例外');
	assert.equal(secret.recallCards.some(card => card.recordId === defaultRule.record.id), false, '命中例外时默认规则退出');

	// 同范围同等依据冲突的常驻双方都必须退出。
	const pinnedConflictA = await service.createRecord(ctx, {
		summary: '冲突常驻甲：发布检查先列风险。', conditions: '', subject: '冲突常驻对象', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true },
	});
	const pinnedConflictB = await service.createRecord(ctx, {
		summary: '冲突常驻乙：发布检查先列进展。', conditions: '', subject: '冲突常驻对象', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true },
	});
	await service.addRelation(ctx, { fromId: pinnedConflictA.record.id, toId: pinnedConflictB.record.id, kind: 'conflict' });
	const pinnedResult = await service.quickPrepare(ctx, { instruction: '冲突常驻对象', grant });
	assert.equal(pinnedResult.residentCards.some(card => card.recordId === pinnedConflictA.record.id), false);
	assert.equal(pinnedResult.residentCards.some(card => card.recordId === pinnedConflictB.record.id), false);
});

void test('S3-FIX1 4：插话改目标、日期过滤、同源标点去重和输入覆盖去重', async t => {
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
	const grant = await grantFor(t, service, ctx, '查军舰任务');
	const first = await service.quickPrepare(ctx, { instruction: '查军舰任务', grant });
	assert.deepEqual(first.recallCards.map(card => card.recordId), [warship.record.id]);
	const steering = ['取消军舰，改为海鸟'];
	const second = await service.quickPrepare(ctx, {
		instruction: '查军舰任务', steeringTexts: steering, grant,
		previous: { selection: first.selection!, deltaTexts: steering },
	});
	assert.deepEqual(second.recallCards.map(card => card.recordId), [bird.record.id], '真实改目标后不得继续带旧目标摘要');

	// 手工生效起点不是事件日期；未知日期保持空值，且不进入限定日期查询。
	await service.updateLibrarySettings(ctx, { recallLimit: 10 });
	const dated = await service.createRecord(ctx, {
		summary: '发布规则记录：只列风险并附回滚计划。', conditions: '', scopeType: 'workspace',
		validity: { from: Date.parse('2024-02-01T00:00:00Z') },
	});
	const plain = await service.quickPrepare(ctx, { instruction: '发布规则 记录 风险', grant });
	const plainCard = plain.recallCards.find(card => card.recordId === dated.record.id);
	assert.ok(plainCard, '普通查询应能看到有效条目');
	assert.equal(plainCard.at, null, '手工生效起点不能冒充事件日期');
	const datedOnly = await service.quickPrepare(ctx, { instruction: '只查 2024 年 2 月 1 日的发布规则记录风险', grant });
	assert.equal(datedOnly.recallCards.some(card => card.recordId === dated.record.id), false, '未知日期条目不得进入限定日期查询');

	// 同一回执产生仅标点不同的两条摘要，必须按同源事实去重。
	const store = conversationStore(vault);
	const conversationId = 'conv-fix1-dedup';
	const taskId = 'task-fix1-dedup';
	await store.append(conversationId, [
		startEntry(conversationId, taskId, '执行虚构验证', { workspace }),
		messagesEntry(taskId, ordinaryMessages('执行虚构验证')),
		finishEntry(taskId),
	]);
	const authService = makeService(t, vault, { conversations: store, authorizeSource: async () => ({ allowed: true }) });
	await authService.updateLibrarySettings(ctx, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const sourceCtx = agentContext(workspace, { conversationId, taskId, targetVersion: 'tv-fix1-dedup' });
	const receipt = await authService.createSource(sourceCtx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	await authService.createRecord(sourceCtx, { summary: '同源标点经验：发布检查先列风险。', kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace' });
	await authService.createRecord(sourceCtx, { summary: '同源标点经验：发布检查先列风险', kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace' });
	const dedupGrant = await grantFor(t, authService, sourceCtx, '同源标点经验 发布检查 风险');
	const deduped = await authService.quickPrepare(sourceCtx, { instruction: '同源标点经验 发布检查 风险', grant: dedupGrant });
	assert.equal(deduped.recallCards.filter(card => card.recordId !== dated.record.id && card.recordId !== warship.record.id && card.recordId !== bird.record.id).length, 1, '同源仅标点不同的摘要只投递一条');

	// 当前输入逐字包含的摘要已经覆盖该事实，不再重复召回。
	const covered = await authService.createRecord(sourceCtx, {
		summary: '输入已覆盖事实：发布前先列回滚计划。', conditions: '', scopeType: 'workspace',
	});
	const verbatim = '请按照输入已覆盖事实：发布前先列回滚计划。继续处理';
	const coveredGrant = await grantFor(t, authService, sourceCtx, verbatim);
	const coveredResult = await authService.quickPrepare(sourceCtx, { instruction: verbatim, grant: coveredGrant });
	assert.equal(coveredResult.recallCards.some(card => card.recordId === covered.record.id), false, '输入逐字包含的摘要不得重复召回');
});

void test('S3-FIX1 5：可选向量共用截止时间、超时前不启动计算，复用与拒绝不扫全库', async t => {
	const vault = await tempVault(t);
	let fullScans = 0;
	const loader = async () => {
		const mod = await import('node:sqlite');
		return {
			DatabaseSync: class CountingDatabase {
				private readonly db: DatabaseSync;
				constructor(path: string, options?: { readOnly?: boolean; enableForeignKeyConstraints?: boolean }) {
					this.db = new mod.DatabaseSync(path, options ?? {});
				}
				exec(sql: string) { return this.db.exec(sql); }
				close() { return this.db.close(); }
				prepare(sql: string) {
					if (/\bFROM records\b/iu.test(sql) && !/\bWHERE r?\.?id = \?/u.test(sql)) fullScans += 1;
					return this.db.prepare(sql);
				}
			} as never,
		};
	};
	const service = makeService(t, vault, { sqliteLoader: loader });
	const ctx = agentContext(vaultWorkspace(vault));
	await service.updateLibrarySettings(ctx, { masterEnabled: true, recallBudgetTokens: 20_000, residentBudgetTokens: 2_000, recallLimit: 10 });
	for (let index = 0; index < 80; index++) {
		await service.createRecord(ctx, {
			summary: `性能复用条目${String(index + 1).padStart(2, '0')}：发布检查风险和回滚计划。`,
			conditions: '', subject: `对象${index % 5}`, scopeType: 'workspace',
		});
	}
	const instruction = '性能复用条目 发布检查风险 回滚计划';
	const grant = await grantFor(t, service, ctx, instruction);
	const first = await service.quickPrepare(ctx, { instruction, grant, cache: {} });
	assert.ok(first.recallCards.length > 0);
	fullScans = 0;
	const reuse = await service.quickPrepare(ctx, { instruction, grant, cache: {}, previous: { selection: first.selection!, deltaTexts: [] } });
	assert.equal(reuse.diagnostics.mode, 'reuse');
	assert.equal(fullScans, 0, '同轮有效复用不得触发全库记录查询');
	fullScans = 0;
	await service.revokeGrant(ctx, { grantId: grant.id, purposes: ['read'], reason: '拒绝读取性能测试' });
	const denied = await service.quickPrepare(ctx, { instruction, grant, cache: {} });
	assert.equal(denied.allowed, false);
	assert.equal(fullScans, 0, '明确拒绝读取不得查询全库记录');

	// 共用 200ms 级截止时间：可用性检查拖住时不得继续启动向量计算。
	const timeoutVault = await tempVault(t);
	let embedCalls = 0;
	const slowService = makeService(t, timeoutVault, {
		quick: {
			optionalTimeoutMs: 60,
			embedder: {
				identity: () => 'slow-bge/v1', dimensions: () => 4, isolated: true,
				available: async () => { await sleep(320); return true; },
				embed: async () => { embedCalls += 1; await sleep(500); return [new Float32Array([1, 0, 0, 0])]; },
			},
		},
	});
	const slowCtx = agentContext(vaultWorkspace(timeoutVault));
	await slowService.updateLibrarySettings(slowCtx, { masterEnabled: true, recallBudgetTokens: 20_000 });
	const target = await slowService.createRecord(slowCtx, { summary: '向量超时目标：归档前复核。', conditions: '', scopeType: 'workspace' });
	const libraryId = await libraryIdForVault(timeoutVault);
	const key = memoryV2VectorKey({
		libraryId, scopeType: 'workspace', scopeKey: target.record.scope.key, recordId: target.record.id,
		version: target.record.version, contentHash: memoryV2VectorContentHash(target.record),
		identity: 'slow-bge/v1', dimensions: 4,
	});
	await mkdir(join(timeoutVault, '.scribe-ai', 'memory-v2'), { recursive: true });
	await writeFile(memoryV2VectorCachePath(timeoutVault), JSON.stringify({ version: 1, identity: 'slow-bge/v1', dimensions: 4, rows: [{ key, vector: [1, 0, 0, 0] }] }));
	const slowGrant = await grantFor(t, slowService, slowCtx, '完全无关的新问题');
	const started = performance.now();
	const timed = await slowService.quickPrepare(slowCtx, { instruction: '完全无关的新问题', grant: slowGrant, cache: {} });
	const elapsed = performance.now() - started;
	assert.equal(timed.diagnostics.vector, 'timeout');
	assert.ok(elapsed < 200, `共享截止时间应提前结束，实际 ${elapsed.toFixed(2)}ms`);
	assert.equal(embedCalls, 0, '截止时间已过时不得再启动向量计算');
});

void test('S3-FIX1 6：交付分段按提交与锚点原子校验、分组摘要、允许字段和动态上限', async () => {
	const item = (id: string, order: number) => ({
		recordId: id, alias: id, version: 1, scope: 'workspace' as const,
		sourceFingerprints: ['f'.repeat(64)], order,
	});
	const selection = rawSelection({
		resident: { enabled: true, budgetTokens: 1200, tokens: 50, items: Array.from({ length: 10 }, (_, index) => item(`M${index}`, index)), overflow: [] },
		recall: { enabled: true, budgetTokens: 800, tokens: 40, items: Array.from({ length: 4 }, (_, index) => item(`R${index}`, index)), overflow: [] },
		residentCount: 10, recallCount: 4, recallLimit: 10,
	});
	const onePart = serializeMemoryV2DeliveryParts(selection, 1);
	assert.ok(onePart.length >= 1);
	// 同一完整选择在锚点 1 与 3 各存一次：最新锚点必须完整恢复，不能把两次记录拼成缺段。
	const repeated = collectMemoryV2Selection([...onePart, ...serializeMemoryV2DeliveryParts(selection, 3)]);
	assert.equal(repeated.complete, true, '同选择不同锚点不能误判缺段');
	assert.equal(repeated.selection?.resident.items.length, 10);

	// 多段提交不能跨锚点混取。
	const fragmented = serializeMemoryV2DeliveryParts(selection, 2, { maxPartBytes: 400 });
	assert.ok(fragmented.length > 1);
	const mixed = [fragmented[0]!, structuredClone(fragmented[1]!)];
	const other = serializeMemoryV2DeliveryParts(selection, 4, { maxPartBytes: 400 });
	if (other.length > 1) mixed[1] = other[1]!;
	assert.equal(collectMemoryV2Selection(mixed).complete, false, '跨锚点混取分段必须整份失效');

	// 修改全部分组摘要不能通过校验。
	const tamperedGroup = onePart.map(part => ({ ...part, group: 'b'.repeat(64) }));
	assert.equal(collectMemoryV2Selection(tamperedGroup).complete, false, '分组摘要必须重新计算核对');

	// 额外正文属性与超过动态上限 10 条都必须拒绝。
	const extra = structuredClone(onePart.find(part => part.block === 'resident') ?? onePart[0]!) as unknown as { header: Record<string, unknown>; residentItems: Record<string, unknown>[] };
	extra.residentItems[0]!.text = '不应接受的正文属性';
	assert.equal(isSavedContextDelivery(extra), false, '条目不得带额外正文字段');
	const tooMany = rawSelection({
		recallLimit: 11,
		recall: { enabled: true, budgetTokens: 800, tokens: 40, items: Array.from({ length: 11 }, (_, index) => item(`R${index}`, index)), overflow: [] },
		recallCount: 11,
	});
	const tooManyPart = serializeMemoryV2DeliveryParts(tooMany, 1).find(part => part.block === 'recall')!;
	assert.equal(isSavedContextDelivery(tooManyPart), false, '动态上限必须为 10');
});

void test('S3-FIX1 7：交付写盘失败保留待写并明确标记无法确认', async () => {
	const item = (id: string, order: number) => ({
		recordId: id, alias: id, version: 1, scope: 'workspace' as const,
		sourceFingerprints: ['f'.repeat(64)], order,
	});
	const selection = rawSelection({
		resident: { enabled: true, budgetTokens: 1200, tokens: 50, items: [item('M1', 0)], overflow: [] },
		residentCount: 1,
	});
	const parts = serializeMemoryV2DeliveryParts(selection, 1);
	const host: DeliveryHost = {
		saved: new Map(),
		record: async () => { throw new Error('disk full fixture'); },
	};
	await commitDeliveries(host, parts);
	assert.ok(host.unsaved?.length, '首次写盘失败应保留待写内容');
	await flushDeliveries(host);
	assert.ok(host.unsaved?.length, '最终写盘失败不得清掉待写内容');
	assert.equal((host as unknown as Record<string, unknown>).unconfirmed, true, '最终写盘失败必须标记无法确认');
});

void test('S3-FIX1 8：上下文组成独立识别常驻与动态两个新块', () => {
	const resident = promptMessage({ tag: 'resident_memory', text: residentSectionText([{
		id: 'M1', version: 1, scope: 'workspace', text: '常驻内容', when: '', at: null, refs: ['U1'], title: '常驻',
	}]) });
	const recall = promptMessage({ tag: 'recalled_memory', text: recallSectionText([{
		id: 'R1', version: 1, scope: 'workspace', text: '动态内容', when: '', at: null, refs: ['U2'], title: '动态',
	}]) });
	const messages = [promptMessage({ tag: 'system-reminder', text: '普通提醒' }), resident, recall];
	const request = { providerId: 'p', model: 'm', messages, tools: [] };
	const outgoing = {
		systemPrompt: 'system', tools: [],
		messages: messages.map(message => ({ role: 'user' as const, content: promptText(message), timestamp: 0 })),
	};
	const composition = contextComposition(request, outgoing);
	const memoryNames = composition.memoryFiles?.map(item => item.name) ?? [];
	assert.ok(memoryNames.includes('resident_memory'), '必须独立识别常驻块');
	assert.ok(memoryNames.includes('recalled_memory'), '必须独立识别动态块');
	assert.ok((composition.weights.messages ?? 0) < (composition.weights.memoryFiles ?? 0) + 2, '两个新块不应只混入普通消息');
});
