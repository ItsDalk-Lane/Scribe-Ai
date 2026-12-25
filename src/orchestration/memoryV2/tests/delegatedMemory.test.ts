import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { makeService, ownerContext, tempVault, workspaceObject } from './fixtures';
import { MemoryV2Error } from '../types';
import type { MemoryV2Context, MemoryV2RecipientInput } from '../types';

/** 侧聊与子代理的记忆：沿用主对话或派生任务的授权上限与本对话范围，只读。 */

const RECIPIENT: MemoryV2RecipientInput = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};
const SIDE_MODEL: MemoryV2RecipientInput = { ...RECIPIENT, model: 'side-model', fingerprint: 'fp-side' };

async function setup(t: TestContext) {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const workspace = workspaceObject(vault);
	const main: MemoryV2Context = ownerContext({
		entry: 'agent', workspace, conversationId: 'conv-main', taskId: 'task-main', targetVersion: 'tv-main', recipient: RECIPIENT,
	});
	await service.updateLibrarySettings(main, { masterEnabled: true });
	return { service, workspace, main };
}

void test('侧聊授权沿用主对话上限：按侧聊自己的任务与模型绑定，只读且不检索原话；换模型、上级撤权或总开关关闭后失效', async t => {
	const { service, workspace, main } = await setup(t);
	const parent = await service.captureGrant(main, {
		request: { conversationId: 'conv-main', instruction: '先整理发布步骤', refs: [] }, entry: 'agent', capturedBy: 'submit', recipient: RECIPIENT, taskId: 'task-main',
	});
	assert.equal(parent.purposes.read.decision, 'allowed');
	const side: MemoryV2Context = ownerContext({
		entry: 'side', workspace, conversationId: 'side-1', scopeConversationId: 'conv-main', taskId: 'task-side', targetVersion: 'tv-side', recipient: SIDE_MODEL,
	});
	const sideGrant = await service.captureGrant(side, {
		request: { conversationId: 'side-1', instruction: '旁聊追问', refs: [], sideChatParentId: 'conv-main' }, entry: 'side', capturedBy: 'submit',
		recipient: SIDE_MODEL, taskId: 'task-side', targetVersion: 'tv-side', parentGrant: parent, originalTextAuthorized: true,
	});
	assert.equal(sideGrant.entry, 'side');
	assert.equal(sideGrant.parentGrantId, parent.id);
	assert.equal(sideGrant.purposes.read.decision, 'allowed');
	assert.equal(sideGrant.purposes.read.recipient?.model, 'side-model', '按侧聊自己的模型绑定');
	assert.equal(sideGrant.originalText, undefined, '侧聊不检索聊天原话');
	for (const purpose of ['tool-write', 'auto-extract', 'consolidate', 'deep'] as const) {
		assert.equal(sideGrant.purposes[purpose].decision, 'denied', purpose);
	}
	const evaluation = await service.evaluateTaskGrant(side, { grant: sideGrant, current: { recipient: SIDE_MODEL } });
	assert.equal(evaluation.purposes.read.allowed, true, JSON.stringify(evaluation));
	assert.deepEqual(evaluation.scopes.recall, ['personal', 'workspace', 'conversation']);
	assert.deepEqual(evaluation.tools, { query: true, write: false });
	assert.equal(evaluation.deep, false);
	assert.equal(evaluation.originalText, false);
	assert.equal(evaluation.autoLearn, false);
	// 实际接收方换成未经绑定的模型即失效；上级撤权后随之失效。
	const switched = await service.evaluateTaskGrant({ ...side, recipient: RECIPIENT }, { grant: sideGrant });
	assert.equal(switched.purposes.read.allowed, false);
	assert.equal(switched.purposes.read.reason, 'recipient-changed');
	await service.revokeGrant(main, { grantId: parent.id, purposes: ['read'], reason: '测试撤销主对话读取' });
	const revoked = await service.evaluateTaskGrant(side, { grant: sideGrant, current: { recipient: SIDE_MODEL } });
	assert.equal(revoked.purposes.read.allowed, false);
	assert.equal(revoked.purposes.read.reason, 'parent-revoked');
});

void test('子代理授权受派生任务约束：派生任务没有读取权限时，主模型启用记忆也拿不到；总开关关闭时已允许的授权不再发送', async t => {
	const { service, workspace, main } = await setup(t);
	await service.updateLibrarySettings(main, { masterEnabled: false });
	const deniedParent = await service.captureGrant(main, {
		request: { conversationId: 'conv-main', instruction: '关闭期间的派生任务', refs: [] }, entry: 'agent', capturedBy: 'submit', recipient: RECIPIENT, taskId: 'task-off',
	});
	await service.updateLibrarySettings(main, { masterEnabled: true });
	const sub: MemoryV2Context = ownerContext({
		entry: 'subagent', workspace, conversationId: 'group-1', scopeConversationId: 'conv-main', taskId: 'task-sub', targetVersion: 'tv-sub', recipient: RECIPIENT,
	});
	const subGrant = await service.captureGrant(sub, {
		request: { conversationId: 'group-1', instruction: '独立复查', refs: [], subagentCallerTaskId: 'task-off', subagentMemory: { conversationId: 'conv-main', parentGrantId: deniedParent.id } },
		entry: 'subagent', capturedBy: 'submit', recipient: RECIPIENT, taskId: 'task-sub', targetVersion: 'tv-sub', parentGrant: deniedParent,
	});
	assert.equal(subGrant.entry, 'subagent');
	assert.equal(subGrant.purposes.read.decision, 'denied');
	const denied = await service.evaluateTaskGrant(sub, { grant: subGrant, current: { recipient: RECIPIENT } });
	assert.equal(denied.purposes.read.allowed, false);
	assert.equal(denied.tools.query, false);
	// 派生任务有读取权限时，子代理才可读取，且同样不能写入、深度回忆或自动学习。
	const allowedParent = await service.captureGrant(main, {
		request: { conversationId: 'conv-main', instruction: '开启后的派生任务', refs: [] }, entry: 'agent', capturedBy: 'submit', recipient: RECIPIENT, taskId: 'task-on',
	});
	const allowedGrant = await service.captureGrant(sub, {
		request: { conversationId: 'group-1', instruction: '独立复查', refs: [], subagentCallerTaskId: 'task-on', subagentMemory: { conversationId: 'conv-main', parentGrantId: allowedParent.id } },
		entry: 'subagent', capturedBy: 'submit', recipient: RECIPIENT, taskId: 'task-sub', targetVersion: 'tv-sub', parentGrant: allowedParent,
	});
	const allowed = await service.evaluateTaskGrant(sub, { grant: allowedGrant, current: { recipient: RECIPIENT } });
	assert.equal(allowed.purposes.read.allowed, true, JSON.stringify(allowed));
	assert.deepEqual(allowed.tools, { query: true, write: false });
	assert.equal(allowed.deep, false);
	assert.equal(allowed.autoLearn, false);
	// 关闭总开关即撤权：已允许的子代理授权不再发送。
	await service.updateLibrarySettings(main, { masterEnabled: false });
	const closed = await service.evaluateTaskGrant(sub, { grant: allowedGrant });
	assert.equal(closed.purposes.read.allowed, false);
	assert.equal(closed.purposes.read.reason, 'revoked');
});

void test('侧聊与子代理沿用主对话的本对话范围：可见个人、工作区与主对话的本对话记录，不见其他对话与任务记录，也不能写入', async t => {
	const { service, workspace, main } = await setup(t);
	const other: MemoryV2Context = { ...main, conversationId: 'conv-other', taskId: 'task-other', targetVersion: 'tv-other' };
	const shared = await service.createRecord(main, { summary: '个人共享：回复先给结论', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const workspaceRecord = await service.createRecord(main, { summary: '工作区规则：发布前先列风险', scopeType: 'workspace' });
	const own = await service.createRecord(main, { summary: '主对话约定：本对话用表格汇报', scopeType: 'conversation' });
	const foreign = await service.createRecord(other, { summary: '其他对话约定：不得出现', scopeType: 'conversation' });
	const task = await service.createRecord(main, { summary: '当前任务状态：只剩复核', kind: 'task', scopeType: 'task' });
	for (const [entry, anchored] of [['side', true], ['side', false], ['subagent', true], ['subagent', false]] as const) {
		const ctx: MemoryV2Context = ownerContext({
			entry, workspace, conversationId: `${entry}-1`, taskId: 'task-delegated', targetVersion: 'tv-delegated',
			...(anchored ? { scopeConversationId: 'conv-main' } : {}),
		});
		const ids = (await service.listRecords(ctx)).map(item => item.id);
		const label = `${entry}${anchored ? '（指定主对话）' : '（未指定主对话）'}`;
		assert.ok(ids.includes(shared.record.id), `${label} 可见个人共享`);
		assert.ok(ids.includes(workspaceRecord.record.id), `${label} 可见工作区记录`);
		assert.equal(ids.includes(own.record.id), anchored, `${label} 是否可见主对话的本对话记录`);
		assert.equal(ids.includes(foreign.record.id), false, `${label} 不得读取其他对话的记录`);
		assert.equal(await service.getRecord(ctx, task.record.id), undefined, `${label} 不得读取任务记录`);
	}
	for (const entry of ['side', 'subagent'] as const) {
		const ctx: MemoryV2Context = ownerContext({ entry, workspace, conversationId: `${entry}-1`, scopeConversationId: 'conv-main', taskId: 'task-delegated', targetVersion: 'tv-delegated' });
		await assert.rejects(service.createRecord(ctx, { summary: '越权写入', scopeType: 'workspace' }), (error: unknown) => {
			assert.ok(error instanceof MemoryV2Error);
			assert.equal(error.code, 'denied');
			return true;
		}, `${entry} 不能写入工作区`);
		await assert.rejects(service.createRecord(ctx, { summary: '越权写入本对话', scopeType: 'conversation' }), `${entry} 不能写入主对话的本对话范围`);
	}
});
