import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Workspace } from '../../workspace';
import { makeService, ownerContext, tempVault } from './fixtures';
import { isSavedContextDelivery, type SavedContextDelivery } from '../../context/contextDelivery';
import {
	collectMemoryV2Selection, serializeMemoryV2DeliveryParts,
} from '../quickDelivery';
import type { MemoryV2QuickSelection } from '../quickTypes';

const UNIQUE_TEXT = '虚构唯一文本-S3-NEVER-LEAK-7Q9Z';
const UNIQUE_QUERY = '虚构唯一指令-S3-QUERY-4M2K';

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

const RECIPIENT = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

async function setup(t: test.TestContext) {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({
		entry: 'agent', workspace: vaultWorkspace(vault), conversationId: 'conv-delivery',
		taskId: 'task-delivery', targetVersion: 'tv-delivery', recipient: RECIPIENT,
	});
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const grant = await service.captureGrant(ctx, {
		request: { conversationId: 'conv-delivery', instruction: UNIQUE_QUERY, refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctx.workspace, taskId: 'task-delivery', targetVersion: 'tv-delivery',
	});
	return { vault, service, ctx, grant };
}

void test('S3-DELIVERY 1：新格式交付只存编号、版本、来源指纹、范围、顺序与绑定，不复制正文', async t => {
	const { service, ctx, grant } = await setup(t);
	const created = await service.createRecord(ctx, {
		summary: `${UNIQUE_TEXT} 外发周报只列风险。`, conditions: '外发周报', subject: '外发周报', scopeType: 'workspace',
	});
	const quick = await service.quickPrepare(ctx, { instruction: `写外发周报 ${UNIQUE_QUERY}`, grant });
	assert.ok(quick.selection);
	const parts = serializeMemoryV2DeliveryParts(quick.selection, 3);
	assert.ok(parts.length >= 1);
	for (const part of parts) {
		assert.equal(isSavedContextDelivery(part), true, '新格式每段必须被会话存储校验接受');
		const json = JSON.stringify(part);
		assert.equal(json.includes(UNIQUE_TEXT), false, '交付记录不得保存记忆正文或标题');
		assert.equal(json.includes(UNIQUE_QUERY), false, '交付记录不得保存用户请求原文');
		assert.equal(json.includes('外发周报只列风险'), false);
	}
	const collected = collectMemoryV2Selection(parts);
	assert.equal(collected.found, true);
	assert.equal(collected.complete, true);
	assert.deepEqual(collected.selection!.resident.items, quick.selection.resident.items);
	assert.deepEqual(collected.selection!.recall.items, quick.selection.recall.items);
	const item = collected.selection!.recall.items.find(entry => entry.recordId === created.record.id)!;
	assert.ok(item);
	assert.equal(item.version, 1);
	assert.equal(item.scope, 'workspace');
	assert.equal(item.sourceFingerprints.length >= 1, true);
	assert.equal(quick.selection.binding.recipient?.fingerprint, RECIPIENT.fingerprint);
	assert.equal(quick.selection.templateVersion, '2.2.2');
	assert.equal(quick.selection.budgetVersion, 'resident-lines-utf8-v1');
	assert.equal(typeof quick.selection.configVersion, 'number');
	assert.equal(typeof quick.selection.pinConfigVersion === 'number' || typeof (quick.selection as unknown as Record<string, unknown>).pinConfigVersion === 'number', true);
	// 旧格式仍可解析，但不能当作 V2 自动记忆回放。
	const legacy = {
		kind: 'memory', after: 1, binding: 'a'.repeat(64),
		anchors: [{ anchorKey: 'a', refs: [{ id: 'e1', version: 1, fileHash: 'b'.repeat(64), category: 'experience', scope: { kind: 'global' } }], scores: [1], distilled: false }],
	};
	assert.equal(isSavedContextDelivery(legacy), true, '旧格式可读');
	const oldOnly = collectMemoryV2Selection([legacy]);
	assert.equal(oldOnly.found, false, '旧格式不得被解析成 V2 选择');
	// 旧格式记录在恢复时省略自动块，不偷偷用新选择替换。
	const legacyRestore = await service.quickRestore(ctx, { selection: undefined, instruction: `写外发周报 ${UNIQUE_QUERY}`, grant });
	assert.equal(legacyRestore.allowed, true, '主模型固定规则仍按当前权限可用');
	assert.equal(legacyRestore.residentCards.length + legacyRestore.recallCards.length, 0, '旧格式或缺失记录不得替换成新证据');
});

void test('S3-DELIVERY 2：超过 16 条常驻合法、分段校验原子恢复、缺段整份失效', async t => {
	const { service, ctx, grant } = await setup(t);
	for (let index = 0; index < 20; index++) {
		await service.createRecord(ctx, {
			summary: `常驻分段条目${String(index + 1).padStart(2, '0')}：发布前检查。`, conditions: '', scopeType: 'workspace',
			pinned: true, confirmations: { pin: true }, kind: 'cognition',
		});
	}
	const quick = await service.quickPrepare(ctx, { instruction: '发布前检查', grant });
	assert.equal(quick.selection!.resident.items.length, 20, '超过旧回执 16 条上限的常驻必须合法');
	const single = serializeMemoryV2DeliveryParts(quick.selection!, 4);
	assert.equal(single.length, 2,'目录与动态正文独立存储');
	assert.equal(isSavedContextDelivery(single[0]), true);
	const fragmented = serializeMemoryV2DeliveryParts(quick.selection!, 6, { maxPartBytes: 600 });
	assert.ok(fragmented.length > 1, '超过单段容量时必须分段');
	assert.equal(fragmented.every(part => isSavedContextDelivery(part)), true);
	const rebuilt = collectMemoryV2Selection(fragmented);
	assert.equal(rebuilt.complete, true);
	assert.deepEqual(rebuilt.selection!.resident.items.map(item => [item.recordId, item.version, item.order]), quick.selection!.resident.items.map(item => [item.recordId, item.version, item.order]));
	// 缺一段：整份失效，不能部分恢复，也不偷偷补选。
	const missing = fragmented.filter((_, index) => index !== 1);
	const broken = collectMemoryV2Selection(missing);
	assert.equal(broken.found, true);
	assert.equal(broken.complete, false);
	const restored = await service.quickRestore(ctx, {
		selection: broken.complete ? broken.selection : undefined,
		instruction: '发布前检查', grant,
	});
	assert.equal(restored.residentCards.length, 0, '缺段必须省略整份而不是使用残缺部分');
	assert.equal(restored.recallCards.length, 0);
	assert.deepEqual(restored.selection!.resident.items, []);
	// 重复段同样整份失效。
	const duplicate = [...fragmented.slice(0, 1), fragmented[0]!, ...fragmented.slice(1)];
	assert.equal(collectMemoryV2Selection(duplicate as SavedContextDelivery[]).complete, false);
	// 合法数量上限：常驻超过 16 允许，动态不得超过 20；伪造超限被拒绝。
	const tooManyRecall = structuredClone(fragmented[0]!) as unknown as Record<string, unknown>;
	const recallChunk = fragmented.find(part => part.block === 'recall');
	if (recallChunk) {
		const clone = structuredClone(recallChunk) as unknown as { recallItems: unknown[] };
		clone.recallItems = Array.from({ length: 21 }, (_, index) => ({ ...(recallChunk.recallItems?.[0] ?? {}), recordId: `M-${index}`, alias: `M-${index}`, order: index }));
		assert.equal(isSavedContextDelivery({ ...clone, header: { ...recallChunk.header, recallCount: 21 } }), false, '动态块校验上限覆盖最多 20 条');
	}
	void tooManyRecall;
});

void test('S3-DELIVERY 3：同任务恢复按原版本核验；版本变化、撤权、配置或模板失效不偷偷替换；空选择覆盖旧选择', async t => {
	const { vault, service, ctx, grant } = await setup(t);
	const a = await service.createRecord(ctx, { summary: '外发周报只列风险。', conditions: '外发周报', subject: '外发周报', scopeType: 'workspace' });
	const b = await service.createRecord(ctx, { summary: '外发周报还要附回滚计划。', conditions: '外发周报', subject: '外发周报', scopeType: 'workspace' });
	const quick = await service.quickPrepare(ctx, { instruction: '写外发周报，注意风险 回滚计划', grant });
	const parts = serializeMemoryV2DeliveryParts(quick.selection!, 2);
	const collected = collectMemoryV2Selection(parts);
	assert.equal(collected.complete, true);
	const normal = await service.quickRestore(ctx, { selection: collected.selection!, instruction: '写外发周报，注意风险 回滚计划', grant });
	assert.equal(normal.allowed, true);
	assert.deepEqual(normal.recallCards.map(card => [card.recordId, card.version]).sort(), [a.record.id, b.record.id].map(id => [id, 1]).sort());
	assert.equal(normal.residentCards.length, 1);
	assert.deepEqual(normal.selection!.recall.items.map(item => item.version), [1, 1]);
	assert.deepEqual(normal.selection!.recall.items.map(item => item.recordId), collected.selection!.recall.items.map(item => item.recordId), '恢复保持原顺序');
	// 手工更正后旧版本失效：恢复时省略被更正的条目，不能用新版本悄悄替换。
	await service.correctRecord(ctx, { id: a.record.id, expectedVersion: 1, summary: '外发周报只列风险（已更正）。' });
	const corrected = await service.quickRestore(ctx, { selection: collected.selection!, instruction: '写外发周报，注意风险 回滚计划', grant });
	assert.equal(corrected.recallCards.some(card => card.recordId === a.record.id), false, '原版本已变化必须省略，不换新证据');
	assert.ok(corrected.recallCards.some(card => card.recordId === b.record.id && card.version === 1), '未受影响条目按原版本保留');
	// 来源指纹变化：即使版本未变也不能恢复。
	const db = new DatabaseSync(service.dbPath);
	try {
		db.prepare('UPDATE sources SET fingerprint = ? WHERE id = ?').run('f'.repeat(64), b.record.sourceIds[0] ?? '');
	} finally { db.close(); }
	const tampered = await service.quickRestore(ctx, { selection: collected.selection!, instruction: '写外发周报，注意风险 回滚计划', grant });
	assert.equal(tampered.recallCards.some(card => card.recordId === b.record.id), false, '来源指纹不匹配必须省略');
	// 配置变化使快照失效；模板版本不匹配省略。
	const changedConfig = structuredClone(collected.selection!);
	changedConfig.configVersion += 1;
	const configRestore = await service.quickRestore(ctx, { selection: changedConfig, instruction: '写外发周报，注意风险', grant });
	assert.equal(configRestore.recallCards.length, 0, '配置版本变化后旧快照不得恢复');
	const changedTemplate = structuredClone(collected.selection!);
	changedTemplate.templateVersion = '1.0.0';
	const templateRestore = await service.quickRestore(ctx, { selection: changedTemplate, instruction: '写外发周报，注意风险', grant });
	assert.equal(templateRestore.recallCards.length, 0);
	// 接收方变化/撤销授权不恢复。
	await service.revokeGrant(ctx, { grantId: grant.id, purposes: ['read'], reason: '测试撤权恢复' });
	const revoked = await service.quickRestore(ctx, { selection: collected.selection!, instruction: '写外发周报，注意风险', grant });
	assert.equal(revoked.allowed, false);
	assert.equal(revoked.residentCards.length + revoked.recallCards.length, 0);
	// 空选择覆盖非空旧选择：最新完整组是空时恢复为空，不得复活旧组。
	const emptySelection: MemoryV2QuickSelection = {
		...quick.selection!,
		resident: { ...quick.selection!.resident, items: [], tokens: 0 },
		recall: { ...quick.selection!.recall, items: [], tokens: 0 },
	};
	const headerEmpty = { ...emptySelection, residentCount: 0, recallCount: 0 };
	const emptyParts = serializeMemoryV2DeliveryParts(headerEmpty, 3);
	const combined = collectMemoryV2Selection([...parts, ...emptyParts] as SavedContextDelivery[]);
	assert.equal(combined.complete, true);
	assert.equal(combined.selection!.recall.items.length, 0);
	assert.equal(combined.selection!.resident.items.length, 0);
	void vault;
});
