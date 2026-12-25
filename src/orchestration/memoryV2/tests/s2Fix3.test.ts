import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { MemoryV2Error } from '../types';
import type { MemoryV2RecipientInput, MemoryV2TaskGrant } from '../types';
import type { Message, TaskRequest } from '../../../types';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages, ownerContext, startEntry,
	tempDirectory, tempVault, workspaceObject,
} from './fixtures';
import type { Workspace } from '../../workspace';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const { DatabaseSync } = nodeRequire('node:sqlite') as {
	DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
		prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown; run(...args: unknown[]): unknown };
		exec(sql: string): void; close(): void;
	};
};

const recipient: MemoryV2RecipientInput = {
	providerId: 'provider-fix3', model: 'model-fix3', protocol: 'openai-completions',
	baseUrl: 'https://model.fix3.example/v1', fingerprint: 'fp-fix3',
};

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<MemoryV2Error> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, `应抛出记忆错误，实际 ${String(caught)}`);
	assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}: ${caught.message}`);
	return caught;
}

async function rejectsAny(promise: Promise<unknown>): Promise<unknown> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught, '应拒绝操作');
	return caught;
}

async function enabled(t: TestContext, vault: string, overrides: Parameters<typeof makeService>[2] = {}) {
	const service = makeService(t, vault, overrides);
	const ctx = ownerContext({ workspace: vaultWorkspace(vault) });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	return { service, ctx };
}

function workspaceMessages(instruction: string): Message[] {
	return [
		{ role: 'user', content: instruction },
		{ role: 'assistant', content: '完成。' },
	];
}

// 二、来源归属与数据库授权核验
void test('S2-FIX3 修复2a：不同工作区独立会话相同任务编号与内容登记来源互不串用；屏蔽来源先校验范围权限', async t => {
	const vault = await tempVault(t);
	const dirA = await tempDirectory(t, 'scribe-fix3-2a-a-');
	const dirB = await tempDirectory(t, 'scribe-fix3-2a-b-');
	const device = 'b'.repeat(64);
	const store = conversationStore(vault);
	const instruction = '记住：相同任务编号与相同虚构内容的独立来源';
	const sharedTaskId = 'task-shared-fix3';
	await store.append('conv-source-a', [
		startEntry('conv-source-a', sharedTaskId, instruction, { workspace: workspaceObject(dirA, device) }),
		messagesEntry(sharedTaskId, workspaceMessages(instruction)),
		finishEntry(sharedTaskId),
	]);
	await store.append('conv-source-b', [
		startEntry('conv-source-b', sharedTaskId, instruction, { workspace: workspaceObject(dirB, device) }),
		messagesEntry(sharedTaskId, workspaceMessages(instruction)),
		finishEntry(sharedTaskId),
	]);
	const service = makeService(t, vault, { deviceBinding: device, conversations: store });
	const ctxA = ownerContext({ workspace: workspaceObject(dirA, device), conversationId: 'conv-source-a' });
	const ctxB = ownerContext({ workspace: workspaceObject(dirB, device), conversationId: 'conv-source-b' });
	await service.updateLibrarySettings(ctxA, { masterEnabled: true });
	const bindingA = await service.resolveWorkspace(workspaceObject(dirA, device));
	const bindingB = await service.resolveWorkspace(workspaceObject(dirB, device));
	const sourceA = await service.createSource(ctxA, { kind: 'message', conversationId: 'conv-source-a', taskId: sharedTaskId });
	const sourceB = await service.createSource(ctxB, { kind: 'message', conversationId: 'conv-source-b', taskId: sharedTaskId });
	assert.notEqual(sourceB.id, sourceA.id, '不同工作区独立会话的来源必须拥有各自来源编号');
	assert.equal(sourceB.conversationId, 'conv-source-b', 'B 不能获得 A 的会话定位');
	assert.equal(sourceB.workspaceKey, bindingB.key, 'B 的来源必须绑定 B 的工作区');
	assert.equal(sourceA.workspaceKey, bindingA.key);
	assert.notEqual(sourceA.fingerprint, '');
	const db = new DatabaseSync(service.dbPath, { readOnly: true });
	try {
		const rows = db.prepare('SELECT id, conversation_id, workspace_key FROM sources WHERE id IN (?, ?)').all(sourceA.id, sourceB.id) as { id?: string; conversation_id?: string; workspace_key?: string }[];
		assert.equal(rows.length, 2, '数据库应保存两条互不覆盖的来源记录');
	} finally { db.close(); }

	// 已屏蔽来源在复核接口也必须先核对范围权限，B 不得读到 A 的屏蔽来源。
	await service.blockSource(ctxA, { sourceId: sourceA.id, reason: '虚构来源屏蔽' });
	const denied = await rejectsCode(service.verifySource(ctxB, sourceA.id), 'denied');
	assert.ok(denied instanceof MemoryV2Error);
	const own = await service.verifySource(ctxA, sourceA.id);
	assert.equal(own.status, 'blocked', 'A 自己可读取已屏蔽来源但不应恢复有效');
});

void test('S2-FIX3 修复2b：已提交快照引用授权编号必须核对数据库实际决定与完整事件绑定；历史预览与旧记录区分', async t => {
	const vault = await tempVault(t);
	const workspace = vaultWorkspace(vault);
	const conversationId = 'conv-grant-binding';
	const store = conversationStore(vault);
	const instruction = '记住：核对数据库授权决定与事件绑定';
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace, conversationId });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });

	// 明确拒绝（数据库用途决定 denied 而非仅看撤销时间）的授权：快照声明允许也必须拒绝。
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	const deniedGrant = await service.captureGrant(ctx, {
		request: { conversationId, instruction, refs: [] }, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-denied-decision',
	});
	await service.updateLibrarySettings(ctx, { masterEnabled: true, extractEnabled: true, extractAuthorized: true });
	assert.equal(deniedGrant.purposes.read.decision, 'denied');
	const allowedGrantForOtherTask = await service.captureGrant(ctx, {
		request: { conversationId, instruction, refs: [] }, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-other-owner',
	});
	const allowedGrantForPlanEntry = await service.captureGrant(ctx, {
		request: { conversationId, instruction, refs: [] }, entry: 'plan', capturedBy: 'submit', recipient, taskId: 'task-entry-run',
	});
	const validGrant = await service.captureGrant(ctx, {
		request: { conversationId, instruction, refs: [] }, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-valid',
	});
	assert.equal(validGrant.purposes.read.decision, 'allowed');
	assert.equal(validGrant.purposes['auto-extract'].decision, 'allowed');
	const tamperedRecipient = { ...recipient, protocol: 'openai-completions', baseUrl: 'https://model.fix3.example/v1', fingerprint: 'fp-fix3' } as import('../types').MemoryV2RecipientBinding;
	const tamperedAllowed = (grant: MemoryV2TaskGrant): MemoryV2TaskGrant => ({
		...grant,
		purposes: {
			...grant.purposes,
			read: { decision: 'allowed', recipient: tamperedRecipient },
			'auto-extract': { decision: 'allowed', recipient: tamperedRecipient },
		},
	});
	const runs: { taskId: string; extra: Partial<TaskRequest> }[] = [
		{ taskId: 'task-denied-decision', extra: { workspace, memoryV2Grant: tamperedAllowed(deniedGrant) } },
		{ taskId: 'task-other-binding', extra: { workspace, memoryV2Grant: tamperedAllowed(allowedGrantForOtherTask) } },
		{ taskId: 'task-entry-run', extra: { workspace, memoryV2Grant: tamperedAllowed(allowedGrantForPlanEntry) } },
		{ taskId: 'task-valid', extra: { workspace, memoryV2Grant: validGrant } },
		{ taskId: 'task-old-noauth', extra: { workspace } },
		{ taskId: 'task-explicit-deny', extra: { workspace, memoryGrant: { allowed: false, recipient: 'fixture' } } },
	];
	for (const run of runs) {
		await store.append(conversationId, [
			startEntry(conversationId, run.taskId, instruction, run.extra),
			messagesEntry(run.taskId, ordinaryMessages(instruction, { withReceipt: false })),
			finishEntry(run.taskId),
		]);
	}
	await rejectsCode(service.createSource(ctx, { kind: 'message', conversationId, taskId: 'task-denied-decision' }), 'source-invalid');
	await rejectsCode(service.createSource(ctx, { kind: 'message', conversationId, taskId: 'task-other-binding' }), 'source-invalid');
	await rejectsCode(service.createSource(ctx, { kind: 'message', conversationId, taskId: 'task-entry-run' }), 'source-invalid');
	await rejectsCode(service.createSource(ctx, { kind: 'message', conversationId, taskId: 'task-explicit-deny' }), 'source-invalid');
	// 实际绑定完整的有效授权与完全没有授权编号的旧记录仍可按各自路径登记。
	const validSource = await service.createSource(ctx, { kind: 'message', conversationId, taskId: 'task-valid' });
	assert.equal(validSource.status, 'active');
	const oldSource = await service.createSource(ctx, { kind: 'message', conversationId, taskId: 'task-old-noauth' });
	assert.equal(oldSource.status, 'active');

	const preview = await service.previewHistoryExtraction(ctx, { conversationIds: [conversationId], recipient });
	const available = preview.available.map(item => item.taskId).sort();
	assert.deepEqual(available, ['task-old-noauth', 'task-valid'], '只有实际授权有效或旧记录无授权的任务可列为可用');
	for (const blockedTask of ['task-denied-decision', 'task-other-binding', 'task-entry-run', 'task-explicit-deny']) {
		assert.equal(available.includes(blockedTask), false, `${blockedTask} 不得进入历史提炼可用列表`);
		assert.ok(preview.skipped.some(item => item.taskId === blockedTask && Boolean(item.reason)), `${blockedTask} 必须记录不可用原因`);
	}
	assert.equal(preview.skipped.some(item => item.taskId === 'task-explicit-deny' && item.reason === 'explicitly-denied'), true);
});

// 三、来源状态变化传播、恢复复核与彻底清除
void test('S2-FIX3 修复3a：共享来源排除传播到全部引用记录、派生与依赖并跨重启保持', async t => {
	const vault = await tempVault(t);
	const workspace = vaultWorkspace(vault);
	const store = conversationStore(vault);
	const instruction = '记住：共享来源的虚构原话';
	await store.append('conv-shared-source', [
		startEntry('conv-shared-source', 'task-shared-source', instruction, { workspace }),
		messagesEntry('task-shared-source', ordinaryMessages(instruction, { withReceipt: false })),
		finishEntry('task-shared-source'),
	]);
	let decision: { allowed: boolean; reason?: string } = { allowed: true };
	const service = makeService(t, vault, { conversations: store, authorizeSource: async () => decision });
	const ctx = ownerContext({ workspace, conversationId: 'conv-shared-source' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const source = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-shared-source', taskId: 'task-shared-source' });
	const first = await service.createRecord(ctx, {
		summary: '共享来源第一条常驻记录', sourceIds: [source.id], evidenceKind: 'unverified', pinned: true, confirmations: { pin: true },
	});
	const second = await service.createRecord(ctx, {
		summary: '共享来源第二条常驻记录', sourceIds: [source.id], evidenceKind: 'unverified', pinned: true, confirmations: { pin: true },
	});
	const derived = await service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: second.record.id, version: 1 }], content: '共享来源主题',
	});
	const downstream = await service.createRecord(ctx, { summary: '依赖第二条记录的下游结论', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: downstream.record.id, toId: second.record.id, kind: 'depends' });

	decision = { allowed: false, reason: 'shared-source-excluded' };
	await service.verifyRecordSources(ctx, first.record.id);
	assert.notEqual((await service.getSource(ctx, source.id))?.status, 'active', '来源应被排除');
	assert.notEqual((await service.getRecord(ctx, first.record.id))?.verification, 'ok');
	assert.notEqual((await service.getRecord(ctx, second.record.id))?.verification, 'ok', '仅复核第一条时第二条也必须一起失效');
	assert.equal((await service.getDerivedItem(ctx, derived.id))?.status, 'invalid', '第二条派生主题必须失效');
	assert.notEqual((await service.getRecord(ctx, downstream.record.id))?.verification, 'ok', '依赖第二条记录的下游也必须失效');

	await service.dispose();
	const reopened = makeService(t, vault, { conversations: conversationStore(vault), authorizeSource: async () => decision });
	assert.notEqual((await reopened.getSource(ctx, source.id))?.status, 'active');
	assert.notEqual((await reopened.getRecord(ctx, second.record.id))?.verification, 'ok', '跨重启第二条引用记录不能恢复正常');
	assert.equal((await reopened.getDerivedItem(ctx, derived.id))?.status, 'invalid');
	const preview = await reopened.previewForm(ctx, { summary: '新草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === second.record.id), false, '失效记录不得继续出现在常驻预览');
	await rejectsAny(reopened.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: second.record.id, version: 1 }], content: '失效后新主题',
	}));
});

void test('S2-FIX3 修复3b：停用后权限收窄不得直接恢复；依赖未就绪也不能恢复', async t => {
	const vault = await tempVault(t);
	const workspace = vaultWorkspace(vault);
	const store = conversationStore(vault);
	const instruction = '记住：停用恢复的虚构原话';
	await store.append('conv-restore', [
		startEntry('conv-restore', 'task-restore', instruction, { workspace }),
		messagesEntry('task-restore', ordinaryMessages(instruction, { withReceipt: false })),
		finishEntry('task-restore'),
	]);
	let decision: { allowed: boolean; reason?: string } = { allowed: true };
	const service = makeService(t, vault, { conversations: store, authorizeSource: async () => decision });
	const ctx = ownerContext({ workspace, conversationId: 'conv-restore' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const source = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-restore', taskId: 'task-restore' });
	const record = await service.createRecord(ctx, {
		summary: '依赖来源且已常驻的停用记录', sourceIds: [source.id], evidenceKind: 'unverified', pinned: true, confirmations: { pin: true },
	});
	const disabled = await service.disableRecord(ctx, { id: record.record.id, expectedVersion: 1 });
	decision = { allowed: false, reason: 'permission-narrowed' };
	await rejectsAny(service.restoreRecord(ctx, { id: record.record.id, expectedVersion: disabled.record.version }));
	assert.equal((await service.getRecord(ctx, record.record.id))?.status, 'disabled', '权限收窄后直接恢复必须拒绝并保持停用');
	const previewBlocked = await service.previewForm(ctx, { summary: '新草稿', scopeType: 'workspace', pinned: true });
	assert.equal(previewBlocked.budget.resident.items.some(item => item.id === record.record.id), false, '拒绝恢复后不得回到常驻预览');
	// 来源权限重新允许后才可恢复正常。
	decision = { allowed: true };
	const restored = await service.restoreRecord(ctx, { id: record.record.id, expectedVersion: disabled.record.version });
	assert.equal(restored.record.status, 'active');
	const previewRestored = await service.previewForm(ctx, { summary: '新草稿', scopeType: 'workspace', pinned: true });
	assert.equal(previewRestored.budget.resident.items.some(item => item.id === record.record.id), true);

	// 上游依赖停用时，下游停用后的恢复也必须拒绝。
	const upstream = await service.createRecord(ctx, { summary: '上游前提记录', scopeType: 'workspace' });
	const downstream = await service.createRecord(ctx, { summary: '依赖上游的下游记录', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: downstream.record.id, toId: upstream.record.id, kind: 'depends' });
	const disabledDownstream = await service.disableRecord(ctx, { id: downstream.record.id, expectedVersion: 1 });
	await service.disableRecord(ctx, { id: upstream.record.id, expectedVersion: 1 });
	await rejectsAny(service.restoreRecord(ctx, { id: downstream.record.id, expectedVersion: disabledDownstream.record.version }));
	assert.equal((await service.getRecord(ctx, downstream.record.id))?.status, 'disabled', '依赖未有效时不得恢复下游');
});

void test('S2-FIX3 修复3c：彻底清除上游保留无正文失效事实，下游复核与多级依赖不能绕过', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const upstream = await service.createRecord(ctx, { summary: '待彻底清除的上游前提', scopeType: 'workspace' });
	const middle = await service.createRecord(ctx, { summary: '直接依赖上游的中游记录', scopeType: 'workspace' });
	const bottom = await service.createRecord(ctx, { summary: '间接依赖上游的下游记录', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: middle.record.id, toId: upstream.record.id, kind: 'depends' });
	await service.addRelation(ctx, { fromId: bottom.record.id, toId: middle.record.id, kind: 'depends' });
	const prepared = await service.preparePurge(ctx, upstream.record.id);
	await service.purgeRecord(ctx, { id: upstream.record.id, token: prepared.token });
	assert.notEqual((await service.getRecord(ctx, middle.record.id))?.verification, 'ok');
	assert.notEqual((await service.getRecord(ctx, bottom.record.id))?.verification, 'ok');
	const afterMiddle = await service.verifyRecordSources(ctx, middle.record.id);
	assert.notEqual(afterMiddle.verification, 'ok', '彻底清除前提后单独复核直接下游不能恢复');
	const afterBottom = await service.verifyRecordSources(ctx, bottom.record.id);
	assert.notEqual(afterBottom.verification, 'ok', '多级下游复核也不能绕过缺失前提');

	await service.dispose();
	const reopened = makeService(t, vault);
	const afterRestart = await reopened.verifyRecordSources(ctx, middle.record.id);
	assert.notEqual(afterRestart.verification, 'ok', '跨重启复核下游仍必须识别清除后的前提缺失');
});

// 四、已验证经验常驻与手工类别
void test('S2-FIX3 修复4：已常驻验证经验仅改常驻不丢验证；修改结论取消验证并自动取消常驻', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const messages: Message[] = [
		{ role: 'user', content: '执行验证任务' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-fix3-ok', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-fix3-ok', toolName: 'Bash', content: '全部通过', shellStatus: 'success', isError: false },
		{ role: 'assistant', content: '完成' },
	];
	await store.append('conv-verified-edit', [
		startEntry('conv-verified-edit', 'task-verified-edit', '执行验证任务', { workspace: vaultWorkspace(vault) }),
		messagesEntry('task-verified-edit', messages),
		finishEntry('task-verified-edit'),
	]);
	const { service, ctx } = await enabled(t, vault, { conversations: store });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId: 'conv-verified-edit', taskId: 'task-verified-edit', callId: 'call-fix3-ok' });
	assert.equal(receipt.verification, 'verified');
	const verified = await service.createRecord(ctx, {
		summary: '测试通过后再发布', body: '完整步骤：先跑测试再发布', kind: 'experience',
		evidenceKind: 'verified', sourceIds: [receipt.id],
	});
	assert.equal(verified.record.evidenceKind, 'verified');
	// 真实表单回传未变的标题、短文、正文、条件与有效期，只勾选常驻。
	const pinned = await service.correctRecord(ctx, {
		id: verified.record.id, expectedVersion: verified.record.version,
		title: verified.record.title, summary: verified.record.summary, body: verified.record.body,
		conditions: verified.record.conditions, validity: verified.record.validity, kind: 'experience',
		scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	assert.equal(pinned.record.pinned, true, '仅勾选常驻应成功保存');
	assert.equal(pinned.record.evidenceKind, 'verified', '仅改常驻不得把验证经验变成手工版本');
	assert.equal(pinned.record.verification, 'ok');
	assert.ok(pinned.record.sourceIds.includes(receipt.id), '只改常驻不得丢失原验证凭据');
	// 取消常驻同样不改变验证性质与凭据。
	const unpinned = await service.correctRecord(ctx, {
		id: verified.record.id, expectedVersion: pinned.record.version,
		title: pinned.record.title, summary: pinned.record.summary, body: pinned.record.body,
		conditions: pinned.record.conditions, validity: pinned.record.validity, kind: 'experience',
		scopeType: 'workspace', pinned: false,
	});
	assert.equal(unpinned.record.pinned, false);
	assert.equal(unpinned.record.evidenceKind, 'verified');
	assert.ok(unpinned.record.sourceIds.includes(receipt.id));
	// 重新设为常驻（已核验经验可常驻）。
	await rejectsAny(service.setPin(ctx, { id: verified.record.id, pinned: true }));
	const rePinned = await service.setPin(ctx, { id: verified.record.id, pinned: true, confirmations: { pin: true } });
	assert.equal(rePinned.record.pinned, true);

	// 修改已验证经验的结论：存为手工版本且不能继续常驻。
	const edited = await service.correctRecord(ctx, {
		id: verified.record.id, expectedVersion: rePinned.record.version,
		title: rePinned.record.title, summary: '修改后的手工结论', body: rePinned.record.body,
		conditions: rePinned.record.conditions, validity: rePinned.record.validity, kind: 'experience',
		scopeType: 'workspace', pinned: true,
	});
	assert.equal(edited.record.evidenceKind, 'manual', '修改结论后不得沿用验证资格');
	assert.equal(edited.record.pinned, false, '修改结论后不得继续以未验证经验常驻');
	const preview = await service.previewForm(ctx, { summary: '新草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === edited.record.id), false, '未验证经验不得出现在常驻预览');
	await rejectsCode(service.setPin(ctx, { id: edited.record.id, pinned: true, confirmations: { pin: true } }), 'invalid');
	// 手工认知或经历可正常保存并常驻。
	const manualEpisode = await service.createRecord(ctx, {
		summary: '手工记录的一次经历', kind: 'episode', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	assert.equal(manualEpisode.record.pinned, true);
	assert.equal(manualEpisode.record.evidenceKind, 'manual');
});

// 五、操作去重与跨范围取代重试
void test('S2-FIX3 修复5：去重覆盖主体主题等全部持久化内容；跨范围取代重复确认只落一次且版本变化冲突', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	// 同操作号同短文但主体或主题不同必须冲突，不能返回上一条。
	const first = await service.createRecord(ctx, {
		summary: '同短文不同属性去重', subject: '主体甲', topic: '主题甲', scopeType: 'workspace', operationId: 'op-fix3-create-attrs',
	});
	assert.equal(first.duplicate, false);
	await rejectsCode(service.createRecord(ctx, {
		summary: '同短文不同属性去重', subject: '主体乙', topic: '主题甲', scopeType: 'workspace', operationId: 'op-fix3-create-attrs',
	}), 'conflict');
	await rejectsCode(service.createRecord(ctx, {
		summary: '同短文不同属性去重', subject: '主体甲', topic: '主题乙', scopeType: 'workspace', operationId: 'op-fix3-create-attrs',
	}), 'conflict');
	// 没有操作号的相同短文，只要主体或主题不同就应各自创建。
	const another = await service.createRecord(ctx, {
		summary: '同短文不同属性去重', subject: '主体乙', topic: '主题乙', scopeType: 'workspace',
	});
	assert.notEqual(another.record.id, first.record.id, '主体和主题不同的记录不得被判重复');
	assert.equal(another.duplicate, false);

	// 工作区记录提升为独立个人摘要：相同取代操作重复确认只落一次。
	const base = await service.createRecord(ctx, { summary: '工作区原始私有记录', scopeType: 'workspace' });
	const crossInput = {
		id: base.record.id, expectedVersion: 1, summary: '确认过的独立个人摘要', title: '私有原标题', body: '私有原正文',
		conditions: '私有条件', scopeType: 'personal' as const, confirmations: { scopeExpansion: true }, operationId: 'op-fix3-cross-supersede',
	};
	const promoted = await service.supersedeRecord(ctx, crossInput);
	assert.equal(promoted.duplicate, false);
	assert.equal(promoted.record.scope.type, 'personal');
	assert.equal((await service.getRecord(ctx, base.record.id))?.status, 'active', '跨范围取代保留原记录');
	const retryWithId = await service.supersedeRecord(ctx, crossInput);
	assert.equal(retryWithId.duplicate, true, '相同取代操作号重复确认应返回已有结果');
	assert.equal(retryWithId.record.id, promoted.record.id);
	const personalRecords = (await service.listRecords(ctx)).filter(item => item.scope.type === 'personal' && item.summary === '确认过的独立个人摘要');
	assert.equal(personalRecords.length, 1, '个人范围只能落一条独立摘要');

	// 完全不使用操作号时，相同重试也必须按实际结果判重，不能生成第二条个人记录。
	const baseNoId = await service.createRecord(ctx, { summary: '无操作号工作区原始记录', scopeType: 'workspace' });
	const noIdInput = {
		id: baseNoId.record.id, expectedVersion: 1, summary: '无操作号独立个人摘要', scopeType: 'personal' as const,
		confirmations: { scopeExpansion: true },
	};
	const promotedNoId = await service.supersedeRecord(ctx, noIdInput);
	assert.equal(promotedNoId.duplicate, false);
	const retryNoId = await service.supersedeRecord(ctx, noIdInput);
	assert.equal(retryNoId.duplicate, true, '无操作号相同重试应判重，不能生成第二条个人记录');
	assert.equal(retryNoId.record.id, promotedNoId.record.id);

	// 重启后重试同一操作仍返回已有结果。
	await service.dispose();
	const reopened = makeService(t, vault);
	const retryAfterRestart = await reopened.supersedeRecord(ctx, crossInput);
	assert.equal(retryAfterRestart.duplicate, true, '重启后相同操作重试仍应判重');
	assert.equal(retryAfterRestart.record.id, promoted.record.id);

	// 版本变化：已生成的个人摘要被编辑或原工作区记录版本变化后，显式重复确认必须冲突。
	const editedPromoted = await reopened.correctRecord(ctx, {
		id: promoted.record.id, expectedVersion: retryAfterRestart.record.version, summary: '个人摘要后来被编辑',
	});
	assert.equal(editedPromoted.record.version, 2);
	await rejectsCode(reopened.supersedeRecord(ctx, crossInput), 'conflict');

	const base2 = await reopened.createRecord(ctx, { summary: '第二份工作区原始记录', scopeType: 'workspace' });
	const crossInput2 = {
		...crossInput, id: base2.record.id, summary: '第二份独立个人摘要', operationId: 'op-fix3-cross-supersede-2',
	};
	const promoted2 = await reopened.supersedeRecord(ctx, crossInput2);
	assert.equal(promoted2.duplicate, false);
	await reopened.correctRecord(ctx, { id: base2.record.id, expectedVersion: 1, summary: '原工作区记录后来被编辑' });
	await rejectsCode(reopened.supersedeRecord(ctx, crossInput2), 'conflict');

	// 跨范围更正同样按实际独立摘要判重，并在任一目标版本变化后拒绝重复确认。
	const baseCorrect = await reopened.createRecord(ctx, { summary: '跨范围更正原始记录', scopeType: 'workspace' });
	const correctInput = {
		id: baseCorrect.record.id, expectedVersion: 1, summary: '确认过的跨范围更正摘要',
		scopeType: 'personal' as const, confirmations: { scopeExpansion: true }, operationId: 'op-fix3-cross-correct',
	};
	const promotedCorrect = await reopened.correctRecord(ctx, correctInput);
	assert.equal(promotedCorrect.duplicate, false);
	const retryCorrect = await reopened.correctRecord(ctx, correctInput);
	assert.equal(retryCorrect.duplicate, true);
	assert.equal(retryCorrect.record.id, promotedCorrect.record.id);
	await reopened.correctRecord(ctx, { id: promotedCorrect.record.id, expectedVersion: 1, summary: '跨范围更正摘要后来被编辑' });
	await rejectsCode(reopened.correctRecord(ctx, correctInput), 'conflict');
});

// 一（数据层）、调用方声明只能比对，不能覆盖可信上下文
void test('S2-FIX3 修复1a：授权判定不能由调用方入口、任务、会话、目标或总开关声明覆盖可信上下文', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const request = { conversationId: 'conv-trusted', instruction: '可信上下文授权判定', refs: [] };
	const grant = await service.captureGrant(
		ownerContext({ workspace: vaultWorkspace(vault), conversationId: 'conv-trusted', taskId: 'task-trusted', entry: 'agent' }),
		{ request, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-trusted' },
	);
	assert.equal(grant.purposes.read.decision, 'allowed');
	// 审查入口携带普通 Agent 声明不得获得普通读取权限。
	const reviewCtx = ownerContext({ workspace: vaultWorkspace(vault), conversationId: 'conv-trusted', taskId: 'task-trusted', entry: 'review' });
	const reviewEval = await service.evaluateTaskGrant(reviewCtx, {
		grant, current: { recipient, taskId: 'task-trusted', entry: 'agent', conversationId: 'conv-trusted' },
	});
	assert.equal(reviewEval.purposes.read.allowed, false, '审查入口不得靠调用方声明获得普通 Agent 读取');
	assert.equal(reviewEval.entry, 'review');

	// 实际会话不同而调用方声明旧会话时不得允许。
	const otherConversation = await service.evaluateTaskGrant(
		ownerContext({ workspace: vaultWorkspace(vault), conversationId: 'conv-actual-other', taskId: 'task-trusted', entry: 'agent' }),
		{ grant, current: { recipient, taskId: 'task-trusted', conversationId: 'conv-trusted', entry: 'agent' } },
	);
	assert.equal(otherConversation.purposes.read.allowed, false, '调用方声明会话不能覆盖真实会话');
	// 实际任务不同而调用方声明旧任务时不得允许。
	const otherTask = await service.evaluateTaskGrant(
		ownerContext({ workspace: vaultWorkspace(vault), conversationId: 'conv-trusted', taskId: 'task-actual-other', entry: 'agent' }),
		{ grant, current: { recipient, taskId: 'task-trusted', conversationId: 'conv-trusted', entry: 'agent' } },
	);
	assert.equal(otherTask.purposes.read.allowed, false, '调用方声明任务不能覆盖真实任务');
	// 实际目标版本不同而调用方声明旧目标时不得允许。
	const otherTarget = await service.evaluateTaskGrant(
		ownerContext({ workspace: vaultWorkspace(vault), conversationId: 'conv-trusted', taskId: 'task-trusted', entry: 'agent', targetVersion: 'target-actual-other' }),
		{ grant, current: { recipient, taskId: 'task-trusted', conversationId: 'conv-trusted', entry: 'agent', targetVersion: grant.targetVersion } },
	);
	assert.equal(otherTarget.purposes.read.allowed, false, '调用方声明目标版本不能覆盖真实目标');
	// 总开关关闭后，调用方声明开启不得允许。
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	const claimedMaster = await service.evaluateTaskGrant(
		ownerContext({ workspace: vaultWorkspace(vault), conversationId: 'conv-trusted', taskId: 'task-trusted', entry: 'agent' }),
		{ grant, current: { recipient, taskId: 'task-trusted', conversationId: 'conv-trusted', entry: 'agent', masterEnabled: true } },
	);
	assert.equal(claimedMaster.purposes.read.allowed, false, '调用方声明总开关不得覆盖真实设置');
});

void test('S2-FIX3 修复1b：插话收窄持久作用于整条任务授权链；后续插话与父链判定不能恢复', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault, {});
	const request = { conversationId: 'conv-chain', instruction: '主任务授权链', refs: [] };
	const grand = await service.captureGrant(ctx, {
		request, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-chain',
	});
	const firstSteer = await service.captureGrant(ctx, {
		request: { conversationId: 'conv-chain', instruction: '第一条普通插话', refs: [] }, entry: 'agent', capturedBy: 'steer',
		recipient, taskId: 'task-chain', parentGrantId: grand.id, parentGrant: grand,
	});
	assert.equal(firstSteer.purposes.read.decision, 'allowed');
	// 总开关关闭期间到达的插话被拒绝，并把收窄持久写回整条父链。
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	const secondSteer = await service.captureGrant(ctx, {
		request: { conversationId: 'conv-chain', instruction: '继续整理', refs: [] }, entry: 'agent', capturedBy: 'steer',
		recipient, taskId: 'task-chain', parentGrantId: firstSteer.id, parentGrant: firstSteer,
	});
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	assert.equal(secondSteer.purposes.read.decision, 'denied');
	// 直接父授权与更上层主任务授权都必须被持久收窄。
	const storedFirst = await service.getGrant(firstSteer.id);
	const storedGrand = await service.getGrant(grand.id);
	assert.notEqual(storedFirst?.purposes.read.decision, 'allowed', '第一条插话授权也要随任务链收窄');
	assert.notEqual(storedGrand?.purposes.read.decision, 'allowed', '主任务授权必须随任务链收窄');
	assert.notEqual(storedGrand?.purposes['tool-write'].decision, 'allowed');
	const grandEval = await service.evaluateTaskGrant(ctx, {
		grant: storedGrand, current: { recipient, taskId: 'task-chain', conversationId: 'conv-chain', entry: 'agent' },
	});
	assert.equal(grandEval.purposes.read.allowed, false, '主任务重新判定不得恢复已撤权限');
	const firstEval = await service.evaluateTaskGrant(ctx, {
		grant: storedFirst, current: { recipient, taskId: 'task-chain', conversationId: 'conv-chain', entry: 'agent' },
	});
	assert.equal(firstEval.purposes.read.allowed, false, '第一条插话重新判定不得恢复');
	// 后续插话不能靠旧父授权重新扩权。
	const later = await service.captureGrant(ctx, {
		request: { conversationId: 'conv-chain', instruction: '后续普通插话', refs: [] }, entry: 'agent', capturedBy: 'steer',
		recipient, taskId: 'task-chain', parentGrantId: storedGrand!.id, parentGrant: storedGrand,
	});
	assert.notEqual(later.purposes.read.decision, 'allowed');
});
