import assert from 'node:assert/strict';
import test from 'node:test';
import {
	makeService, ownerContext, tempDirectory, tempVault, workspaceObject, conversationStore, seedConversation, TEST_OWNER,
} from './fixtures';
import type { MemoryV2Context, MemoryV2TaskGrant } from '../types';
import type { MemoryV2SearchResult } from '../toolTypes';

const RECIPIENT = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

function validCard(card: MemoryV2SearchResult['items'][number]) {
	assert.match(card.id, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u);
	assert.equal(Number.isSafeInteger(card.v) && card.v >= 1, true);
	assert.ok(Array.isArray(card.refs) && card.refs.length >= 1 && card.refs.length <= 6);
	assert.equal(card.refs.every(ref => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(ref)), true);
	assert.ok(Array.from(card.text).length <= 240);
	assert.ok(Array.from(card.when).length <= 100);
}

async function agentSetup(t: Parameters<typeof makeService>[0], options: { authorizeSource?: () => { allowed: boolean } } = {}) {
	const vault = await tempVault(t);
	const dirA = await tempDirectory(t);
	const dirB = await tempDirectory(t);
	const store = conversationStore(vault);
	const service = makeService(t, vault, { conversations: store, ...(options.authorizeSource ? { authorizeSource: options.authorizeSource } : {}) });
	await service.updateLibrarySettings(ownerContext(), {
		masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10,
	});
	const ctxA: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dirA), conversationId: 'conv-a',
		taskId: 'task-a', targetVersion: 'tv-a', recipient: RECIPIENT,
	};
	const ctxB: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dirB), conversationId: 'conv-b',
		taskId: 'task-b', targetVersion: 'tv-b', recipient: RECIPIENT,
	};
	const grantFor = async (ctx: MemoryV2Context, instruction = '查询长期记忆'): Promise<MemoryV2TaskGrant> =>
		service.captureGrant(ownerContext(), {
			request: { conversationId: ctx.conversationId!, instruction, refs: [] },
			entry: 'agent', capturedBy: 'submit', recipient: RECIPIENT, workspace: ctx.workspace!,
			taskId: ctx.taskId, targetVersion: ctx.targetVersion,
		});
	return { vault, dirA, dirB, store, service, ctxA, ctxB, grantFor };
}

void test('S4-SEARCH 1：快速查询仅返回个人与当前工作区，旧单查询兼容，空结果正常', async t => {
	const { service, ctxA, ctxB, grantFor } = await agentSetup(t);
	const personal = await service.createRecord(ctxA, { summary: '个人层周报规则：先列风险。', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const inA = await service.createRecord(ctxA, { summary: '甲区周报规则：先列风险再列进展。', scopeType: 'workspace' });
	const inB = await service.createRecord(ctxB, { summary: '乙区周报规则：只列进展。S4-ONLY-B-771', scopeType: 'workspace' });
	const grantA = await grantFor(ctxA);
	const result = await service.search(ctxA, { query: '周报' }, { grant: grantA, instruction: '查询周报记忆' });
	assert.equal(result.status, 'ok');
	assert.ok(result.items.length >= 2);
	const text = JSON.stringify(result);
	assert.equal(text.includes('S4-ONLY-B-771'), false, '另一工作区的标题、摘要与来源不得出现');
	assert.equal(text.includes(inB.record.id), false);
	assert.equal(result.items.some(item => item.id === inA.record.id), true);
	assert.equal(result.items.some(item => item.id === personal.record.id), true);
	for (const item of result.items) validCard(item);
	assert.equal(result.analysis, null);
	assert.equal(result.excerpt, null);
	assert.equal(result.job, null);
	assert.equal(result.detail, null);
	assert.equal(result.truncated, false);
	// 仅有 query 的旧调用等价于快速模式；无关查询返回可判定空结果。
	const empty = await service.search(ctxA, { query: '完全不存在的主题-S4-EMPTY-99' }, { grant: grantA, instruction: '查询无关主题' });
	assert.equal(empty.status, 'empty');
	assert.deepEqual(empty.items, []);
	// 指定 B 区范围不能扩大；不泄露 B 的任何存在信息。
	const expanded = await service.search(ctxA, { query: '周报', scope: 'workspace' }, { grant: grantA, instruction: '查询周报记忆' });
	assert.equal(expanded.status, 'ok');
	const otherWorkspace = await service.createRecord(ctxB, { summary: '乙区未授权记录 S4-HIDDEN-552', scopeType: 'workspace' });
	const hidden = await service.search(ctxA, { mode: 'detail', id: otherWorkspace.record.id }, { grant: grantA, instruction: '查询详情' });
	assert.equal(hidden.status, 'unavailable');
	assert.equal(JSON.stringify(hidden).includes('S4-HIDDEN-552'), false);
});

void test('S4-SEARCH 2：详情、关联一层、时间线与来源核对严格按权限与引用返回', async t => {
	const vault = await tempVault(t);
	const dir = await tempDirectory(t);
	const store = conversationStore(vault);
	const { id: conversationId, taskId } = await seedConversation(vault, { instruction: '准备外发周报：只列风险 S4-QUOTE-118' });
	const service = makeService(t, vault, { conversations: store, authorizeSource: () => ({ allowed: true }) });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const ctx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId,
		taskId, targetVersion: 'tv-s4-2', recipient: RECIPIENT,
	};
	void dir;
	const grant = await service.captureGrant(ownerContext(), {
		request: { conversationId, instruction: '查询周报记忆', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctx.workspace!, taskId, targetVersion: 'tv-s4-2',
		originalTextAuthorized: true,
	});
	const noOriginalGrant = await service.captureGrant(ownerContext(), {
		request: { conversationId, instruction: '查询周报记忆', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctx.workspace!, taskId, targetVersion: 'tv-s4-2',
	});
	const source = await service.createSource(ctx, { kind: 'message', conversationId, taskId, ordinal: 0 });
	const longBody = '周报先列风险，再列进展。' + '细节说明。'.repeat(260);
	const base = await service.createRecord(ctx, {
		summary: '周报先列风险，再列进展。', body: longBody, eventDate: '2026-06-03', kind: 'episode',
		sourceIds: [source.id], scopeType: 'workspace',
	});
	const related = await service.createRecord(ctx, { summary: '外发周报只列风险。', eventDate: '2026-06-08', kind: 'episode', scopeType: 'workspace' });
	const deeper = await service.createRecord(ctx, { summary: '更远一层：不应自动展开。', eventDate: '2026-06-09', kind: 'episode', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: base.record.id, toId: related.record.id, kind: 'supplement' });
	await service.addRelation(ctx, { fromId: related.record.id, toId: deeper.record.id, kind: 'supplement' });
	const detail = await service.search(ctx, { mode: 'detail', id: base.record.id }, { grant, instruction: '查看详情' });
	assert.equal(detail.status, 'ok');
	assert.equal(detail.items.length, 1);
	assert.equal(detail.items[0]!.id, base.record.id);
	assert.ok(detail.detail && Array.from(detail.detail).length <= 1200);
	assert.equal(detail.truncated, true, '超出详情上限时截短并标记');
	assert.ok(detail.detail.includes('周报先列风险，再列进展。'), '结论保持完整');
	const relation = await service.search(ctx, { mode: 'relation', id: base.record.id }, { grant, instruction: '查看关联' });
	assert.equal(relation.status, 'ok');
	assert.ok(relation.items.some(item => item.id === related.record.id));
	assert.equal(relation.items.some(item => item.id === deeper.record.id), false, '只展开一层');
	const timeline = await service.search(ctx, { mode: 'timeline', query: '周报' }, { grant, instruction: '查看时间线' });
	assert.equal(timeline.status, 'ok');
	const dated = timeline.items.map(item => item.at);
	assert.deepEqual(dated.filter(Boolean), [...dated.filter(Boolean)].sort());
	const bounded = await service.search(ctx, { mode: 'timeline', query: '周报', after: '2026-06-04' }, { grant, instruction: '限定日期' });
	assert.equal(bounded.items.every(item => item.at !== null && item.at >= '2026-06-04'), true);
	const noOriginalExcerpt = await service.search(ctx, { mode: 'source', id: base.record.id, ref: base.record.sourceIds[0]! }, { grant: noOriginalGrant, instruction: '核对来源' });
	assert.equal(noOriginalExcerpt.status, 'unavailable', '未获原文转交许可时不得返回来源摘录');
	assert.equal(noOriginalExcerpt.excerpt, null);
	const found = await service.search(ctx, { mode: 'source', id: base.record.id, ref: base.record.sourceIds[0]! }, { grant, instruction: '核对来源' });
	assert.equal(found.status, 'ok');
	assert.equal(found.excerpt?.ref, base.record.sourceIds[0]);
	assert.ok(found.excerpt?.text.includes('S4-QUOTE-118'));
	assert.equal(found.items.some(item => item.id === base.record.id && item.refs.includes(base.record.sourceIds[0]!)), true);
	const wrongRef = await service.search(ctx, { mode: 'source', id: base.record.id, ref: related.record.sourceIds[0]! }, { grant, instruction: '核对来源' });
	assert.equal(wrongRef.status, 'unavailable', '引用不属于该卡片时统一不可用');
	const missing = await service.search(ctx, { mode: 'detail', id: 'M-not-exists' }, { grant, instruction: '查看详情' });
	assert.equal(missing.status, 'unavailable');
	const invalid = await service.search(ctx, { mode: 'fast' } as never, { grant, instruction: '非法' });
	assert.equal(invalid.status, 'invalid');
});
