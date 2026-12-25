import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
	conversationStore, makeService, ownerContext, seedConversation, tempDirectory, tempVault, workspaceObject, TEST_OWNER,
} from './fixtures';
import type { MemoryV2Context, MemoryV2TaskGrant } from '../types';
import type { ModelRequest, ModelResponse } from '../../../types';
import { DEEP_SYSTEM_PROMPT } from '../toolContract';
import {
	allMemoryV2ReceiptsAt, latestMemoryV2ReceiptsGroup, serializeMemoryV2ReceiptParts, isSavedMemoryV2ReceiptsDelivery,
	type SavedMemoryV2Receipt, type SavedMemoryV2ReceiptsDelivery,
} from '../toolReceipts';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const { DatabaseSync } = nodeRequire('node:sqlite') as {
	DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
		prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown; run(...args: unknown[]): unknown };
		exec(sql: string): void; close(): void;
	};
};

const RECIPIENT = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};
const DEEP_RECIPIENT = {
	providerId: 'deep-fixture', model: 'deep-model', protocol: 'anthropic-messages',
	baseUrl: 'https://deep.example/v1', fingerprint: 'fp-deep-fixture',
};

function deepResponse(content: string): ModelResponse {
	return { content, toolCalls: [], stopReason: 'end', raw: {} as never };
}

async function writeSetup(t: Parameters<typeof makeService>[0], entry: 'agent' | 'dialog' = 'agent', options: { taskId?: string; targetVersion?: string; instruction?: string } = {}) {
	const vault = await tempVault(t);
	const dir = await tempDirectory(t);
	const service = makeService(t, vault);
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const taskId = options.taskId ?? 'task-fix2-write';
	const targetVersion = options.targetVersion ?? 'tv-fix2-write';
	const ctx: MemoryV2Context = entry === 'agent'
		? { actor: TEST_OWNER, entry, workspace: workspaceObject(dir), conversationId: 'conv-fix2-write', taskId, targetVersion, recipient: RECIPIENT }
		: { actor: TEST_OWNER, entry: 'dialog', conversationKind: 'dialog', conversationId: 'conv-fix2-dialog', taskId, targetVersion, recipient: RECIPIENT };
	const instruction = options.instruction ?? '记住：周报先列风险，再列进展。';
	const grant: MemoryV2TaskGrant = await service.captureGrant(ownerContext(), {
		request: { conversationId: ctx.conversationId!, instruction, refs: [], ...(entry === 'dialog' ? { conversationKind: 'dialog' as const } : {}) },
		entry, capturedBy: 'submit', recipient: RECIPIENT, ...(entry === 'agent' ? { workspace: ctx.workspace! } : {}),
		taskId, targetVersion,
	});
	return { vault, dir, service, ctx, grant, instruction };
}

const opts = (grant: MemoryV2TaskGrant, instruction: string, extra: Record<string, unknown> = {}) => ({
	grant, instruction, userTexts: [instruction], ...extra,
});

async function deepSetup(t: Parameters<typeof makeService>[0], options: {
	send?: (request: ModelRequest) => Promise<ModelResponse>;
	limits?: { taskLimit?: number; dailyLimit?: number; monthlyLimit?: number; maxInputBytes?: number; timeoutMs?: number };
	now?: () => number;
	resultBudgetTokens?: number;
	authorizeSource?: (ref: unknown, snapshot: unknown, context?: unknown) => { allowed: boolean };
	parallel?: boolean;
	records?: { summary: string; eventDate?: string; withReceipt?: boolean }[];
} = {}) {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const { id: conversationId, taskId } = await seedConversation(vault, {
		instruction: '准备外发周报：只列风险 FIX2-DEEP-QUOTE',
		messages: [
			{ role: 'user', content: '准备外发周报：只列风险 FIX2-DEEP-QUOTE' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-fix2-deep', name: 'Bash', input: { command: 'npm test' } }] },
			{ role: 'tool', toolCallId: 'call-fix2-deep', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
			{ role: 'assistant', content: '已完成。' },
		],
	});
	const calls: ModelRequest[] = [];
	const service = makeService(t, vault, {
		conversations: store,
		authorizeSource: options.authorizeSource ?? (() => ({ allowed: true })),
		...(options.now ? { now: options.now } : {}),
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			send: async request => {
				calls.push(request);
				if (options.send) return await options.send(request);
				await request.beforeSend?.('https://deep.example/v1/messages');
				await request.onTransmission?.('https://deep.example/v1/messages');
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['没有足够依据。'], advice: '' }));
			},
			limits: { ...(options.limits ?? {}) },
			...(options.parallel !== undefined ? { parallel: options.parallel } : {}),
			...(options.resultBudgetTokens !== undefined ? { resultBudgetTokens: options.resultBudgetTokens } : {}),
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const ctx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId,
		taskId, targetVersion: 'tv-fix2-deep', recipient: RECIPIENT,
	};
	const grant = async (extra: Partial<{ deepAuthorized: boolean; deepOriginalAuthorized: boolean; taskId: string; targetVersion: string }> = {}): Promise<MemoryV2TaskGrant> => {
		const task = extra.taskId ?? ctx.taskId!;
		const tv = extra.targetVersion ?? ctx.targetVersion!;
		return service.captureGrant(ownerContext(), {
			request: { conversationId, instruction: '核实外发周报规则', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: RECIPIENT, workspace: ctx.workspace!, taskId: task, targetVersion: tv,
			deepAuthorized: extra.deepAuthorized ?? true, deepRecipient: DEEP_RECIPIENT,
			...(extra.deepOriginalAuthorized ? { deepOriginalAuthorized: true } : {}),
		});
	};
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-fix2-deep' });
	const records = options.records ?? [
		{ summary: '周报先列风险，再列进展。', eventDate: '2026-06-03', withReceipt: true },
		{ summary: '外发周报只列风险。', eventDate: '2026-06-08' },
		{ summary: '归档前先校验清单。', eventDate: '2026-06-03' },
	];
	const created = [];
	for (const item of records) {
		const result = await service.createRecord(ctx, {
			summary: item.summary, ...(item.eventDate ? { eventDate: item.eventDate } : {}), kind: 'episode', scopeType: 'workspace',
			...(item.withReceipt ? { sourceIds: [receipt.id] } : {}),
		});
		created.push(result.record);
	}
	return { vault, store, service, ctx, grant, calls, records: created, receipt };
}

void test('S4-FIX2-1：写入授权识别否定、对象与正文边界、歧义指代、预取消与撤销唯一绑定', async t => {
	// 1) 完整直接输入中的否定动作不得执行。
	const denied = await writeSetup(t);
	const rule = await denied.service.createRecord(denied.ctx, { summary: '周报规则：先列风险再列进展。', scopeType: 'workspace' });
	const negated = await denied.service.write(denied.ctx, {
		action: 'forget', quote: '删除周报规则', id: rule.record.id, expectedVersion: 1,
	}, opts(denied.grant, '不要删除周报规则。'));
	assert.ok(['invalid', 'denied', 'cancelled'].includes(negated.status), JSON.stringify(negated));
	assert.equal((await denied.service.getRecord(denied.ctx, rule.record.id))?.status, 'active');
	assert.equal((await denied.service.getRecord(denied.ctx, rule.record.id))?.version, 1);

	// 2) 无对象引文、仅动宾泛词或歧义指代不能删除任意条目。
	const noObject = await writeSetup(t);
	const car = await noObject.service.createRecord(noObject.ctx, { summary: '汽车颜色偏好：选深蓝色。', scopeType: 'workspace' });
	const car2 = await noObject.service.createRecord(noObject.ctx, { summary: '汽车座椅偏好：选织物。', scopeType: 'workspace' });
	const bare = await noObject.service.write(noObject.ctx, { action: 'forget', quote: '忘记', id: car.record.id, expectedVersion: 1 },
		opts(noObject.grant, '忘记周报提醒。'));
	assert.ok(['invalid', 'unavailable', 'denied'].includes(bare.status), JSON.stringify(bare));
	const ambiguous = await noObject.service.write(noObject.ctx, { action: 'forget', quote: '忘记这条', id: car.record.id, expectedVersion: 1 },
		opts(noObject.grant, '忘记这条。'));
	assert.ok(['invalid', 'unavailable', 'denied'].includes(ambiguous.status), JSON.stringify(ambiguous));
	assert.equal((await noObject.service.getRecord(noObject.ctx, car.record.id))?.status, 'active');
	assert.equal((await noObject.service.getRecord(noObject.ctx, car2.record.id))?.status, 'active');

	// 3) 参考资料段落里的内容不能借整段引文直接保存；授权正文仍可保存。
	const boundary = await writeSetup(t);
	const refInput = '请记住：开会不迟到。另有参考资料：飞行协议要求每小时回报。';
	const reference = await boundary.service.write(boundary.ctx, {
		action: 'remember', quote: refInput, text: '飞行协议要求每小时回报。', scope: 'workspace',
	}, opts(boundary.grant, refInput));
	assert.ok(['invalid', 'denied'].includes(reference.status), JSON.stringify(reference));
	assert.equal((await boundary.service.listRecords(boundary.ctx, {})).some(record => record.summary.includes('飞行协议')), false);
	const directive = await boundary.service.write(boundary.ctx, {
		action: 'remember', quote: refInput, text: '开会不迟到。', scope: 'workspace',
	}, opts(boundary.grant, refInput));
	assert.ok(['applied', 'preview', 'invalid'].includes(directive.status));
	if (directive.status === 'applied') assert.equal((await boundary.service.listRecords(boundary.ctx, {})).some(record => record.summary === '开会不迟到。'), true);

	// 4) 已取消信号不得产生写入。
	const aborted = await writeSetup(t);
	const controller = new AbortController();
	controller.abort();
	const cancelText = '记住：归档前先校验清单。';
	const preCancelled = await aborted.service.write(aborted.ctx, { action: 'remember', quote: cancelText, text: '归档前先校验清单。' },
		opts(aborted.grant, cancelText, { signal: controller.signal }));
	assert.ok(['cancelled', 'invalid', 'denied'].includes(preCancelled.status), JSON.stringify(preCancelled));
	assert.equal((await aborted.service.listRecords(aborted.ctx, {})).some(record => record.summary === '归档前先校验清单。'), false);

	// 5) 只有动作的撤销不能消费任意凭据；对象不匹配或存在多个可撤销操作时必须先核对。
	const undoSetup = await writeSetup(t);
	const firstText = '记住：海水颜色是蓝色。';
	const sea = await undoSetup.service.write(undoSetup.ctx, { action: 'remember', quote: firstText, text: '海水颜色是蓝色。' }, opts(undoSetup.grant, firstText));
	assert.equal(sea.status, 'applied');
	const secondText = '记住：大门钥匙放在抽屉。';
	const key = await undoSetup.service.write(undoSetup.ctx, { action: 'remember', quote: secondText, text: '大门钥匙放在抽屉。' }, opts(undoSetup.grant, secondText));
	assert.equal(key.status, 'applied');
	const bareUndo = await undoSetup.service.write(undoSetup.ctx, { action: 'undo', quote: '撤销', undo: sea.undo! }, opts(undoSetup.grant, '撤销'));
	assert.ok(['invalid', 'denied', 'stale'].includes(bareUndo.status), JSON.stringify(bareUndo));
	assert.equal((await undoSetup.service.getRecord(undoSetup.ctx, sea.id!))?.status, 'active');
	const ambiguousUndo = await undoSetup.service.write(undoSetup.ctx, { action: 'undo', quote: '撤销刚才的操作', undo: sea.undo! }, opts(undoSetup.grant, '撤销刚才的操作'));
	assert.ok(['invalid', 'denied', 'stale'].includes(ambiguousUndo.status), JSON.stringify(ambiguousUndo));
	assert.equal((await undoSetup.service.getRecord(undoSetup.ctx, sea.id!))?.status, 'active');
});

void test('S4-FIX2-2：错误身份不改原待办，跨实例并发、授权变化与中断恢复保持一致', async t => {
	const { vault, service, ctx, grant } = await writeSetup(t);
	const instruction = '记住并设为常驻：错误会话先确认不能作废原待办。';
	const previews: import('../toolTypes').MemoryV2WritePreview[] = [];
	const previewResult = await service.write(ctx, { action: 'remember', quote: instruction, text: '错误会话先确认不能作废原待办。', pin: true },
		opts(grant, instruction, { onWritePreview: (item: unknown) => previews.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	assert.equal(previewResult.status, 'preview', JSON.stringify(previewResult));
	assert.ok(previews.length > 0, '错误会话用例预览回调必须触发');
	const previewId = previews[0]!.id;
	const wrongCtx: MemoryV2Context = { ...ctx, conversationId: 'conv-wrong-session' };
	const wrong = await service.confirmWrite(wrongCtx, previewId);
	assert.ok(['stale', 'denied'].includes(wrong.status), JSON.stringify(wrong));
	const own = await service.confirmWrite(ctx, previewId);
	assert.equal(own.status, 'applied', JSON.stringify(own));
	assert.equal((await service.listRecords(ctx, {})).filter(record => record.summary === '错误会话先确认不能作废原待办。').length, 1);

	// 授权变化：撤权后确认拒绝且不落库。
	const revokeText = '记住并设为常驻：授权撤回后不能保存。';
	const revokePreviews: import('../toolTypes').MemoryV2WritePreview[] = [];
	const revokeWrite = await service.write(ctx, { action: 'remember', quote: revokeText, text: '授权撤回后不能保存。', pin: true },
		opts(grant, revokeText, { onWritePreview: (item: unknown) => revokePreviews.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	assert.ok(revokePreviews.length > 0, `撤权用例预览必须触发：${JSON.stringify(revokeWrite)}`);
	await service.revokeGrant(ctx, { grantId: grant.id, purposes: ['tool-write'], reason: 'test-revoke' });
	const revokedConfirm = await service.confirmWrite(ctx, revokePreviews[0]!.id);
	assert.ok(['denied', 'stale'].includes(revokedConfirm.status), JSON.stringify(revokedConfirm));
	assert.equal((await service.listRecords(ctx, {})).some(record => record.summary === '授权撤回后不能保存。'), false);

	// 中断恢复：已提交实际变更但待办停在 applying，新实例重开后可恢复一致结果且不重复写入。
	const recoverService = makeService(t, vault);
	const recoverCtx: MemoryV2Context = { ...ctx, taskId: 'task-recover', targetVersion: 'tv-recover' };
	const recoverGrant = await recoverService.captureGrant(ownerContext(), {
		request: { conversationId: recoverCtx.conversationId!, instruction: '记住并设为常驻：中断恢复只写一次。', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: recoverCtx.workspace!, taskId: recoverCtx.taskId, targetVersion: recoverCtx.targetVersion,
	});
	const recoverText = '记住并设为常驻：中断恢复只写一次。';
	const recoverPreviews: import('../toolTypes').MemoryV2WritePreview[] = [];
	const recoverWrite = await service.write(recoverCtx, { action: 'remember', quote: recoverText, text: '中断恢复只写一次。', pin: true },
		opts(recoverGrant, recoverText, { onWritePreview: (item: unknown) => recoverPreviews.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	assert.ok(recoverPreviews.length > 0, `恢复用例预览必须触发：${JSON.stringify(recoverWrite)}`);
	const recoverPreviewId = recoverPreviews[0]!.id;
	const firstApply = await recoverService.confirmWrite(recoverCtx, recoverPreviewId);
	assert.equal(firstApply.status, 'applied');
	const db = new DatabaseSync(service.dbPath);
	const pendingRow = db.prepare('SELECT operation_id, result_json FROM pending_writes WHERE id = ?').get(recoverPreviewId) as { operation_id: string; result_json: string | null };
	assert.ok(pendingRow.operation_id);
	// 模拟实际变更已提交但最终待办状态尚未写回的崩溃现场。
	db.prepare("UPDATE pending_writes SET status = 'applying', result_json = NULL WHERE id = ?").run(recoverPreviewId);
	db.close();
	const reopened = makeService(t, vault);
	const recovered = await reopened.confirmWrite(recoverCtx, recoverPreviewId);
	assert.equal(recovered.status, 'applied', JSON.stringify(recovered));
	assert.equal(recovered.id, firstApply.id);
	assert.ok(recovered.undo);
	assert.equal((await reopened.listRecords(recoverCtx, {})).filter(record => record.summary === '中断恢复只写一次。').length, 1);
	const checkDb = new DatabaseSync(service.dbPath, { readOnly: true });
	const recoveredRow = checkDb.prepare('SELECT status, quote, text FROM pending_writes WHERE id = ?').get(recoverPreviewId) as { status: string; quote: string; text: string | null };
	checkDb.close();
	assert.equal(recoveredRow.status, 'applied');
	assert.equal(recoveredRow.quote, '');
	assert.equal(recoveredRow.text, null);

	// 跨实例并发确认：只产生一次实际变更，最终待办状态与唯一变更一致。
	const raceCtx: MemoryV2Context = { ...ctx, taskId: 'task-race', targetVersion: 'tv-race' };
	const raceGrant = await reopened.captureGrant(ownerContext(), {
		request: { conversationId: raceCtx.conversationId!, instruction: '记住并设为常驻：并发确认只写一次。', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: raceCtx.workspace!, taskId: raceCtx.taskId, targetVersion: raceCtx.targetVersion,
	});
	const raceText = '记住并设为常驻：并发确认只写一次。';
	const racePreviews: import('../toolTypes').MemoryV2WritePreview[] = [];
	const raceWrite = await service.write(raceCtx, { action: 'remember', quote: raceText, text: '并发确认只写一次。', pin: true },
		opts(raceGrant, raceText, { onWritePreview: (item: unknown) => racePreviews.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	assert.ok(racePreviews.length > 0, `并发用例预览必须触发：${JSON.stringify(raceWrite)}`);
	const secondInstance = makeService(t, vault);
	const raceId = racePreviews[0]!.id;
	const [left, right] = await Promise.all([
		reopened.confirmWrite(raceCtx, raceId),
		secondInstance.confirmWrite(raceCtx, raceId),
	]);
	const recordsAfterRace = await secondInstance.listRecords(raceCtx, {});
	assert.equal(recordsAfterRace.filter(record => record.summary === '并发确认只写一次。').length, 1, '跨实例并发只产生一条记录');
	const appliedResults = [left, right].filter(item => item.status === 'applied');
	assert.ok(appliedResults.length >= 1 && appliedResults.length <= 2);
	for (const item of appliedResults) assert.equal(item.id, recordsAfterRace.find(record => record.summary === '并发确认只写一次。')!.id);
	const raceDb = new DatabaseSync(service.dbPath, { readOnly: true });
	assert.equal((raceDb.prepare('SELECT status FROM pending_writes WHERE id = ?').get(raceId) as { status: string }).status, 'applied');
	raceDb.close();
});

void test('S4-FIX2-3：预览确认后刷新持久记录与本地反馈，撤销后旧凭据失效且重复标记正确', async t => {
	const { service, ctx, grant } = await writeSetup(t);
	const pinText = '记住并设为常驻：预览确认后刷新状态。';
	const previews: import('../toolTypes').MemoryV2WritePreview[] = [];
	const previewResult = { status: 'preview' as const, id: null, v: null, undo: null, reason: '需要确认常驻' };
	await service.write(ctx, { action: 'remember', quote: pinText, text: '预览确认后刷新状态。', pin: true },
		opts(grant, pinText, { onWritePreview: (item: unknown) => previews.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	const previewToken = service.allocateReceiptToken('WriteMemory');
	const previewDescriptor = await service.issueWriteReceipt(ctx, previewToken, previewResult, { grant, callId: 'call-preview-fix2', pendingId: previews[0]!.id });
	const applied = await service.confirmWrite(ctx, previews[0]!.id);
	assert.equal(applied.status, 'applied');
	const projected = await service.projectToolReceipt(ctx, { token: previewToken, tool: 'WriteMemory', grant, callId: 'call-preview-fix2' });
	assert.equal(projected.stale, false);
	assert.equal((JSON.parse(projected.content) as { status: string }).status, 'applied');
	// 确认后再次投影应更新持久描述中的状态，而不是仍保留 preview。
	const refreshed = await service.projectToolReceipt(ctx, { token: previewToken, tool: 'WriteMemory', saved: previewDescriptor, grant, callId: 'call-preview-fix2' });
	const refreshedJson = JSON.parse(refreshed.content) as { status: string; undo: string };
	assert.equal(refreshedJson.status, 'applied');
	assert.equal(refreshedJson.undo, applied.undo);

	// V2 变更订阅：确认/撤销应通知同一服务订阅者。
	const events: unknown[] = [];
	const subscribable = service as unknown as { subscribe?: (listener: (change: unknown) => void) => () => void };
	assert.equal(typeof subscribable.subscribe, 'function', 'V2 服务必须提供变更订阅');
	const unsubscribe = subscribable.subscribe?.(change => events.push(change));
	const undoResult = await service.undoWriteToken(ctx, applied.undo!);
	assert.equal(undoResult.status, 'applied');
	assert.ok(events.length >= 1, '撤销应触发 V2 反馈刷新通知');
	unsubscribe?.();

	// 撤销成功后：旧回执投影与再次确认不得继续返回 applied 与已消费的旧撤销凭据。
	const afterUndo = await service.projectToolReceipt(ctx, { token: previewToken, tool: 'WriteMemory', saved: previewDescriptor, grant, callId: 'call-preview-fix2' });
	assert.equal(afterUndo.stale, true, '撤销后旧写入回执必须失效');
	const afterUndoJson = JSON.parse(afterUndo.content) as { status: string; id: unknown; undo: unknown };
	assert.equal(afterUndoJson.status, 'stale');
	assert.equal(afterUndoJson.id, null);
	assert.equal(afterUndoJson.undo, null);
	const reconfirm = await service.confirmWrite(ctx, previews[0]!.id);
	assert.notEqual(reconfirm.status, 'applied');
	assert.equal(reconfirm.undo, null);
	assert.equal(reconfirm.id, null);
	const feedback = await service.getWriteUndoFeedback(ctx, applied.undo!);
	assert.equal(feedback?.undoable, false, '已消费的撤销凭据不得再显示可撤销');

	// 重复写入同一操作时，本地反馈标记为重复。
	const dupText = '记住：归档前先校验清单。';
	const first = await service.write(ctx, { action: 'remember', quote: dupText, text: '归档前先校验清单。' }, opts(grant, dupText));
	assert.equal(first.status, 'applied');
	const repeat = await service.write(ctx, { action: 'remember', quote: dupText, text: '归档前先校验清单。' }, opts(grant, dupText));
	assert.equal(repeat.status, 'applied');
	const dupFeedback = await service.getWriteUndoFeedback(ctx, repeat.undo!);
	assert.equal(dupFeedback?.duplicate, true, '重复操作必须标记 duplicate');
});

void test('S4-FIX2-4：冲突先在已获准有效集合解决，再施加日期、编号、问题等收窄条件', async t => {
	const vault = await tempVault(t);
	const dir = await tempDirectory(t);
	const store = conversationStore(vault);
	const service = makeService(t, vault, { conversations: store });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const ctx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dir), conversationId: 'conv-fix2-conflict',
		taskId: 'task-fix2-conflict', targetVersion: 'tv-fix2-conflict', recipient: RECIPIENT,
	};
	const grant = await service.captureGrant(ownerContext(), {
		request: { conversationId: ctx.conversationId!, instruction: '查询长期记忆', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctx.workspace!, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
		deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	const june3 = await service.createRecord(ctx, { summary: '周报冲突规则：六月三日版本先列风险。', eventDate: '2026-06-03', scopeType: 'workspace' });
	const june9 = await service.createRecord(ctx, { summary: '周报冲突规则：六月九日版本只列进展。', eventDate: '2026-06-09', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: june3.record.id, toId: june9.record.id, kind: 'conflict' });
	assert.equal((await service.search(ctx, { query: '周报冲突规则' }, { grant, instruction: '查询规则' })).status, 'empty');
	const filteredFast = await service.search(ctx, { query: '周报冲突规则', before: '2026-06-04' }, { grant, instruction: '查询规则' });
	assert.equal(filteredFast.status, 'empty', JSON.stringify(filteredFast));
	assert.deepEqual(filteredFast.items, []);
	const filteredDetail = await service.search(ctx, { mode: 'detail', id: june3.record.id, before: '2026-06-04' }, { grant, instruction: '查看详情' });
	assert.equal(filteredDetail.status, 'unavailable', JSON.stringify(filteredDetail));
	const filteredTimeline = await service.search(ctx, { mode: 'timeline', query: '周报冲突规则', before: '2026-06-04' }, { grant, instruction: '查看时间线' });
	assert.equal(filteredTimeline.status, 'empty', JSON.stringify(filteredTimeline));
	const filteredIdQuery = await service.search(ctx, { mode: 'timeline', id: june3.record.id, query: '周报冲突规则', after: '2026-06-01', before: '2026-06-04' }, { grant, instruction: '查看时间线' });
	assert.equal(filteredIdQuery.status, 'unavailable', JSON.stringify(filteredIdQuery));

	// 深度选材同样先在有效集合解决冲突：日期收窄窗口内不得外发或计费。
	let deepCalls = 0;
	const deepVault = await tempVault(t);
	const deepStore = conversationStore(deepVault);
	const { id: deepConv, taskId: deepTask } = await seedConversation(deepVault, { instruction: '准备外发周报' });
	const deepService = makeService(t, deepVault, {
		conversations: deepStore,
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			send: async request => {
				deepCalls += 1;
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
			},
		},
	});
	await deepService.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const deepCtx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: deepVault }, conversationId: deepConv,
		taskId: deepTask, targetVersion: 'tv-fix2-deep-conflict', recipient: RECIPIENT,
	};
	const deepGrant = await deepService.captureGrant(ownerContext(), {
		request: { conversationId: deepConv, instruction: '核实周报', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: deepCtx.workspace!, taskId: deepTask, targetVersion: deepCtx.targetVersion,
		deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	const d1 = await deepService.createRecord(deepCtx, { summary: '周报冲突规则：六月三日版本先列风险。', eventDate: '2026-06-03', scopeType: 'workspace' });
	const d2 = await deepService.createRecord(deepCtx, { summary: '周报冲突规则：六月九日版本只列进展。', eventDate: '2026-06-09', scopeType: 'workspace' });
	await deepService.addRelation(deepCtx, { fromId: d1.record.id, toId: d2.record.id, kind: 'conflict' });
	const deepFiltered = await deepService.search(deepCtx, { mode: 'deep', query: '周报冲突规则', before: '2026-06-04' }, { grant: deepGrant, instruction: '核实' });
	assert.ok(['empty', 'unavailable', 'budget'].includes(deepFiltered.status), JSON.stringify(deepFiltered));
	assert.equal(deepCalls, 0, '冲突过滤后无合格候选不得外发深度模型');
	const deepDb = new DatabaseSync(deepService.dbPath, { readOnly: true });
	assert.equal((deepDb.prepare('SELECT COUNT(*) AS c FROM deep_jobs').get() as { c: number }).c, 0);
	deepDb.close();
});

void test('S4-FIX2-5：深度原文许可持续复核到发送与传输前，并校验收件地址与路由证明', async t => {
	// 审批时允许原文证据，发送前撤回该用途的原文权限：发送前复核必须拒绝且不交付。
	let allowDeepEvidence = true;
	const revokeBeforeSend = await deepSetup(t, {
		records: [{ summary: '周报先列风险，再列进展。', eventDate: '2026-06-03', withReceipt: true }],
		authorizeSource: (_ref, _snapshot, context) => {
			if ((context as { purpose?: string } | undefined)?.purpose === 'deep-evidence') return { allowed: allowDeepEvidence };
			return { allowed: true };
		},
		send: async request => {
			allowDeepEvidence = false;
			await request.beforeSend?.('https://deep.example/v1/messages');
			await request.onTransmission?.('https://deep.example/v1/messages');
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
		},
	});
	const revokeGrant = await revokeBeforeSend.grant({ deepOriginalAuthorized: true });
	const revokeResult = await revokeBeforeSend.service.search(revokeBeforeSend.ctx, { mode: 'deep', query: '周报先列风险' },
		{ grant: revokeGrant, instruction: '核实' });
	assert.ok(['stale', 'denied', 'unavailable'].includes(revokeResult.status), JSON.stringify(revokeResult));
	assert.equal(revokeResult.analysis, null);
	assert.deepEqual(revokeResult.items, []);

	// 传输前撤回同样拒绝。
	let allowDuringTransmission = true;
	const revokeAtTransmission = await deepSetup(t, {
		records: [{ summary: '周报先列风险，再列进展。', eventDate: '2026-06-03', withReceipt: true }],
		authorizeSource: (_ref, _snapshot, context) => {
			if ((context as { purpose?: string } | undefined)?.purpose === 'deep-evidence') return { allowed: allowDuringTransmission };
			return { allowed: true };
		},
		send: async request => {
			await request.beforeSend?.('https://deep.example/v1/messages');
			allowDuringTransmission = false;
			await request.onTransmission?.('https://deep.example/v1/messages');
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
		},
	});
	const transmissionGrant = await revokeAtTransmission.grant({ deepOriginalAuthorized: true });
	const transmissionResult = await revokeAtTransmission.service.search(revokeAtTransmission.ctx, { mode: 'deep', query: '周报先列风险' },
		{ grant: transmissionGrant, instruction: '核实' });
	assert.ok(['stale', 'denied', 'unavailable'].includes(transmissionResult.status), JSON.stringify(transmissionResult));
	assert.equal(transmissionResult.analysis, null);

	// 错误地址摘要与路由摘要不得照常派发。
	let dispatched = 0;
	const badProof = await deepSetup(t, {
		send: async request => {
			await request.beforeSend?.('https://deep.example/v1/messages', '0'.repeat(64), '1'.repeat(64));
			dispatched += 1;
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
		},
	});
	const badProofResult = await badProof.service.search(badProof.ctx, { mode: 'deep', query: '外发周报' },
		{ grant: await badProof.grant(), instruction: '核实' });
	assert.ok(['stale', 'denied', 'unavailable'].includes(badProofResult.status), JSON.stringify(badProofResult));
	assert.equal(dispatched, 0, '地址或路由摘要不一致不得进入派发');
});

void test('S4-FIX2-6：深度以裁减后实际发送材料为唯一快照，裁掉卡片引用无效，遗忘已发送未选卡片使回执失效', async t => {
	// 4 张候选只发 1 张：模型返回被裁掉卡片的编号不得通过核验。
	const longText = '外发周报虚构规则条文用于测试输入预算裁减，包含风险清单与进展说明。';
	const trimmed = await deepSetup(t, {
		limits: { maxInputBytes: Buffer.byteLength(DEEP_SYSTEM_PROMPT, 'utf8') + 700, taskLimit: 2, dailyLimit: 2 },
		records: Array.from({ length: 4 }, (_, index) => ({
			summary: `${index + 1}号 ${longText}${longText}`, eventDate: '2026-06-08',
		})),
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			assert.equal(payload.items.length, 1, '测试夹具应只发送一张卡片');
			const sentId = payload.items[0]!.id;
			const trimmedId = trimmed.records.map(record => record.id).find(id => id !== sentId && true)!;
			// 优先选择一个未进入发送包的真实卡片编号。
			const unsent = trimmed.records.map(record => record.id).find(id => id !== sentId) ?? trimmedId;
			return deepResponse(JSON.stringify({
				selected: [unsent], facts: [{ text: '引用未发送卡片。', ids: [unsent] }], inferences: [], gaps: [], advice: '',
			}));
		},
	});
	const trimmedGrant = await trimmed.grant();
	const trimmedResult = await trimmed.service.search(trimmed.ctx, { mode: 'deep', query: '外发周报' }, { grant: trimmedGrant, instruction: '核实' });
	assert.notEqual(trimmedResult.status, 'ok', JSON.stringify(trimmedResult));
	assert.deepEqual(trimmedResult.items, []);
	assert.equal(trimmedResult.analysis, null);
	assert.equal(JSON.stringify(trimmedResult).includes('外发周报虚构规则条文'), false);

	// 发送两张但只选一张，完成后遗忘另一张已发送卡片：回执投影必须失效且不带事实正文。
	const two = await deepSetup(t, {
		records: [
			{ summary: '外发周报规则甲：只列风险。', eventDate: '2026-06-08' },
			{ summary: '外发周报规则乙：只列进展。', eventDate: '2026-06-09' },
		],
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			assert.equal(payload.items.length, 2);
			return deepResponse(JSON.stringify({
				selected: [payload.items[0]!.id], facts: [{ text: '依据甲卡片得出结论。', ids: [payload.items[0]!.id] }],
				inferences: [], gaps: [], advice: '',
			}));
		},
	});
	const twoGrant = await two.grant();
	const twoResult = await two.service.search(two.ctx, { mode: 'deep', query: '外发周报规则' }, { grant: twoGrant, instruction: '核实' });
	assert.equal(twoResult.status, 'ok', JSON.stringify(twoResult));
	const token = two.service.allocateReceiptToken('SearchMemory');
	await two.service.issueSearchReceipt(two.ctx, token, twoResult, { mode: 'deep', callId: 'call-deep-two' }, { grant: twoGrant, instruction: '核实' });
	const beforeForget = await two.service.projectToolReceipt(two.ctx, { token, tool: 'SearchMemory', grant: twoGrant, instruction: '核实', callId: 'call-deep-two' });
	assert.equal(beforeForget.stale, false);
	const other = two.records.find(record => record.summary.includes('乙'))!;
	await two.service.forgetRecord(two.ctx, { id: other.id, expectedVersion: 1 });
	const afterForget = await two.service.projectToolReceipt(two.ctx, { token, tool: 'SearchMemory', grant: twoGrant, instruction: '核实', callId: 'call-deep-two' });
	assert.equal(afterForget.stale, true, '已发送但未选中的材料失效后不得交付原分析');
	assert.equal(afterForget.content.includes('依据甲卡片得出结论'), false);
});

void test('S4-FIX2-7：任务结束统一释放分析与回执缓存，释放后投影失效且迟到结果不交付', async t => {
	const setup = await deepSetup(t, {
		records: [{ summary: '外发周报只列风险 FIX2-RELEASE-9X。', eventDate: '2026-06-08' }],
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({
				selected: [payload.items[0]!.id], facts: [{ text: '释放后不得保留的分析正文。', ids: [payload.items[0]!.id] }],
				inferences: [], gaps: [], advice: '',
			}));
		},
	});
	const grant = await setup.grant();
	const result = await setup.service.search(setup.ctx, { mode: 'deep', query: '外发周报' }, { grant, instruction: '核实' });
	assert.equal(result.status, 'ok');
	const token = setup.service.allocateReceiptToken('SearchMemory');
	await setup.service.issueSearchReceipt(setup.ctx, token, result, { mode: 'deep', callId: 'call-release-1' }, { grant, instruction: '核实' });
	const before = await setup.service.projectToolReceipt(setup.ctx, { token, tool: 'SearchMemory', grant, instruction: '核实', callId: 'call-release-1' });
	assert.equal(before.stale, false);
	setup.service.releaseDeepTask(setup.ctx);
	const after = await setup.service.projectToolReceipt(setup.ctx, { token, tool: 'SearchMemory', grant, instruction: '核实', callId: 'call-release-1' });
	assert.equal(after.stale, true, '任务结束后不得再从缓存投影完整分析');
	assert.equal(after.content.includes('释放后不得保留的分析正文'), false);
	assert.equal(after.content.includes('FIX2-RELEASE-9X'), false);

	// 并行迟到结果在任务释放后不得成为可投影结果。
	let releaseLate: (() => void) | undefined;
	const late = await deepSetup(t, {
		parallel: true,
		records: [{ summary: '外发周报迟到规则 FIX2-LATE-4Q。', eventDate: '2026-06-08' }],
		send: async request => {
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			await new Promise<void>(resolve => { releaseLate = resolve; });
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			return deepResponse(JSON.stringify({
				selected: [payload.items[0]!.id], facts: [{ text: '迟到事实正文。', ids: [payload.items[0]!.id] }],
				inferences: [], gaps: [], advice: '',
			}));
		},
	});
	const lateGrant = await late.grant();
	const accepted = await late.service.search(late.ctx, { mode: 'deep', query: '外发周报' }, { grant: lateGrant, instruction: '核实', parallelDeep: true });
	assert.equal(accepted.status, 'pending');
	for (let index = 0; index < 100 && !releaseLate; index++) await delay(5);
	late.service.releaseDeepTask(late.ctx);
	releaseLate?.();
	await delay(30);
	const panel = await late.service.getDeepJobResult(late.ctx, accepted.job!);
	assert.ok(panel === undefined || panel.status === 'stale', JSON.stringify(panel));
	assert.equal(panel?.analysis?.facts.some(fact => fact.text.includes('迟到事实正文')) ?? false, false);
});

void test('S4-FIX2-8：未确定派发取消保留额度，已派发读取撤权及时中断等待', async t => {
	// 1) 传输等待派发回调时取消：结果未知必须保留任务/日/月额度；迟到派发不增加次数。
	const vaultQ = await tempVault(t);
	const storeQ = conversationStore(vaultQ);
	const { id: convQ, taskId: taskQ } = await seedConversation(vaultQ, { instruction: '准备外发周报' });
	let sendCount = 0;
	let releaseQ: (() => void) | undefined;
	const serviceQ = makeService(t, vaultQ, {
		conversations: storeQ,
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			limits: { taskLimit: 1, dailyLimit: 1, monthlyLimit: 1, timeoutMs: 5_000 },
			send: async request => {
				sendCount += 1;
				if (sendCount === 1) {
					return await new Promise<ModelResponse>(resolve => {
						releaseQ = () => {
							void request.onDispatch?.('https://deep.example/v1/messages', 0);
							resolve(deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['迟到'], advice: '' })));
						};
					});
				}
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
			},
		},
	});
	await serviceQ.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const ctxQ: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vaultQ }, conversationId: convQ,
		taskId: taskQ, targetVersion: 'tv-fix2-q1', recipient: RECIPIENT,
	};
	const grantQ = await serviceQ.captureGrant(ownerContext(), {
		request: { conversationId: convQ, instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctxQ.workspace!, taskId: taskQ, targetVersion: 'tv-fix2-q1',
		deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	await serviceQ.createRecord(ctxQ, { summary: '外发周报只列风险。', scopeType: 'workspace' });
	const controller = new AbortController();
	const firstPromise = serviceQ.search(ctxQ, { mode: 'deep', query: '外发周报' }, { grant: grantQ, instruction: '核实', signal: controller.signal });
	for (let index = 0; index < 100 && sendCount === 0; index++) await delay(5);
	controller.abort();
	const firstResult = await firstPromise;
	assert.ok(['cancelled', 'stale', 'timeout'].includes(firstResult.status), JSON.stringify(firstResult));
	const secondCtx: MemoryV2Context = { ...ctxQ, taskId: 'task-fix2-q2', targetVersion: 'tv-fix2-q2' };
	const secondGrant = await serviceQ.captureGrant(ownerContext(), {
		request: { conversationId: convQ, instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: secondCtx.workspace!, taskId: secondCtx.taskId, targetVersion: secondCtx.targetVersion,
		deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	const secondResult = await serviceQ.search(secondCtx, { mode: 'deep', query: '外发周报' }, { grant: secondGrant, instruction: '核实' });
	assert.equal(secondResult.status, 'budget', '未知派发状态下取消不得释放额度');
	assert.equal(sendCount, 1);
	releaseQ?.();
	await delay(30);
	assert.equal(sendCount, 1, '迟到派发不能造成第二次发送');

	// 2) 已派发时撤回 read 用途：立即中止在途等待，并保留未知派发额度。
	let abortReceivedAt = 0;
	let lateRResponse: ((value: ModelResponse) => void) | undefined;
	let sendRCalls = 0;
	const vaultR = await tempVault(t);
	const storeR = conversationStore(vaultR);
	const { id: convR, taskId: taskR } = await seedConversation(vaultR, { instruction: '准备外发周报' });
	const serviceR = makeService(t, vaultR, {
		conversations: storeR,
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			limits: { taskLimit: 1, dailyLimit: 1, monthlyLimit: 1, timeoutMs: 5_000 },
			send: async request => {
				sendRCalls += 1;
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				return await new Promise<ModelResponse>(resolve => {
					lateRResponse = value => resolve(value);
					if (request.signal?.aborted) { abortReceivedAt = Date.now(); return; }
					request.signal?.addEventListener('abort', () => {
						abortReceivedAt = Date.now();
					}, { once: true });
				});
			},
		},
	});
	await serviceR.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const ctxR: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vaultR }, conversationId: convR,
		taskId: taskR, targetVersion: 'tv-fix2-r1', recipient: RECIPIENT,
	};
	const grantR = await serviceR.captureGrant(ownerContext(), {
		request: { conversationId: convR, instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctxR.workspace!, taskId: taskR, targetVersion: 'tv-fix2-r1',
		deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	await serviceR.createRecord(ctxR, { summary: '外发周报只列风险。', scopeType: 'workspace' });
	const pendingR = serviceR.search(ctxR, { mode: 'deep', query: '外发周报' }, { grant: grantR, instruction: '核实' });
	pendingR.catch(() => undefined);
	for (let index = 0; index < 100; index++) {
		const jobRows = new DatabaseSync(serviceR.dbPath, { readOnly: true });
		const row = jobRows.prepare('SELECT dispatched, status FROM deep_jobs ORDER BY created_at DESC LIMIT 1').get() as { dispatched?: number; status?: string } | undefined;
		jobRows.close();
		if (row?.dispatched === 1) break;
		await delay(5);
	}
	const revokeStarted = Date.now();
	await serviceR.revokeGrant(ctxR, { grantId: grantR.id, purposes: ['read'], reason: 'read-revoked' });
	const raced = await Promise.race([
		pendingR.then(result => ({ result })),
		delay(180).then(() => ({ timeout: true as const })),
	]);
	assert.equal('timeout' in raced, false, '撤回读取权限必须在迟到响应前中止在途等待');
	assert.ok(abortReceivedAt >= revokeStarted && abortReceivedAt - revokeStarted < 180, `中止耗时 ${abortReceivedAt - revokeStarted}ms`);
	if ('result' in raced) {
		assert.ok(['stale', 'cancelled', 'denied'].includes(raced.result.status), JSON.stringify(raced.result));
		assert.equal(raced.result.analysis, null);
		assert.deepEqual(raced.result.items, []);
	}
	// 迟到响应即使随后到达也不能交付；未知派发额度保持占用。
	lateRResponse?.(deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['迟到'], advice: '' })));
	await delay(20);
	const afterReatke = new DatabaseSync(serviceR.dbPath, { readOnly: true });
	const retained = afterReatke.prepare('SELECT dispatched, status FROM deep_jobs ORDER BY created_at DESC LIMIT 1').get() as { dispatched?: number; status?: string };
	afterReatke.close();
	assert.equal(Number(retained.dispatched), 1);
	assert.notEqual(retained.status, 'delivered');
	const nextCtx: MemoryV2Context = { ...ctxR, taskId: 'task-fix2-r2', targetVersion: 'tv-fix2-r2' };
	const nextGrant = await serviceR.captureGrant(ownerContext(), {
		request: { conversationId: convR, instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: nextCtx.workspace!, taskId: nextCtx.taskId, targetVersion: nextCtx.targetVersion,
		deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	const blockedR = await serviceR.search(nextCtx, { mode: 'deep', query: '外发周报' }, { grant: nextGrant, instruction: '核实' });
	assert.equal(blockedR.status, 'budget', '撤权中止的未知派发仍保留额度');
	assert.equal(sendRCalls, 1);
});

void test('S4-FIX2-9：回执严格核对调用/授权/模板/别名，分段重组校验唯一性总数与单段容量', async t => {
	const { vault, service, ctx, grant } = await writeSetup(t);
	const created = await service.createRecord(ctx, { summary: '回执严格绑定规则：先列风险。', scopeType: 'workspace' });
	const result = await service.search(ctx, { query: '回执严格绑定规则' }, { grant, instruction: '查询' });
	assert.equal(result.status, 'ok');
	const token = service.allocateReceiptToken('SearchMemory');
	const descriptor = await service.issueSearchReceipt(ctx, token, result, { mode: 'fast', callId: 'call-strict-1' }, { grant, instruction: '查询' });
	const reopened = makeService(t, vault);
	const ok = await reopened.projectToolReceipt(ctx, { token, tool: 'SearchMemory', saved: descriptor, grant, instruction: '查询', callId: 'call-strict-1' });
	assert.equal(ok.stale, false, '正确绑定在重启后仍可恢复');

	type SearchSaved = Extract<SavedMemoryV2Receipt, { tool: 'SearchMemory' }>;
	const clone = (): SearchSaved => JSON.parse(JSON.stringify(descriptor)) as SearchSaved;
	const projectTampered = (saved: SavedMemoryV2Receipt, callId = 'call-strict-1') =>
		reopened.projectToolReceipt(ctx, { token, tool: 'SearchMemory', saved, grant, instruction: '查询', callId });

	const noCallId = clone();
	delete noCallId.callId;
	delete noCallId.binding!.callId;
	assert.equal((await projectTampered(noCallId)).stale, true, '缺少调用号不得恢复');
	const noOuterCallId = clone();
	delete noOuterCallId.callId;
	assert.equal((await projectTampered(noOuterCallId)).stale, true, '缺少外层调用号不得恢复');
	const noTemplate = clone();
	delete noTemplate.binding!.templateVersion;
	assert.equal((await projectTampered(noTemplate)).stale, true, '缺少模板版本不得恢复');
	const mismatchCall = clone();
	mismatchCall.binding!.callId = 'call-other-inner';
	assert.equal((await projectTampered(mismatchCall)).stale, true, '绑定内外调用号不一致不得恢复');
	const noGrant = clone();
	delete noGrant.binding!.grantId;
	assert.equal((await projectTampered(noGrant)).stale, true, '缺少授权绑定不得恢复');
	const aliasTampered = clone();
	aliasTampered.items[0]!.alias = 'M-TAMPERED';
	const aliasResult = await projectTampered(aliasTampered);
	assert.equal(aliasResult.stale, true, '替换卡片别名不得恢复');
	assert.equal(aliasResult.content.includes(created.record.summary), false);

	// 分段：20 条大引用跨段重复一张（20 条 19 唯一）或增加一张（21 条）整份失效。
	const bigFingerprints = Array.from({ length: 300 }, (_, index) => index.toString(16).padStart(64, '0'));
	const huge: SavedMemoryV2Receipt = {
		version: 1, tool: 'SearchMemory', token: 'r_huge_fix2', mode: 'fast', status: 'ok',
		items: Array.from({ length: 20 }, (_, item) => ({
			alias: `H-${item}`, recordId: `H-${item}`, version: 1, scope: 'workspace' as const, sourceFingerprints: bigFingerprints,
		})),
	};
	const parts = serializeMemoryV2ReceiptParts([huge], 10);
	assert.ok(parts.length > 1);
	assert.equal(allMemoryV2ReceiptsAt(parts).get('r_huge_fix2')?.tool, 'SearchMemory');
	const partsClone = (): SavedMemoryV2ReceiptsDelivery[] => JSON.parse(JSON.stringify(parts)) as SavedMemoryV2ReceiptsDelivery[];
	const duplicated = partsClone();
	const firstPart = duplicated[0]!;
	const lastPart = duplicated.at(-1)!;
	const firstItem = firstPart.receipts[0]!;
	assert.equal(firstItem.tool, 'SearchMemory');
	const firstSearchItem = (firstItem.tool === 'SearchMemory' ? firstItem : assert.fail('分段回执必须是搜索回执')).items[0]!;
	const lastReceipt = lastPart.receipts[0] as Extract<SavedMemoryV2Receipt, { tool: 'SearchMemory' }>;
	const lastIndex = lastReceipt.items.length - 1;
	lastReceipt.items[lastIndex] = { ...firstSearchItem };
	const mergedDup = allMemoryV2ReceiptsAt(duplicated);
	assert.equal(mergedDup.has('r_huge_fix2'), false, '跨段重复卡片必须整份失效');
	assert.equal(latestMemoryV2ReceiptsGroup(duplicated).length, 0);

	const extra = partsClone();
	const extraReceipt = extra[0]!.receipts[0] as Extract<SavedMemoryV2Receipt, { tool: 'SearchMemory' }>;
	extraReceipt.items.push({ ...extraReceipt.items[0]!, alias: 'H-extra', recordId: 'H-extra' });
	const mergedExtra = allMemoryV2ReceiptsAt(extra);
	assert.equal(mergedExtra.has('r_huge_fix2'), false, '重组超过 20 条必须整份失效');
	assert.equal(latestMemoryV2ReceiptsGroup(extra).length, 0);

	// 手工构造超 60 KiB 单段。
	const oversizedReceipt: SavedMemoryV2Receipt = {
		version: 1, tool: 'SearchMemory', token: 'r_oversized', mode: 'fast', status: 'ok',
		items: [{ alias: 'H-0', recordId: 'H-0', version: 1, scope: 'workspace', sourceFingerprints: Array.from({ length: 6200 }, (_, index) => index.toString(16).padStart(64, '0')) }],
	};
	const oversizedPart = {
		kind: 'memory-v2-receipts', after: 1, version: 1, group: 'g-oversized', part: 0, count: 1,
		receipts: [oversizedReceipt],
	} as SavedMemoryV2ReceiptsDelivery;
	assert.ok(Buffer.byteLength(JSON.stringify(oversizedPart), 'utf8') > 60 * 1024);
	assert.equal(isSavedMemoryV2ReceiptsDelivery(oversizedPart), false, '超过单段容量必须拒绝');
	assert.equal(latestMemoryV2ReceiptsGroup([oversizedPart]).length, 0);
});
