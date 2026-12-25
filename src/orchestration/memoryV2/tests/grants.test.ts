import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryV2Error } from '../types';
import { autoLearnEligibility, entryPolicy } from '../grants';
import type { MemoryV2RecipientInput } from '../types';
import { targetVersionOf } from '../scope';
import { conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages, ownerContext, startEntry, tempVault } from './fixtures';

const recipient: MemoryV2RecipientInput = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://Model.Example/v1/', fingerprint: 'fingerprint-fixture',
};
const requestOf = (instruction = '帮我整理这段内容', extra: Record<string, unknown> = {}) => ({
	conversationId: 'conv-grant', instruction, refs: [], ...extra,
}) as never;

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<void> {
	await assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof MemoryV2Error);
		assert.equal(error.code, code);
		return true;
	});
}

void test('入口权限矩阵与工具声明固定：主 Agent、普通对话、计划各自收窄，受限入口完全关闭', () => {
	const agent = entryPolicy('agent');
	assert.deepEqual(agent.residentScopes, ['personal', 'workspace', 'conversation']);
	assert.deepEqual(agent.recallScopes, ['personal', 'workspace', 'conversation', 'task']);
	assert.deepEqual(agent.writeScopes, ['workspace', 'personal']);
	assert.equal(agent.tools.query, true);
	assert.equal(agent.tools.write, true);
	assert.equal(agent.deepAllowed, true, '允许请求深度但需单独授权');
	assert.equal(agent.autoLearnAllowed, true);
	const dialog = entryPolicy('dialog');
	assert.deepEqual(dialog.residentScopes, ['personal', 'conversation']);
	assert.deepEqual(dialog.recallScopes, ['personal', 'conversation']);
	assert.deepEqual(dialog.writeScopes, ['conversation']);
	assert.equal(dialog.tools.query, false);
	assert.equal(dialog.tools.write, true);
	assert.equal(dialog.autoLearnAllowed, false);
	const plan = entryPolicy('plan');
	assert.deepEqual(plan.residentScopes, ['personal', 'workspace', 'conversation']);
	assert.equal(plan.tools.query, false);
	assert.equal(plan.tools.write, false);
	assert.equal(plan.autoLearnAllowed, false);
	for (const entry of ['side', 'subagent', 'review', 'selection', 'automation', 'goal', 'notice'] as const) {
		const policy = entryPolicy(entry);
		assert.deepEqual(policy.residentScopes, [], entry);
		assert.deepEqual(policy.recallScopes, [], entry);
		assert.deepEqual(policy.writeScopes, [], entry);
		assert.equal(policy.tools.query, false, entry);
		assert.equal(policy.tools.write, false, entry);
		assert.equal(policy.deepAllowed, false, entry);
		assert.equal(policy.autoLearnAllowed, false, entry);
	}
	const deep = entryPolicy('deep');
	assert.deepEqual(deep.residentScopes, []);
	assert.equal(deep.tools.query, false, '深度执行器不能递归查询');
	assert.equal(deep.tools.write, false);
	const background = entryPolicy('extract');
	assert.deepEqual(background.residentScopes, []);
	assert.equal(background.tools.query, false);
});

void test('明确允许、明确拒绝与旧记录无信息三种授权状态持久化且重启后保持', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ conversationId: 'conv-grant' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const allowed = await service.captureGrant(ctx, {
		request: requestOf('记住：发布前先跑测试'), entry: 'agent', capturedBy: 'submit', recipient,
	});
	assert.equal(allowed.purposes.read.decision, 'allowed');
	assert.equal(allowed.purposes['tool-write'].decision, 'allowed');
	assert.equal(allowed.purposes['auto-extract'].decision, 'denied', '自动学习默认关闭');
	assert.equal(allowed.purposes.consolidate.decision, 'denied');
	assert.equal(allowed.purposes.deep.decision, 'denied');
	assert.equal(allowed.recipient?.baseUrl, 'https://model.example/v1');
	const allowedEval = await service.evaluateTaskGrant(ctx, { grant: allowed, current: { recipient } });
	assert.equal(allowedEval.state, 'allowed');
	assert.equal(allowedEval.purposes.read.allowed, true);
	assert.equal(allowedEval.purposes['auto-extract'].allowed, false);
	const stored = await service.getGrant(allowed.id);
	assert.equal(stored?.purposes.read.decision, 'allowed');

	// 总开关关闭时的新提交写入明确拒绝，而不是无信息。
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	const denied = await service.captureGrant(ctx, {
		request: requestOf('记住：关闭时提交'), entry: 'agent', capturedBy: 'submit', recipient,
	});
	assert.equal(denied.purposes.read.decision, 'denied');
	assert.equal(denied.purposes['tool-write'].decision, 'denied');
	const deniedEval = await service.evaluateTaskGrant(ctx, { grant: denied, current: { recipient } });
	assert.equal(deniedEval.state, 'denied');
	assert.equal(deniedEval.purposes.read.allowed, false);
	assert.notEqual(deniedEval.purposes.read.reason, 'grant-missing');
	// 重新打开开关与重启都不能给已拒绝任务补授权。
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	await service.dispose();
	const reopened = makeService(t, vault);
	const stillDenied = await reopened.evaluateTaskGrant(ctx, { grant: denied, current: { recipient } });
	assert.equal(stillDenied.purposes.read.allowed, false);
	// 旧任务没有 V2 授权记录：按无信息处理，不等于拒绝也不允许执行。
	const legacyEval = await reopened.evaluateTaskGrant(ctx, { grant: undefined, current: { recipient } });
	assert.equal(legacyEval.state, 'missing');
	assert.equal(legacyEval.purposes.read.allowed, false);
	assert.notEqual(legacyEval.purposes.read.reason, deniedEval.purposes.read.reason);
});

void test('授权绑定实际接收方与目标版本、来源版本：换模型、地址、指纹、目标或工作区即失效', async t => {
	const vault = await tempVault(t);
	const alphaDir = await tempVault(t, 'scribe-memv2-g-alpha-');
	const betaDir = await tempVault(t, 'scribe-memv2-g-beta-');
	const service = makeService(t, vault);
	const alpha = await service.resolveWorkspace({ mode: 'directory', path: alphaDir, device: 'device-fixture' });
	const beta = await service.resolveWorkspace({ mode: 'directory', path: betaDir, device: 'device-fixture' });
	const alphaCtx = ownerContext({ workspace: { mode: 'directory', path: alphaDir, device: 'device-fixture', version: '11111111-1111-4111-8111-111111111111' }, conversationId: 'conv-bind' });
	await service.updateLibrarySettings(alphaCtx, { masterEnabled: true });
	const request = requestOf('帮我整理发布步骤', { conversationId: 'conv-bind' });
	const target = targetVersionOf(request);
	const grant = await service.captureGrant(alphaCtx, {
		request, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-bind', workspaceKey: alpha.key, sourceVersions: ['src-v1'],
	});
	assert.equal(grant.workspaceKey, alpha.key);
	assert.equal(grant.taskId, 'task-bind');
	assert.equal(grant.targetVersion, target);
	assert.deepEqual(grant.sourceVersions, ['src-v1']);
	const initialEval = await service.evaluateTaskGrant(alphaCtx, { grant, current: { recipient, taskId: 'task-bind', workspaceKey: alpha.key, targetVersion: target, sourceVersions: ['src-v1'] } });
	assert.equal(initialEval.state, 'allowed', JSON.stringify(initialEval));
	// 规范化地址等价：尾部斜杠与主机大小写不构成新接收方。
	const normalizedSame = await service.evaluateTaskGrant(alphaCtx, { grant, current: { recipient: { ...recipient, baseUrl: 'https://model.example/v1', fingerprint: 'fingerprint-fixture' }, taskId: 'task-bind', workspaceKey: alpha.key, targetVersion: target, sourceVersions: ['src-v1'] } });
	assert.equal(normalizedSame.state, 'allowed');
	for (const changed of [
		{ ...recipient, model: 'model-other' },
		{ ...recipient, providerId: 'provider-other' },
		{ ...recipient, protocol: 'anthropic-messages' },
		{ ...recipient, baseUrl: 'https://other.example/v1' },
		{ ...recipient, fingerprint: 'fingerprint-other' },
	]) {
		const evaluation = await service.evaluateTaskGrant(alphaCtx, { grant, current: { recipient: changed, taskId: 'task-bind', workspaceKey: alpha.key, targetVersion: target } });
		assert.equal(evaluation.purposes.read.allowed, false);
		assert.equal(evaluation.purposes.read.state, 'stale');
		assert.equal(evaluation.purposes.read.reason, 'recipient-changed');
	}
	const targetChanged = await service.evaluateTaskGrant(alphaCtx, { grant, current: { recipient, taskId: 'task-bind', workspaceKey: alpha.key, targetVersion: 'target-other' } });
	assert.equal(targetChanged.purposes.read.allowed, false);
	assert.equal(targetChanged.purposes.read.reason, 'target-changed');
	const workspaceChanged = await service.evaluateTaskGrant(alphaCtx, { grant, current: { recipient, taskId: 'task-bind', workspaceKey: beta.key, targetVersion: target } });
	assert.equal(workspaceChanged.purposes.read.allowed, false);
	assert.equal(workspaceChanged.purposes.read.reason, 'workspace-changed');
	const sourceChanged = await service.evaluateTaskGrant(alphaCtx, { grant, current: { recipient, taskId: 'task-bind', workspaceKey: alpha.key, targetVersion: target, sourceVersions: ['src-v2'] } });
	assert.equal(sourceChanged.purposes.read.allowed, false);
	assert.equal(sourceChanged.purposes.read.reason, 'source-changed');
	// 切换入口同样失效。
	const entryChanged = await service.evaluateTaskGrant(alphaCtx, { grant, current: { recipient, taskId: 'task-bind', workspaceKey: alpha.key, targetVersion: target, entry: 'dialog' } });
	assert.equal(entryChanged.purposes.read.allowed, false);
});

void test('撤权、总开关关闭作废授权，重新打开后不恢复；换目标需新提交', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ conversationId: 'conv-revoke' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const grant = await service.captureGrant(ctx, {
		request: requestOf('记住：长期规则', { conversationId: 'conv-revoke' }), entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-revoke',
	});
	await service.revokeGrant(ctx, { grantId: grant.id, purposes: ['read'], reason: '本轮不用记忆' });
	const partial = await service.evaluateTaskGrant(ctx, { grant, current: { recipient, taskId: 'task-revoke' } });
	assert.equal(partial.purposes.read.allowed, false);
	assert.equal(partial.purposes.read.reason, 'revoked');
	assert.equal(partial.purposes['tool-write'].allowed, true, JSON.stringify(partial));
	await service.revokeAll(ctx, 'master-off');
	const allRevoked = await service.evaluateTaskGrant(ctx, { grant, current: { recipient, taskId: 'task-revoke' } });
	assert.equal(allRevoked.purposes['tool-write'].allowed, false);
	assert.equal((await service.getGrant(grant.id))?.revokedAt !== undefined, true);
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const afterReenable = await service.evaluateTaskGrant(ctx, { grant, current: { recipient, taskId: 'task-revoke' } });
	assert.equal(afterReenable.purposes.read.allowed, false, '重新打开总开关不恢复已作废授权');
	// 新请求按当前设置新建授权。
	const fresh = await service.captureGrant(ctx, { request: requestOf('新的任务', { conversationId: 'conv-revoke' }), entry: 'agent', capturedBy: 'target-change', recipient });
	assert.equal(fresh.id !== grant.id, true);
	assert.equal((await service.evaluateTaskGrant(ctx, { grant: fresh, current: { recipient } })).state, 'allowed');
});

void test('插话只收窄不扩权；普通对话与旧任务无授权不受老开关影响', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ conversationId: 'conv-steer' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const parent = await service.captureGrant(ctx, { request: requestOf('主任务'), entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-steer' });
	const narrowed = await service.captureGrant(ctx, {
		request: requestOf('插话补充'), entry: 'agent', capturedBy: 'steer', recipient, taskId: 'task-steer',
		parentGrantId: parent.id, parentGrant: parent, roundText: '本次不用记忆，继续整理',
	});
	assert.equal(narrowed.purposes.read.decision, 'denied');
	assert.equal(narrowed.parentGrantId, parent.id);
	assert.equal((await service.evaluateTaskGrant(ctx, { grant: narrowed, current: { recipient, taskId: 'task-steer' } })).purposes.read.allowed, false);
	// 父任务已拒绝时，插话即使当前允许也不能扩大。
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	const parentDenied = await service.captureGrant(ctx, { request: requestOf('关闭时任务'), entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-d' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const childAttempt = await service.captureGrant(ctx, {
		request: requestOf('插话尝试扩权'), entry: 'agent', capturedBy: 'steer', recipient, taskId: 'task-d',
		parentGrantId: parentDenied.id, parentGrant: parentDenied,
	});
	assert.equal(childAttempt.purposes.read.decision, 'denied');
	assert.equal(childAttempt.purposes['tool-write'].decision, 'denied');
	// 父任务缺失（老任务）时插话保持无信息，不新造授权。
	const childLegacy = await service.captureGrant(ctx, {
		request: requestOf('旧任务插话'), entry: 'agent', capturedBy: 'steer', recipient, taskId: 'task-old',
	});
	assert.equal(childLegacy.purposes.read.decision, 'missing');
	assert.equal((await service.evaluateTaskGrant(ctx, { grant: childLegacy, current: { recipient, taskId: 'task-old' } })).purposes.read.allowed, false);
	// 普通对话：自动学习永远拒绝，写入只限本对话（个人共享需另行确认）。
	const dialog = await service.captureGrant(ctx, {
		request: requestOf('对话内问题', { conversationId: 'conv-steer', conversationKind: 'dialog' }), entry: 'dialog', capturedBy: 'submit', recipient,
		extractAuthorized: true,
	});
	assert.equal(dialog.purposes.read.decision, 'allowed');
	assert.equal(dialog.purposes['auto-extract'].decision, 'denied');
	const dialogEval = await service.evaluateTaskGrant(ctx, { grant: dialog, current: { recipient, entry: 'dialog', conversationId: 'conv-steer' } });
	assert.deepEqual(dialogEval.scopes.resident, ['personal', 'conversation']);
	assert.deepEqual(dialogEval.scopes.recall, ['personal', 'conversation']);
	assert.deepEqual(dialogEval.scopes.write, ['conversation']);
	assert.equal(dialogEval.tools.query, false);
	assert.equal(dialogEval.tools.write, true);
	assert.equal(dialogEval.deep, false);
	assert.equal(dialogEval.autoLearn, false);
});

void test('深度与自动提取分别授权并绑定各自接收方；普通允许主模型不等于允许转交另一模型', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ conversationId: 'conv-deep' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true, extractEnabled: true, extractAuthorized: true, deepEnabled: true, deepAuthorized: true });
	const deepRecipient: MemoryV2RecipientInput = { providerId: 'oracle', model: 'deep-model', protocol: 'anthropic-messages', baseUrl: 'https://Deep.Example/v1', fingerprint: 'deep-fp' };
	const withoutDeep = await service.captureGrant(ctx, { request: requestOf('综合判断', { conversationId: 'conv-deep' }), entry: 'agent', capturedBy: 'submit', recipient });
	assert.equal(withoutDeep.purposes.deep.decision, 'denied');
	const withDeep = await service.captureGrant(ctx, {
		request: requestOf('综合判断两条经历', { conversationId: 'conv-deep' }), entry: 'agent', capturedBy: 'submit', recipient,
		deepAuthorized: true, deepRecipient, extractAuthorized: true,
	});
	assert.equal(withDeep.purposes.deep.decision, 'allowed');
	assert.equal(withDeep.purposes.deep.recipient?.model, 'deep-model');
	assert.equal(withDeep.purposes.read.recipient?.model, 'model-fixture');
	assert.equal(withDeep.purposes['auto-extract'].decision, 'allowed');
	const evalDeep = await service.evaluateTaskGrant(ctx, { grant: withDeep, current: { recipient, deepRecipient } });
	assert.equal(evalDeep.purposes.deep.allowed, true, JSON.stringify(evalDeep));
	assert.equal(evalDeep.deep, true);
	const wrongDeep = await service.evaluateTaskGrant(ctx, { grant: withDeep, current: { recipient, deepRecipient: { ...deepRecipient, model: 'other-deep' } } });
	assert.equal(wrongDeep.purposes.deep.allowed, false);
	assert.equal(wrongDeep.purposes.deep.reason, 'recipient-changed');
	assert.equal(wrongDeep.purposes.read.allowed, true, '主模型读取不受深度接收方影响');
	// 受限入口即使带授权标记也不能启用深度或提取。
	const side = await service.captureGrant(ctx, { request: requestOf('旁聊', { conversationId: 'conv-deep' }), entry: 'side', capturedBy: 'submit', recipient, deepAuthorized: true, deepRecipient, extractAuthorized: true });
	for (const purpose of ['read', 'tool-write', 'auto-extract', 'consolidate', 'deep'] as const) {
		assert.equal(side.purposes[purpose].decision, 'denied', purpose);
	}
});

void test('本轮不用记忆在本地识别并排除引用，不误触发翻译引述', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ conversationId: 'conv-round' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const off = await service.captureGrant(ctx, {
		request: requestOf('这次不要使用长期记忆，帮我总结以下内容'), entry: 'agent', capturedBy: 'submit', recipient,
	});
	assert.equal(off.purposes.read.decision, 'denied');
	assert.equal(off.purposes.read.reason, 'round-disabled');
	assert.equal(off.purposes['tool-write'].decision, 'denied');
	const quoted = await service.captureGrant(ctx, {
		request: requestOf('请翻译“本轮不用记忆”这句话'), entry: 'agent', capturedBy: 'submit', recipient,
	});
	assert.equal(quoted.purposes.read.decision, 'allowed', '引号内文字不能当作本轮禁用指令');
	const reference = await service.captureGrant(ctx, {
		request: requestOf('总结附件内容', { refs: [{ path: '笔记.md', kind: 'file' }] }), entry: 'agent', capturedBy: 'submit', recipient,
	});
	assert.equal(reference.purposes.read.decision, 'allowed', '引用资料与附件中的文字不能授权禁用');
});

void test('自动学习准入：仅主 Agent 已授权完成任务；普通对话与计划两种完成态均排除', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ conversationId: 'conv-learn' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const grant = await service.captureGrant(ctx, { request: requestOf('完成任务'), entry: 'agent', capturedBy: 'submit', recipient, extractAuthorized: true });
	const agentRun = (status: string, extra: Record<string, unknown> = {}) => ({
		state: { taskId: 'task-learn', status, messages: [] }, request: { instruction: '完成任务', ...extra },
	});
	assert.equal(autoLearnEligibility(agentRun('done') as never, grant).eligible, true);
	assert.equal(autoLearnEligibility(agentRun('file-changes-done') as never, grant).eligible, true);
	assert.equal(autoLearnEligibility(agentRun('failed') as never, grant).eligible, false);
	const dialogRun = (status: string) => ({
		state: { taskId: 'task-dialog', status, messages: [] }, request: { instruction: '聊天', conversationKind: 'dialog' },
	});
	for (const status of ['done', 'file-changes-done']) {
		const decision = autoLearnEligibility(dialogRun(status), grant);
		assert.equal(decision.eligible, false, status);
		assert.equal(decision.reason, 'excluded-entry');
	}
	const planRun = (status: string) => ({ state: { taskId: 'task-plan', status, messages: [] }, request: { instruction: '计划', intent: 'plan' } });
	for (const status of ['done', 'file-changes-done']) {
		assert.equal(autoLearnEligibility(planRun(status) as never, grant).eligible, false, status);
	}
	assert.equal(autoLearnEligibility(agentRun('done') as never, undefined).reason, 'grant-missing');
	const deniedGrant = await (async () => {
		await service.updateLibrarySettings(ctx, { masterEnabled: false });
		const denied = await service.captureGrant(ctx, { request: requestOf('关闭时'), entry: 'agent', capturedBy: 'submit', recipient, extractAuthorized: true });
		await service.updateLibrarySettings(ctx, { masterEnabled: true });
		return denied;
	})();
	const deniedDecision = autoLearnEligibility(agentRun('done'), deniedGrant);
	assert.equal(deniedDecision.eligible, false);
	assert.equal(deniedDecision.reason, 'explicitly-denied');
	const manualDeniedRun = { state: { taskId: 'task-old', status: 'done', messages: [] }, request: { instruction: '旧任务', memoryGrant: { allowed: false, recipient: 'x' } } };
	assert.equal(autoLearnEligibility(manualDeniedRun as never, undefined).eligible, false);
	assert.notEqual(autoLearnEligibility(manualDeniedRun, undefined).reason, 'grant-missing');
});

void test('历史提炼：预览列出可用与不可用原因，单次明示授权才可入队，明确拒绝与排除跳过', async t => {
	const vault = await tempVault(t);
	const historyWorkspace = { mode: 'vault' as const, path: vault };
	const store = conversationStore(vault);
	const now = Date.now();
	await store.append('conv-history', [
		startEntry('conv-history', 'task-missing-auth', '历史任务一：记下虚构规则', { memoryGrant: undefined, workspace: historyWorkspace }),
		messagesEntry('task-missing-auth', ordinaryMessages('历史任务一：记下虚构规则', { withReceipt: false })),
		finishEntry('task-missing-auth'),
		startEntry('conv-history', 'task-denied', '历史任务二：明确拒绝', { memoryGrant: { allowed: false, recipient: 'x' }, workspace: historyWorkspace }),
		messagesEntry('task-denied', ordinaryMessages('历史任务二：明确拒绝', { withReceipt: false })),
		finishEntry('task-denied'),
	]);
	await store.append('conv-dialog-old', [
		startEntry('conv-dialog-old', 'task-dialog', '普通对话历史', { conversationKind: 'dialog', workspace: historyWorkspace }),
		messagesEntry('task-dialog', ordinaryMessages('普通对话历史', { withReceipt: false })),
		finishEntry('task-dialog'),
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: historyWorkspace });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const preview = await service.previewHistoryExtraction(ctx, {
		conversationIds: ['conv-history', 'conv-dialog-old'], recipient,
	});
	const availableKeys = preview.available.map(item => item.taskId).sort();
	assert.deepEqual(availableKeys, ['task-missing-auth'], '旧记录缺少历史授权可按预览单次授权；明确拒绝与普通对话跳过');
	assert.equal(preview.skipped.some(item => item.taskId === 'task-denied' && item.reason === 'explicitly-denied'), true);
	assert.equal(preview.skipped.some(item => item.taskId === 'task-dialog' && item.reason === 'excluded-entry'), true);
	assert.ok(preview.token);
	assert.equal(preview.estimatedInputBytes > 0, true);
	assert.equal(preview.recipient?.model, 'model-fixture');
	await rejectsCode(service.authorizeHistoryExtraction(ctx, { token: 'bad-token', recipient, confirm: true }), 'denied');
	await rejectsCode(service.authorizeHistoryExtraction(ctx, { token: preview.token, recipient, confirm: false }), 'confirmation-required');
	const batch = await service.authorizeHistoryExtraction(ctx, { token: preview.token, recipient, confirm: true });
	assert.equal(batch.capturedBy, 'history-batch');
	assert.equal(batch.purposes['auto-extract'].decision, 'allowed');
	assert.deepEqual(batch.batch?.taskIds, ['task-missing-auth']);
	assert.equal(batch.batch?.taskIds?.includes('task-denied'), false);
	await rejectsCode(service.authorizeHistoryExtraction(ctx, { token: preview.token, recipient, confirm: true }), 'denied');
	assert.ok(now > 0);
});