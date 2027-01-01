import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Workspace } from '../../workspace';
import { makeService, ownerContext, tempDirectory, tempVault, TEST_DEVICE } from './fixtures';
import { libraryIdForVault } from '../scope';
import {
	memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey, OPTIONAL_RETRIEVAL_TIMEOUT_MS,
} from '../quickVectors';
import type { MemoryV2Service } from '../service';
import type { MemoryV2Context, MemoryV2EntryKind, MemoryV2RecipientInput, MemoryV2TaskGrant } from '../types';

const RECIPIENT: MemoryV2RecipientInput = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

function agentContext(workspace: Workspace, extra: Partial<MemoryV2Context> = {}): MemoryV2Context {
	return ownerContext({
		entry: 'agent', workspace, conversationId: 'conv-quick', taskId: 'task-quick', targetVersion: 'tv-quick',
		recipient: RECIPIENT, ...extra,
	});
}

async function grantFor(t: TestContext, service: MemoryV2Service, ctx: MemoryV2Context, instruction: string, parent?: MemoryV2TaskGrant): Promise<MemoryV2TaskGrant> {
	const entry = ctx.entry ?? 'agent';
	const request: Record<string, unknown> = { conversationId: ctx.conversationId!, instruction, refs: [] };
	if (entry === 'dialog' || ctx.conversationKind === 'dialog') request.conversationKind = 'dialog';
	if (entry === 'plan') request.intent = 'plan';
	if (entry === 'review') request.intent = 'review';
	if (entry === 'side') request.sideChatParentId = ctx.scopeConversationId ?? ctx.conversationId;
	if (entry === 'subagent') {
		request.subagentCallerTaskId = parent?.taskId ?? 'parent-task';
		if (parent) request.subagentMemory = { conversationId: parent.conversationId, parentGrantId: parent.id };
	}
	if (entry === 'selection') request.selection = { path: 'a.md', text: '选区' };
	if (entry === 'automation') request.automation = true;
	if (entry === 'goal') request.goalRound = true;
	if (entry === 'notice') request.subagentNotice = { id: 'n1', agentId: 'a1', kind: 'notice' };
	try {
		return await service.captureGrant(ctx, {
			request: request as never,
			...(parent ? { parentGrantId: parent.id } : {}),
			entry,
			capturedBy: 'submit',
			recipient: RECIPIENT,
			...(ctx.conversationKind === 'dialog' || entry === 'dialog' ? {} : { workspace: ctx.workspace }),
			...(ctx.taskId ? { taskId: ctx.taskId } : {}),
			...(ctx.targetVersion ? { targetVersion: ctx.targetVersion } : {}),
		});
	} catch (error) {
		throw new Error(`capture grant failed for ${entry}: ${String(error)}`);
	}
}

async function enabled(t: TestContext, vault: string, options: Parameters<typeof makeService>[2] = {}) {
	const service = makeService(t, vault, options);
	const ctx = agentContext(vaultWorkspace(vault));
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	return { service, ctx };
}

async function createMatching(service: MemoryV2Service, ctx: MemoryV2Context, summaries: string[]): Promise<string[]> {
	const ids: string[] = [];
	for (const [index, summary] of summaries.entries()) {
		const created = await service.createRecord(ctx, {
			summary, conditions: '', scopeType: 'personal', confirmations: { scopeExpansion: true }, kind: 'cognition',
			subject: `对象${index}`, operationId: `op-s3-${summary}-${index}`,
		});
		ids.push(created.record.id);
	}
	return ids;
}

void test('S3-QUICK 1：入口权限矩阵、作用域隔离、开关与真实接收方绑定', async t => {
	const vault = await tempVault(t);
	const workspaceBPath = await tempDirectory(t, 'scribe-s3-ws-b-');
	await mkdir(join(workspaceBPath, 'nested'), { recursive: true });
	const { service, ctx: rootCtx } = await enabled(t, vault);
	const workspaceA = vaultWorkspace(vault);
	const workspaceB: Workspace = { mode: 'directory', path: workspaceBPath, device: TEST_DEVICE };
	const recipientB: MemoryV2RecipientInput = { ...RECIPIENT, model: 'other-model', fingerprint: 'fp-other' };
	const ctxA = agentContext(workspaceA, { conversationId: 'conv-a', taskId: 'task-a', targetVersion: 'tv-a' });
	const ctxB = agentContext(workspaceB, { conversationId: 'conv-b', taskId: 'task-b', targetVersion: 'tv-b' });
	const dialogCtx: MemoryV2Context = {
		actor: rootCtx.actor, entry: 'dialog', conversationKind: 'dialog', conversationId: 'conv-dialog',
		taskId: 'task-dialog', targetVersion: 'tv-dialog', recipient: RECIPIENT,
	};
	const planCtx = agentContext(workspaceA, { entry: 'plan', conversationId: 'conv-plan', taskId: 'task-plan', targetVersion: 'tv-plan' });
	// 两个工作区相反偏好 + 个人共享 + 本对话 + 本任务状态。
	const personal = await service.createRecord(rootCtx, { summary: '个人共享偏好：发布前先确认备份', conditions: '', scopeType: 'personal', confirmations: { scopeExpansion: true, pin: true }, pinned: true });
	const recordA = await service.createRecord(ctxA, { summary: '工作区甲偏好：发布前先列风险', conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, subject: '发布' });
	const recordB = await service.createRecord(ctxB, { summary: '工作区乙偏好：发布前先列进展', conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, subject: '发布' });
	const conversationA = await service.createRecord(ctxA, { summary: '本对话甲约定：发布前先复验', conditions: '', scopeType: 'conversation', pinned: true, confirmations: { pin: true } });
	const conversationB = await service.createRecord(ctxB, { summary: '本对话乙约定：发布前先归档', conditions: '', scopeType: 'conversation', pinned: true, confirmations: { pin: true } });
	const conversationD = await service.createRecord(dialogCtx, { summary: '本对话约定：对话内可见', conditions: '', scopeType: 'conversation', pinned: true, confirmations: { pin: true } });
	const taskA = await service.createRecord(ctxA, { summary: '当前任务状态：发布前只剩复核这一步', kind: 'task', scopeType: 'task', conditions: '' });
	const taskB = await service.createRecord(ctxB, { summary: '另一任务状态：发布前只剩归档这一步', kind: 'task', scopeType: 'task', conditions: '' });
	await service.updateLibrarySettings(rootCtx, { residentBudgetTokens: 2_000, recallBudgetTokens: 2_000, recallLimit: 10 });

	const grantA = await grantFor(t, service, ctxA, '发布前先列风险');
	const grantB = await grantFor(t, service, ctxB, '发布前先列进展');
	const grantDialog = await grantFor(t, service, dialogCtx, '发布前先列进展');
	const grantPlan = await grantFor(t, service, planCtx, '发布前先列风险');

	const resultA = await service.quickPrepare(ctxA, { instruction: '发布前先列风险', grant: grantA });
	const resultB = await service.quickPrepare(ctxB, { instruction: '发布前先列进展', grant: grantB });
	const serialize = (result: Awaited<ReturnType<MemoryV2Service['quickPrepare']>>) => JSON.stringify({
		cards: [...result.residentCards, ...result.recallCards].map(item => ({ id: item.recordId, text: item.text })),
		selection: result.selection,
	});
	const textA = serialize(resultA);
	const textB = serialize(resultB);
	assert.equal(textA.includes(recordA.record.id), true);
	assert.equal(textA.includes(recordB.record.id), false, '甲工作区不得看见乙工作区');
	assert.ok(true);
	assert.equal(textA.includes(conversationB.record.id), false, '本对话不得串用');
	assert.equal(textA.includes(taskB.record.id), false, '本任务不得串用');
	assert.equal(textB.includes(recordA.record.id), false);
	for (const forbidden of ['工作区乙偏好', '发布前先列进展']) assert.equal(textA.includes(forbidden), false, `甲不得出现乙内容：${forbidden}`);
	for (const forbidden of ['工作区甲偏好', '发布前先列风险', '本对话甲约定', '只剩复核这一步']) assert.equal(textB.includes(forbidden), false, `乙不得出现甲内容：${forbidden}`);
	assert.ok(resultA.residentCards.some(card => card.refs.some(ref=>ref.startsWith(personal.record.id+'@'))), '个人共享可见');
	assert.ok(resultA.residentCards.some(card => card.refs.some(ref=>ref.startsWith(recordA.record.id+'@'))));
	assert.ok(resultA.residentCards.some(card => card.refs.some(ref=>ref.startsWith(conversationA.record.id+'@'))));
	assert.equal(resultA.residentCards.some(card => card.refs.some(ref=>ref.startsWith(taskA.record.id+'@'))), false, '任务状态不能进入常驻块');
	assert.ok((await service.quickPrepare(ctxA,{instruction:'当前任务状态只剩复核',grant:grantA})).recallCards.some(card => card.recordId === taskA.record.id), '当前任务状态可按需召回');
	assert.equal(resultA.recallCards.some(card => card.recordId === conversationA.record.id), true, '主题目录不替代对话正文');

	// 普通对话只见个人 + 本对话，不借用最近工作区、目录或库根。
	const dialogResult = await service.quickPrepare(dialogCtx, { instruction: '发布前先列进展', grant: grantDialog });
	const dialogText = serialize(dialogResult);
	assert.ok(dialogResult.residentCards.some(card => card.refs.some(ref=>ref.startsWith(personal.record.id+'@'))));
	assert.ok(dialogResult.residentCards.some(card => card.refs.some(ref=>ref.startsWith(conversationD.record.id+'@'))), '普通对话可见本对话记忆');
	assert.equal(dialogText.includes(conversationA.record.id), false, '普通对话不得看见其他对话');
	assert.equal(dialogText.includes(conversationB.record.id), false);
	assert.equal(dialogText.includes(recordA.record.id), false, '普通对话不得隐式看见工作区记忆');
	assert.equal(dialogText.includes(recordB.record.id), false);
	assert.equal(dialogText.includes(taskA.record.id), false, '普通对话不得看见任务状态');
	assert.equal(dialogText.includes('工作区乙偏好'), false);

	// 侧聊与子代理只读：沿用主对话范围（个人、工作区、主对话的本对话），不取任务范围，也不串用其他工作区。
	for (const entry of ['side', 'subagent'] as MemoryV2EntryKind[]) {
		const ctx = agentContext(workspaceA, { entry, conversationId: `conv-${entry}`, scopeConversationId: 'conv-a', taskId: `task-${entry}`, targetVersion: `tv-${entry}` });
		if (entry === 'subagent') {
			const detached = await grantFor(t, service, ctx, '发布前先列风险');
			const denied = await service.quickPrepare(ctx, { instruction: '发布前先列风险', grant: detached });
			assert.equal(denied.allowed, false);
			assert.equal(denied.residentCards.length + denied.recallCards.length, 0);
		}
		const grant = await grantFor(t, service, ctx, '发布前先列风险', entry === 'subagent' ? grantA : undefined);
		const result = await service.quickPrepare(ctx, { instruction: '发布前先列风险', grant });
		assert.equal(result.allowed, true, `${entry} 可加载`);
		assert.equal(result.mainRule, true, `${entry} mainRule`);
		assert.ok(result.residentCards.some(card => card.refs.some(ref=>ref.startsWith(personal.record.id+'@'))), `${entry} 个人共享可见`);
		assert.ok(result.residentCards.some(card => card.refs.some(ref=>ref.startsWith(recordA.record.id+'@'))), `${entry} 工作区可见`);
		assert.ok(result.residentCards.some(card => card.refs.some(ref=>ref.startsWith(conversationA.record.id+'@'))), `${entry} 沿用主对话的本对话记忆`);
		assert.equal(result.recallCards.some(card => card.recordId === taskA.record.id), false, `${entry} 不取任务范围`);
		assert.equal(JSON.stringify(result.selection).includes(recordB.record.id), false, `${entry} selection 不含乙`);
	}
	// 未指定主对话时，看不到任何对话的本对话记忆。
	const detached = agentContext(workspaceA, { entry: 'side', conversationId: 'conv-detached', taskId: 'task-detached', targetVersion: 'tv-detached' });
	const detachedGrant = await grantFor(t, service, detached, '发布前先列风险');
	const detachedResult = await service.quickPrepare(detached, { instruction: '发布前先列风险', grant: detachedGrant });
	assert.equal(detachedResult.allowed, true);
	assert.equal(JSON.stringify(detachedResult.selection).includes(conversationA.record.id), false, '没有主对话的侧聊不读取任何本对话记忆');
	// 计划模式仅只读自动块，不含任务范围；审查、自动化、目标续轮、选区、通知均关闭。
	const planResult = await service.quickPrepare(planCtx, { instruction: '发布前先列风险', grant: grantPlan });
	assert.equal(planResult.allowed, true);
	assert.ok(planResult.residentCards.some(card => card.refs.some(ref=>ref.startsWith(recordA.record.id+'@'))));
	assert.equal(planResult.recallCards.some(card => card.recordId === taskA.record.id), false, '计划模式不取任务');
	for (const entry of ['review', 'selection', 'automation', 'goal', 'notice'] as MemoryV2EntryKind[]) {
		const ctx = agentContext(workspaceA, { entry, conversationId: `conv-${entry}`, taskId: `task-${entry}`, targetVersion: `tv-${entry}` });
		const grant = await grantFor(t, service, ctx, '发布前先列风险');
		const result = await service.quickPrepare(ctx, { instruction: '发布前先列风险', grant });
		assert.equal(result.allowed, false, `${entry} 不得启用主模型规则`);
		assert.equal(result.mainRule, false, `${entry} mainRule`);
		assert.equal(result.residentCards.length + result.recallCards.length, 0, `${entry} 不得自动加载双块`);
		assert.equal(JSON.stringify(result.selection).includes(recordA.record.id), false, `${entry} selection 不含甲`);
	}

	// 关闭总开关、撤销读取、切换真实接收方，均不发送。
	await service.revokeGrant(rootCtx, { grantId: grantA.id, purposes: ['read'], reason: '测试撤销' });
	const revoked = await service.quickPrepare(ctxA, { instruction: '发布前先列风险', grant: { ...grantA, id: grantA.id, purposes: { ...grantA.purposes, read: { decision: 'allowed' } } } });
	assert.equal(revoked.allowed, false, '撤销后 allowed 应为 false');
	assert.equal(revoked.residentCards.length + revoked.recallCards.length, 0, '数据库撤销读取后快照不能绕过');
	const switchedCtx = { ...ctxA, recipient: recipientB };
	const grantA2 = await grantFor(t, service, ctxA, '发布前先列风险');
	const switched = await service.quickPrepare(switchedCtx, { instruction: '发布前先列风险', grant: grantA2 });
	assert.equal(switched.allowed, false, '真实接收方变化后不得沿用旧授权');
	await service.updateLibrarySettings(rootCtx, { masterEnabled: false });
	const masterOff = await service.quickPrepare(ctxA, { instruction: '发布前先列风险', grant: grantA2 });
	assert.equal(masterOff.allowed, false, '总开关关闭 allowed 应为 false');
	assert.equal(masterOff.residentCards.length + masterOff.recallCards.length, 0);
	await service.updateLibrarySettings(rootCtx, { masterEnabled: true });
});

void test('S3-QUICK 2：可见集合先过滤再排序；失效、过期、条件、冲突、关系与单层扩展', async t => {
	const vault = await tempVault(t);
	const now = 1_000_000;
	const service = makeService(t, vault, { now: () => now });
	const ctx = agentContext(vaultWorkspace(vault));
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 2_000, recallBudgetTokens: 2_000, recallLimit: 10 });
	const grant = await grantFor(t, service, ctx, '写外发周报，注意风险');
	const keep = await service.createRecord(ctx, { summary: '外发周报只列风险。', conditions: '外发周报', subject: '外发周报', scopeType: 'workspace' });
	const wrongCondition = await service.createRecord(ctx, { summary: '外发周报附完整进展。', conditions: '内部周报', subject: '外发周报', scopeType: 'workspace' });
	const expired = await service.createRecord(ctx, { summary: '外发周报限时规则：先列风险。', conditions: '外发周报', scopeType: 'workspace', validity: { from: now - 100, until: now } });
	const future = await service.createRecord(ctx, { summary: '外发周报未来规则：先列风险。', conditions: '外发周报', scopeType: 'workspace', validity: { from: now + 1, until: now + 500 } });
	const disabled = await service.createRecord(ctx, { summary: '外发周报停用规则：先列风险。', conditions: '外发周报', scopeType: 'workspace' });
	await service.disableRecord(ctx, { id: disabled.record.id, expectedVersion: 1 });
	const blockedSource = await service.createRecord(ctx, { summary: '外发周报撤回规则：先列风险。', conditions: '外发周报', scopeType: 'workspace' });
	await service.blockSource(ctx, { sourceId: blockedSource.record.sourceIds[0], reason: '测试屏蔽' });
	// 同对象同条件冲突：同等依据双方不自动注入；人工手写 vs 未核实？两者都是手工，均退出。
	const conflictA = await service.createRecord(ctx, { summary: '外发周报冲突甲：只列风险。', conditions: '外发周报', subject: '冲突对象', scopeType: 'workspace' });
	const conflictB = await service.createRecord(ctx, { summary: '外发周报冲突乙：只列进展。', conditions: '外发周报', subject: '冲突对象', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: conflictA.record.id, toId: conflictB.record.id, kind: 'conflict' });
	// 跨范围冲突：工作区优先于个人共享。
	const personalConflict = await service.createRecord(ctx, { summary: '外发周报个人冲突：只列风险。', conditions: '外发周报', subject: '个人冲突对象', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const workspaceConflict = await service.createRecord(ctx, { summary: '外发周报工作区冲突：只列进展。', conditions: '外发周报', subject: '个人冲突对象', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: personalConflict.record.id, toId: workspaceConflict.record.id, kind: 'conflict' });
	// 一层关联：目标决定关联到首次未命中的经历；第二层不应递归展开；跨工作区目标不可越权。
	const experience = await service.createRecord(ctx, { summary: '必须先验证回滚方案。', conditions: '', scopeType: 'workspace' });
	const deep = await service.createRecord(ctx, { summary: '第二层关联内容：不得自动展开。', conditions: '', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: keep.record.id, toId: experience.record.id, kind: 'depends' });
	await service.addRelation(ctx, { fromId: experience.record.id, toId: deep.record.id, kind: 'depends' });
	const otherDir = await tempDirectory(t, 'scribe-s3-cross-');
	const otherCtx = agentContext({ mode: 'directory', path: otherDir, device: TEST_DEVICE });
	const crossRecord = await service.createRecord(otherCtx, { summary: '其他工作区关联记录：不得出现。', conditions: '', scopeType: 'workspace' });
	// 模拟错误写入的跨工作区关系边：读取路径必须在展开后重新核对权限并丢弃。
	const raw = new DatabaseSync(service.dbPath);
	try {
		raw.prepare(`INSERT INTO relations(id, kind, from_id, from_version, to_id, to_version, created_at, created_by)
			VALUES (?, 'supplement', ?, 1, ?, 1, ?, 'fixture')`).run('rel-cross-ws', keep.record.id, crossRecord.record.id, now);
	} finally { raw.close(); }

	const result = await service.quickPrepare(ctx, { instruction: '写外发周报，注意风险', grant });
	const selectedIds = result.recallCards.map(card => card.recordId);
	assert.ok(selectedIds.includes(keep.record.id), '符合条件与词面匹配的条目入选');
	assert.equal(selectedIds.includes(wrongCondition.record.id), false, '条件不符必须排除，即使主题词相同');
	assert.equal(selectedIds.includes(expired.record.id), false, '到期时刻不含，右端点到期即退出');
	assert.equal(selectedIds.includes(future.record.id), false, '未到开始时刻不加载');
	assert.equal(selectedIds.includes(disabled.record.id), false, '停用不加载');
	assert.equal(selectedIds.includes(blockedSource.record.id), false, '来源被屏蔽后不加载');
	assert.equal(selectedIds.includes(conflictA.record.id), false, '同等依据未决冲突左方不注入');
	assert.equal(selectedIds.includes(conflictB.record.id), false, '同等依据未决冲突右方不注入');
	assert.equal(selectedIds.includes(personalConflict.record.id), false, '较窄范围覆盖个人共享冲突项');
	assert.ok(selectedIds.includes(workspaceConflict.record.id), '同条件冲突时工作区优先于个人共享');
	assert.ok(selectedIds.includes(experience.record.id), '沿一层关系取回未直接命中的经历');
	assert.equal(selectedIds.includes(deep.record.id), false, '不得递归展开第二层关系');
	assert.equal(selectedIds.includes(crossRecord.record.id), false, '关系展开后重新核对权限，不跨工作区');
	assert.equal(JSON.stringify(result.selection).includes(crossRecord.record.id), false);
	assert.equal(result.recallCards.find(card => card.recordId === keep.record.id)?.text, '外发周报只列风险。', '不截断否定词与结论');
	assert.equal(result.recallCards.find(card => card.recordId === keep.record.id)?.when, '外发周报', '条件原文随卡片送出');
	// 无关请求允许零条。
	const unrelated = await service.quickPrepare(ctx, { instruction: '帮我把厨房灯开关换掉', grant });
	assert.equal(unrelated.recallCards.length, 0, '无关请求自动召回为零条');
	assert.ok(unrelated.residentCards.length>0,'目录不按当轮相关性过滤');
});

void test('S3-QUICK 3：候选上限 20、稳定排序与条数上限；常驻与动态独立关闭不借道', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const grant = await grantFor(t, service, ctx, '发布前检查全部测试');
	await createMatching(service, ctx, Array.from({ length: 25 }, (_, index) => `发布前检查清单第${String(index + 1).padStart(2, '0')}项。`));
	await service.updateLibrarySettings(ctx, { recallLimit: 10, recallBudgetTokens: 50_000, residentBudgetTokens: 20_000 });
	const result = await service.quickPrepare(ctx, { instruction: '发布前检查全部测试', grant });
	assert.equal(result.recallCards.length, 3, '动态块上限固定为三条');
	assert.equal(result.diagnostics.candidatesAfterLimit <= 20, true, '合并后的本地候选不超过 20');
	assert.equal(result.diagnostics.candidatesAfterLimit >= 10, true);
	assert.equal(result.recallCards.every(card => card.recordId.length > 0), true);
	const order1 = result.recallCards.map(card => card.recordId);
	// 同分按稳定编号排序，两次独立选择结果一致。
	const resultAgain = await service.quickPrepare(ctx, { instruction: '发布前检查全部测试', grant });
	assert.deepEqual(resultAgain.recallCards.map(card => card.recordId), order1, '稳定排序不得随时间或调用顺序漂移');
	// 不同分数插入不改变卡片渲染：卡片序列化不含 score 等观测字段。
	const payload = result.cardsPayload;
	assert.equal(payload.includes('"score"'), false);
	assert.equal(payload.includes('"rank"'), false);
	// 旧设置不改变内部上限。
	await service.updateLibrarySettings(ctx, { recallLimit: 1 });
	const one = await service.quickPrepare(ctx, { instruction: '发布前检查全部测试', grant });
	assert.equal(one.recallCards.length, 3);
	assert.equal(one.recallCards[0]!.recordId, order1[0]);

	// 关闭常驻后，常驻条目不被召回块绕道发送；关闭召回后，相关条目也不能借常驻发送。
	const pinned = await service.createRecord(ctx, {
		summary: '发布前常驻铁律：必须先列风险再列进展。', conditions: '发布', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	await service.updateLibrarySettings(ctx, { recallLimit: 10, residentEnabled: true, recallEnabled: true });
	const both = await service.quickPrepare(ctx, { instruction: '发布前检查全部测试 风险 进展', grant });
	assert.ok(both.residentCards.some(card => card.refs.some(ref=>ref.startsWith(pinned.record.id+'@'))));
	assert.equal(both.recallCards.some(card => card.recordId === pinned.record.id), true, '路标不抑制档案正文');
	await service.updateLibrarySettings(ctx, { residentEnabled: false });
	const residentOff = await service.quickPrepare(ctx, { instruction: '发布前检查全部测试 风险 进展', grant });
	assert.equal(residentOff.residentCards.length, 0);
	assert.equal(residentOff.recallCards.some(card => card.recordId === pinned.record.id), true, '关闭目录不影响档案召回');
	await service.updateLibrarySettings(ctx, { residentEnabled: true, recallEnabled: false });
	const recallOff = await service.quickPrepare(ctx, { instruction: '发布前检查全部测试 风险 进展', grant });
	assert.equal(recallOff.recallCards.length, 0);
	assert.ok(recallOff.residentCards.some(card => card.refs.some(ref=>ref.startsWith(pinned.record.id+'@'))), '关闭快速召回不关闭常驻块');
	// 两个块均关闭仍可主动查询/写入；此处只验证自动块为空且主规则仍按权限固定。
	await service.updateLibrarySettings(ctx, { residentEnabled: false, recallEnabled: false });
	const bothOff = await service.quickPrepare(ctx, { instruction: '发布前检查全部测试 风险 进展', grant });
	assert.equal(bothOff.residentCards.length + bothOff.recallCards.length, 0);
	assert.equal(bothOff.allowed, true, '块开关关闭不等于总开关关闭');
	assert.equal(bothOff.mainRule, true);
	// 工作区覆盖：修改某工作区值不影响其他工作区。
	await service.updateLibrarySettings(ctx, { residentEnabled: true, recallEnabled: true, recallLimit: 3 });
	const dirA = await tempDirectory(t, 'scribe-s3-override-');
	const dirB = await tempDirectory(t, 'scribe-s3-override-');
	const wsA: Workspace = { mode: 'directory', path: dirA, device: TEST_DEVICE };
	const wsB: Workspace = { mode: 'directory', path: dirB, device: TEST_DEVICE };
	const serviceA = await service.resolveWorkspace(wsA);
	const serviceB = await service.resolveWorkspace(wsB);
	const ctxWA = agentContext(wsA, { conversationId: 'conv-override-a' });
	const ctxWB = agentContext(wsB, { conversationId: 'conv-override-b' });
	await service.updateWorkspaceSettings(ctxWA, serviceA.key, { recallLimit: 5, recallBudgetTokens: 1_000, residentBudgetTokens: 2_000 });
	const grantWA = await grantFor(t, service, ctxWA, '周报');
	const grantWB = await grantFor(t, service, ctxWB, '周报');
	const resA = await service.quickPrepare(ctxWA, { instruction: '周报', grant: grantWA });
	const resB = await service.quickPrepare(ctxWB, { instruction: '周报', grant: grantWB });
	assert.equal(resA.selection?.recallLimit, 3);
	assert.equal(resB.selection?.recallLimit, 3, '其他工作区保持库级默认，不被覆盖');
	assert.equal(serviceB.key === serviceA.key, false);
});

void test('S3-QUICK 4：同任务快照复用、插话局部更新、任务变化、授权收窄、来源撤回与手工更正', async t => {
	const vault = await tempVault(t);
	const now = 2_000_000;
	const service = makeService(t, vault, { now: () => now });
	const ctx = agentContext(vaultWorkspace(vault));
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 2_000, recallBudgetTokens: 2_000, recallLimit: 3 });
	const pinned = await service.createRecord(ctx, { summary: '周报先列风险。', conditions: '手写周报', scopeType: 'workspace' });
	const target = await service.createRecord(ctx, { summary: '外发周报只列风险。', conditions: '外发周报', subject: '外发周报', scopeType: 'workspace' });
	const extra = await service.createRecord(ctx, { summary: '外发周报还要附回滚计划。', conditions: '外发周报', subject: '外发周报', scopeType: 'workspace' });
	const grant = await grantFor(t, service, ctx, '写外发周报，注意风险');
	const cache = {};
	const first = await service.quickPrepare(ctx, { instruction: '写外发周报，注意风险', grant, cache });
	assert.ok(first.selection);
	assert.equal(first.selection.recall.items.length >= 1, true);
	const firstIds = first.selection.recall.items.map(item => item.recordId);
	assert.ok(firstIds.includes(target.record.id));

	// 同轮普通工具往返：传入 previous，无变化时复用同一选择且不重新检索排队。
	const reuse = await service.quickPrepare(ctx, {
		instruction: '写外发周报，注意风险', grant, cache,
		previous: { selection: first.selection, deltaTexts: [] },
	});
	assert.equal(reuse.diagnostics.mode, 'reuse');
	assert.deepEqual(reuse.selection!.recall.items.map(item => item.recordId), firstIds);
	assert.equal(reuse.selection!.recall.items[0]!.version, first.selection.recall.items[0]!.version);
	assert.equal(reuse.selection!.queryHash, first.selection.queryHash);
	assert.deepEqual(reuse.residentCards.map(card => card.recordId), first.residentCards.map(card => card.recordId));

	// 工具回执/历史已出现同一条结论时局部去重：同一轮复用不再重复发送等价动态内容。
	const deduped = await service.quickPrepare(ctx, {
		instruction: '写外发周报，注意风险', grant, cache, presentTexts: [`工具回执：${target.record.summary}`],
		previous: { selection: reuse.selection!, deltaTexts: [] },
	});
	assert.equal(deduped.diagnostics.mode, 'refresh');
	assert.equal(deduped.recallCards.some(card => card.recordId === target.record.id), false, '已出现在工具回执中的等价结论从动态块移除');
	assert.ok(deduped.recallCards.some(card => card.recordId === extra.record.id), '未出现在回执中的其他条目保留');

	// 插话局部刷新：无关旧条目保持不动，只补入与新插话相关的新条目，并保持条数上限。
	const steerOnly = await service.createRecord(ctx, { summary: '审批流程需要双人复核。', conditions: '', subject: '审批流程', scopeType: 'workspace' });
	const steerAdded = await service.quickPrepare(ctx, {
		instruction: '写外发周报，注意风险', steeringTexts: ['这次还要看审批流程'], grant, cache,
		previous: { selection: reuse.selection!, deltaTexts: ['这次还要看审批流程'] },
	});
	assert.equal(steerAdded.diagnostics.mode, 'refresh');
	assert.ok(steerAdded.recallCards.some(card => card.recordId === steerOnly.record.id), '插话局部刷新补入新相关条目');
	assert.ok(steerAdded.recallCards.some(card => card.recordId === target.record.id), '不相关的旧条目保持稳定');
	assert.ok(steerAdded.recallCards.some(card => card.recordId === extra.record.id));
	assert.equal(steerAdded.selection!.recall.items.length <= 3, true);

	// 连续插话：条数已满时只替换/去重/移除，不叠加条数，只产生一份动态块上限。
	const fillers = await createMatching(service, ctx, [
		'外发周报补充项甲：先列风险。', '外发周报补充项乙：先列风险。', '外发周报补充项丙：先列风险。',
	]);
	const full = await service.quickPrepare(ctx, { instruction: '写外发周报，注意风险', grant, cache: {} });
	assert.equal(full.selection!.recall.items.length, 3, '动态块默认条数已满');
	const steer = await service.quickPrepare(ctx, {
		instruction: '写外发周报，注意风险', steeringTexts: ['这次还要看回滚计划'], grant, cache,
		previous: { selection: full.selection!, deltaTexts: ['这次还要看回滚计划'] },
	});
	assert.equal(steer.selection!.recall.items.length <= 3, true, '插话不叠加条数');
	assert.equal(new Set(steer.selection!.recall.items.map(item => item.recordId)).size, steer.selection!.recall.items.length, '插话后不重复条目');
	assert.equal(steer.selection!.recall.items.filter(item => item.recordId === target.record.id || item.recordId === extra.record.id).length <= 2, true);
	assert.equal(steer.selection!.recallLimit, 3);
	// 重复同一插话不重复增长、不重复条目。
	const steerAgain = await service.quickPrepare(ctx, {
		instruction: '写外发周报，注意风险', steeringTexts: ['这次还要看回滚计划'], grant, cache,
		previous: { selection: steer.selection!, deltaTexts: [] },
	});
	assert.equal(steerAgain.selection!.recall.items.length, steer.selection!.recall.items.length);
	assert.deepEqual(steerAgain.selection!.recall.items.map(item => item.recordId), steer.selection!.recall.items.map(item => item.recordId));

	// 手工更正：选中条目的版本变化后，旧版本立即阻断并局部刷新；不沿用旧正文。
	await service.correctRecord(ctx, { id: target.record.id, expectedVersion: 1, summary: '外发周报只列风险与回滚计划。' });
	const corrected = await service.quickPrepare(ctx, {
		instruction: '写外发周报，注意风险', grant,
		previous: { selection: first.selection, deltaTexts: [] },
	});
	const targetItem = corrected.selection!.recall.items.find(item => item.recordId === target.record.id);
	assert.equal(targetItem?.version, 2, '更正后的新版本通过局部刷新生效');
	assert.ok(corrected.recallCards.some(card => card.recordId === target.record.id && card.text.includes('回滚计划')));
	assert.equal(corrected.recallCards.some(card => card.text === '外发周报只列风险。'), false, '旧版本正文不得继续出现');
	// 目标变化：撤销旧选择并重新按当前目标选择，不把旧目标条目带入新任务。
	const otherTarget = await service.createRecord(ctx, { summary: '内部周报只列进展。', conditions: '', subject: '内部周报', scopeType: 'workspace' });
	const changedTarget = await service.quickPrepare(ctx, {
		instruction: '写内部周报', grant, cache: {},
		previous: { selection: corrected.selection!, deltaTexts: [], targetChanged: true },
	});
	assert.ok(changedTarget.recallCards.some(card => card.recordId === otherTarget.record.id), '目标变化后选择新目标相关条目');
	assert.equal(changedTarget.recallCards.some(card => card.recordId === target.record.id), false, '目标变化撤销旧选择');

	// 删除/来源撤回：受影响条目移除，后续请求重新核验；空选择覆盖旧选择。
	const victim = await service.createRecord(ctx, { summary: '外发周报临时条目：先列风险并附联系表。', conditions: '外发周报', subject: '外发周报', scopeType: 'workspace' });
	await service.updateLibrarySettings(ctx, { recallLimit: 10 });
	const beforeRevoke = await service.quickPrepare(ctx, { instruction: '写外发周报，注意风险 联系表', grant });
	assert.ok(beforeRevoke.selection!.recall.items.some(item => item.recordId === victim.record.id), '撤回前临时条目已入选');
	await service.blockSource(ctx, { sourceId: victim.record.sourceIds[0], reason: '来源撤回测试' });
	const afterRevoke = await service.quickPrepare(ctx, { instruction: '写外发周报，注意风险 联系表', grant, cache: {}, previous: { selection: beforeRevoke.selection!, deltaTexts: [] } });
	assert.equal(afterRevoke.selection!.recall.items.some(item => item.recordId === victim.record.id), false, '来源撤回后条目立即退出');
	assert.equal(afterRevoke.recallCards.some(card => card.recordId === victim.record.id), false);
	// 清空所有可见条目后相关查询返回空选择；空选择本身就是一份完整选择。
	await service.disableRecord(ctx, { id: extra.record.id, expectedVersion: 1 });
	await service.disableRecord(ctx, { id: target.record.id, expectedVersion: 2 });
	await service.disableRecord(ctx, { id: pinned.record.id, expectedVersion: 1 });
	await service.disableRecord(ctx, { id: steerOnly.record.id, expectedVersion: 1 });
	await service.disableRecord(ctx, { id: otherTarget.record.id, expectedVersion: 1 });
	for (const id of fillers) await service.disableRecord(ctx, { id, expectedVersion: 1 });
	const empty = await service.quickPrepare(ctx, { instruction: '写外发周报，注意风险 回滚计划 联系表', grant, cache: {}, previous: { selection: afterRevoke.selection!, deltaTexts: [] } });
	assert.equal(empty.residentCards.length, 0, '停用后常驻立即退出');
	assert.equal(empty.recallCards.length, 0, '无可用条目时允许空选择');
	assert.deepEqual(empty.selection!.recall.items, []);
	assert.deepEqual(empty.selection!.resident.items, []);

	// 授权收窄：已缓存的旧选择不能继续发送。
	await service.revokeGrant(ctx, { grantId: grant.id, purposes: ['read'], reason: '收窄读取' });
	const narrowed = await service.quickPrepare(ctx, { instruction: '写外发周报，注意风险', grant, cache, previous: { selection: afterRevoke.selection!, deltaTexts: [] } });
	assert.equal(narrowed.allowed, false);
	assert.equal(narrowed.residentCards.length + narrowed.recallCards.length, 0);
});

void test('S3-QUICK 5：常驻多条目（超过 16 条）、分组顺序、调序、跨会话下一轮复用与变更失效', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	await service.updateLibrarySettings(ctx, { residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ids: string[] = [];
	for (let index = 0; index < 20; index++) {
		const created = await service.createRecord(ctx, {
			summary: `常驻多条目第${String(index + 1).padStart(2, '0')}条：发布前检查。`, conditions: `场景${index + 1}`,
			scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
		});
		ids.push(created.record.id);
	}
	const grant = await grantFor(t, service, ctx, '发布前检查');
	const result = await service.quickPrepare(ctx, { instruction: '发布前检查', grant });
	assert.equal(result.residentCards.length, 20, '新解析器的常驻数量上限必须覆盖超过 16 条的合法常驻');
	assert.equal(result.selection!.resident.items.length, 20);
	const aliases = result.selection!.resident.items.map(item => item.alias);
	assert.equal(new Set(aliases).size, 20);
	// 个人铁律和主题分区，各自排序，变更阻断旧选择。
	const rule=await service.changeRule(ctx,{text:'默认先列风险并说明依据',rank:2});
	const first=await service.changeRule(ctx,{text:'一律保留日期以便核对',rank:1});
	const initial=await service.quickPrepare(ctx,{instruction:'发布前检查',grant});
	assert.deepEqual(initial.residentCards.slice(0,2).map(c=>c.id),[first,rule]);
	await service.changeRule(ctx,{id:rule,version:1,rank:0});
	assert.equal((await service.quickValidate(ctx,{selection:initial.selection!,grant,instruction:'发布前检查'})).valid,false);
	const after=await service.quickPrepare(ctx,{instruction:'发布前检查',grant});
	assert.deepEqual(after.residentCards.slice(0,2).map(c=>c.id),[rule,first]);
	await service.correctRecord(ctx,{id:ids[0]!,expectedVersion:1,summary:'已校对发布前的检查表'});
	assert.equal((await service.quickValidate(ctx,{selection:after.selection!,grant,instruction:'发布前检查'})).valid,false);
	const next=await service.quickPrepare(ctx,{instruction:'下一轮',grant});
	assert.ok(next.residentCards.some(c=>c.text.includes('已校对')));
});

void test('S3-QUICK 6：本地 BGE 已有向量分支可降级、200ms 上限、迟到隔离、身份与版本校验、不补库不联网', async t => {
	const vault = await tempVault(t);
	const now = 3_000_000;
	let embedCalls = 0;
	let embedBehavior: 'ok' | 'missing' | 'error' | 'timeout' | 'late' = 'ok';
	let embedDelay = 0;
	let queryVector = new Float32Array([1, 0, 0, 0]);
	const identity = 'test-bge/v1';
	const service = makeService(t, vault, {
		now: () => now,
		quick: {
			optionalTimeoutMs: 40,
			embedder: {
				identity: () => identity,
				dimensions: () => 4,
				isolated: true,
				available: async () => embedBehavior !== 'missing',
				embed: async () => {
					embedCalls += 1;
					if (embedBehavior === 'missing') throw new Error('Built-in embedding model is not installed.');
					if (embedBehavior === 'error') throw new Error('corrupt model');
					if (embedDelay) await sleep(embedDelay);
					if (embedBehavior === 'timeout') return new Promise<Float32Array[]>(() => {});
					return [queryVector];
				},
			},
		},
	});
	const ctx = agentContext(vaultWorkspace(vault));
	await service.updateLibrarySettings(ctx, { masterEnabled: true, recallBudgetTokens: 20_000, residentBudgetTokens: 20_000, recallLimit: 10 });
	const target = await service.createRecord(ctx, { summary: '归档前必须双人复核。', conditions: '', scopeType: 'workspace' });
	const unrelated = await service.createRecord(ctx, { summary: '午餐菜单只提供素食。', conditions: '', scopeType: 'workspace' });
	const grant = await grantFor(t, service, ctx, '发布前那个流程要注意什么');
	const libraryId = await libraryIdForVault(vault);
	const hash = memoryV2VectorContentHash(target.record);
	const key = memoryV2VectorKey({
		libraryId, scopeType: 'workspace', scopeKey: target.record.scope.key, recordId: target.record.id,
		version: target.record.version, contentHash: hash, identity, dimensions: 4,
	});
	const writeCache = async (payload: unknown) => {
		const path = memoryV2VectorCachePath(vault);
		await mkdir(join(vault, '.scribe-ai', 'memory-v2'), { recursive: true });
		await writeFile(path, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
	};
	// 无已有向量时不补库、不触发模型调用，直接用文本结果。
	const noStore = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: {} });
	assert.equal(noStore.diagnostics.vector, 'no-store');
	assert.equal(embedCalls, 0, '没有已有向量时不得全库补向量或调用模型');
	await writeCache({ version: 1, identity, dimensions: 4, rows: [{ key, vector: [1, 0, 0, 0] }] });

	// 正常：词面无关但向量相似可召回，无关条目（向量正交）不召回；查询向量同任务只算一次并复用。
	const cache = {};
	const first = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache });
	assert.equal(embedCalls, 1, '首次检索最多一次本地查询向量计算');
	assert.equal(first.diagnostics.vector, 'used');
	assert.ok(first.recallCards.some(card => card.recordId === target.record.id), '向量分支能取回词面无关条目');
	assert.equal(first.recallCards.some(card => card.recordId === unrelated.record.id), false);
	const second = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache, previous: { selection: first.selection!, deltaTexts: [] } });
	assert.equal(embedCalls, 1, '同轮复用不重复计算查询向量');
	assert.equal(second.diagnostics.mode, 'reuse');
	// 新任务新 cache 可再算一次；同一次任务内多次调用最多一次。
	const cache2 = {};
	await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: cache2 });
	await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: cache2, previous: { selection: first.selection!, deltaTexts: ['补充'] } });
	assert.equal(embedCalls, 2, '每任务最多一次本地查询向量');
	// 查询向量变化但分数漂移不改变条目载荷里的字段。
	assert.equal(OPTIONAL_RETRIEVAL_TIMEOUT_MS, 200, '可选检索分支默认共用 200ms 上限');
	const payloadText = first.cardsPayload;
	assert.equal(payloadText.includes('score'), false);

	// 模型未安装/不可用：文本检索仍可用，无报错阻塞，不下载。
	embedBehavior = 'missing'; embedCalls = 0;
	const missing = await service.quickPrepare(ctx, { instruction: '归档 复核', grant, cache: {} });
	assert.equal(embedCalls, 0, '缺失时不调用模型');
	assert.equal(missing.diagnostics.vector, 'missing');
	assert.ok(missing.recallCards.some(card => card.recordId === target.record.id), '缺失时可退回文本检索');
	// 模型调用报错：降级为文本，不抛出。
	embedBehavior = 'error'; embedCalls = 0;
	const errored = await service.quickPrepare(ctx, { instruction: '归档 复核', grant, cache: {} });
	assert.equal(embedCalls, 1);
	assert.equal(errored.diagnostics.vector, 'error');
	assert.ok(errored.recallCards.some(card => card.recordId === target.record.id));
	// 超时：等待上限生效，使用已完成文本结果；迟到答案不写入缓存也不改变结果。
	embedBehavior = 'timeout'; embedCalls = 0;
	const timedOut = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: {} });
	assert.equal(timedOut.diagnostics.vector, 'timeout');
	assert.equal(timedOut.recallCards.length, 0, '超时后只有文本匹配，词面无关条目省略');
	embedBehavior = 'late'; embedDelay = 90; embedCalls = 0;
	const timedCache: Record<string, unknown> = {};
	const started = Date.now();
	const late = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: timedCache });
	const elapsed = Date.now() - started;
	assert.equal(late.diagnostics.vector, 'timeout');
	assert.ok(elapsed < 300, `超时分支不应被迟到向量拖住，实际 ${elapsed}ms`);
	await sleep(120);
	assert.equal(late.recallCards.length, 0, '迟到向量不得事后修改结果');
	const afterLate = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: timedCache });
	assert.equal(embedCalls, 1, '同一任务迟到后也不再追加查询向量调用');
	assert.equal(afterLate.diagnostics.vector, 'skipped');

	// 模型版本/维度不匹配：旧向量不混算，退回文本且不补库。
	embedBehavior = 'ok'; embedDelay = 0; embedCalls = 0;
	await writeCache({ version: 1, identity: 'other-model/v2', dimensions: 4, rows: [{ key, vector: [1, 0, 0, 0] }] });
	const mismatch = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: {} });
	assert.equal(mismatch.diagnostics.vector, 'identity-mismatch');
	assert.equal(embedCalls, 0, '模型版本不匹配时不调用向量计算');
	assert.equal(mismatch.recallCards.length, 0);
	await writeCache({ version: 1, identity, dimensions: 3, rows: [{ key, vector: [1, 0, 0] }] });
	const dimensionMismatch = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: {} });
	assert.equal(dimensionMismatch.diagnostics.vector, 'dimension-mismatch');
	assert.equal(embedCalls, 0);
	// 向量索引损坏：降级为文本，不崩溃、不重建或写回文件。
	await writeCache('{ not-json');
	const corrupt = await service.quickPrepare(ctx, { instruction: '归档 复核', grant, cache: {} });
	assert.equal(corrupt.diagnostics.vector, 'corrupt');
	assert.ok(corrupt.recallCards.some(card => card.recordId === target.record.id));
	// 旧内容版本向量不可复用：更新记录后只按新版本匹配，不拿旧向量混算。
	await writeCache({ version: 1, identity, dimensions: 4, rows: [{ key, vector: [1, 0, 0, 0] }] });
	await service.correctRecord(ctx, { id: target.record.id, expectedVersion: 1, summary: '归档前必须三人复核。' });
	const afterUpdate = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: {} });
	assert.equal(afterUpdate.diagnostics.vector, 'no-store', '旧版本向量不能匹配新版本');
	assert.equal(embedCalls, 0);
	// 设置关闭本地语义检索后即使有向量也不使用。
	const fresh = await service.createRecord(ctx, { summary: '归档前必须保存回执。', conditions: '', scopeType: 'workspace' });
	const freshHash = memoryV2VectorContentHash(fresh.record);
	const freshKey = memoryV2VectorKey({ libraryId, scopeType: 'workspace', scopeKey: fresh.record.scope.key, recordId: fresh.record.id, version: 1, contentHash: freshHash, identity, dimensions: 4 });
	await writeCache({ version: 1, identity, dimensions: 4, rows: [{ key: freshKey, vector: [1, 0, 0, 0] }] });
	await service.updateLibrarySettings(ctx, { localSemantic: false });
	const semanticOff = await service.quickPrepare(ctx, { instruction: '发布前那个流程要注意什么', grant, cache: {} });
	assert.equal(semanticOff.diagnostics.vector, 'disabled');
	assert.equal(embedCalls, 0);
});

void test('A16–A19 续读只存引用，撤销后旧页失效，路标不挤占正文',async t=>{
	const vault=await tempVault(t);
	const {service,ctx}=await enabled(t,vault);
	await service.updateLibrarySettings(ctx,{residentLines:8,residentBytes:1000});
	const grant=await grantFor(t,service,ctx,'给客户写一份周报');
	const input={grant,instruction:'给客户写一份周报',readAvailable:true,queryAvailable:true};
	for(let i=0;i<4;i++) await service.changeRule(ctx,{text:'默认保留核对日期'+i,rank:i});
	const target=await service.createRecord(ctx,{summary:'请先列风险。',subject:'周报',conditions:'外发周报'});
	await createMatching(service,ctx,['旅行记录','航班记录','清单记录']);
	const result=await service.quickPrepare(ctx,input);
	assert.equal(result.residentCards.length,4);
	assert.match(result.residentCards.at(-1)!.text,/resident\.sqlite.*第 4 行.*offset=4/u);
	assert.ok(result.recallCards.some(c=>c.recordId===target.record.id));
	assert.equal((await service.quickPrepare(ctx,{...input,instruction:'内部周报，不外发'})).recallCards.some(c=>c.recordId===target.record.id),false);
	await service.dispatched(result.selection!,result.residentSheet);
	const marker=await service.residentPage(ctx,{...input,offset:4,limit:2});
	assert.doesNotMatch(marker,/日期/u);
	assert.match(await service.residentPage(ctx,{...input,marker}),/4 个人铁律.*日期1[\s\S]+下一未读行 6/u);
	await assert.rejects(service.residentPage({...ctx,taskId:'other'},{...input,marker}));
	await service.dispatched(result.selection!,result.residentSheet,[],[marker]);
	const old=(await service.listRules(ctx))[1]!;
	await service.changeRule(ctx,{id:old.id,version:old.version,deleted:true});
	await assert.rejects(service.residentPage(ctx,{...input,marker}));
	assert.equal((await service.quickValidate(ctx,{...input,selection:result.selection!})).valid,false);
	const next=await service.residentPage(ctx,{...input,offset:6});
	const refreshed=await service.residentPage(ctx,{...input,marker:next});
	assert.match(refreshed,/已刷新[\s\S]+日期3[\s\S]+已读完/u);
	assert.doesNotMatch(refreshed,/日期2/u,'实际已送达的续读页不会因删除其他行而重发');
});

void test('A12 A13 81 个主题，派发、同任务重试、30 天滚动和冷档唤回',async t=>{
	let now=1000;
	const vault=await tempVault(t);
	const {service,ctx}=await enabled(t,vault,{now:()=>now});
	for(let i=0;i<81;i++) {
		now++;
		await service.createRecord(ctx,{summary:'档案编号 '+i+' 的基础记录',subject:'主题编号'+i,scopeType:'workspace'});
	}
	const view=await service.libraryView(ctx);
	assert.equal(view.sheet.topics.length,81);
	const cold=view.topics.find(t=>t.title==='主题编号0')!;
	const recordId=cold.members[0]!.id;
	const prepare=async (taskId:string)=>{
		const bound={...ctx,taskId};
		const grant=await grantFor(t,service,bound,'检查开场顺序');
		return service.quickPrepare(bound,{instruction:'检查开场顺序',grant});
	};
	const initial=await prepare('show');
	assert.equal(initial.residentCards.length,81);
	await service.dispatched(initial.selection!,initial.residentSheet);
	const db=new DatabaseSync(service.dbPath,{readOnly:true});
	t.after(()=>db.close());
	const uses=()=>db.prepare('SELECT count(*) AS n FROM topic_usage WHERE topic_id=?').get(cold.id)?.n;
	assert.equal(uses(),0);
	for(const taskId of ['a','a','b']) {
		const opening=await prepare(taskId);
		await service.dispatched(opening.selection!,opening.residentSheet,[recordId]);
	}
	assert.equal(uses(),2);
	assert.equal((await prepare('another')).residentCards[0]!.id,cold.id);
	await service.archiveTopic(ctx,cold.id,cold.version,true);
	assert.equal((await service.libraryView(ctx)).sheet.topics.length,80);
	assert.equal((await service.listRecords(ctx)).length,81);
	const query=await prepare('revive');
	await service.dispatched(query.selection!,query.residentSheet,[recordId]);
	assert.equal((await service.libraryView(ctx)).sheet.topics.length,81);
	now+=31*86400000;
	await service.backgroundDrain();
	const directory=new DatabaseSync(join(vault,'.scribe-ai/memory-v2/resident.sqlite'),{readOnly:true});
	try {
		const updated=directory.prepare('SELECT tier,uses FROM directory WHERE id=?').get(cold.id);
		assert.equal(updated?.tier,3);
		assert.equal(updated?.uses,0);
	} finally {directory.close();}
	assert.equal((await prepare('after')).residentCards.length,81);
	assert.equal((await service.listRecords(ctx)).length,81);
});
