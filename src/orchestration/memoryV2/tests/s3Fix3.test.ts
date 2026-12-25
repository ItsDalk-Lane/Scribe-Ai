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
import { memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey } from '../quickVectors';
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
		entry: 'agent', workspace, conversationId: 'conv-fix3', taskId: 'task-fix3', targetVersion: 'tv-fix3',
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

void test('S3-FIX3 3：末次异步来源核验后复核记录与依赖版本；缺少授权回调时拒绝非手工来源', async t => {
	const vault = await tempVault(t);
	const workspace = vaultWorkspace(vault);
	const store = conversationStore(vault);
	const conversationId = 'conv-fix3-src';
	const taskId = 'task-fix3-src';
	await seedReceiptConversation(store, vault, conversationId, taskId, '执行虚构验证并记录经验');
	let service: MemoryV2Service;
	let arm: 'none' | 'second' = 'none';
	let calls = 0;
	let targetId = '';
	let targetVersion = 1;
	service = makeService(t, vault, {
		conversations: store,
		authorizeSource: async () => {
			calls += 1;
			if (arm === 'second' && calls === 2) {
				arm = 'none';
				await service.disableRecord(ctx, { id: targetId, expectedVersion: targetVersion });
				targetVersion += 1;
			}
			return { allowed: true };
		},
	});
	await service.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ctx = agentContext(workspace, { conversationId, taskId, targetVersion: 'tv-fix3-src' });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	const target = await service.createRecord(ctx, {
		summary: '末次核验停用条目：核查发布风险。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [receipt.id], scopeType: 'workspace',
	});
	targetId = target.record.id;
	const manual = await service.createRecord(ctx, {
		summary: '末次核验手工条目：核查发布清单。', conditions: '', scopeType: 'workspace',
	});
	const instruction = '末次核验 停用条目 手工条目 风险 清单';
	const grant = await grantFor(t, service, ctx, instruction);

	// 准备阶段：第二次异步来源核验回调中停用并等待完成，最终不得返回已停用条目。
	calls = 0;
	arm = 'second';
	const prepared = await service.quickPrepare(ctx, { instruction, grant });
	assert.equal(staleIncluded(prepared.recallCards, target.record.id, '末次核验停用条目'), false,
		'异步核验回调中停用后不得返回旧版本正文');
	assert.ok(prepared.recallCards.some(card => card.recordId === manual.record.id), '正常条目仍可返回');
	await service.restoreRecord(ctx, { id: target.record.id, expectedVersion: targetVersion });
	targetVersion += 1;

	// 派发前复核：异步来源核验期间停用条目，复核必须失效。
	const preparedBefore = await service.quickPrepare(ctx, { instruction, grant });
	assert.ok(preparedBefore.recallCards.some(card => card.recordId === target.record.id), '恢复后应可正常召回');
	calls = 0;
	arm = 'second';
	const validation = await service.quickValidate(ctx, { selection: preparedBefore.selection!, instruction, grant });
	assert.equal(validation.valid, false, '末次异步核验后条目已停用，派发前复核必须失效');
	await service.restoreRecord(ctx, { id: target.record.id, expectedVersion: targetVersion });
	targetVersion += 1;

	// 恢复路径：异步来源核验期间停用条目，不得恢复旧正文。
	const preparedForRestore = await service.quickPrepare(ctx, { instruction, grant });
	calls = 0;
	arm = 'second';
	const restored = await service.quickRestore(ctx, { selection: preparedForRestore.selection!, instruction, grant });
	assert.equal(staleIncluded(restored.recallCards, target.record.id, '末次核验停用条目'), false,
		'恢复复核期间被停用的条目不得继续恢复');

	// 仅接入会话读取、缺少来源授权回调：非手工来源无法证明当前授权，必须拒绝；手工来源继续。
	const creator = makeService(t, vault, { conversations: store, authorizeSource: async () => ({ allowed: true }) });
	await creator.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ctx2 = agentContext(workspace, { conversationId, taskId, targetVersion: 'tv-fix3-src-reopen' });
	const receiptA = await creator.createSource(ctx2, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	const receiptB = await creator.createSource(ctx2, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	const recordA = await creator.createRecord(ctx2, {
		summary: '缺少授权回调条目甲：发布检查先列风险。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [receiptA.id], scopeType: 'workspace',
	});
	const recordB = await creator.createRecord(ctx2, {
		summary: '缺少授权回调条目乙：发布检查再列回滚。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [receiptB.id], scopeType: 'workspace',
	});
	const manual2 = await creator.createRecord(ctx2, {
		summary: '缺少授权回调手工条目丙：发布检查列清单。', conditions: '', scopeType: 'workspace',
	});
	const instruction2 = '缺少授权回调 条目 风险 回滚 清单';
	const grant2 = await grantFor(t, creator, ctx2, instruction2);
	const prepared2 = await creator.quickPrepare(ctx2, { instruction: instruction2, grant: grant2 });
	assert.ok(prepared2.recallCards.some(card => card.recordId === recordA.record.id || card.recordId === recordB.record.id));
	await creator.dispose();
	const readOnlyAuthMissing = makeService(t, vault, { conversations: store });
	const after = await readOnlyAuthMissing.quickPrepare(ctx2, { instruction: instruction2, grant: grant2 });
	assert.equal(staleIncluded(after.recallCards, recordA.record.id, '缺少授权回调条目甲'), false,
		'仅接入会话读取、缺少来源授权回调时不得召回非手工来源');
	assert.equal(staleIncluded(after.recallCards, recordB.record.id, '缺少授权回调条目乙'), false);
	assert.ok(after.recallCards.some(card => card.recordId === manual2.record.id), '手工来源仍可正常召回');
	const validateMissing = await readOnlyAuthMissing.quickValidate(ctx2, { selection: prepared2.selection!, instruction: instruction2, grant: grant2 });
	assert.equal(validateMissing.valid, false, '缺少来源授权回调时旧非手工选择不得通过复核');
	void sleep;
});

function staleIncluded(cards: readonly { recordId: string; text: string }[], id: string, text: string): boolean {
	return cards.some(card => card.recordId === id || card.text.includes(text));
}

void test('S3-FIX3 4：同步向量计算隔离到独立线程，超时不阻塞墙钟；取消后不计算不缓存', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault, {
		quick: {
			optionalTimeoutMs: 200,
			embedder: {
				identity: () => 'sync-bge/v1', dimensions: () => 4,
				available: async () => true,
				// 自包含同步忙等函数，用于验证阻塞计算被隔离而不是占住主线程。
				embed: async () => {
					const end = performance.now() + 280;
					while (performance.now() < end) { /* 模拟同步耗时向量计算 */ }
					return [new Float32Array([1, 0, 0, 0])];
				},
			},
		},
	});
	const ctx = agentContext(vaultWorkspace(vault), { conversationId: 'conv-fix3-sync', taskId: 'task-fix3-sync', targetVersion: 'tv-fix3-sync' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true, recallBudgetTokens: 20_000 });
	const target = await service.createRecord(ctx, { summary: '向量同步隔离目标：归档前复核。', conditions: '', scopeType: 'workspace' });
	const libraryId = await libraryIdForVault(vault);
	const key = memoryV2VectorKey({
		libraryId, scopeType: 'workspace', scopeKey: target.record.scope.key,
		recordId: target.record.id, version: target.record.version, contentHash: memoryV2VectorContentHash(target.record),
		identity: 'sync-bge/v1', dimensions: 4,
	});
	await mkdir(join(vault, '.scribe-ai', 'memory-v2'), { recursive: true });
	await writeFile(memoryV2VectorCachePath(vault), JSON.stringify({
		version: 1, identity: 'sync-bge/v1', dimensions: 4, rows: [{ key, vector: [1, 0, 0, 0] }],
	}));
	const grant = await grantFor(t, service, ctx, '完全无关的新问题');
	const cache: { queryVector?: Float32Array; queryVectorAttempted?: boolean; queryVectorSpace?: string } = {};
	const started = performance.now();
	const result = await service.quickPrepare(ctx, { instruction: '完全无关的新问题', grant, cache });
	const elapsed = performance.now() - started;
	process.stdout.write(`S3-FIX3 sync_vector_wall_ms=${elapsed.toFixed(2)} status=${result.diagnostics.vector}\n`);
	assert.equal(result.diagnostics.vector, 'timeout', '同步计算跨过截止时间后必须按超时降级');
	assert.ok(elapsed < 260, `同步阻塞计算不得拖过 200ms 上限，实际墙钟 ${elapsed.toFixed(1)}ms`);
	assert.equal(result.recallCards.length, 0, '迟到的同步向量不得产生召回');
	assert.equal(cache.queryVector, undefined, '超时向量不得写入缓存');

	// 可用性检测期间取消：检测返回后不得继续计算或写缓存。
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
	const cancelCtx = agentContext(vaultWorkspace(cancelVault), { conversationId: 'conv-fix3-cancel', taskId: 'task-fix3-cancel', targetVersion: 'tv-fix3-cancel' });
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
	assert.equal(cancelCache.queryVectorAttempted, undefined, '未真正启动计算时不得把取消轮次记为已尝试');
	assert.notEqual(cancelled.diagnostics.vector, 'used');

	// 较大的向量索引在独立线程解析，正常结果仍可使用。
	const parseVault = await tempVault(t);
	const parseService = makeService(t, parseVault, {
		quick: {
			optionalTimeoutMs: 2_000,
			embedder: {
				identity: () => 'parse-bge/v1', dimensions: () => 4,
				available: async () => true,
				embed: async () => [new Float32Array([1, 0, 0, 0])],
			},
		},
	});
	const parseCtx = agentContext(vaultWorkspace(parseVault), { conversationId: 'conv-fix3-parse', taskId: 'task-fix3-parse', targetVersion: 'tv-fix3-parse' });
	await parseService.updateLibrarySettings(parseCtx, { masterEnabled: true, recallBudgetTokens: 20_000 });
	const parseTarget = await parseService.createRecord(parseCtx, { summary: '向量解析目标：归档前复核。', conditions: '', scopeType: 'workspace' });
	const parseLibraryId = await libraryIdForVault(parseVault);
	const parseKey = memoryV2VectorKey({
		libraryId: parseLibraryId, scopeType: 'workspace', scopeKey: parseTarget.record.scope.key,
		recordId: parseTarget.record.id, version: parseTarget.record.version, contentHash: memoryV2VectorContentHash(parseTarget.record),
		identity: 'parse-bge/v1', dimensions: 4,
	});
	await mkdir(join(parseVault, '.scribe-ai', 'memory-v2'), { recursive: true });
	await writeFile(memoryV2VectorCachePath(parseVault), JSON.stringify({
		version: 1, identity: 'parse-bge/v1', dimensions: 4, rows: [{ key: parseKey, vector: [1, 0, 0, 0] }],
		padding: 'p'.repeat(256 * 1024),
	}));
	const parseGrant = await grantFor(t, parseService, parseCtx, '完全无关的新问题');
	const parsed = await parseService.quickPrepare(parseCtx, { instruction: '完全无关的新问题', grant: parseGrant, cache: {} });
	assert.equal(parsed.diagnostics.vector, 'used', '独立线程解析大索引后应正常使用向量');
	assert.ok(parsed.recallCards.some(card => card.recordId === parseTarget.record.id));
});

void test('S3-FIX3 5：目标替换以新目标日期计算；事件日期在撤销创建与恢复版本中保留', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const workspace = vaultWorkspace(vault);
	const ctx = agentContext(workspace);
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const meeting1 = await service.createRecord(ctx, {
		summary: '2024年02月01日会议记录：核对议程。', conditions: '', subject: '会议记录', scopeType: 'workspace', eventDate: '2024-02-01',
	});
	const meeting2 = await service.createRecord(ctx, {
		summary: '2024年02月02日会议记录：核对决议。', conditions: '', subject: '会议记录', scopeType: 'workspace', eventDate: '2024-02-02',
	});
	const instruction = '2024年02月01日的会议记录';
	const grant = await grantFor(t, service, ctx, instruction);
	const first = await service.quickPrepare(ctx, { instruction, grant });
	assert.deepEqual(first.recallCards.map(card => card.recordId), [meeting1.record.id], '首查应命中 2 月 1 日会议记录');
	const replaced = await service.quickPrepare(ctx, {
		instruction, steeringTexts: ['目标改为2024年02月02日的会议记录'], grant,
		previous: { selection: first.selection!, deltaTexts: ['目标改为2024年02月02日的会议记录'] },
	});
	assert.deepEqual(replaced.recallCards.map(card => card.recordId), [meeting2.record.id],
		'目标替换后应使用最新目标的日期，而不是原指令日期');
	assert.equal(replaced.recallCards.some(card => card.recordId === meeting1.record.id), false);

	// 撤销创建再恢复：所有版本必须保留事件日期。
	const initial = await service.createRecord(ctx, {
		summary: '带事件日期的会议决定：保留回滚计划。', conditions: '', scopeType: 'workspace', eventDate: '2024-02-02',
	});
	assert.equal(initial.record.eventDate, '2024-02-02');
	const undoCreate = await service.undo(ctx, { operationId: initial.operationId });
	assert.equal(undoCreate.records[0]?.status, 'disabled');
	assert.equal(undoCreate.records[0]?.eventDate, '2024-02-02', '撤销创建禁用版本必须保留事件日期');
	const undoVersion = undoCreate.versions[initial.record.id];
	assert.equal(typeof undoVersion, 'number');
	const restored = await service.restoreRecord(ctx, { id: initial.record.id, expectedVersion: undoVersion ?? 0 });
	assert.equal(restored.record.eventDate, '2024-02-02', '恢复后的新版本必须保留事件日期');
	const versions = await service.getVersions(ctx, initial.record.id);
	assert.ok(versions.length >= 3);
	for (const version of versions) {
		assert.equal(version.eventDate, '2024-02-02', `版本 ${version.version} 必须保留事件日期`);
	}
});

void test('S3-FIX3 6：恢复只接受最新一次完整提交，旧选择不能越过完整空选择拼回复活', async () => {
	const item = (id: string, order: number) => ({
		recordId: id, alias: id, version: 1, scope: 'workspace' as const,
		sourceFingerprints: ['f'.repeat(64)], order,
	});
	const oldSelection = rawSelection({
		resident: { enabled: true, budgetTokens: 1200, tokens: 50, items: [item('M1', 0), item('M2', 1), item('M3', 2)], overflow: [] },
		recall: { enabled: true, budgetTokens: 800, tokens: 40, items: [item('R1', 0), item('R2', 1)], overflow: [] },
		residentCount: 3, recallCount: 2, recallLimit: 10,
	});
	const oldParts = serializeMemoryV2DeliveryParts(oldSelection, 1, { maxPartBytes: 300 });
	assert.ok(oldParts.length >= 2, `旧选择应拆成多段，实际 ${oldParts.length}`);
	const emptySelection = rawSelection({
		resident: { enabled: true, budgetTokens: 1200, tokens: 0, items: [], overflow: [] },
		recall: { enabled: true, budgetTokens: 800, tokens: 0, items: [], overflow: [] },
		residentCount: 0, recallCount: 0,
	});
	const emptyParts = serializeMemoryV2DeliveryParts(emptySelection, 1);
	assert.equal(emptyParts.length, 1);

	// 旧选择第一段、完整空选择、旧选择第二段：末尾只剩旧提交的一段，必须整份失效。
	const resurrect = collectMemoryV2Selection([
		oldParts[0]!, ...emptyParts, oldParts.at(-1)!,
	]);
	assert.equal(resurrect.found, true);
	assert.equal(resurrect.complete, false, '旧选择不得跨过完整空选择拼出完整提交');
	assert.equal(resurrect.selection, undefined, '跨提交混段不得恢复出任何旧证据');

	// 同锚点完整重复提交仍幂等。
	const duplicated = [...oldParts, ...oldParts.map(part => structuredClone(part))];
	const idempotent = collectMemoryV2Selection(duplicated);
	assert.equal(idempotent.complete, true, '完整重复提交的相同分组必须幂等');
	assert.equal(idempotent.selection?.resident.items.length, 3);
	assert.equal(idempotent.selection?.recall.items.length, 2);

	// 完整空选择之后又写入完整旧选择副本：最新一次提交完整，可正常恢复。
	const afterEmptyComplete = collectMemoryV2Selection([...oldParts, ...emptyParts, ...oldParts.map(part => structuredClone(part))]);
	assert.equal(afterEmptyComplete.complete, true, '空选择之后完整的新提交应可恢复');
	assert.equal(afterEmptyComplete.selection?.recall.items.length, 2);

	// 同组分段顺序错乱或混段也必须失效。
	const reordered = [oldParts[0]!, ...oldParts.slice(1).reverse()];
	if (oldParts.length > 2) {
		const mixed = collectMemoryV2Selection(reordered);
		assert.equal(mixed.complete, false, '分段顺序错乱或跨提交混段必须失效');
	}
	// 混入其他提交的分段：末尾提交缺少后续段，不得与旧提交拼接。
	const otherSelection = rawSelection({ queryHash: 'b'.repeat(64), recallLimit: 10 });
	const otherParts = serializeMemoryV2DeliveryParts(otherSelection, 1, { maxPartBytes: 300 });
	const mixedGroups = collectMemoryV2Selection([...oldParts, ...emptyParts, ...otherParts]);
	assert.equal(mixedGroups.complete, true, '最新提交完整时只应按最新提交恢复');
	assert.equal(mixedGroups.selection?.resident.items.length, 0);
});