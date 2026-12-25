import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { MemoryV2Error, type MemoryV2RecipientInput } from '../types';
import { entryForRequest, captureTaskGrant } from '../capture';
import { targetVersionOf } from '../scope';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages, ownerContext, startEntry, tempDirectory, tempVault, workspaceObject,
} from './fixtures';
import type { Workspace } from '../../workspace';
import type { Message, TaskRequest } from '../../../types';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const { DatabaseSync } = nodeRequire('node:sqlite') as {
	DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
		prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown; run(...args: unknown[]): unknown };
		exec(sql: string): void; close(): void;
	};
};

const recipient: MemoryV2RecipientInput = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};
const otherRecipient = { ...recipient, providerId: 'provider-other', model: 'model-other', baseUrl: 'https://other.example/v1', fingerprint: 'fp-other' };

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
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

// 五、来源事件授权、历史单批授权与清除后来源
void test('S2-FIX2 修复5a：事件明确拒绝阻止来源；缺失工作区不可登记；事件工作区改变使旧来源失效', async t => {
	const vault = await tempVault(t);
	const dirA = await tempDirectory(t, 'scribe-fix2-5a-a-');
	const dirB = await tempDirectory(t, 'scribe-fix2-5a-b-');
	const device = 'a'.repeat(64);
	const store = conversationStore(vault);
	// 明确拒绝记忆的任务，即使旧原话接口返回允许也不能登记来源。
	await store.append('conv-deny', [
		startEntry('conv-deny', 'task-deny', '明确拒绝记忆的旧任务，只整理', { workspace: vaultWorkspace(vault), memoryGrant: { allowed: false, recipient: 'x' } }),
		messagesEntry('task-deny', workspaceMessages('明确拒绝记忆的旧任务，只整理')),
		finishEntry('task-deny'),
	]);
	// 缺少事件工作区的任务不能创建有效空归属来源。
	await store.append('conv-nows', [
		startEntry('conv-nows', 'task-nows', '记住：缺少工作区事件'),
		messagesEntry('task-nows', workspaceMessages('记住：缺少工作区事件')),
		finishEntry('task-nows'),
	]);
	// 事件工作区 A 的任务。
	await store.append('conv-ws', [
		startEntry('conv-ws', 'task-ws', '记住：事件工作区 A', { workspace: workspaceObject(dirA, device) }),
		messagesEntry('task-ws', workspaceMessages('记住：事件工作区 A')),
		finishEntry('task-ws'),
	]);
	let decision: { allowed: boolean; reason?: string; permanent?: boolean } = { allowed: true };
	const service = makeService(t, vault, { deviceBinding: device, conversations: store, authorizeSource: async () => decision });
	const ctxVault = ownerContext({ workspace: vaultWorkspace(vault) });
	const ctxA = ownerContext({ workspace: workspaceObject(dirA, device) });
	const ctxB = ownerContext({ workspace: workspaceObject(dirB, device) });
	await service.updateLibrarySettings(ctxVault, { masterEnabled: true });

	let caught: unknown;
	try { await service.createSource(ctxVault, { kind: 'message', conversationId: 'conv-deny', taskId: 'task-deny' }); } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error && caught.code === 'source-invalid', `旧原话接口允许也不能覆盖事件明确拒绝，实际 ${String(caught)}`);
	// 缺失工作区不能创建空归属有效来源。
	await rejectsAny(service.createSource(ctxVault, { kind: 'message', conversationId: 'conv-nows', taskId: 'task-nows' }));

	// 创建事件工作区 A 的来源后，把事件工作区改为 B，旧来源复核不得保持有效。
	const source = await service.createSource(ctxA, { kind: 'message', conversationId: 'conv-ws', taskId: 'task-ws' });
	assert.equal(source.status, 'active');
	const record = await service.createRecord(ctxA, { summary: '依赖 A 事件来源的记录', sourceIds: [source.id], evidenceKind: 'unverified' });
	const derived = await service.createDerivedItem(ctxA, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: record.record.id, version: 1 }], content: '事件来源主题',
	});
	const file = join(vault, '.scribe-ai', 'conversations', 'conv-ws', 'conv-ws.jsonl');
	const original = await readFile(file, 'utf8');
	assert.ok(original.includes(JSON.stringify(dirA).slice(1, -1)), '夹具应包含 A 目录');
	await writeFile(file, original.split(JSON.stringify(dirA).slice(1, -1)).join(JSON.stringify(dirB).slice(1, -1)));
	const changed = makeService(t, vault, { deviceBinding: device, conversations: conversationStore(vault), authorizeSource: async () => decision });
	await changed.updateLibrarySettings(ctxA, { masterEnabled: true });
	const reverified = await changed.verifySource(ctxA, source.id);
	assert.notEqual(reverified.status, 'active', '事件工作区从 A 改为 B 后旧来源不能继续有效');
	assert.notEqual((await changed.getRecord(ctxA, record.record.id))?.verification, 'ok');
	assert.equal((await changed.getDerivedItem(ctxA, derived.id))?.status, 'invalid');
	void ctxB;
});

void test('S2-FIX2 修复5b：来源权限收窄后撤销恢复必须重新核实；历史提炼排除/拒绝与自身授权判定；清除后来源不可复用', async t => {
	const vault = await tempVault(t);
	const eventWorkspace = vaultWorkspace(vault);
	const store = conversationStore(vault);
	await store.append('conv-undo', [
		startEntry('conv-undo', 'task-undo', '记住：来源撤销检查', { workspace: eventWorkspace }),
		messagesEntry('task-undo', ordinaryMessages('记住：来源撤销检查', { withReceipt: false })),
		finishEntry('task-undo'),
		startEntry('conv-undo', 'task-history', '历史任务：可提炼的旧信息', { workspace: eventWorkspace }),
		messagesEntry('task-history', ordinaryMessages('历史任务：可提炼的旧信息', { withReceipt: false })),
		finishEntry('task-history'),
	]);
	await store.append('conv-purge-fix2', [
		startEntry('conv-purge-fix2', 'task-purge-fix2', '记住：独立待清除来源', { workspace: eventWorkspace }),
		messagesEntry('task-purge-fix2', ordinaryMessages('记住：独立待清除来源', { withReceipt: false })),
		finishEntry('task-purge-fix2'),
	]);
	let decision: { allowed: boolean; reason?: string; permanent?: boolean } = { allowed: true };
	const service = makeService(t, vault, { conversations: store, authorizeSource: async () => decision });
	const ctx = ownerContext({ workspace: eventWorkspace });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const source = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-undo', taskId: 'task-undo' });
	const record = await service.createRecord(ctx, {
		summary: '依赖来源的常驻记录', sourceIds: [source.id], evidenceKind: 'unverified', pinned: true, confirmations: { pin: true },
	});
	const disabled = await service.disableRecord(ctx, { id: record.record.id, expectedVersion: 1 });
	// 权限收窄（旧授权接口改为拒绝）但尚未重新验证来源时，撤销恢复必须拒绝并保持停用、不进入常驻预览。
	decision = { allowed: false, reason: 'permission-narrowed' };
	await rejectsAny(service.undo(ctx, { operationId: disabled.operationId, versions: { [record.record.id]: disabled.record.version } }));
	const stillDisabled = await service.getRecord(ctx, record.record.id);
	assert.equal(stillDisabled?.status, 'disabled');
	assert.equal(stillDisabled?.verification, 'ok');
	const preview = await service.previewForm(ctx, { summary: '新草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === record.record.id), false, '未重新核实的撤销内容不得回到常驻预览');

	// 历史提炼：来源明确排除时不可用。
	decision = { allowed: false, reason: 'history-excluded' };
	const excludedPreview = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-undo'], recipient });
	assert.equal(excludedPreview.available.some(item => item.taskId === 'task-history'), false, '明确排除的来源不能列为历史可用');
	decision = { allowed: true };
	const historyPreview = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-undo'], recipient });
	assert.equal(historyPreview.available.some(item => item.taskId === 'task-history'), true);
	// 预览后把原任务改为明确拒绝，确认必须失败。
	const file = join(vault, '.scribe-ai', 'conversations', 'conv-undo', 'conv-undo.jsonl');
	const raw = await readFile(file, 'utf8');
	const lines = raw.trimEnd().split('\n').map(line => {
		if (!line.includes('"type":"start"') || !line.includes('task-history')) return line;
		const entry = JSON.parse(line) as { task: { request: Record<string, unknown> } };
		entry.task.request.memoryGrant = { allowed: false, recipient: 'x' };
		return JSON.stringify(entry);
	});
	await writeFile(file, lines.join('\n') + '\n');
	await rejectsAny(service.authorizeHistoryExtraction(ctx, { token: historyPreview.token, recipient, confirm: true }));

	// 新预览生成的历史授权在自身权限判定中应可用，且只在明确单批下补足。
	await writeFile(file, raw);
	const freshPreview = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-undo'], recipient });
	const historyGrant = await service.authorizeHistoryExtraction(ctx, { token: freshPreview.token, recipient, confirm: true });
	const historyEval = await service.evaluateTaskGrant(ctx, { grant: historyGrant, current: { recipient, entry: 'extract' } });
	assert.equal(historyEval.purposes['auto-extract'].allowed, true, JSON.stringify(historyEval));
	assert.equal(historyEval.purposes.read.allowed, false, '历史单批授权不得扩大为普通读取');

	// 彻底清除独占来源后，来源定位与作用域被清理但不能保留有效状态，旧编号不可再用于写入。
	decision = { allowed: true };
	const purgeSource = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-purge-fix2', taskId: 'task-purge-fix2' });
	const purgeRecord = await service.createRecord(ctx, { summary: '待彻底清除的来源记录', sourceIds: [purgeSource.id], evidenceKind: 'unverified' });
	const prepared = await service.preparePurge(ctx, purgeRecord.record.id);
	await service.purgeRecord(ctx, { id: purgeRecord.record.id, token: prepared.token });
	const db = new DatabaseSync(service.dbPath, { readOnly: true });
	try {
		const row = db.prepare('SELECT status, workspace_key, conversation_id FROM sources WHERE id = ?').get(purgeSource.id) as { status?: string; workspace_key?: string | null; conversation_id?: string | null } | undefined;
		assert.ok(row, '清理后仍需保留无正文屏蔽行');
		assert.notEqual(row.status, 'active', '清除后的无正文标记不可成为有效来源');
		assert.equal(row.workspace_key ?? null, null);
		assert.equal(row.conversation_id ?? null, null);
	} finally { db.close(); }
	const dirB = await tempDirectory(t, 'scribe-fix2-5b-b-');
	const ctxB = ownerContext({ workspace: workspaceObject(dirB) });
	await rejectsAny(service.createRecord(ctxB, { summary: 'B 用旧编号重建内容', sourceIds: [purgeSource.id], evidenceKind: 'unverified' }));
	await rejectsAny(service.createRecord(ctx, { summary: 'A 用被清除来源重建内容', sourceIds: [purgeSource.id], evidenceKind: 'unverified' }));
});

// 七、授权判定：可信工作区哈希、完整接收方、混合入口、目标版本与独立接收方
void test('S2-FIX2 修复7a：实时工作区来自可信绑定、哈希仅核对；接收方字段完整；混合入口取最严格限制', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const alphaDir = await tempDirectory(t, 'scribe-fix2-7-alpha-');
	const betaDir = await tempDirectory(t, 'scribe-fix2-7-beta-');
	const alphaCtx = ownerContext({ workspace: workspaceObject(alphaDir), conversationId: 'conv-7' });
	const betaCtx = ownerContext({ workspace: workspaceObject(betaDir), conversationId: 'conv-7' });
	const alpha = await service.resolveWorkspace(workspaceObject(alphaDir));
	await service.updateLibrarySettings(alphaCtx, { masterEnabled: true });
	const request = { conversationId: 'conv-7', instruction: '授权判定工作区测试', refs: [] };
	const grant = await service.captureGrant(alphaCtx, { request, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-7' });
	assert.equal(grant.workspaceKey, alpha.key);
	// B 使用 A 的授权及 A 的工作区哈希：必须拒绝。
	const stolen = await service.evaluateTaskGrant(betaCtx, { grant, current: { recipient, taskId: 'task-7', workspaceKey: alpha.key } });
	assert.equal(stolen.purposes.read.allowed, false, '调用方提供的 A 哈希不能覆盖 B 的可信绑定');
	// 调用方哈希与可信绑定不一致时也不能允许。
	const forgedHash = await service.evaluateTaskGrant(alphaCtx, { grant, current: { recipient, taskId: 'task-7', workspaceKey: 'forged-workspace-hash' } });
	assert.equal(forgedHash.purposes.read.allowed, false, '调用方哈希仅可核对，不得改变绑定结论');
	// 无可信工作区绑定时，仅凭调用方哈希也不得允许 A 的授权。
	const noWorkspace = await service.evaluateTaskGrant(ownerContext({ conversationId: 'conv-7' }), { grant, current: { recipient, taskId: 'task-7', workspaceKey: alpha.key } });
	assert.equal(noWorkspace.purposes.read.allowed, false, '缺少可信工作区绑定时不能信任调用方哈希');
	// 可信绑定与调用方哈希一致时允许。
	const valid = await service.evaluateTaskGrant(alphaCtx, { grant, current: { recipient, taskId: 'task-7', workspaceKey: alpha.key } });
	assert.equal(valid.purposes.read.allowed, true, JSON.stringify(valid));

	// 仅提供供应商和模型、缺少协议/地址/指纹的接收方不能获权。
	for (const partial of [
		{ providerId: 'provider-fixture', model: 'model-fixture' },
		{ providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions' },
		{ providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions', baseUrl: 'https://model.example/v1' },
	] as MemoryV2RecipientInput[]) {
		const incomplete = await service.captureGrant(alphaCtx, { request, entry: 'agent', capturedBy: 'submit', recipient: partial, taskId: 'task-7' });
		assert.equal(incomplete.purposes.read.decision, 'denied', `不完整接收方不能获权: ${JSON.stringify(partial)}`);
	}
	const partialEval = await service.evaluateTaskGrant(alphaCtx, {
		grant, current: { recipient: { providerId: 'provider-fixture', model: 'model-fixture' }, taskId: 'task-7' },
	});
	assert.equal(partialEval.purposes.read.allowed, false);
	assert.equal(partialEval.purposes.read.reason, 'recipient-missing');

	// 混合入口按最严格限制取交集。
	assert.equal(entryForRequest({ conversationId: 'c', instruction: 'x', refs: [], conversationKind: 'dialog', intent: 'review' } as never), 'review');
	assert.equal(entryForRequest({ conversationId: 'c', instruction: 'x', refs: [], conversationKind: 'dialog', automation: true } as never), 'automation');
	assert.equal(entryForRequest({ conversationId: 'c', instruction: 'x', refs: [], intent: 'plan', selection: { path: '/a', title: 't', text: 'x', lines: [1, 1] } } as never), 'selection');
	assert.equal(entryForRequest({ conversationId: 'c', instruction: 'x', refs: [], intent: 'plan', subagentCallerTaskId: 'caller' } as never), 'subagent');
	const dialogReview = await service.captureGrant(alphaCtx, {
		request: { conversationId: 'conv-7', instruction: '对话叠加审查', refs: [], conversationKind: 'dialog', intent: 'review' } as never,
		entry: entryForRequest({ conversationId: 'conv-7', instruction: 'x', refs: [], conversationKind: 'dialog', intent: 'review' } as never),
		capturedBy: 'submit', recipient, taskId: 'task-mixed-1',
	});
	assert.equal(dialogReview.purposes.read.decision === 'allowed', false);
	assert.equal(dialogReview.purposes['tool-write'].decision === 'allowed', false);
	const planSelection = await service.captureGrant(alphaCtx, {
		request: { conversationId: 'conv-7', instruction: '计划叠加选区', refs: [], intent: 'plan', selection: { path: '/a', title: 't', text: 'x', lines: [1, 1] } },
		entry: entryForRequest({ conversationId: 'conv-7', instruction: 'x', refs: [], intent: 'plan', selection: { path: '/a', title: 't', text: 'x', lines: [1, 1] } } as never),
		capturedBy: 'submit', recipient, taskId: 'task-mixed-2',
	});
	assert.equal(planSelection.purposes.read.decision === 'allowed', false);
});

void test('S2-FIX2 修复7b：目标版本覆盖真实请求完整字段；各用途独立接收方分别判定', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const base = { conversationId: 'conv-7b', instruction: '完整目标版本', refs: [{ path: '/vault/note.md', kind: 'file' as const, lines: [1, 2] as [number, number] }], intent: 'plan' as const, approvedPlanTaskId: 'plan-1' };
	const baseVersion = targetVersionOf(base);
	const variants = [
		{ ...base, automation: true as const },
		{ ...base, goalRound: true as const },
		{ ...base, approvedPlanMode: 'fresh' as const },
		{ ...base, approvedPlanRevision: 'r2' },
		{ ...base, revisesPlanTaskId: 'plan-0' },
		{ ...base, target: { kind: 'mcp' as const, id: 'srv', label: '服务' } },
		{ ...base, selection: { path: '/vault/note.md', title: '选区', text: '选中文字', lines: [1, 1] as [number, number] } },
		{ ...base, reviewMaterial: '审查材料' },
	];
	for (const variant of variants) {
		assert.notEqual(targetVersionOf(variant), baseVersion, `目标版本必须覆盖字段 ${Object.keys(variant).find(key => !(key in base) || JSON.stringify((variant as Record<string, unknown>)[key]) !== JSON.stringify((base as Record<string, unknown>)[key]))}`);
	}
	// captureTaskGrant 必须传递真实请求的完整相关字段，不能捕获时省略、复核时纳入比较。
	let seenInput: { request?: Record<string, unknown>; narrowGrantIds?: string[] } | undefined;
	const capturedGrant = await service.captureGrant(ctx, { request: base, entry: 'plan', capturedBy: 'submit', recipient, taskId: 'task-7b' });
	const fakeService = {
		async captureGrant(_ctx: unknown, input: { request?: Record<string, unknown>; narrowGrantIds?: string[] }) {
			seenInput = input;
			return capturedGrant;
		},
	} as never;
	const fullRequest = { ...base, instruction: '完整目标版本', workspace: vaultWorkspace(vault) } as unknown as TaskRequest;
	await captureTaskGrant(fakeService, { ownerContext: 'owner-fixture', request: fullRequest, capturedBy: 'submit', recipient, workspace: vaultWorkspace(vault) });
	assert.ok(seenInput?.request, '应调用授权捕获');
	for (const [key, value] of Object.entries({ intent: base.intent, approvedPlanTaskId: base.approvedPlanTaskId, refs: base.refs })) {
		assert.deepEqual(seenInput.request[key], value, `捕获请求必须保留字段 ${key}`);
	}
	assert.equal(seenInput.request.targetVersion, undefined);
	const baseFull = { ...base, instruction: '完整目标版本', workspace: vaultWorkspace(vault) } as unknown as TaskRequest;
	const targetFromFull = targetVersionOf(baseFull);
	const allowed = await service.evaluateTaskGrant({ ...ctx, conversationId: 'conv-7b' }, { grant: capturedGrant, current: { recipient, taskId: 'task-7b', targetVersion: targetFromFull } });
	assert.equal(allowed.purposes.read.allowed, true, JSON.stringify(allowed));

	// 各用途独立接收方分别判定。
	await service.updateLibrarySettings(ctx, { extractEnabled: true, extractAuthorized: true, consolidateEnabled: true, consolidateAuthorized: true, deepEnabled: true, deepAuthorized: true });
	const extractRecipient = { ...recipient, providerId: 'extract-p', model: 'extract-m', baseUrl: 'https://extract.example/v1', fingerprint: 'extract-fp' };
	const consolidateRecipient = { ...recipient, providerId: 'cons-p', model: 'cons-m', baseUrl: 'https://cons.example/v1', fingerprint: 'cons-fp' };
	const deepRecipient = { ...recipient, providerId: 'deep-p', model: 'deep-m', protocol: 'anthropic-messages', baseUrl: 'https://deep.example/v1', fingerprint: 'deep-fp' };
	const multi = await service.captureGrant(ctx, {
		request: { conversationId: 'conv-7b', instruction: '独立接收方', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient, extractRecipient, consolidateRecipient, deepRecipient,
		extractAuthorized: true, consolidateAuthorized: true, deepAuthorized: true,
	});
	const multiEval = await service.evaluateTaskGrant({ ...ctx, conversationId: 'conv-7b' }, {
		grant: multi,
		current: { recipient, extractRecipient, consolidateRecipient, deepRecipient },
	});
	assert.equal(multiEval.purposes.read.allowed, true, JSON.stringify(multiEval));
	assert.equal(multiEval.purposes['auto-extract'].allowed, true, JSON.stringify(multiEval));
	assert.equal(multiEval.purposes.consolidate.allowed, true, JSON.stringify(multiEval));
	assert.equal(multiEval.purposes.deep.allowed, true, JSON.stringify(multiEval));
	// 独立接收方变化只影响对应用途。
	const changedExtract = await service.evaluateTaskGrant({ ...ctx, conversationId: 'conv-7b' }, {
		grant: multi,
		current: { recipient, extractRecipient: otherRecipient, consolidateRecipient, deepRecipient },
	});
	assert.equal(changedExtract.purposes['auto-extract'].allowed, false);
	assert.equal(changedExtract.purposes.consolidate.allowed, true);
	assert.equal(changedExtract.purposes.deep.allowed, true);
	assert.equal(changedExtract.purposes.read.allowed, true);
	// captureTaskGrant 也必须传递独立接收方。
	let seenRecipients: Record<string, unknown> | undefined;
	const fakeMulti = {
		async captureGrant(_ctx: unknown, input: Record<string, unknown>) { seenRecipients = input; return multi; },
	} as never;
	await captureTaskGrant(fakeMulti, {
		ownerContext: 'owner-fixture', request: { conversationId: 'conv-7b', instruction: 'x', refs: [] }, capturedBy: 'submit', recipient,
		extractRecipient, consolidateRecipient, deepRecipient,
	} as never);
	assert.equal(seenRecipients?.extractRecipient, extractRecipient);
	assert.equal(seenRecipients?.consolidateRecipient, consolidateRecipient);
	assert.equal(seenRecipients?.deepRecipient, deepRecipient);
});

void test('S2-FIX2 修复5c：撤权使任务来源、派生与下游依赖失效并保持排除；混合入口服务层取交集', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	let decision: { allowed: boolean; reason?: string } = { allowed: true };
	const service = makeService(t, vault, { conversations: store, authorizeSource: async () => decision });
	const ctx = ownerContext({ workspace: { mode: 'vault', path: vault }, conversationId: 'conv-revoke-src' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const request = { conversationId: 'conv-revoke-src', instruction: '记住：撤权来源任务', refs: [] };
	const grant = await service.captureGrant(ctx, { request, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-revoke-src' });
	await store.append('conv-revoke-src', [
		startEntry('conv-revoke-src', 'task-revoke-src', request.instruction, { workspace: { mode: 'vault', path: vault }, memoryV2Grant: grant }),
		messagesEntry('task-revoke-src', ordinaryMessages(request.instruction, { withReceipt: false })),
		finishEntry('task-revoke-src'),
	]);
	const source = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-revoke-src', taskId: 'task-revoke-src' });
	const record = await service.createRecord(ctx, { summary: '依赖撤权来源的记录', sourceIds: [source.id], evidenceKind: 'unverified' });
	const derived = await service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: record.record.id, version: 1 }], content: '撤权来源主题',
	});
	const downstream = await service.createRecord(ctx, { summary: '下游依赖记录', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: downstream.record.id, toId: record.record.id, kind: 'depends' });
	await service.revokeGrant(ctx, { grantId: grant.id, purposes: ['read'], reason: '撤权' });
	assert.notEqual((await service.getSource(ctx, source.id))?.status, 'active');
	assert.notEqual((await service.getRecord(ctx, record.record.id))?.verification, 'ok');
	assert.equal((await service.getDerivedItem(ctx, derived.id))?.status, 'invalid');
	assert.notEqual((await service.getRecord(ctx, downstream.record.id))?.verification, 'ok');
	const afterVerify = await service.verifySource(ctx, source.id);
	assert.equal(afterVerify.status, 'excluded', '撤权后的来源复核不能恢复有效');
	const afterRecordVerify = await service.verifyRecordSources(ctx, record.record.id);
	assert.notEqual(afterRecordVerify.verification, 'ok');

	// 服务层直接传入普通对话加审查标志时也必须按最严格入口拒绝读写。
	const mixed = await service.captureGrant(ctx, {
		request: { conversationId: 'conv-mixed', instruction: '对话叠加审查', refs: [], conversationKind: 'dialog', intent: 'review' },
		entry: 'dialog', capturedBy: 'submit', recipient,
	});
	assert.equal(mixed.entry, 'review');
	assert.notEqual(mixed.purposes.read.decision, 'allowed');
	assert.notEqual(mixed.purposes['tool-write'].decision, 'allowed');
	void decision;
});
