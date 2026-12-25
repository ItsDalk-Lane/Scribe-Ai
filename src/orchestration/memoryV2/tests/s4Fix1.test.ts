import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { pendingTransport } from '../../../runtime/tests/pendingTransport';
import { setTimeout as delay } from 'node:timers/promises';
import {
	conversationStore, makeService, ownerContext, seedConversation, tempDirectory, tempVault, workspaceObject, TEST_OWNER,
} from './fixtures';
import type { MemoryV2Context, MemoryV2TaskGrant } from '../types';
import type { ModelRequest, ModelResponse } from '../../../types';
import { DEEP_SYSTEM_PROMPT } from '../toolContract';
import { serializeMemoryV2ReceiptParts, allMemoryV2ReceiptsAt, latestMemoryV2ReceiptsGroup, isSavedMemoryV2ReceiptsDelivery, type SavedMemoryV2Receipt, type SavedMemoryV2ReceiptsDelivery } from '../toolReceipts';
import { estimateTextTokens } from '../budget';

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

function scanDatabaseForText(path: string, needle: string): string[] {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(row => row.name);
		const hits: string[] = [];
		for (const table of tables) {
			const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(row => row.name);
			for (const column of columns) {
				const rows = db.prepare(`SELECT "${column}" AS value FROM "${table}" WHERE CAST("${column}" AS TEXT) LIKE ?`).all('%' + needle + '%') as { value?: unknown }[];
				if (rows.length) hits.push(`${table}.${column}`);
			}
		}
		return hits;
	} finally { db.close(); }
}

function deepResponse(content: string): ModelResponse {
	return { content, toolCalls: [], stopReason: 'end', raw: {} as never };
}

async function writeSetup(t: Parameters<typeof makeService>[0], entry: 'agent' | 'dialog' = 'agent', options: { taskId?: string; targetVersion?: string; instruction?: string } = {}) {
	const vault = await tempVault(t);
	const dir = await tempDirectory(t);
	const service = makeService(t, vault);
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const taskId = options.taskId ?? 'task-fix-write';
	const targetVersion = options.targetVersion ?? 'tv-fix-write';
	const ctx: MemoryV2Context = entry === 'agent'
		? { actor: TEST_OWNER, entry, workspace: workspaceObject(dir), conversationId: 'conv-fix-write', taskId, targetVersion, recipient: RECIPIENT }
		: { actor: TEST_OWNER, entry: 'dialog', conversationKind: 'dialog', conversationId: 'conv-fix-dialog', taskId, targetVersion, recipient: RECIPIENT };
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
		instruction: '准备外发周报：只列风险 FIX-DEEP-QUOTE',
		messages: [
			{ role: 'user', content: '准备外发周报：只列风险 FIX-DEEP-QUOTE' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-fix-deep', name: 'Bash', input: { command: 'npm test' } }] },
			{ role: 'tool', toolCallId: 'call-fix-deep', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
			{ role: 'assistant', content: '已完成。' },
		],
	});
	const calls: ModelRequest[] = [];
	const service = makeService(t, vault, {
		conversations: store,
		...(options.authorizeSource ? { authorizeSource: options.authorizeSource } : { authorizeSource: () => ({ allowed: true }) }),
		...(options.now ? { now: options.now } : {}),
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			send: async request => {
				calls.push(request);
				if (options.send) return await options.send(request);
				await request.beforeSend?.('https://deep.example/v1/messages');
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
		taskId, targetVersion: 'tv-fix-deep', recipient: RECIPIENT,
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
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-fix-deep' });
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

void test('S4-FIX1-1：写入授权绑定真实直接输入区间、动作、唯一对象、内容与预取消', async t => {
	const { service, ctx, grant } = await writeSetup(t);
	// 1) 名词短语“会议记录”不是写入动作。
	const meeting = await service.write(ctx, { action: 'remember', quote: '请把会议记录转成列表。', text: '会议记录转成列表' },
		opts(grant, '请把会议记录转成列表。'));
	assert.ok(['invalid', 'denied', 'cancelled'].includes(meeting.status));
	assert.equal((await service.listRecords(ctx, {})).length, 0);
	// 2) 引文只含对象片段“抄送部门”，不含动作与结论内容。
	const sharedInput = '请记住：正式通知只发风险摘要，并抄送部门。';
	const partialQuote = await service.write(ctx, { action: 'remember', quote: '抄送部门', text: '正式通知只发风险摘要，并抄送部门。' },
		opts(grant, sharedInput));
	assert.ok(['invalid', 'denied'].includes(partialQuote.status));
	assert.equal((await service.listRecords(ctx, {})).length, 0);
	// 3) 同一输入另一段参考资料不能成为写入正文。
	const refInput = '记住：开会不要迟到。\n参考资料：项目负责人是虚构人物甲。';
	const reference = await service.write(ctx, { action: 'remember', quote: '记住：开会不要迟到。', text: '项目负责人是虚构人物甲。' },
		opts(grant, refInput));
	assert.ok(['invalid', 'denied'].includes(reference.status));
	assert.equal((await service.listRecords(ctx, {})).length, 0);
	// 4) 目标对象必须被当前原话唯一且准确指向；同含“周报”的风险规则不能被“忘记周报发送提醒”删除。
	const risk = await service.createRecord(ctx, { summary: '周报风险排序规则：先列风险再列进展。', scopeType: 'workspace' });
	const forgetWrong = await service.write(ctx, { action: 'forget', quote: '忘记周报发送提醒。', id: risk.record.id, expectedVersion: 1 },
		opts(grant, '忘记周报发送提醒。'));
	assert.ok(['invalid', 'unavailable', 'denied'].includes(forgetWrong.status));
	assert.equal((await service.getRecord(ctx, risk.record.id))?.status, 'active');
	assert.equal((await service.getRecord(ctx, risk.record.id))?.version, 1);
	// 5) 撤销对象错位：不能拿汽车颜色的要求撤销海水颜色记录。
	const seaInput = '记住：海水颜色是蓝色。';
	const sea = await service.write(ctx, { action: 'remember', quote: seaInput, text: '海水颜色是蓝色。' }, opts(grant, seaInput));
	assert.equal(sea.status, 'applied');
	const wrongUndo = await service.write(ctx, { action: 'undo', quote: '撤销刚才修改汽车颜色的操作。', undo: sea.undo! },
		opts(grant, '撤销刚才修改汽车颜色的操作。'));
	assert.ok(['invalid', 'stale', 'denied'].includes(wrongUndo.status));
	assert.equal((await service.getRecord(ctx, sea.id!))?.status, 'active');
	// 6) 预先取消的写入不能生效。
	const preCancelText = '记住：以后周报先列风险。';
	const preCancelled = await service.write(ctx, { action: 'remember', quote: preCancelText, text: '以后周报先列风险。' },
		opts(grant, preCancelText, { steeringTexts: ['取消刚才的记住。'] }));
	assert.ok(['cancelled', 'invalid', 'denied'].includes(preCancelled.status));
	assert.equal((await service.listRecords(ctx, {})).some(record => record.summary.includes('以后周报先列风险')), false);
	// 7) 普通对话更正既有个人共享条目也必须经预览确认。
	const dialog = await writeSetup(t, 'dialog');
	const personal = await dialog.service.createRecord({ actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: dialog.vault }, conversationId: dialog.ctx.conversationId, taskId: dialog.ctx.taskId, targetVersion: dialog.ctx.targetVersion },
		{ summary: '个人共享偏好：周报先列风险。', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const dGrant = await dialog.service.captureGrant(ownerContext(), {
		request: { conversationId: dialog.ctx.conversationId!, instruction: '更正个人共享偏好', refs: [], conversationKind: 'dialog' },
		entry: 'dialog', capturedBy: 'submit', recipient: RECIPIENT, taskId: dialog.ctx.taskId, targetVersion: dialog.ctx.targetVersion,
	});
	const correctQuote = '更正：个人共享偏好改为周报先列风险，再列进展。';
	const dialogCorrect = await dialog.service.write(dialog.ctx, {
		action: 'correct', quote: correctQuote, id: personal.record.id, expectedVersion: 1, text: '周报先列风险，再列进展。',
	}, opts(dGrant, correctQuote));
	assert.equal(dialogCorrect.status, 'preview', `个人共享条目修改需要确认：${JSON.stringify(dialogCorrect)}`);
	assert.equal((await dialog.service.getRecord(dialog.ctx, personal.record.id))?.version, 1);
	const pending = (await dialog.service.listPendingWrites(dialog.ctx)).find(item => item.targetId === personal.record.id);
	assert.ok(pending);
	assert.equal((await dialog.service.confirmWrite(dialog.ctx, pending.id)).status, 'applied');
});

void test('S4-FIX1-2：确认与取消原子互斥、身份绑定、跨区列表、授权绑定与重试去重', async t => {
	const { service, ctx, grant } = await writeSetup(t);
	for (let round = 0; round < 4; round++) {
		const text = `记住并设为常驻：发布前先跑测试${round}。`;
		const previews: import('../toolTypes').MemoryV2WritePreview[] = [];
		const p = await service.write(ctx, { action: 'remember', quote: text, text: `发布前先跑测试${round}。`, pin: true },
			opts(grant, text, { onWritePreview: (item: unknown) => previews.push(item as import('../toolTypes').MemoryV2WritePreview) }));
		assert.equal(p.status, 'preview', JSON.stringify(p));
		assert.ok(previews.length > 0, '确认预览必须触发宿主回调');
		const id = previews[0]!.id;
		const pair: [import('../toolTypes').MemoryV2WriteResult, import('../toolTypes').MemoryV2WriteResult] = round % 2 === 0
			? await Promise.all([service.confirmWrite(ctx, id), service.cancelWrite(ctx, id)])
			: await Promise.all([service.cancelWrite(ctx, id), service.confirmWrite(ctx, id)]).then(([c, f]) => [f, c]);
		const [confirmResult, cancelResult] = pair;
		const appliedCount = [confirmResult, cancelResult].filter(item => item.status === 'applied').length;
		assert.ok(appliedCount <= 1, '确认与取消只能有一个成功结果');
		const db = new DatabaseSync(service.dbPath, { readOnly: true });
		const row = db.prepare('SELECT status, quote, text FROM pending_writes WHERE id = ?').get(id) as { status: string; quote: string; text: string | null };
		db.close();
		const records = await service.listRecords(ctx, {});
		const exists = records.some(record => record.summary === `发布前先跑测试${round}。`);
		assert.equal(row.status, exists ? 'applied' : row.status === 'cancelled' ? 'cancelled' : row.status, '数据库待办状态与实际写入一致');
		if (confirmResult.status === 'applied' || cancelResult.status === 'applied') {
			assert.equal(exists, true);
			assert.equal(row.status, 'applied');
			assert.equal(row.quote, '');
			assert.equal(row.text, null);
		} else {
			assert.equal(exists, false);
			assert.equal(row.status, 'cancelled');
		}
	}
	// 不同身份并发确认不能取得相同成功结果与撤销凭据。
	const bindText = '记住并设为常驻：不同身份不得共用结果。';
	const previews: import('../toolTypes').MemoryV2WritePreview[] = [];
	await service.write(ctx, { action: 'remember', quote: bindText, text: '不同身份不得共用结果。', pin: true },
		opts(grant, bindText, { onWritePreview: (item: unknown) => previews.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	assert.ok(previews.length > 0);
	const previewId = previews[0]!.id;
	const otherDir = await tempDirectory(t);
	const otherCtx: MemoryV2Context = { ...ctx, workspace: workspaceObject(otherDir), conversationId: 'conv-other-ws' };
	const [own, other] = await Promise.all([service.confirmWrite(ctx, previewId), service.confirmWrite(otherCtx, previewId)]);
	assert.equal(own.status, 'applied');
	assert.notEqual(other.status, 'applied');
	assert.equal(other.undo, null);
	assert.equal(other.id, null);
	// 其他工作区不能列出原待办正文。
	const leakText = '记住并设为常驻：唯一跨区待办正文-S4FIX1-88XQ。';
	const previews2: import('../toolTypes').MemoryV2WritePreview[] = [];
	await service.write(ctx, { action: 'remember', quote: leakText, text: '唯一跨区待办正文-S4FIX1-88XQ。', pin: true },
		opts(grant, leakText, { onWritePreview: (item: unknown) => previews2.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	assert.ok(previews2.length > 0, '跨区预览必须触发回调');
	const otherList = await service.listPendingWrites(otherCtx);
	assert.equal(otherList.some(item => item.id === previews2[0]!.id || item.quote.includes('88XQ') || (item.text ?? '').includes('88XQ')), false);
	// 关闭再开启记忆并签发同任务新授权后，旧预览不能复活。
	const reopenText = '记住并设为常驻：关闭开启后旧预览失效。';
	const previews3: import('../toolTypes').MemoryV2WritePreview[] = [];
	await service.write(ctx, { action: 'remember', quote: reopenText, text: '关闭开启后旧预览失效。', pin: true },
		opts(grant, reopenText, { onWritePreview: (item: unknown) => previews3.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: false });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const freshGrant = await service.captureGrant(ownerContext(), {
		request: { conversationId: ctx.conversationId!, instruction: reopenText, refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctx.workspace!, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
	});
	assert.ok(previews3.length > 0, '重开预览必须触发回调');
	const revived = await service.confirmWrite(ctx, previews3[0]!.id);
	assert.ok(['stale', 'denied'].includes(revived.status));
	assert.equal((await service.listRecords(ctx, {})).some(record => record.summary.includes('旧预览失效')), false);
	// 已确认后同输入重试不再产生新待办。
	const retryText = '记住并设为常驻：确认后重试不新建待办。';
	const previews4: import('../toolTypes').MemoryV2WritePreview[] = [];
	await service.write(ctx, { action: 'remember', quote: retryText, text: '确认后重试不新建待办。', pin: true },
		opts(freshGrant, retryText, { onWritePreview: (item: unknown) => previews4.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	assert.ok(previews4.length > 0, '重试预览必须触发回调');
	const confirmed = await service.confirmWrite(ctx, previews4[0]!.id);
	assert.equal(confirmed.status, 'applied');
	const retried = await service.write(ctx, { action: 'remember', quote: retryText, text: '确认后重试不新建待办。', pin: true },
		opts(freshGrant, retryText));
	assert.equal(retried.status, 'applied');
	assert.equal(retried.id, confirmed.id);
	assert.equal((await service.listPendingWrites(ctx)).filter(item => item.status === 'preview' && item.text === '确认后重试不新建待办。').length, 0);
	// 普通写入后插入“进度如何”再重试，只对应原操作。
	const plainText = '记住：归档前先校验清单。';
	const first = await service.write(ctx, { action: 'remember', quote: plainText, text: '归档前先校验清单。' }, opts(freshGrant, plainText));
	assert.equal(first.status, 'applied');
	const steeredRetry = await service.write(ctx, { action: 'remember', quote: plainText, text: '归档前先校验清单。' },
		opts(freshGrant, `${plainText}\n进度如何`, { userTexts: [plainText, '进度如何'], steeringTexts: ['进度如何'] }));
	assert.equal(steeredRetry.status, 'applied');
	assert.equal(steeredRetry.id, first.id);
	assert.equal((await service.listRecords(ctx, {})).filter(record => record.summary === '归档前先校验清单。').length, 1);
});

void test('S4-FIX1-3：彻底清除与终结待办无残留正文，反馈刷新、遗忘与撤权后不泄露凭据', async t => {
	const { service, ctx, grant } = await writeSetup(t);
	const unique = '唯一待办正文-S4FIX1-PURGE-55KQ';
	const instruction = `记住并设为常驻：${unique}。`;
	const previews: import('../toolTypes').MemoryV2WritePreview[] = [];
	await service.write(ctx, { action: 'remember', quote: instruction, text: unique, pin: true },
		opts(grant, instruction, { onWritePreview: (item: unknown) => previews.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	const confirmed = await service.confirmWrite(ctx, previews[0]!.id);
	assert.equal(confirmed.status, 'applied');
	const db = new DatabaseSync(service.dbPath, { readOnly: true });
	const tokenRow = db.prepare('SELECT quote FROM write_undo_tokens WHERE token = ?').get(confirmed.undo!) as { quote: string };
	assert.equal(tokenRow.quote, '');
	db.close();
	const purge = await service.preparePurge(ctx, confirmed.id!);
	await service.purgeRecord(ctx, { id: confirmed.id!, token: purge.token });
	assert.deepEqual(scanDatabaseForText(service.dbPath, unique), [], '彻底清除后数据库不应残留原文');
	const pendingList = await service.listPendingWrites(ctx);
	assert.equal(JSON.stringify(pendingList).includes(unique), false);
	// 遗忘已生效的首次回执投影保持 applied 而不是 stale；撤权后不再给凭据。
	const ruleText = '记住：归档前先校验清单。';
	const rule = await service.write(ctx, { action: 'remember', quote: ruleText, text: '归档前先校验清单。' }, opts(grant, ruleText));
	assert.equal(rule.status, 'applied');
	const forgetQuote = '忘记这条归档规则。';
	const forgotten = await service.write(ctx, { action: 'forget', quote: forgetQuote, id: rule.id!, expectedVersion: 1 }, opts(grant, forgetQuote));
	assert.equal(forgotten.status, 'applied');
	const forgetToken = service.allocateReceiptToken('WriteMemory');
	await service.issueWriteReceipt(ctx, forgetToken, forgotten, { grant, callId: 'call-forget' });
	const projectedForget = await service.projectToolReceipt(ctx, { token: forgetToken, tool: 'WriteMemory', grant, instruction: forgetQuote, callId: 'call-forget' });
	assert.equal(projectedForget.stale, false, '遗忘已生效的首次回执不能投影为 stale');
	assert.equal((JSON.parse(projectedForget.content) as { status: string }).status, 'applied');
	assert.equal((JSON.parse(projectedForget.content) as { undo: string }).undo, forgotten.undo);
	const beforeRevoke = await service.projectToolReceipt(ctx, { token: forgetToken, tool: 'WriteMemory', grant, instruction: forgetQuote, callId: 'call-forget' });
	assert.equal((JSON.parse(beforeRevoke.content) as { status: string }).status, 'applied');
	await service.revokeGrant(ctx, { grantId: grant.id, purposes: ['tool-write'], reason: 'test' });
	const afterRevoke = await service.projectToolReceipt(ctx, { token: forgetToken, tool: 'WriteMemory', grant, instruction: forgetQuote, callId: 'call-forget' });
	assert.equal(afterRevoke.stale, true);
	const afterJson = JSON.parse(afterRevoke.content) as { status: string; id: unknown; undo: unknown };
	assert.equal(afterJson.status, 'stale');
	assert.equal(afterJson.id, null);
	assert.equal(afterJson.undo, null);
	// 预览确认成功后下一次投影读取最新 applied 状态。
	const { service: svc2, ctx: ctx2, grant: grant2 } = await writeSetup(t);
	const pinText = '记住并设为常驻：确认后刷新预览状态。';
	const pre2: import('../toolTypes').MemoryV2WritePreview[] = [];
	await svc2.write(ctx2, { action: 'remember', quote: pinText, text: '确认后刷新预览状态。', pin: true },
		opts(grant2, pinText, { onWritePreview: (item: unknown) => pre2.push(item as import('../toolTypes').MemoryV2WritePreview) }));
	const previewResult = { status: 'preview' as const, id: null, v: null, undo: null, reason: '需要确认常驻' };
	const previewToken = svc2.allocateReceiptToken('WriteMemory');
	await svc2.issueWriteReceipt(ctx2, previewToken, previewResult, { grant: grant2, callId: 'call-preview', pendingId: pre2[0]!.id });
	const applied = await svc2.confirmWrite(ctx2, pre2[0]!.id);
	assert.equal(applied.status, 'applied');
	const refreshed = await svc2.projectToolReceipt(ctx2, { token: previewToken, tool: 'WriteMemory', grant: grant2, callId: 'call-preview' });
	assert.equal(refreshed.stale, false);
	const refreshedJson = JSON.parse(refreshed.content) as { status: string; id: string; v: number; undo: string };
	assert.equal(refreshedJson.status, 'applied');
	assert.equal(refreshedJson.id, applied.id);
	assert.equal(refreshedJson.v, applied.v);
	assert.equal(typeof refreshedJson.undo, 'string');
});

void test('S4-FIX1-4：查询、按编号读取、深度选材与回执复核共享有效性判定与交集', async t => {
	const vault = await tempVault(t);
	const dir = await tempDirectory(t);
	const store = conversationStore(vault);
	const service = makeService(t, vault, { conversations: store });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true, recallLimit: 10 });
	const ctx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dir), conversationId: 'conv-fix-search', taskId: 'task-fix-search',
		targetVersion: 'tv-fix-search', recipient: RECIPIENT,
	};
	const grant = await service.captureGrant(ownerContext(), {
		request: { conversationId: ctx.conversationId!, instruction: '查询长期记忆', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctx.workspace!, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
		originalTextAuthorized: true, deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	const first = await service.createRecord(ctx, { summary: '共同主题规则甲：先列风险。', scopeType: 'workspace' });
	const second = await service.createRecord(ctx, { summary: '共同主题规则乙：只列进展。', scopeType: 'workspace' });
	// 编号与无关问题取交集。
	const related = await service.createRecord(ctx, { summary: '关联记录：外发周报只列风险。', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: first.record.id, toId: related.record.id, kind: 'supplement' });
	const irrelevantRelation = await service.search(ctx, { mode: 'relation', id: first.record.id, query: '完全无关XYZ-S4FIX1' }, { grant, instruction: '查看关联' });
	assert.equal(irrelevantRelation.status, 'empty', JSON.stringify(irrelevantRelation));
	const irrelevantTimeline = await service.search(ctx, { mode: 'timeline', id: first.record.id, query: '完全无关XYZ-S4FIX1' }, { grant, instruction: '查看时间线' });
	assert.equal(irrelevantTimeline.status, 'empty', JSON.stringify(irrelevantTimeline));
	// 同等级冲突后，快速、详情、关联、时间线、来源与旧引用重放均不可见。
	const beforeConflict = await service.search(ctx, { query: '共同主题规则' }, { grant, instruction: '查询规则' });
	assert.equal(beforeConflict.status, 'ok');
	const token = service.allocateReceiptToken('SearchMemory');
	await service.issueSearchReceipt(ctx, token, beforeConflict, { mode: 'fast', callId: 'call-conflict' }, { grant, instruction: '查询规则' });
	await service.addRelation(ctx, { fromId: first.record.id, toId: second.record.id, kind: 'conflict' });
	const fast = await service.search(ctx, { query: '共同主题规则' }, { grant, instruction: '查询规则' });
	assert.equal(fast.status, 'empty');
	assert.equal(fast.items.length, 0);
	assert.equal((await service.search(ctx, { mode: 'detail', id: first.record.id }, { grant, instruction: '查看详情' })).status, 'unavailable');
	assert.equal((await service.search(ctx, { mode: 'relation', id: first.record.id }, { grant, instruction: '查看关联' })).status, 'unavailable');
	assert.equal((await service.search(ctx, { mode: 'timeline', id: first.record.id }, { grant, instruction: '查看时间线' })).status, 'unavailable');
	const sourceId = first.record.sourceIds[0]!;
	assert.equal((await service.search(ctx, { mode: 'source', id: first.record.id, ref: sourceId }, { grant, instruction: '核对来源' })).status, 'unavailable');
	const replay = await service.projectToolReceipt(ctx, { token, tool: 'SearchMemory', grant, instruction: '查询规则', callId: 'call-conflict' });
	assert.equal(replay.stale, true);
	const replayJson = JSON.parse(replay.content) as { status: string; items: unknown[] };
	assert.equal(replayJson.status, 'stale');
	assert.equal(replayJson.items.length, 0);
	// 深度指定 after=2030 不发送 2026 候选且不消耗额度。
	let deepCalls = 0;
	const deepVault = await tempVault(t);
	const deepStore = conversationStore(deepVault);
	const { id: deepConv, taskId: deepTask } = await seedConversation(deepVault, { instruction: '准备外发周报：只列风险' });
	const deepService = makeService(t, deepVault, {
		conversations: deepStore,
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			send: async request => { deepCalls += 1; await request.onDispatch?.('https://deep.example/v1/messages', 0); return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' })); },
		},
	});
	await deepService.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const deepCtx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: deepVault }, conversationId: deepConv, taskId: deepTask, targetVersion: 'tv-fix-deep-date', recipient: RECIPIENT };
	const deepGrant = await deepService.captureGrant(ownerContext(), {
		request: { conversationId: deepConv, instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: deepCtx.workspace!, taskId: deepTask, targetVersion: deepCtx.targetVersion,
		deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	await deepService.createRecord(deepCtx, { summary: '外发周报只列风险。', eventDate: '2026-06-08', scopeType: 'workspace' });
	await deepService.createRecord(deepCtx, { summary: '外发周报先列风险。', eventDate: '2026-06-03', scopeType: 'workspace' });
	const future = await deepService.search(deepCtx, { mode: 'deep', query: '外发周报', after: '2030-01-01' }, { grant: deepGrant, instruction: '核实' });
	assert.ok(['empty', 'unavailable', 'budget'].includes(future.status));
	assert.equal(deepCalls, 0, '无合格候选时不得外发深度模型');
	const ok = await deepService.search(deepCtx, { mode: 'deep', query: '外发周报' }, { grant: deepGrant, instruction: '核实' });
	assert.ok(['ok', 'empty'].includes(ok.status));
	assert.equal(deepCalls, 1, '空结果不得消耗深度额度');
});

void test('S4-FIX1-5：深度输入零卡不外发、混合伪造引用裁减、全快照核对、原文许可与回执权限', async t => {
	// 零卡跳过：输入预算只够系统正文加 185 字节，裁到无卡片时不得外发或预留。
	const tiny = await deepSetup(t, { limits: { maxInputBytes: Buffer.byteLength(DEEP_SYSTEM_PROMPT, 'utf8') + 185, taskLimit: 2, dailyLimit: 2 }, records: [{ summary: '外发周报只列风险。这是一条较长的虚构规则文本用于撑满输入限制。'.repeat(2), eventDate: '2026-06-08' }] });
	const tinyGrant = await tiny.grant();
	const tinyResult = await tiny.service.search(tiny.ctx, { mode: 'deep', query: '外发周报' }, { grant: tinyGrant, instruction: '核实' });
	assert.ok(['budget', 'empty', 'invalid'].includes(tinyResult.status));
	assert.equal(tiny.calls.length, 0);
	const db = new DatabaseSync(tiny.service.dbPath, { readOnly: true });
	assert.equal((db.prepare("SELECT COUNT(*) AS c FROM deep_jobs").get() as { c: number }).c, 0);
	db.close();
	// 混合正常与伪造引用：删除错误结论及依赖判断和选择。
	const mixed = await deepSetup(t, {
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({
				selected: [payload.items[0]!.id, payload.items[1]!.id],
				facts: [{ text: '有效结论', ids: [payload.items[0]!.id] }, { text: '伪造引用', ids: ['M-unknown-99'] }],
				inferences: [{ text: '依赖错误事实的推断', ids: [payload.items[0]!.id] }], gaps: [], advice: '依赖错误事实的建议',
			}));
		},
	});
	const mixedResult = await mixed.service.search(mixed.ctx, { mode: 'deep', query: '外发周报' }, { grant: await mixed.grant(), instruction: '核实' });
	assert.equal(mixedResult.status, 'ok');
	assert.equal(mixedResult.analysis?.facts.some(fact => fact.text === '伪造引用'), false);
	assert.equal(mixedResult.analysis?.facts.some(fact => fact.text === '有效结论'), true);
	assert.deepEqual(mixedResult.analysis?.inferences, []);
	assert.equal(mixedResult.analysis?.advice, '');
	assert.equal(mixedResult.items.length, 1, '重新计算有效选择后只保留有结论支持的卡片');
	// 等待期间遗忘已发包的另一张卡：完整快照失效，结果 stale。
	let releaseSend: (() => void) | undefined;
	const waiting = await deepSetup(t, {
		records: [
			{ summary: '外发周报规则甲：只列风险。', eventDate: '2026-06-08' },
			{ summary: '外发周报规则乙：只列进展。', eventDate: '2026-06-09' },
		],
		send: async request => {
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			await new Promise<void>(resolve => { releaseSend = resolve; });
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			return deepResponse(JSON.stringify({ selected: [payload.items[0]!.id], facts: [{ text: '依据', ids: [payload.items[0]!.id] }], inferences: [], gaps: [], advice: '' }));
		},
	});
	const waitGrant = await waiting.grant();
	const pendingResult = waiting.service.search(waiting.ctx, { mode: 'deep', query: '外发周报' }, { grant: waitGrant, instruction: '核实' });
	for (let index = 0; index < 100 && !releaseSend; index++) await delay(5);
	const target = waiting.records.find(record => record.summary.includes('乙'))!;
	await waiting.service.forgetRecord(waiting.ctx, { id: target.id, expectedVersion: 1 });
	releaseSend!();
	const stale = await pendingResult;
	assert.equal(stale.status, 'stale');
	assert.deepEqual(stale.items, []);
	assert.equal(stale.analysis, null);
	// 原文许可：未授权只发卡片；授权后仅向绑定深接收方转交原文并通过接收方核验。
	const contexts: { purpose?: string; recipient?: unknown }[] = [];
	const noOriginal = await deepSetup(t, {
		records: [{ summary: '周报先列风险，再列进展。', eventDate: '2026-06-03', withReceipt: true }],
		authorizeSource: (_ref, _snapshot, context) => { if (context) contexts.push(context); return { allowed: true }; },
	});
	const noOrigGrant = await noOriginal.grant();
	const noOrigPayload = await noOriginal.service.search(noOriginal.ctx, { mode: 'deep', query: '周报先列风险' }, { grant: noOrigGrant, instruction: '核实' });
	assert.ok(['ok', 'empty'].includes(noOrigPayload.status), JSON.stringify(noOrigPayload));
	const sentNoOrig = JSON.parse(noOriginal.calls.at(-1)!.messages[0]!.content.slice(noOriginal.calls.at(-1)!.messages[0]!.content.indexOf('\n') + 1)) as { items: unknown[]; evidence: unknown[] };
	assert.ok(sentNoOrig.items.length >= 1);
	assert.deepEqual(sentNoOrig.evidence, [], '未获原文许可仅发送卡片');
	const originalCtx = await deepSetup(t, {
		records: [{ summary: '周报先列风险，再列进展。', eventDate: '2026-06-03', withReceipt: true }],
		authorizeSource: (_ref, _snapshot, context) => { if (context) contexts.push(context); return { allowed: true }; },
	});
	const origGrant = await originalCtx.grant({ deepOriginalAuthorized: true });
	const origPayload = await originalCtx.service.search(originalCtx.ctx, { mode: 'deep', query: '周报先列风险' }, { grant: origGrant, instruction: '核实' });
	assert.ok(['ok', 'empty'].includes(origPayload.status));
	const sentOrig = JSON.parse(originalCtx.calls.at(-1)!.messages[0]!.content.slice(originalCtx.calls.at(-1)!.messages[0]!.content.indexOf('\n') + 1)) as { evidence: unknown[] };
	assert.ok(sentOrig.evidence.length >= 1, '获授权后发送原文短证据');
	assert.ok(contexts.some(context => context.purpose === 'deep-evidence' && (context.recipient as { providerId?: string }).providerId === DEEP_RECIPIENT.providerId));
	// 同步结果预算可配置：较小预算按完整证据组裁减并标记截断。
	const tightBudget = await deepSetup(t, {
		resultBudgetTokens: 200,
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({
				selected: [payload.items[0]!.id],
				facts: [{ text: '外发周报只列风险。'.repeat(10).slice(0, 180), ids: [payload.items[0]!.id] }],
				inferences: [], gaps: [], advice: '建议',
			}));
		},
		records: [{ summary: '外发周报只列风险。'.repeat(20).slice(0, 240), eventDate: '2026-06-08' }],
	});
	const tightResult = await tightBudget.service.search(tightBudget.ctx, { mode: 'deep', query: '外发周报' }, { grant: await tightBudget.grant(), instruction: '核实' });
	assert.equal(tightResult.truncated, true, '超出结果预算必须标记截断');
	assert.equal(tightResult.status, 'empty');
	assert.deepEqual(tightResult.items, []);
	assert.equal(estimateTextTokens(JSON.stringify(tightResult)) <= 200 + 80, true);
	// 深度授权撤销后，已完成分析的回执投影失效。
	const completed = await deepSetup(t, {
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({ selected: [payload.items[0]!.id], facts: [{ text: '外发周报只列风险。', ids: [payload.items[0]!.id] }], inferences: [], gaps: [], advice: '' }));
		},
	});
	const completedGrant = await completed.grant();
	const result = await completed.service.search(completed.ctx, { mode: 'deep', query: '外发周报' }, { grant: completedGrant, instruction: '核实' });
	assert.equal(result.status, 'ok');
	const deepToken = completed.service.allocateReceiptToken('SearchMemory');
	await completed.service.issueSearchReceipt(completed.ctx, deepToken, result, { mode: 'deep', callId: 'call-deep-auth' }, { grant: completedGrant, instruction: '核实' });
	const visibleBefore = await completed.service.projectToolReceipt(completed.ctx, { token: deepToken, tool: 'SearchMemory', grant: completedGrant, instruction: '核实', callId: 'call-deep-auth' });
	assert.equal(visibleBefore.stale, false);
	await completed.service.revokeGrant(completed.ctx, { grantId: completedGrant.id, purposes: ['deep'], reason: 'test' });
	const afterRevoke = await completed.service.projectToolReceipt(completed.ctx, { token: deepToken, tool: 'SearchMemory', grant: completedGrant, instruction: '核实', callId: 'call-deep-auth' });
	assert.equal(afterRevoke.stale, true);
	assert.equal(afterRevoke.content.includes('外发周报只列风险'), false);
});

void test('S4-FIX1-6：超时、撤权与暂停及时中止，跨日月按原预留键原子释放与面板释放', async t => {
	// 超时从实际传输进入点计时及时结束，并在迟到响应前生效、不交付迟到结果且保留未知派发额度。
	let lateResolve: ((value: ModelResponse) => void) | undefined;
	let transportEnteredAt = 0;
	let lateResolved = false;
	const timeoutSetup = await deepSetup(t, {
		limits: { taskLimit: 1, dailyLimit: 1, monthlyLimit: 1, timeoutMs: 30 },
		send: async () => {
			transportEnteredAt = Date.now();
			const { gate, release } = pendingTransport<ModelResponse>(t);
			lateResolve = value => { lateResolved = true; release(value); };
			return gate;
		},
	});
	const timeoutGrant = await timeoutSetup.grant();
	const timed = await timeoutSetup.service.search(timeoutSetup.ctx, { mode: 'deep', query: '外发周报' }, { grant: timeoutGrant, instruction: '核实' });
	const elapsed = Date.now() - transportEnteredAt;
	assert.equal(timed.status, 'timeout');
	assert.ok(transportEnteredAt > 0);
	assert.equal(lateResolved, false, '超时结果必须在迟到响应之前生效');
	assert.ok(elapsed < 180, `超时必须及时返回，实际 ${elapsed}ms`);
	assert.deepEqual(timed.items, []);
	assert.equal(timed.analysis, null);
	const secondTask = await timeoutSetup.grant({ taskId: 'task-timeout-2', targetVersion: 'tv-timeout-2' });
	const secondCtx = { ...timeoutSetup.ctx, taskId: 'task-timeout-2', targetVersion: 'tv-timeout-2' };
	const blocked = await timeoutSetup.service.search(secondCtx, { mode: 'deep', query: '外发周报' }, { grant: secondTask, instruction: '核实' });
	assert.equal(blocked.status, 'budget', '未知派发保留额度');
	assert.equal(timeoutSetup.calls.length, 1);
	lateResolve?.(deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['迟到结果'], advice: '' })));
	await delay(20);
	// 撤权立即中止已派发等待：以传输实际收到的中断信号早于迟到响应作为确定性依据。
	let releaseRevoke: ((value: ModelResponse) => void) | undefined;
	let revokeAborted = false;
	const revokeSetup = await deepSetup(t, {
		limits: { taskLimit: 1, dailyLimit: 2, monthlyLimit: 2, timeoutMs: 5_000 },
		send: async request => {
			const { gate, release } = pendingTransport<ModelResponse>(t);
			request.signal?.addEventListener('abort', () => { revokeAborted = true; }, { once: true });
			releaseRevoke = release;
			return gate;
		},
	});
	const revokeGrant = await revokeSetup.grant();
	const pendingRevoke = revokeSetup.service.search(revokeSetup.ctx, { mode: 'deep', query: '外发周报' }, { grant: revokeGrant, instruction: '核实' });
	for (let index = 0; index < 100 && revokeSetup.calls.length === 0; index++) await delay(5);
	await revokeSetup.service.revokeGrant(revokeSetup.ctx, { grantId: revokeGrant.id, purposes: ['deep'], reason: 'revoked' });
	assert.equal(revokeAborted, true, '撤权必须在撤权调用返回前向实际传输发送中断信号');
	const revoked = await pendingRevoke;
	assert.ok(['stale', 'cancelled'].includes(revoked.status));
	assert.equal(revoked.analysis, null);
	assert.deepEqual(revoked.items, []);
	releaseRevoke?.(deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['迟到'], advice: '' })));
	await delay(20);
	assert.equal(JSON.stringify(revoked).includes('迟到'), false, '迟到结果不得交付');
	// 暂停触发中止。
	let paused = false;
	let releasePause: ((value: ModelResponse) => void) | undefined;
	// 直接构造带 paused 选项的服务以模拟宿主开关。
	const pauseVault = await tempVault(t);
	const pauseService = makeService(t, pauseVault, {
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			send: async () => {
				const { gate, release } = pendingTransport<ModelResponse>(t);
				releasePause = release;
				return gate;
			},
			paused: () => paused,
			limits: { taskLimit: 1, dailyLimit: 2, monthlyLimit: 2, timeoutMs: 5_000 },
		},
	});
	await pauseService.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const pauseCtx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: pauseVault }, conversationId: 'conv-pause', taskId: 'task-pause', targetVersion: 'tv-pause', recipient: RECIPIENT };
	const pauseGrant = await pauseService.captureGrant(ownerContext(), {
		request: { conversationId: 'conv-pause', instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: pauseCtx.workspace!, taskId: 'task-pause', targetVersion: 'tv-pause', deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	await pauseService.createRecord(pauseCtx, { summary: '外发周报只列风险。', scopeType: 'workspace' });
	const pendingPause = pauseService.search(pauseCtx, { mode: 'deep', query: '外发周报' }, { grant: pauseGrant, instruction: '核实' });
	for (let index = 0; index < 100 && !releasePause; index++) await delay(5);
	paused = true;
	const pauseStarted = Date.now();
	const pausedResult = await pendingPause;
	assert.ok(['stale', 'cancelled', 'unavailable'].includes(pausedResult.status));
	const pauseElapsed = Date.now() - pauseStarted;
	assert.ok(pauseElapsed < 180, `暂停必须及时中止等待，实际 ${pauseElapsed}ms`);
	assert.equal(pausedResult.analysis, null);
	releasePause?.(deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['迟到'], advice: '' })));
	// 6 月 30 日预留未派发，7 月 1 日发送一次后再取消旧任务，仍不得在 7 月 1 日再发第二次。
	let clock = new Date(2026, 5, 30, 23, 59, 30).getTime();
	let calls = 0;
	let oldSendResolve: (() => void) | undefined;
	const crossVault = await tempVault(t);
	const crossStore = conversationStore(crossVault);
	const cross = makeService(t, crossVault, {
		conversations: crossStore, now: () => clock,
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			limits: { taskLimit: 5, dailyLimit: 1, monthlyLimit: 1, timeoutMs: 5_000 },
			send: async request => {
				calls += 1;
				if (calls === 1) {
					// 旧任务：尚未派发，等待取消。
					await new Promise<void>(resolve => { oldSendResolve = resolve; });
					throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
				}
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
			},
		},
	});
	await cross.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const crossBase: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: crossVault }, conversationId: 'conv-cross', taskId: 'task-old', targetVersion: 'tv-old', recipient: RECIPIENT };
	const makeCrossGrant = (taskId: string, tv: string) => cross.captureGrant(ownerContext(), {
		request: { conversationId: 'conv-cross', instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: crossBase.workspace!, taskId, targetVersion: tv, deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	await cross.createRecord(crossBase, { summary: '外发周报只列风险。', scopeType: 'workspace' });
	const oldController = new AbortController();
	const oldGrant = await makeCrossGrant('task-old', 'tv-old');
	const oldAccepted = await cross.search(crossBase, { mode: 'deep', query: '外发周报' }, { grant: oldGrant, instruction: '核实', parallelDeep: true, signal: oldController.signal });
	assert.equal(oldAccepted.status, 'pending');
	for (let index = 0; index < 100 && !oldSendResolve; index++) await delay(5);
	assert.equal(calls, 1);
	clock = new Date(2026, 6, 1, 0, 1, 0).getTime();
	const newCtx: MemoryV2Context = { ...crossBase, taskId: 'task-new', targetVersion: 'tv-new' };
	const newGrant = await makeCrossGrant('task-new', 'tv-new');
	const newResult = await cross.search(newCtx, { mode: 'deep', query: '外发周报' }, { grant: newGrant, instruction: '核实' });
	assert.equal(newResult.status, 'empty');
	assert.equal(calls, 2);
	oldController.abort();
	for (let index = 0; index < 100; index++) {
		const job = await cross.getDeepJob(crossBase, oldAccepted.job!);
		if (job && job.status !== 'running' && job.status !== 'pending') break;
		await delay(5);
	}
	oldSendResolve?.();
	await delay(30);
	const thirdCtx: MemoryV2Context = { ...crossBase, taskId: 'task-third', targetVersion: 'tv-third' };
	const thirdGrant = await makeCrossGrant('task-third', 'tv-third');
	const third = await cross.search(thirdCtx, { mode: 'deep', query: '外发周报' }, { grant: thirdGrant, instruction: '核实' });
	assert.equal(third.status, 'budget', '释放必须按原预留日期键，不得释放到 7 月 1 日');
	assert.equal(calls, 2);
	// 并行任务面板在任务内可解析结果，任务结束释放后失效。
	const panel = await deepSetup(t, {
		parallel: true,
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({ selected: [payload.items[0]!.id], facts: [{ text: '依据', ids: [payload.items[0]!.id] }], inferences: [], gaps: [], advice: '' }));
		},
	});
	const panelGrant = await panel.grant();
	const accepted = await panel.service.search(panel.ctx, { mode: 'deep', query: '外发周报' }, { grant: panelGrant, instruction: '核实', parallelDeep: true });
	assert.equal(accepted.status, 'pending');
	for (let index = 0; index < 100; index++) {
		const job = await panel.service.getDeepJob(panel.ctx, accepted.job!);
		if (job?.status === 'done') break;
		await delay(5);
	}
	const panelResult = await panel.service.getDeepJobResult(panel.ctx, accepted.job!);
	assert.equal(panelResult?.status, 'ok');
	assert.ok(panelResult?.analysis?.facts.length);
	panel.service.releaseDeepTask(panel.ctx);
	const released = await panel.service.getDeepJobResult(panel.ctx, accepted.job!);
	assert.ok(released === undefined || released.status === 'stale');
});

void test('S4-FIX1-7：回执绑定当前任务/调用号/令牌与分段容量、混段和重复校验', async t => {
	const { service, ctx, grant } = await writeSetup(t);
	const created = await service.createRecord(ctx, { summary: '回执绑定规则：先列风险。', scopeType: 'workspace' });
	const result = await service.search(ctx, { query: '回执绑定规则' }, { grant, instruction: '查询' });
	assert.equal(result.status, 'ok');
	const token = service.allocateReceiptToken('SearchMemory');
	const descriptor = await service.issueSearchReceipt(ctx, token, result, { mode: 'fast', callId: 'call-bind-1' }, { grant, instruction: '查询' });
	const same = await service.projectToolReceipt(ctx, { token, tool: 'SearchMemory', grant, instruction: '查询', callId: 'call-bind-1' });
	assert.equal(same.stale, false);
	assert.ok(same.content.includes(created.record.summary));
	const wrongCall = await service.projectToolReceipt(ctx, { token, tool: 'SearchMemory', grant, instruction: '查询', callId: 'call-other' });
	assert.equal(wrongCall.stale, true);
	const wrongToken = await service.projectToolReceipt(ctx, { token: 'r_other_token', tool: 'SearchMemory', saved: descriptor, grant, instruction: '查询', callId: 'call-bind-1' });
	assert.equal(wrongToken.stale, true);
	const wrongTool = await service.projectToolReceipt(ctx, { token, tool: 'WriteMemory', saved: descriptor, grant, instruction: '查询', callId: 'call-bind-1' });
	assert.equal(wrongTool.stale, true);
	const otherTaskCtx: MemoryV2Context = { ...ctx, taskId: 'task-other-bind', targetVersion: 'tv-other-bind' };
	const wrongTask = await service.projectToolReceipt(otherTaskCtx, { token, tool: 'SearchMemory', saved: descriptor, grant, instruction: '查询', callId: 'call-bind-1' });
	assert.equal(wrongTask.stale, true);
	assert.equal(wrongTask.content.includes(created.record.summary), false);
	const otherConvCtx: MemoryV2Context = { ...ctx, conversationId: 'conv-other-bind' };
	const wrongConv = await service.projectToolReceipt(otherConvCtx, { token, tool: 'SearchMemory', saved: descriptor, grant, instruction: '查询', callId: 'call-bind-1' });
	assert.equal(wrongConv.stale, true);
	// 同任务重启：新服务实例按保存引用恢复正文。
	const reopened = makeService(t, ctx.workspace!.mode === 'vault' ? ctx.workspace!.path : service.vaultRoot);
	const restored = await reopened.projectToolReceipt(ctx, { token, tool: 'SearchMemory', saved: descriptor, grant, instruction: '查询', callId: 'call-bind-1' });
	assert.equal(restored.stale, false);
	assert.ok(restored.content.includes(created.record.summary));
	// 超限单条回执按完整条目分段，每段不超过 60 KiB；缺段/混锚点/跨段重复整份失效。
	const bigFingerprints = Array.from({ length: 300 }, (_, index) => index.toString(16).padStart(64, '0'));
	const huge: SavedMemoryV2Receipt = {
		version: 1, tool: 'SearchMemory', token: 'r_huge_1', mode: 'fast', status: 'ok',
		items: Array.from({ length: 20 }, (_, item) => ({
			alias: `M-${item}`, recordId: `M-${item}`, version: 1, scope: 'workspace' as const, sourceFingerprints: bigFingerprints,
		})),
	};
	const parts = serializeMemoryV2ReceiptParts([huge], 10);
	assert.ok(parts.length > 1, '超大单条回执必须分段');
	assert.equal(parts.every(isSavedMemoryV2ReceiptsDelivery), true);
	for (const part of parts) assert.ok(Buffer.byteLength(JSON.stringify(part), 'utf8') <= 60 * 1024, '单段不得超过 60 KiB');
	const merged = allMemoryV2ReceiptsAt(parts);
	const restoredHuge = merged.get('r_huge_1') as Extract<SavedMemoryV2Receipt, { tool: 'SearchMemory' }>;
	assert.equal(restoredHuge.items.length, 20);
	assert.equal(latestMemoryV2ReceiptsGroup(parts).length, parts.length);
	const mixedAnchor = parts.map((part, index) => index === parts.length - 1 ? { ...part, after: 99 } : part);
	assert.equal(latestMemoryV2ReceiptsGroup(mixedAnchor).length, 0);
	assert.equal(allMemoryV2ReceiptsAt(mixedAnchor).size, 0);
	const mixedGroup = parts.map((part, index) => index === parts.length - 1 ? { ...part, group: 'other-group' } : part);
	assert.equal(latestMemoryV2ReceiptsGroup(mixedGroup).length, 0);
	const duplicated: SavedMemoryV2ReceiptsDelivery[] = parts.map(part => ({ ...part, receipts: part.receipts.map(item => ({ ...item, fragment: undefined })).map(({ fragment: _f, ...rest }) => rest) }));
	const dupDelivery = { ...parts[0]!, receipts: [...parts[0]!.receipts, ...parts[0]!.receipts] };
	assert.equal(isSavedMemoryV2ReceiptsDelivery(dupDelivery), false);
	assert.equal(latestMemoryV2ReceiptsGroup(parts.slice(1)).length, 0);
	void duplicated;
});
