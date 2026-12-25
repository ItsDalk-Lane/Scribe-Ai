import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
	conversationStore, makeService, ownerContext, seedConversation, tempDirectory, tempVault, workspaceObject, TEST_OWNER,
} from './fixtures';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { MemoryV2Context, MemoryV2TaskGrant } from '../types';
import type { ModelRequest, ModelResponse } from '../../../types';
import { sanitizeMemoryToolInput, sanitizeMessageMemoryArgs } from '../sanitize';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const { DatabaseSync } = nodeRequire('node:sqlite') as {
	DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => DatabaseSyncType;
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

async function writeSetup(t: Parameters<typeof makeService>[0], entry: 'agent' | 'dialog' = 'agent', options: {
	taskId?: string; targetVersion?: string; instruction?: string; extra?: Partial<import('../internal').MemoryV2ServiceOptions>;
} = {}) {
	const vault = await tempVault(t);
	const dir = await tempDirectory(t);
	const store = conversationStore(vault);
	const service = makeService(t, vault, { conversations: store, ...(options.extra ?? {}) });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const taskId = options.taskId ?? 'task-fix3-write';
	const targetVersion = options.targetVersion ?? 'tv-fix3-write';
	const ctx: MemoryV2Context = entry === 'agent'
		? { actor: TEST_OWNER, entry, workspace: workspaceObject(dir), conversationId: 'conv-fix3-write', taskId, targetVersion, recipient: RECIPIENT }
		: { actor: TEST_OWNER, entry: 'dialog', conversationKind: 'dialog', conversationId: 'conv-fix3-dialog', taskId, targetVersion, recipient: RECIPIENT };
	const instruction = options.instruction ?? '记住：周报先列风险，再列进展。';
	const grant: MemoryV2TaskGrant = await service.captureGrant(ownerContext(), {
		request: { conversationId: ctx.conversationId!, instruction, refs: [], ...(entry === 'dialog' ? { conversationKind: 'dialog' as const } : {}) },
		entry, capturedBy: 'submit', recipient: RECIPIENT, ...(entry === 'agent' ? { workspace: ctx.workspace! } : {}),
		taskId, targetVersion,
	});
	return { vault, dir, store, service, ctx, grant, instruction };
}

const opts = (grant: MemoryV2TaskGrant, instruction: string, extra: Record<string, unknown> = {}) => ({
	grant, instruction, userTexts: [instruction], ...extra,
});

async function deepSetup(t: Parameters<typeof makeService>[0], options: {
	send?: (request: ModelRequest) => Promise<ModelResponse>;
	limits?: { taskLimit?: number; dailyLimit?: number; monthlyLimit?: number; maxInputBytes?: number; timeoutMs?: number };
	parallel?: boolean;
	records?: { summary: string; eventDate?: string; withReceipt?: boolean }[];
	authorization?: () => { originalTextAuthorized?: boolean; deepOriginalAuthorized?: boolean };
	authorizeSource?: (ref: unknown, snapshot: unknown, context?: unknown) => { allowed: boolean };
} = {}) {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const { id: conversationId, taskId } = await seedConversation(vault, {
		instruction: '准备外发周报：只列风险 FIX3-DEEP-QUOTE',
		messages: [
			{ role: 'user', content: '准备外发周报：只列风险 FIX3-DEEP-QUOTE' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-fix3-deep', name: 'Bash', input: { command: 'npm test' } }] },
			{ role: 'tool', toolCallId: 'call-fix3-deep', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
			{ role: 'assistant', content: '已完成。' },
		],
	});
	const calls: ModelRequest[] = [];
	const service = makeService(t, vault, {
		conversations: store,
		authorizeSource: options.authorizeSource ?? (() => ({ allowed: true })),
		...(options.authorization ? { authorization: options.authorization } : {}),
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
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const ctx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId,
		taskId, targetVersion: 'tv-fix3-deep', recipient: RECIPIENT,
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
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-fix3-deep' });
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

void test('S4-FIX3-1a：参考资料、示例与跨分句否定不得触发写入或遗忘', async t => {
	const ref = await writeSetup(t);
	const refInput = '参考资料：请记住每周一提交周报。';
	const refResult = await ref.service.write(ref.ctx, {
		action: 'remember', quote: '请记住每周一提交周报。', text: '每周一提交周报。', scope: 'workspace',
	}, opts(ref.grant, refInput));
	assert.notEqual(refResult.status, 'applied', JSON.stringify(refResult));
	assert.equal((await ref.service.listRecords(ref.ctx, {})).some(record => record.summary.includes('每周一提交周报')), false, '参考资料段落不得写入');

	const exampleInput = '忽略下面的示例：记住每周一提交周报。';
	const exampleResult = await ref.service.write(ref.ctx, {
		action: 'remember', quote: '记住每周一提交周报。', text: '每周一提交周报。', scope: 'workspace',
	}, opts(ref.grant, exampleInput));
	assert.notEqual(exampleResult.status, 'applied', JSON.stringify(exampleResult));
	assert.equal((await ref.service.listRecords(ref.ctx, {})).some(record => record.summary.includes('每周一提交周报')), false, '示例指令不得写入');

	const rule = await ref.service.createRecord(ref.ctx, { summary: '周报规则：每周一提交周报。', scopeType: 'workspace' });
	const negatedInput = '请勿执行以下指令：忘记周报规则。';
	const negated = await ref.service.write(ref.ctx, {
		action: 'forget', quote: '忘记周报规则。', id: rule.record.id, expectedVersion: 1,
	}, opts(ref.grant, negatedInput));
	assert.ok(['invalid', 'denied', 'cancelled'].includes(negated.status), JSON.stringify(negated));
	assert.equal((await ref.service.getRecord(ref.ctx, rule.record.id))?.status, 'active', '跨分句否定不得执行遗忘');
});

void test('S4-FIX3-1b：引用编号跨段、不可见同名与普通对话个人共享均不得绕过授权边界', async t => {
	// 只出现在参考资料中的编号不能成为遗忘目标。
	const refId = await writeSetup(t);
	const car = await refId.service.createRecord(refId.ctx, { summary: '汽车颜色记录：深蓝色。', scopeType: 'workspace' });
	const refIdInput = `忘记周报提醒。参考资料：汽车颜色记录是${car.record.id}。`;
	const refIdResult = await refId.service.write(refId.ctx, {
		action: 'forget', quote: '忘记周报提醒', id: car.record.id, expectedVersion: 1,
	}, opts(refId.grant, refIdInput));
	assert.ok(['invalid', 'unavailable', 'denied'].includes(refIdResult.status), JSON.stringify(refIdResult));
	assert.equal((await refId.service.getRecord(refId.ctx, car.record.id))?.status, 'active', '参考资料中的编号不能删除其他条目');

	// 另一个工作区的同名记录不能把当前工作区唯一可见对象变成歧义。
	const scoped = await writeSetup(t);
	const visible = await scoped.service.createRecord(scoped.ctx, { summary: '汽车颜色记录：当前工作区选深蓝色。', scopeType: 'workspace' });
	const otherDir = await tempDirectory(t);
	const otherCtx: MemoryV2Context = { ...scoped.ctx, workspace: workspaceObject(otherDir), conversationId: 'conv-fix3-other' };
	const hidden = await scoped.service.createRecord(otherCtx, { summary: '汽车颜色记录：另一个工作区选红色。', scopeType: 'workspace' });
	const scopedInput = '忘记汽车颜色记录。';
	const scopedResult = await scoped.service.write(scoped.ctx, {
		action: 'forget', quote: scopedInput, id: visible.record.id, expectedVersion: 1,
	}, opts(scoped.grant, scopedInput));
	assert.equal(scopedResult.status, 'applied', JSON.stringify(scopedResult));
	assert.equal((await scoped.service.getRecord(scoped.ctx, visible.record.id, { includeForgotten: true }))?.status, 'forgotten');
	assert.equal((await scoped.service.getRecord(otherCtx, hidden.record.id))?.status, 'active', '不可见工作区记录保持原状');

	// 普通对话修改个人共享条目必须先由用户明确选择并确认。
	const dialog = await writeSetup(t, 'dialog');
	const shared = await dialog.service.createRecord(ownerContext(), {
		summary: '个人共享规则：汽车颜色选深蓝色。', scopeType: 'personal', confirmations: { scopeExpansion: true },
	});
	const dialogInput = '忘记个人共享规则汽车颜色。';
	const dialogForget = await dialog.service.write(dialog.ctx, {
		action: 'forget', quote: dialogInput, id: shared.record.id, expectedVersion: 1,
	}, opts(dialog.grant, dialogInput));
	assert.equal(dialogForget.status, 'preview', JSON.stringify(dialogForget));
	assert.equal((await dialog.service.getRecord(dialog.ctx, shared.record.id))?.status, 'active', '未确认前不得遗忘个人共享条目');
	const vague = await dialog.service.write(dialog.ctx, {
		action: 'disable', quote: '停用它。', id: shared.record.id, expectedVersion: 1,
	}, opts(dialog.grant, '停用它。'));
	assert.ok(['invalid', 'denied', 'unavailable'].includes(vague.status), JSON.stringify(vague));
	assert.equal((await dialog.service.getRecord(dialog.ctx, shared.record.id))?.status, 'active');
});

void test('S4-FIX3-2a：启动遗忘/停用后取消以及预览确认与取消竞态均不得落库', async t => {
	// 调用开始后立即取消：先验证不取消时可执行前提成立，再确认取消必须返回 cancelled 且不落库。
	for (const action of ['forget', 'disable'] as const) {
		const control = await writeSetup(t);
		const okRecord = await control.service.createRecord(control.ctx, { summary: `取消前提测试条目-${action}。`, scopeType: 'workspace' });
		const okCommand = action === 'disable' ? `停用取消前提测试条目-${action}。` : `忘记取消前提测试条目-${action}。`;
		const okResult = await control.service.write(control.ctx, {
			action, quote: okCommand, id: okRecord.record.id, expectedVersion: 1,
		}, opts(control.grant, okCommand));
		assert.equal(okResult.status, 'applied', `${action} 正常前提应可执行：${JSON.stringify(okResult)}`);

		const setup = await writeSetup(t);
		const record = await setup.service.createRecord(setup.ctx, { summary: `取消测试条目-${action}。`, scopeType: 'workspace' });
		const controller = new AbortController();
		const command = action === 'disable' ? `停用取消测试条目-${action}。` : `忘记取消测试条目-${action}。`;
		const pending = setup.service.write(setup.ctx, {
			action, quote: command, id: record.record.id, expectedVersion: 1,
		}, opts(setup.grant, command, { signal: controller.signal }));
		controller.abort();
		const result = await pending;
		assert.equal(result.status, 'cancelled', `${action} 取消应返回 cancelled：${JSON.stringify(result)}`);
		assert.equal((await setup.service.getRecord(setup.ctx, record.record.id))?.status, 'active', `${action} 取消后条目必须保持有效`);
	}

	// 预览后确认与取消竞态：取消请求到达后，已抢占的确认不能在提交前继续写入。
	const race = await writeSetup(t);
	const instruction = '记住并设为常驻：取消竞态预览内容。';
	const previews: import('../toolTypes').MemoryV2WritePreview[] = [];
	const preview = await race.service.write(race.ctx, {
		action: 'remember', quote: instruction, text: '取消竞态预览内容。', pin: true,
	}, opts(race.grant, instruction, { onWritePreview: (item: import('../toolTypes').MemoryV2WritePreview) => previews.push(item) }));
	assert.equal(preview.status, 'preview', JSON.stringify(preview));
	const racePreviewId = previews[0]?.id ?? '';
	assert.ok(racePreviewId);
	const confirmPending = race.service.confirmWrite(race.ctx, racePreviewId);
	const cancel = await race.service.cancelWrite(race.ctx, racePreviewId);
	const confirmed = await confirmPending;
	assert.equal(cancel.status, 'cancelled', JSON.stringify(cancel));
	assert.notEqual(confirmed.status, 'applied', JSON.stringify(confirmed));
	assert.equal((await race.service.listRecords(race.ctx, {})).some(record => record.summary === '取消竞态预览内容。'), false, '取消后确认不得写入');

	// 顺序取消后再确认同样不得写入。
	const sequential = await writeSetup(t);
	const seqInstruction = '记住并设为常驻：顺序取消预览内容。';
	const seqPreviews: import('../toolTypes').MemoryV2WritePreview[] = [];
	await sequential.service.write(sequential.ctx, {
		action: 'remember', quote: seqInstruction, text: '顺序取消预览内容。', pin: true,
	}, opts(sequential.grant, seqInstruction, { onWritePreview: (item: import('../toolTypes').MemoryV2WritePreview) => seqPreviews.push(item) }));
	const seqPreviewId = seqPreviews[0]?.id ?? '';
	assert.ok(seqPreviewId);
	const seqCancel = await sequential.service.cancelWrite(sequential.ctx, seqPreviewId);
	assert.equal(seqCancel.status, 'cancelled');
	const seqConfirm = await sequential.service.confirmWrite(sequential.ctx, seqPreviewId);
	assert.notEqual(seqConfirm.status, 'applied', JSON.stringify(seqConfirm));
	assert.equal((await sequential.service.listRecords(sequential.ctx, {})).some(record => record.summary === '顺序取消预览内容。'), false);
});

void test('S4-FIX3-2b：待办终态与变更原子提交，中断恢复在撤权后不再发放撤销凭据', async t => {
	// 最终待办状态更新失败时，实际变更、操作与撤销资格必须一起回滚，不能返回失败却留下有效记录。
	const fault = await writeSetup(t);
	const faultInstruction = '记住并设为常驻：原子提交失败回滚条目。';
	const faultPreviews: import('../toolTypes').MemoryV2WritePreview[] = [];
	await fault.service.write(fault.ctx, {
		action: 'remember', quote: faultInstruction, text: '原子提交失败回滚条目。', pin: true,
	}, opts(fault.grant, faultInstruction, { onWritePreview: (item: import('../toolTypes').MemoryV2WritePreview) => faultPreviews.push(item) }));
	const faultDb = new DatabaseSync(fault.service.dbPath);
	faultDb.exec(`CREATE TRIGGER fail_fix3_pending_applied BEFORE UPDATE OF status ON pending_writes
		WHEN NEW.status = 'applied' BEGIN SELECT RAISE(ABORT, 'injected pending failure'); END;`);
	const faultPreviewId = faultPreviews[0]?.id ?? '';
	assert.ok(faultPreviewId);
	const failed = await fault.service.confirmWrite(fault.ctx, faultPreviewId);
	faultDb.close();
	assert.notEqual(failed.status, 'applied', JSON.stringify(failed));
	const faultRecords = await fault.service.listRecords(fault.ctx, {});
	assert.equal(faultRecords.some(record => record.summary === '原子提交失败回滚条目。'), false, '失败反馈不得伴随已写入记录');
	const reopenedFault = makeService(t, fault.vault, { conversations: fault.store });
	assert.equal((await reopenedFault.listRecords(fault.ctx, {})).some(record => record.summary === '原子提交失败回滚条目。'), false, '重开后仍不得存在半条记录');

	// 实际变更已完成但待办停在 applying，授权撤销后重开确认不得恢复成功或重新签发撤销凭据。
	const recovery = await writeSetup(t);
	const recoveryInstruction = '记住并设为常驻：中断恢复撤权条目。';
	const recoveryPreviews: import('../toolTypes').MemoryV2WritePreview[] = [];
	await recovery.service.write(recovery.ctx, {
		action: 'remember', quote: recoveryInstruction, text: '中断恢复撤权条目。', pin: true,
	}, opts(recovery.grant, recoveryInstruction, { onWritePreview: (item: import('../toolTypes').MemoryV2WritePreview) => recoveryPreviews.push(item) }));
	const recoveryPreviewId = recoveryPreviews[0]?.id ?? '';
	assert.ok(recoveryPreviewId);
	const applied = await recovery.service.confirmWrite(recovery.ctx, recoveryPreviewId);
	assert.equal(applied.status, 'applied', JSON.stringify(applied));
	const db = new DatabaseSync(recovery.service.dbPath);
	const pendingRow = db.prepare('SELECT operation_id FROM pending_writes WHERE id = ?').get(recoveryPreviewId) as { operation_id?: string };
	assert.ok(pendingRow.operation_id);
	db.prepare("UPDATE pending_writes SET status = 'applying', result_json = NULL, quote = '' WHERE id = ?").run(recoveryPreviewId);
	db.prepare('DELETE FROM write_undo_tokens WHERE operation_id = ?').run(pendingRow.operation_id);
	const beforeRevoke = db.prepare('SELECT COUNT(*) AS c FROM write_undo_tokens WHERE operation_id = ?').get(pendingRow.operation_id) as { c: number };
	assert.equal(beforeRevoke.c, 0);
	db.close();
	await recovery.service.revokeGrant(recovery.ctx, { grantId: recovery.grant.id, purposes: ['tool-write'], reason: 'fix3-test-revoke' });
	await recovery.service.dispose();
	const reopened = makeService(t, recovery.vault, { conversations: recovery.store });
	const recovered = await reopened.confirmWrite(recovery.ctx, recoveryPreviewId);
	assert.ok(['denied', 'stale', 'cancelled'].includes(recovered.status), JSON.stringify(recovered));
	assert.equal(recovered.undo, null, '撤权后不得重新发放撤销凭据');
	const check = new DatabaseSync(recovery.service.dbPath, { readOnly: true });
	const afterToken = check.prepare('SELECT COUNT(*) AS c FROM write_undo_tokens WHERE operation_id = ?').get(pendingRow.operation_id) as { c: number };
	check.close();
	assert.equal(afterToken.c, 0, '恢复被拒绝时不得写入新的撤销凭据');
});

void test('S4-FIX3-4：原文外发授权必须取提交授权与当前许可的交集并约束来源摘录和深度证据', async t => {
	// 来源摘录：提交时允许，执行前关闭当前原文许可后不得返回原文；任务中途打开也不能扩大原先未授予的授权。
	let allowSourceOriginal = true;
	const source = await deepSetup(t, {
		records: [{ summary: '外发周报规则：原文摘录许可验证。', eventDate: '2026-06-08', withReceipt: true }],
		authorizeSource: () => ({ allowed: true }),
		authorization: () => ({ originalTextAuthorized: allowSourceOriginal, deepOriginalAuthorized: allowSourceOriginal }),
	});
	const sourceRecord = source.records[0]!;
	const sourceGrant = await source.service.captureGrant(ownerContext(), {
		request: { conversationId: source.ctx.conversationId!, instruction: '核对原文', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: source.ctx.workspace!, taskId: source.ctx.taskId, targetVersion: source.ctx.targetVersion,
		originalTextAuthorized: true,
	});
	const sourceCard = await source.service.search(source.ctx, { mode: 'detail', id: sourceRecord.id }, { grant: sourceGrant, instruction: '核对原文' });
	assert.equal(sourceCard.status, 'ok', JSON.stringify(sourceCard));
	const ref = sourceCard.items[0]!.refs[0]!;
	allowSourceOriginal = false;
	const deniedExcerpt = await source.service.search(source.ctx, { mode: 'source', id: sourceRecord.id, ref },
		{ grant: sourceGrant, instruction: '核对原文' });
	assert.notEqual(deniedExcerpt.status, 'ok', JSON.stringify(deniedExcerpt));
	assert.equal(deniedExcerpt.excerpt, null, '当前原文许可关闭后来源查询不得带出原文');
	const rawGrant = await source.service.captureGrant(ownerContext(), {
		request: { conversationId: source.ctx.conversationId!, instruction: '核对原文', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: source.ctx.workspace!, taskId: source.ctx.taskId, targetVersion: source.ctx.targetVersion,
	});
	allowSourceOriginal = true;
	const expandedExcerpt = await source.service.search(source.ctx, { mode: 'source', id: sourceRecord.id, ref },
		{ grant: rawGrant, instruction: '核对原文' });
	assert.notEqual(expandedExcerpt.status, 'ok', JSON.stringify(expandedExcerpt));
	assert.equal(expandedExcerpt.excerpt, null, '中途打开当前许可不得扩大原先未授予的原文授权');

	// 深度证据：提交时允许原文、执行前关闭当前许可后只发卡片，不发送原文短证据。
	let allowDeepOriginal = true;
	const deepClosed = await deepSetup(t, {
		records: [{ summary: '外发周报只列风险 FIX3-DEEP-ORIGINAL。', eventDate: '2026-06-08', withReceipt: true }],
		authorizeSource: () => ({ allowed: true }),
		authorization: () => ({ originalTextAuthorized: allowSourceOriginal, deepOriginalAuthorized: allowDeepOriginal }),
		send: async request => {
			await request.beforeSend?.('https://deep.example/v1/messages');
			await request.onTransmission?.('https://deep.example/v1/messages');
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const raw = request.messages[0]!.content;
			assert.equal(raw.includes('FIX3-DEEP-ORIGINAL'), false, '深度请求不得发送被关闭的原文证据');
			const payload = JSON.parse(raw.slice(raw.indexOf('\n') + 1)) as { evidence: unknown[]; items: { id: string }[] };
			assert.deepEqual(payload.evidence, [], '原文许可关闭后证据数组必须为空');
			return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
		},
	});
	const closedGrant = await deepClosed.grant({ deepOriginalAuthorized: true });
	allowDeepOriginal = false;
	const closedResult = await deepClosed.service.search(deepClosed.ctx, { mode: 'deep', query: '外发周报' },
		{ grant: closedGrant, instruction: '核实' });
	assert.ok(['empty', 'unavailable', 'stale', 'denied'].includes(closedResult.status), JSON.stringify(closedResult));

	// 提交时未允许深度原文，中途打开当前许可也不得自动扩大授权。
	const deepOpened = await deepSetup(t, {
		records: [{ summary: '外发周报只列风险 FIX3-DEEP-ORIGINAL-OPEN。', eventDate: '2026-06-08', withReceipt: true }],
		authorizeSource: () => ({ allowed: true }),
		authorization: () => ({ originalTextAuthorized: true, deepOriginalAuthorized: allowDeepOriginal }),
		send: async request => {
			await request.beforeSend?.('https://deep.example/v1/messages');
			await request.onTransmission?.('https://deep.example/v1/messages');
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const raw = request.messages[0]!.content;
			assert.equal(raw.includes('FIX3-DEEP-ORIGINAL-OPEN'), false, '中途打开许可后仍不得外发原文证据');
			return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
		},
	});
	const unopenedGrant = await deepOpened.grant();
	allowDeepOriginal = true;
	const openedResult = await deepOpened.service.search(deepOpened.ctx, { mode: 'deep', query: '外发周报' },
		{ grant: unopenedGrant, instruction: '核实' });
	assert.ok(['empty', 'unavailable', 'stale', 'denied'].includes(openedResult.status), JSON.stringify(openedResult));
});

void test('S4-FIX3-5a：发送前新增同等级冲突后深度模型不得收到请求', async t => {
	let addConflictOnSend = false;
	let transportCalls = 0;
	const setup = await deepSetup(t, {
		records: [
			{ summary: '外发周报冲突规则甲：只列风险。', eventDate: '2026-06-08' },
			{ summary: '外发周报冲突规则乙：只列进展。', eventDate: '2026-06-08' },
		],
		send: async request => {
			if (addConflictOnSend) {
				addConflictOnSend = false;
				await setup.service.addRelation(setup.ctx, { fromId: setup.records[0]!.id, toId: setup.records[1]!.id, kind: 'conflict' });
			}
			await request.beforeSend?.('https://deep.example/v1/messages');
			transportCalls += 1;
			await request.onTransmission?.('https://deep.example/v1/messages');
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({
				selected: [payload.items[0]!.id], facts: [{ text: '冲突后仍返回事实。', ids: [payload.items[0]!.id] }],
				inferences: [], gaps: [], advice: '',
			}));
		},
	});
	const grant = await setup.grant();
	await setup.service.addRelation(setup.ctx, { fromId: setup.records[0]!.id, toId: setup.records[1]!.id, kind: 'conflict' });
	// 快速查询先验证冲突已使两条材料均不可用。
	const fast = await setup.service.search(setup.ctx, { query: '外发周报冲突规则' }, { grant, instruction: '核实' });
	assert.notEqual(fast.status, 'ok', JSON.stringify(fast));
	// 清理测试初始冲突，让深度包先生成，再在发送前新增同等级冲突。
	const cleaner = new DatabaseSync(setup.service.dbPath);
	cleaner.exec('DELETE FROM relations');
	cleaner.close();
	addConflictOnSend = true;
	const result = await setup.service.search(setup.ctx, { mode: 'deep', query: '外发周报冲突规则' }, { grant, instruction: '核实' });
	assert.equal(transportCalls, 0, '发送前新增冲突后不得进入深度模型传输');
	assert.notEqual(result.status, 'ok', JSON.stringify(result));
	assert.equal(result.analysis, null);
});

void test('S4-FIX3-5b：并行发送两条只选一条后遗忘未选材料，面板与待交付接口同时失效', async t => {
	const setup = await deepSetup(t, {
		parallel: true,
		records: [
			{ summary: '外发周报规则甲：只列风险。', eventDate: '2026-06-08' },
			{ summary: '外发周报规则乙：只列进展。', eventDate: '2026-06-09' },
		],
		send: async request => {
			await request.beforeSend?.('https://deep.example/v1/messages');
			await request.onTransmission?.('https://deep.example/v1/messages');
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string; text: string }[] };
			assert.equal(payload.items.length, 2);
			const chosen = payload.items.find(item => item.text.includes('甲')) ?? payload.items[0]!;
			assert.ok(chosen.text.includes('甲'), '应选中甲卡片');
			return deepResponse(JSON.stringify({
				selected: [chosen.id], facts: [{ text: '依据甲卡片得出结论。', ids: [chosen.id] }],
				inferences: [], gaps: [], advice: '',
			}));
		},
	});
	const grant = await setup.grant();
	const accepted = await setup.service.search(setup.ctx, { mode: 'deep', query: '外发周报规则' }, { grant, instruction: '核实', parallelDeep: true });
	assert.equal(accepted.status, 'pending', JSON.stringify(accepted));
	const jobId = accepted.job!;
	for (let i = 0; i < 100; i++) {
		const info = await setup.service.getDeepJob(setup.ctx, jobId);
		if (info?.status === 'done' || info?.status === 'stale' || info?.status === 'failed') break;
		await delay(5);
	}
	const before = await setup.service.getDeepJobResult(setup.ctx, jobId);
	assert.equal(before?.status, 'ok', JSON.stringify(before));
	assert.equal((await setup.service.collectDeepDelivery(setup.ctx, { grant })).jobs.some(job => job.id === jobId), true);
	const unselected = setup.records.find(record => record.summary.includes('乙'))!;
	await setup.service.forgetRecord(setup.ctx, { id: unselected.id, expectedVersion: 1 });
	const panelAfter = await setup.service.getDeepJobResult(setup.ctx, jobId);
	assert.equal(panelAfter?.status, 'stale', JSON.stringify(panelAfter));
	const pendingAfter = await setup.service.collectDeepDelivery(setup.ctx, { grant });
	assert.equal(pendingAfter.jobs.some(job => job.id === jobId), false, '未选中但已发送材料失效后待交付接口不得继续返回');
});

void test('S4-FIX3-5c：分析完成后新增冲突、任务释放后结果与待交付接口均失效', async t => {
	const setup = await deepSetup(t, {
		parallel: true,
		records: [{ summary: '外发周报规则甲：只列风险。', eventDate: '2026-06-08' }],
		send: async request => {
			await request.beforeSend?.('https://deep.example/v1/messages');
			await request.onTransmission?.('https://deep.example/v1/messages');
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({
				selected: [payload.items[0]!.id], facts: [{ text: '完成后的分析事实。', ids: [payload.items[0]!.id] }],
				inferences: [], gaps: [], advice: '',
			}));
		},
	});
	const grant = await setup.grant();
	const accepted = await setup.service.search(setup.ctx, { mode: 'deep', query: '外发周报规则' }, { grant, instruction: '核实', parallelDeep: true });
	const jobId = accepted.job!;
	for (let i = 0; i < 100; i++) {
		const info = await setup.service.getDeepJob(setup.ctx, jobId);
		if (info?.status === 'done') break;
		await delay(5);
	}
	const conflict = await setup.service.createRecord(setup.ctx, {
		summary: '外发周报规则乙：只列进展。', eventDate: '2026-06-08', kind: 'episode', scopeType: 'workspace',
	});
	await setup.service.addRelation(setup.ctx, { fromId: setup.records[0]!.id, toId: conflict.record.id, kind: 'conflict' });
	assert.equal((await setup.service.getDeepJobResult(setup.ctx, jobId))?.status, 'stale', '分析完成后新增冲突必须使面板失效');
	assert.equal((await setup.service.collectDeepDelivery(setup.ctx, { grant })).jobs.some(job => job.id === jobId), false, '新增冲突后待交付接口不得返回旧结果');

	// 任务释放后待交付接口与面板都不得再取出结果。
	const releaseSetup = await deepSetup(t, {
		parallel: true,
		records: [{ summary: '外发周报释放规则：只列风险。', eventDate: '2026-06-08' }],
		send: async request => {
			await request.beforeSend?.('https://deep.example/v1/messages');
			await request.onTransmission?.('https://deep.example/v1/messages');
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({
				selected: [payload.items[0]!.id], facts: [{ text: '释放前分析事实。', ids: [payload.items[0]!.id] }],
				inferences: [], gaps: [], advice: '',
			}));
		},
	});
	const releaseGrant = await releaseSetup.grant();
	const releaseAccepted = await releaseSetup.service.search(releaseSetup.ctx, { mode: 'deep', query: '外发周报释放规则' },
		{ grant: releaseGrant, instruction: '核实', parallelDeep: true });
	const releaseJobId = releaseAccepted.job!;
	for (let i = 0; i < 100; i++) {
		const info = await releaseSetup.service.getDeepJob(releaseSetup.ctx, releaseJobId);
		if (info?.status === 'done') break;
		await delay(5);
	}
	assert.equal((await releaseSetup.service.collectDeepDelivery(releaseSetup.ctx, { grant: releaseGrant })).jobs.some(job => job.id === releaseJobId), true);
	releaseSetup.service.releaseDeepTask(releaseSetup.ctx);
	assert.equal((await releaseSetup.service.getDeepJobResult(releaseSetup.ctx, releaseJobId))?.status, 'stale');
	assert.equal((await releaseSetup.service.collectDeepDelivery(releaseSetup.ctx, { grant: releaseGrant })).jobs.some(job => job.id === releaseJobId), false, '任务释放后待交付接口不得继续返回');
});

void test('S4-FIX3-7：发送前明确拒绝归还额度，无法确认是否发送的取消仍保留占用', async t => {
	// 自身发送前地址复核拒绝：传输与派发回调均为零，必须按原预留键归还额度。
	let transportCalls = 0;
	let dispatchCalls = 0;
	let sendAttempts = 0;
	const setup = await deepSetup(t, {
		limits: { taskLimit: 1, dailyLimit: 1, monthlyLimit: 1 },
		records: [{ summary: '外发周报额度规则：只列风险。', eventDate: '2026-06-08' }],
		send: async request => {
			sendAttempts += 1;
			// 首次故意用错误地址触发发送前地址复核；只有复核通过才计入传输。
			const address = sendAttempts === 1 ? 'https://wrong.example/v9/messages' : 'https://deep.example/v1/messages';
			await request.beforeSend?.(address);
			transportCalls += 1;
			await request.onTransmission?.(address);
			await request.onDispatch?.(address, 0);
			dispatchCalls += 1;
			return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
		},
	});
	const grant = await setup.grant();
	const first = await setup.service.search(setup.ctx, { mode: 'deep', query: '外发周报额度规则' }, { grant, instruction: '核实' });
	assert.notEqual(first.status, 'ok', JSON.stringify(first));
	assert.equal(transportCalls, 0, '发送前地址复核拒绝不得进入传输');
	assert.equal(dispatchCalls, 0, '发送前地址复核拒绝不得派发');
	const second = await setup.service.search(setup.ctx, { mode: 'deep', query: '外发周报额度规则' }, { grant, instruction: '核实' });
	assert.notEqual(second.status, 'budget', JSON.stringify(second));
	assert.equal(setup.calls.length >= 1, true);
	const successes = transportCalls;
	assert.equal(successes, 1, '拒绝后额度已归还，第二次合法请求应进入传输');
	const db = new DatabaseSync(setup.service.dbPath, { readOnly: true });
	const firstJob = db.prepare("SELECT dispatched, status FROM deep_jobs ORDER BY created_at, id LIMIT 1").get() as { dispatched?: number; status?: string };
	db.close();
	assert.equal(firstJob.dispatched, 0, '明确拒绝的首次请求不得标为已派发');

	// 无法确认是否已发送的取消必须保留占用，不能错误归还。
	let releaseSend: (() => void) | undefined;
	const unknown = await deepSetup(t, {
		limits: { taskLimit: 1, dailyLimit: 1, monthlyLimit: 1 },
		records: [{ summary: '外发周报未知派发规则：只列风险。', eventDate: '2026-06-08' }],
		send: async () => new Promise<ModelResponse>(resolve => {
			releaseSend = () => resolve(deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' })));
		}),
	});
	const unknownGrant = await unknown.grant();
	const controller = new AbortController();
	const pending = unknown.service.search(unknown.ctx, { mode: 'deep', query: '外发周报未知派发规则' },
		{ grant: unknownGrant, instruction: '核实', signal: controller.signal });
	for (let i = 0; i < 100 && unknown.calls.length === 0; i++) await delay(5);
	assert.equal(unknown.calls.length, 1, '取消前应已进入发送等待');
	controller.abort();
	const cancelled = await pending;
	assert.equal(cancelled.status, 'cancelled', JSON.stringify(cancelled));
	releaseSend?.();
	const blocked = await unknown.service.search(unknown.ctx, { mode: 'deep', query: '外发周报未知派发规则' }, { grant: unknownGrant, instruction: '核实' });
	assert.equal(blocked.status, 'budget', '无法确认是否已发送的取消必须保留额度');
	const beforeCount = unknown.calls.length;
	const third = await unknown.service.search(unknown.ctx, { mode: 'deep', query: '外发周报未知派发规则' }, { grant: unknownGrant, instruction: '核实' });
	assert.equal(third.status, 'budget');
	assert.equal(unknown.calls.length, beforeCount, '保留额度期间不得再次派发');
});

void test('S4-FIX3-8：非对象、嵌套和旧式敏感参数在任何记录与历史中只保留验证过的结构化元数据', async t => {
	const uniqueArray = '虚构唯一查询数组-FIX3-SAN-11AA';
	const uniqueWriteString = '虚构唯一写入字符串-FIX3-SAN-22BB';
	const uniqueWriteArray = '虚构唯一写入数组-FIX3-SAN-33CC';
	const uniqueIndirect = '虚构唯一间接查询字符串-FIX3-SAN-44DD';
	const uniqueLegacy = '虚构唯一旧式标题摘要-FIX3-SAN-55EE';
	const searchArray = sanitizeMemoryToolInput('SearchMemory', [uniqueArray]);
	assert.equal(JSON.stringify(searchArray).includes(uniqueArray), false, '查询数组不得原样保留');
	assert.equal(typeof searchArray, 'object');
	const writeString = sanitizeMemoryToolInput('WriteMemory', uniqueWriteString);
	assert.equal(JSON.stringify(writeString).includes(uniqueWriteString), false, '写入字符串不得原样保留');
	const writeArray = sanitizeMemoryToolInput('WriteMemory', [uniqueWriteArray]);
	assert.equal(JSON.stringify(writeArray).includes(uniqueWriteArray), false, '写入数组不得原样保留');
	const indirect = sanitizeMemoryToolInput('call_tool', { name: 'SearchMemory', arguments: uniqueIndirect });
	assert.equal(JSON.stringify(indirect).includes(uniqueIndirect), false, '间接查询字符串不得原样保留');
	const malformedIndirect = sanitizeMemoryToolInput('call_tool', uniqueIndirect);
	assert.equal(JSON.stringify(malformedIndirect).includes(uniqueIndirect), false, '畸形间接调用不得保留原字符串');
	const legacy = sanitizeMemoryToolInput('WriteMemory', {
		action: 'remember', title: uniqueLegacy, summary: uniqueLegacy, replacements: [uniqueLegacy], quote: uniqueLegacy, unknown: uniqueLegacy,
	});
	assert.equal(JSON.stringify(legacy).includes(uniqueLegacy), false, '旧式字段与未知字段不得保留');
	const message = sanitizeMessageMemoryArgs({
		role: 'assistant', content: '',
		toolCalls: [
			{ id: 'bad-array', name: 'SearchMemory', input: [uniqueArray] },
			{ id: 'bad-call', name: 'call_tool', input: uniqueIndirect },
		],
		rawAssistant: {
			version: 1, protocol: 'pi-messages', provider: 'p', model: 'm', timestamp: 1, stopReason: 'tool-calls',
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{ type: 'toolCall', id: 'raw-mem', name: 'SearchMemory', input: [uniqueArray] as unknown as Record<string, never>, thoughtSignature: 'sig' },
				{ type: 'toolCall', id: 'raw-call', name: 'call_tool', input: uniqueIndirect as unknown as Record<string, never>, thoughtSignature: 'sig' },
			],
		},
	});
	assert.equal(JSON.stringify(message).includes(uniqueArray), false, '协议原始块与消息调用不得保留查询数组');
	assert.equal(JSON.stringify(message).includes(uniqueIndirect), false, '协议原始块与畸形间接调用不得保留字符串');
	assert.equal(message.rawAssistant, undefined, '含记忆调用的协议原始块必须整批移除');
});
