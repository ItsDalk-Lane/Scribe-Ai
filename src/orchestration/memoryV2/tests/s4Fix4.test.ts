import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import { createModelService } from '../../../communication/providers';
import { pairedOpenAiCompletionsSse } from '../../../runtime/tests/pairedRestartFixture';
import {
	conversationStore, makeService, ownerContext, seedConversation, tempDirectory, tempVault, workspaceObject, TEST_OWNER,
} from './fixtures';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { MemoryV2Context, MemoryV2TaskGrant } from '../types';
import type { CredentialStore, ModelResponse, Transport } from '../../../types';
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
	const taskId = options.taskId ?? 'task-fix4-write';
	const targetVersion = options.targetVersion ?? 'tv-fix4-write';
	const ctx: MemoryV2Context = entry === 'agent'
		? { actor: TEST_OWNER, entry, workspace: workspaceObject(dir), conversationId: 'conv-fix4-write', taskId, targetVersion, recipient: RECIPIENT }
		: { actor: TEST_OWNER, entry: 'dialog', conversationKind: 'dialog', conversationId: 'conv-fix4-dialog', taskId, targetVersion, recipient: RECIPIENT };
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

function scanAllSqliteTables(dbPath: string, needles: readonly string[]): string[] {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
		const hits: string[] = [];
		for (const { name } of tables) {
			const rows = db.prepare(`SELECT * FROM "${name}"`).all();
			const serialized = JSON.stringify(rows);
			for (const needle of needles) {
				if (serialized.includes(needle)) hits.push(`${name}:${needle}`);
			}
		}
		return hits;
	} finally {
		db.close();
	}
}

void test('S4-FIX4-2a：换行参考资料、解释/翻译/转述请求与无关句子编号不得触发写入或遗忘，正常明确写入仍有效', async t => {
	const setup = await writeSetup(t);
	// 1) 换行分隔的参考资料和示例不得写入。
	for (const nonDirective of [
		'参考资料\n请记住每周一提交周报。',
		'示例\n请记住每周一提交周报。',
		'【参考资料】\n记住每周一提交周报。',
		'请翻译这句话：记住每周一提交周报。',
		'同事说：请记住每周一提交周报。',
	]) {
		const res = await setup.service.write(setup.ctx, {
			action: 'remember', quote: '请记住每周一提交周报。'.slice(nonDirective.includes('请记住') ? 0 : 1),
			text: '每周一提交周报。', scope: 'workspace',
		}, opts(setup.grant, nonDirective));
		assert.notEqual(res.status, 'applied', `${nonDirective} -> ${JSON.stringify(res)}`);
	}
	assert.equal((await setup.service.listRecords(setup.ctx, {})).some(record => record.summary.includes('每周一提交周报')), false, '非指令材料不得落库');

	// 2) 解释/分析/转述请求不得遗忘已有条目。
	const rule = await setup.service.createRecord(setup.ctx, { summary: '周报规则：每周一提交周报。', scopeType: 'workspace' });
	for (const explainInput of [
		'请解释这句话的意思：忘记周报规则。',
		'请解释忘记周报规则是什么意思。',
		'别人让我转告你：忘记周报规则。',
	]) {
		const res = await setup.service.write(setup.ctx, {
			action: 'forget', quote: '忘记周报规则', id: rule.record.id, expectedVersion: 1,
		}, opts(setup.grant, explainInput));
		assert.ok(['invalid', 'denied', 'cancelled'].includes(res.status), `${explainInput} -> ${JSON.stringify(res)}`);
		assert.equal((await setup.service.getRecord(setup.ctx, rule.record.id))?.status, 'active', `${explainInput} 不得遗忘条目`);
	}

	// 3) 无关后句中的编号不得作为前句遗忘的目标（无论只引用前句还是整段引用）。
	const car = await setup.service.createRecord(setup.ctx, { summary: '汽车颜色记录：深蓝色。', scopeType: 'workspace' });
	const mixedInput = `忘记周报提醒。另请查看汽车颜色记录 ${car.record.id}。`;
	const partialQuote = await setup.service.write(setup.ctx, {
		action: 'forget', quote: '忘记周报提醒。', id: car.record.id, expectedVersion: 1,
	}, opts(setup.grant, mixedInput));
	assert.ok(['invalid', 'denied', 'unavailable'].includes(partialQuote.status), JSON.stringify(partialQuote));
	assert.equal((await setup.service.getRecord(setup.ctx, car.record.id))?.status, 'active', '只引用前句不得凭后句编号删除汽车条目');

	const fullQuote = await setup.service.write(setup.ctx, {
		action: 'forget', quote: mixedInput, id: car.record.id, expectedVersion: 1,
	}, opts(setup.grant, mixedInput));
	assert.ok(['invalid', 'denied', 'unavailable'].includes(fullQuote.status), JSON.stringify(fullQuote));
	assert.equal((await setup.service.getRecord(setup.ctx, car.record.id))?.status, 'active', '整段引用也不得把查看句子的编号挪作遗忘目标');

	// 4) 正常明确写入/遗忘正例仍有效。
	const okRememberInput = '请记住：周报先列风险，再列进展。';
	const okRemember = await setup.service.write(setup.ctx, {
		action: 'remember', quote: okRememberInput, text: '周报先列风险，再列进展。', scope: 'workspace',
	}, opts(setup.grant, okRememberInput));
	assert.equal(okRemember.status, 'applied', JSON.stringify(okRemember));

	const okForgetById = `忘记汽车颜色记录 ${car.record.id}。`;
	const okForget = await setup.service.write(setup.ctx, {
		action: 'forget', quote: okForgetById, id: car.record.id, expectedVersion: 1,
	}, opts(setup.grant, okForgetById));
	assert.equal(okForget.status, 'applied', JSON.stringify(okForget));
	assert.equal((await setup.service.getRecord(setup.ctx, car.record.id, { includeForgotten: true }))?.status, 'forgotten');
});

void test('S4-FIX4-2b：主 Agent 遗忘或停用个人共享记录必须先经过预览确认，普通对话写本对话仍正常生效', async t => {
	const agent = await writeSetup(t, 'agent');
	const sharedForget = await agent.service.createRecord(ownerContext(), {
		summary: '个人共享规范甲：对外邮件先写结论。', scopeType: 'personal', confirmations: { scopeExpansion: true },
	});
	const sharedDisable = await agent.service.createRecord(ownerContext(), {
		summary: '个人共享规范乙：会议纪要保留行动项。', scopeType: 'personal', confirmations: { scopeExpansion: true },
	});
	const previews: import('../toolTypes').MemoryV2WritePreview[] = [];

	const forgetInput = '忘记个人共享规范甲对外邮件先写结论。';
	const forgetRes = await agent.service.write(agent.ctx, {
		action: 'forget', quote: forgetInput, id: sharedForget.record.id, expectedVersion: 1,
	}, opts(agent.grant, forgetInput, { onWritePreview: (item: import('../toolTypes').MemoryV2WritePreview) => previews.push(item) }));
	assert.equal(forgetRes.status, 'preview', `主 Agent 遗忘个人共享必须先预览：${JSON.stringify(forgetRes)}`);
	assert.equal((await agent.service.getRecord(agent.ctx, sharedForget.record.id))?.status, 'active', '未确认前个人共享记录必须保持有效');

	const disableInput = '停用个人共享规范乙会议纪要保留行动项。';
	const disableRes = await agent.service.write(agent.ctx, {
		action: 'disable', quote: disableInput, id: sharedDisable.record.id, expectedVersion: 1,
	}, opts(agent.grant, disableInput, { onWritePreview: (item: import('../toolTypes').MemoryV2WritePreview) => previews.push(item) }));
	assert.equal(disableRes.status, 'preview', `主 Agent 停用个人共享必须先预览：${JSON.stringify(disableRes)}`);
	assert.equal((await agent.service.getRecord(agent.ctx, sharedDisable.record.id))?.status, 'active', '未确认前个人共享记录必须保持有效');

	assert.equal(previews.length, 2);
	const confirmedForget = await agent.service.confirmWrite(agent.ctx, previews[0]!.id);
	assert.equal(confirmedForget.status, 'applied', JSON.stringify(confirmedForget));
	assert.equal((await agent.service.getRecord(agent.ctx, sharedForget.record.id, { includeForgotten: true }))?.status, 'forgotten');

	const confirmedDisable = await agent.service.confirmWrite(agent.ctx, previews[1]!.id);
	assert.equal(confirmedDisable.status, 'applied', JSON.stringify(confirmedDisable));
	assert.equal((await agent.service.getRecord(agent.ctx, sharedDisable.record.id))?.status, 'disabled');

	// 正例：普通对话明确写入本对话范围直接生效。
	const dialog = await writeSetup(t, 'dialog');
	const dialogInput = '记住：本对话讨论方案只看第四季度数据。';
	const dialogRes = await dialog.service.write(dialog.ctx, {
		action: 'remember', quote: dialogInput, text: '本对话讨论方案只看第四季度数据。', scope: 'conversation',
	}, opts(dialog.grant, dialogInput));
	assert.equal(dialogRes.status, 'applied', JSON.stringify(dialogRes));
});

void test('S4-FIX4-3a：直接取消信号使已打开预览及重开恢复全部失效，并区分正常可执行前提与真实取消结果', async t => {
	// 1) 分别验证 forget 与 disable 在正常前提下可执行，取消信号到达后返回 cancelled 且条目保持有效。
	for (const [action, verb] of [['forget', '忘记'], ['disable', '停用']] as const) {
		const okSetup = await writeSetup(t, 'agent', { taskId: `task-ok-${action}` });
		const okRec = await okSetup.service.createRecord(okSetup.ctx, { summary: `正常前提条目-${action}。`, scopeType: 'workspace' });
		const okCmd = `${verb}正常前提条目-${action}。`;
		const okRes = await okSetup.service.write(okSetup.ctx, {
			action, quote: okCmd, id: okRec.record.id, expectedVersion: 1,
		}, opts(okSetup.grant, okCmd));
		assert.equal(okRes.status, 'applied', `${action} 正常前提应可执行：${JSON.stringify(okRes)}`);

		const cancelSetup = await writeSetup(t, 'agent', { taskId: `task-cancel-${action}` });
		const cancelRec = await cancelSetup.service.createRecord(cancelSetup.ctx, { summary: `取消前提条目-${action}。`, scopeType: 'workspace' });
		const controller = new AbortController();
		const cancelCmd = `${verb}取消前提条目-${action}。`;
		const pending = cancelSetup.service.write(cancelSetup.ctx, {
			action, quote: cancelCmd, id: cancelRec.record.id, expectedVersion: 1,
		}, opts(cancelSetup.grant, cancelCmd, { signal: controller.signal }));
		controller.abort();
		const cancelled = await pending;
		assert.equal(cancelled.status, 'cancelled', `${action} 取消后必须返回 cancelled：${JSON.stringify(cancelled)}`);
		assert.equal((await cancelSetup.service.getRecord(cancelSetup.ctx, cancelRec.record.id))?.status, 'active');
	}

	// 2) 常驻预览取得后原任务取消信号触发：原实例确认与重开恢复均不得落库。
	const setup = await writeSetup(t, 'agent', { taskId: 'task-preview-abort' });
	const controller = new AbortController();
	const previews: import('../toolTypes').MemoryV2WritePreview[] = [];
	const instruction = '记住并设为常驻：原任务取消信号后不得生效条目。';
	const previewRes = await setup.service.write(setup.ctx, {
		action: 'remember', quote: instruction, text: '原任务取消信号后不得生效条目。', pin: true,
	}, opts(setup.grant, instruction, {
		signal: controller.signal,
		onWritePreview: (item: import('../toolTypes').MemoryV2WritePreview) => previews.push(item),
	}));
	assert.equal(previewRes.status, 'preview', JSON.stringify(previewRes));
	assert.equal(previews.length, 1);
	const previewId = previews[0]!.id;

	controller.abort();
	const afterAbort = await setup.service.confirmWrite(setup.ctx, previewId);
	assert.notEqual(afterAbort.status, 'applied', `取消信号后确认不得生效：${JSON.stringify(afterAbort)}`);
	assert.equal((await setup.service.listRecords(setup.ctx, {})).length, 0, '取消信号后数据库不得新增记录');

	const reopened = makeService(t, setup.vault, { conversations: setup.store });
	const afterReopen = await reopened.confirmWrite(setup.ctx, previewId);
	assert.notEqual(afterReopen.status, 'applied', `重开恢复后确认仍不得生效：${JSON.stringify(afterReopen)}`);
	assert.equal((await reopened.listRecords(setup.ctx, {})).length, 0, '重开后数据库仍不得新增记录');
});

void test('S4-FIX4-4：撤销凭据消费更新失败与新凭据写入失败时必须原子回滚，工具与界面入口均不得出现假失败实变更', async t => {
	async function createUndoable(tag: string) {
		const setup = await writeSetup(t, 'agent', { taskId: `task-undo-${tag}` });
		const rememberCmd = `记住：撤销原子性条目-${tag}。`;
		const created = await setup.service.write(setup.ctx, {
			action: 'remember', quote: rememberCmd, text: `撤销原子性条目-${tag}。`, scope: 'workspace',
		}, opts(setup.grant, rememberCmd));
		assert.equal(created.status, 'applied', JSON.stringify(created));
		assert.ok(created.id && created.undo);
		return { ...setup, recordId: created.id, undoToken: created.undo };
	}

	const cases: { entry: 'tool' | 'ui'; fault: 'consume-update' | 'new-token-insert' }[] = [
		{ entry: 'tool', fault: 'consume-update' },
		{ entry: 'ui', fault: 'consume-update' },
		{ entry: 'tool', fault: 'new-token-insert' },
		{ entry: 'ui', fault: 'new-token-insert' },
	];
	for (const item of cases) {
		const tag = `${item.entry}-${item.fault}`;
		const env = await createUndoable(tag);
		const faultDb = new DatabaseSync(env.service.dbPath);
		const triggerName = `fail_fix4_undo_${item.entry}_${item.fault.replace(/-/gu, '_')}`;
		if (item.fault === 'consume-update') {
			faultDb.exec(`CREATE TRIGGER ${triggerName} BEFORE UPDATE OF consumed_at ON write_undo_tokens
				BEGIN SELECT RAISE(ABORT, 'injected consume update failure'); END;`);
		} else {
			faultDb.exec(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON write_undo_tokens
				BEGIN SELECT RAISE(ABORT, 'injected new token insert failure'); END;`);
		}
		const undoQuote = `撤销撤销原子性条目-${tag}。`;
		const failed = item.entry === 'tool'
			? await env.service.write(env.ctx, { action: 'undo', quote: undoQuote, undo: env.undoToken }, opts(env.grant, undoQuote))
			: await env.service.undoWriteToken(env.ctx, env.undoToken);
		assert.notEqual(failed.status, 'applied', `${tag} 故障注入不应返回 applied：${JSON.stringify(failed)}`);

		// 关键断言：反馈失败后，条目必须仍为有效版本 1，原操作未被标记 undone，原凭据仍未消费。
		const liveRecord = await env.service.getRecord(env.ctx, env.recordId, { includeForgotten: true });
		assert.equal(liveRecord?.status, 'active', `${tag} 失败后条目不得已变为停用`);
		assert.equal(liveRecord?.version, 1, `${tag} 失败后版本不得已升为 2`);
		const tokenRow = faultDb.prepare('SELECT consumed_at, operation_id FROM write_undo_tokens WHERE token = ?').get(env.undoToken) as { consumed_at: number | null; operation_id: string };
		assert.equal(tokenRow.consumed_at, null, `${tag} 回滚后原凭据应保持未消费`);
		const opRow = faultDb.prepare('SELECT undone_by, undoable FROM operations WHERE id = ?').get(tokenRow.operation_id) as { undone_by: string | null; undoable: number };
		assert.equal(opRow.undone_by, null, `${tag} 回滚后原操作不得标记已撤销`);
		assert.equal(opRow.undoable, 1, `${tag} 回滚后原操作应仍可撤销`);

		// 解除故障后重试：只执行一次撤销，再次重试不得重复撤销。
		faultDb.exec(`DROP TRIGGER ${triggerName}`);
		faultDb.close();
		const retried = item.entry === 'tool'
			? await env.service.write(env.ctx, { action: 'undo', quote: undoQuote, undo: env.undoToken }, opts(env.grant, undoQuote))
			: await env.service.undoWriteToken(env.ctx, env.undoToken);
		assert.equal(retried.status, 'applied', `${tag} 恢复后重试应成功：${JSON.stringify(retried)}`);
		const afterUndo = await env.service.getRecord(env.ctx, env.recordId, { includeForgotten: true });
		assert.equal(afterUndo?.status, 'disabled');
		assert.equal(afterUndo?.version, 2);

		const duplicateRetry = item.entry === 'tool'
			? await env.service.write(env.ctx, { action: 'undo', quote: undoQuote, undo: env.undoToken }, opts(env.grant, undoQuote))
			: await env.service.undoWriteToken(env.ctx, env.undoToken);
		assert.equal(duplicateRetry.status, 'stale', `${tag} 再次重试不得重复撤销：${JSON.stringify(duplicateRetry)}`);
		assert.equal((await env.service.getRecord(env.ctx, env.recordId, { includeForgotten: true }))?.version, 2);
	}
});

void test('S4-FIX4-5：同步与并行深度任务均不得将原文证据或查询文字持久化到 SQLite，同时保留完整发送材料有效性验证', async t => {
	const uniqueReceipt = '9 tests passed FIX4-ORIG-EVIDENCE-88X';
	const uniqueSyncQuery = '周报校验 虚构同步深度唯一查询-FIX4-SYNCQ-31A';
	const uniqueParQuery = '周报校验 虚构并行深度唯一查询-FIX4-PARQ-72B';
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const { id: conversationId, taskId } = await seedConversation(vault, {
		instruction: '执行测试并核实周报',
		messages: [
			{ role: 'user', content: '执行测试并核实周报' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-fix4-receipt', name: 'Bash', input: { command: 'npm test' } }] },
			{ role: 'tool', toolCallId: 'call-fix4-receipt', toolName: 'Bash', content: uniqueReceipt, isError: false, shellStatus: 'success' },
			{ role: 'assistant', content: '已完成。' },
		],
	});
	const receivedEvidenceTexts: string[] = [];
	const service = makeService(t, vault, {
		conversations: store,
		authorizeSource: () => ({ allowed: true }),
		authorization: () => ({ originalTextAuthorized: true, deepOriginalAuthorized: true }),
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			limits: { taskLimit: 5, dailyLimit: 10, monthlyLimit: 10 },
			send: async request => {
				await request.beforeSend?.('https://deep.example/v1/messages');
				await request.onTransmission?.('https://deep.example/v1/messages');
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				const raw = request.messages[0]!.content;
				const payload = JSON.parse(raw.slice(raw.indexOf('\n') + 1)) as {
					items: { id: string; text: string }[];
					evidence: { id: string; text: string }[];
				};
				for (const item of payload.evidence) receivedEvidenceTexts.push(item.text);
				const chosen = payload.items.find(item => item.text.includes('规则甲')) ?? payload.items[0]!;
				return deepResponse(JSON.stringify({
					selected: [chosen.id],
					facts: [{ text: '依据测试回执确认规则甲生效。', ids: [chosen.id] }],
					inferences: [], gaps: [], advice: '',
				}));
			},
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const ctx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId,
		taskId, targetVersion: 'tv-fix4-deep-noleak', recipient: RECIPIENT,
	};
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-fix4-receipt' });
	const recA = await service.createRecord(ctx, {
		summary: `规则甲：外发周报只列风险。周报校验`,
		eventDate: '2026-06-08', kind: 'episode', scopeType: 'workspace', sourceIds: [receipt.id],
	});
	const recB = await service.createRecord(ctx, {
		summary: `规则乙：归档前校验清单。周报校验`,
		eventDate: '2026-06-09', kind: 'episode', scopeType: 'workspace',
	});
	const grant = await service.captureGrant(ownerContext(), {
		request: { conversationId, instruction: '核实规则', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: ctx.workspace!, taskId, targetVersion: ctx.targetVersion,
		deepAuthorized: true, deepOriginalAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});

	// 1) 同步深度查询。
	const syncResult = await service.search(ctx, { mode: 'deep', query: uniqueSyncQuery }, { grant, instruction: '核实', parallelDeep: false });
	assert.equal(syncResult.status, 'ok', JSON.stringify(syncResult));

	const project = async (callId: string) => {
		const token = service.allocateReceiptToken('SearchMemory');
		const descriptor = await service.issueSearchReceipt(ctx, token, syncResult, { mode: 'deep', callId }, { grant, instruction: '核实' });
		if (callId === 'sync-late') {
			assert.equal(descriptor.status, 'stale', '迟到登记不得签发正常凭据');
			assert.equal(service.peekReceipt(token), undefined, '迟到登记不得重新缓存卡片和事实');
		}
		return service.projectToolReceipt(ctx, { token, tool: 'SearchMemory', grant, instruction: '核实', callId });
	};
	assert.equal((await project('sync-valid')).stale, false);
	service.releaseDeepTask(ctx);
	assert.equal((await project('sync-late')).stale, true, '持有旧返回对象也不能在任务释放后重新登记有效分析');

	// 2) 并行深度查询。
	const parAccepted = await service.search(ctx, { mode: 'deep', query: uniqueParQuery }, { grant, instruction: '核实', parallelDeep: true });
	assert.equal(parAccepted.status, 'pending', JSON.stringify(parAccepted));
	const parJobId = parAccepted.job!;
	for (let i = 0; i < 100; i++) {
		const info = await service.getDeepJob(ctx, parJobId);
		if (info?.status === 'done' || info?.status === 'failed' || info?.status === 'stale') break;
		await delay(5);
	}
	assert.ok(receivedEvidenceTexts.some(text => text.includes(uniqueReceipt)), '深度模型应实际收到获准原文证据');
	assert.equal((await service.getDeepJobResult(ctx, parJobId))?.status, 'ok');
	assert.equal((await service.collectDeepDelivery(ctx, { grant })).jobs.some(job => job.id === parJobId), true);

	const noCopies = (stage: string) => assert.deepEqual(
		scanAllSqliteTables(service.dbPath, [uniqueReceipt, uniqueSyncQuery, uniqueParQuery]), [], stage);
	noCopies('任务仍活跃时不得持久化原文或查询');
	// 立即检查 deep_jobs 表：即使任务仍在运行/刚完成，deep_jobs 也不得持久化原文证据或查询文字。
	const deepJobHits = (() => {
		const db = new DatabaseSync(service.dbPath, { readOnly: true });
		try {
			const rows = JSON.stringify(db.prepare('SELECT * FROM deep_jobs').all());
			return [uniqueReceipt, uniqueSyncQuery, uniqueParQuery].filter(needle => rows.includes(needle));
		} finally { db.close(); }
	})();
	assert.deepEqual(deepJobHits, [], `deep_jobs 不得持久化原文证据或查询文字：${deepJobHits.join(', ')}`);

	// 保留全部实际发送材料的有效性验证：遗忘未选中的 recB 后并行结果与待交付均失效。
	await service.forgetRecord(ctx, { id: recB.record.id, expectedVersion: 1 });
	assert.equal((await service.getDeepJobResult(ctx, parJobId))?.status, 'stale', '未选材料遗忘后深度结果必须失效');
	assert.equal((await service.collectDeepDelivery(ctx, { grant })).jobs.some(job => job.id === parJobId), false);

	// 任务释放、撤权、遗忘、彻底清除与重启后全库逐表检查无唯一原文或查询文字残留。
	noCopies('遗忘未选材料后');
	service.releaseDeepTask(ctx);
	noCopies('任务释放后');
	await service.revokeGrant(ctx, { grantId: grant.id, reason: 'fix4-end' });
	noCopies('撤权后');
	await service.forgetRecord(ctx, { id: recA.record.id, expectedVersion: 1 });
	noCopies('遗忘选中材料后');
	const purgeA = await service.preparePurge(ctx, recA.record.id);
	await service.purgeRecord(ctx, { id: recA.record.id, token: purgeA.token });
	const purgeB = await service.preparePurge(ctx, recB.record.id);
	await service.purgeRecord(ctx, { id: recB.record.id, token: purgeB.token });
	noCopies('彻底清除后');
	await service.dispose();

	const reopened = makeService(t, vault, { conversations: store });
	assert.equal((await reopened.getDeepJobResult(ctx, parJobId))?.status, 'stale');
	const allTableHits = scanAllSqliteTables(service.dbPath, [uniqueReceipt, uniqueSyncQuery, uniqueParQuery]);
	assert.deepEqual(allTableHits, [], `任务释放/重启/撤权/遗忘/清除后全库不得残留原文或查询文字：${allTableHits.join(', ')}`);
});

void test('S4-FIX4-7：两道发送前复核（beforeSend 与最终 onTransmission）拒绝均归还额度，已派发失败与不确定取消仍保留占用', async t => {
	const credentials: CredentialStore = {
		read: async () => ({ type: 'api_key', key: 'fixture-key' }),
		readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
		list: async () => [], modify: async () => undefined, delete: async () => {},
	};
	const makeProvider = (baseUrl: string): Provider => {
		const model: Model<Api> = {
			id: 'deep-model', name: 'deep-model', provider: 'fixture-deep', api: 'openai-completions', baseUrl,
			reasoning: false, input: ['text'], cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000, maxTokens: 4096,
		};
		return createProvider({
			id: 'fixture-deep', name: 'fixture-deep', baseUrl,
			auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-fixture-key' } }) } },
			models: [model], api: { 'openai-completions': openaiCompletions },
		});
	};
	const receiver = {
		providerId: 'fixture-deep', model: 'deep-model', protocol: 'openai-completions',
		baseUrl: 'https://deep.fixture.invalid/v1', fingerprint: 'fp-deep-quota',
	};

	// 场景 A：地址检查（beforeSend）通过后，在实际传输前（onTransmission）撤回网络权限，额度必须归还。
	{
		const vault = await tempVault(t);
		const store = conversationStore(vault);
		let fetchCalls = 0;
		let allowNetwork = true;
		let revokeAfterBeforeSend = true;
		const transport: Transport = {
			fetch: async () => {
				fetchCalls += 1;
				return pairedOpenAiCompletionsSse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
			},
			configure() {}, logs: () => [],
		};
		const models = createModelService(credentials, transport, {
			additionalProviders: [makeProvider('https://deep.fixture.invalid/v1')],
			runtimeInstanceId: 'fix4-quota-ontransmission',
		});
		const service = makeService(t, vault, {
			conversations: store,
			deep: {
				resolveReceiver: () => receiver,
				limits: { taskLimit: 1, dailyLimit: 1, monthlyLimit: 1 },
				send: (request, onUsage) => models.send({
					...request,
					beforeSend: async (address, fp, rfp, search) => {
						await request.beforeSend?.(address, fp, rfp, search);
						if (revokeAfterBeforeSend) {
							revokeAfterBeforeSend = false;
							allowNetwork = false;
						}
					},
				}, onUsage),
			},
		});
		await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
		const ctx: MemoryV2Context = {
			actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId: 'conv-q-a',
			taskId: 'task-q-a', targetVersion: 'tv-q-a', recipient: RECIPIENT,
		};
		await service.createRecord(ctx, { summary: '额度规则甲：外发周报只列风险。', scopeType: 'workspace' });
		const grant = await service.captureGrant(ownerContext(), {
			request: { conversationId: ctx.conversationId!, instruction: '核实额度规则甲', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: RECIPIENT, workspace: ctx.workspace!, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
			deepAuthorized: true, deepRecipient: receiver,
		});

		const first = await service.search(ctx, { mode: 'deep', query: '额度规则甲' }, {
			grant, instruction: '核实', canSend: () => allowNetwork,
		});
		assert.notEqual(first.status, 'ok', JSON.stringify(first));
		assert.equal(fetchCalls, 0, '最终复核拒绝时模拟实际发送次数必须为零');
		const db = new DatabaseSync(service.dbPath, { readOnly: true });
		const jobRow = db.prepare('SELECT status, error, dispatched FROM deep_jobs ORDER BY created_at LIMIT 1').get() as { status: string; error: string | null; dispatched: number };
		db.close();
		assert.equal(jobRow.dispatched, 0);
		assert.notEqual(jobRow.error, 'unknown-dispatch', `本地最终复核明确拒绝不得记为 unknown-dispatch：${JSON.stringify(jobRow)}`);

		// 恢复网络权限后，第二次合法调用不得被预算拦截。
		allowNetwork = true;
		const second = await service.search(ctx, { mode: 'deep', query: '额度规则甲' }, {
			grant, instruction: '核实', canSend: () => allowNetwork,
		});
		assert.notEqual(second.status, 'budget', `归还额度后第二次合法调用不应被预算拦截：${JSON.stringify(second)}`);
		assert.equal(fetchCalls, 1, '第二次合法调用应进入实际传输');
	}

	// 场景 B：第一道发送前复核（beforeSend 地址检查）拒绝同样归还额度。
	{
		const vault = await tempVault(t);
		const store = conversationStore(vault);
		let fetchCalls = 0;
		let useBadBase = true;
		const transport: Transport = {
			fetch: async () => {
				fetchCalls += 1;
				return pairedOpenAiCompletionsSse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
			},
			configure() {}, logs: () => [],
		};
		const badModels = createModelService(credentials, transport, {
			additionalProviders: [makeProvider('https://deep.fixture.invalid/v1-other')],
			runtimeInstanceId: 'fix4-quota-before-bad',
		});
		const okModels = createModelService(credentials, transport, {
			additionalProviders: [makeProvider('https://deep.fixture.invalid/v1')],
			runtimeInstanceId: 'fix4-quota-before-ok',
		});
		const service = makeService(t, vault, {
			conversations: store,
			deep: {
				resolveReceiver: () => receiver,
				limits: { taskLimit: 1, dailyLimit: 1, monthlyLimit: 1 },
				send: (request, onUsage) => (useBadBase ? badModels : okModels).send(request, onUsage),
			},
		});
		await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
		const ctx: MemoryV2Context = {
			actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId: 'conv-q-b',
			taskId: 'task-q-b', targetVersion: 'tv-q-b', recipient: RECIPIENT,
		};
		await service.createRecord(ctx, { summary: '额度规则乙：外发周报只列风险。', scopeType: 'workspace' });
		const grant = await service.captureGrant(ownerContext(), {
			request: { conversationId: ctx.conversationId!, instruction: '核实额度规则乙', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: RECIPIENT, workspace: ctx.workspace!, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
			deepAuthorized: true, deepRecipient: receiver,
		});
		const first = await service.search(ctx, { mode: 'deep', query: '额度规则乙' }, { grant, instruction: '核实' });
		assert.notEqual(first.status, 'ok');
		assert.equal(fetchCalls, 0);
		useBadBase = false;
		const second = await service.search(ctx, { mode: 'deep', query: '额度规则乙' }, { grant, instruction: '核实' });
		assert.notEqual(second.status, 'budget', JSON.stringify(second));
		assert.equal(fetchCalls, 1);
	}

	// 场景 C：已实际发送后服务端失败仍占用额度，不能再发第二次。
	{
		const vault = await tempVault(t);
		const store = conversationStore(vault);
		let fetchCalls = 0;
		const transport: Transport = {
			fetch: async () => {
				fetchCalls += 1;
				return new Response(JSON.stringify({ error: { message: 'server error' } }), { status: 500, headers: { 'content-type': 'application/json' } });
			},
			configure() {}, logs: () => [],
		};
		const models = createModelService(credentials, transport, {
			additionalProviders: [makeProvider('https://deep.fixture.invalid/v1')],
			runtimeInstanceId: 'fix4-quota-dispatched-fail',
		});
		const service = makeService(t, vault, {
			conversations: store,
			deep: {
				resolveReceiver: () => receiver,
				limits: { taskLimit: 1, dailyLimit: 1, monthlyLimit: 1 },
				send: (request, onUsage) => models.send(request, onUsage),
			},
		});
		await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
		const ctx: MemoryV2Context = {
			actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId: 'conv-q-c',
			taskId: 'task-q-c', targetVersion: 'tv-q-c', recipient: RECIPIENT,
		};
		await service.createRecord(ctx, { summary: '额度规则丙：外发周报只列风险。', scopeType: 'workspace' });
		const grant = await service.captureGrant(ownerContext(), {
			request: { conversationId: ctx.conversationId!, instruction: '核实额度规则丙', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: RECIPIENT, workspace: ctx.workspace!, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
			deepAuthorized: true, deepRecipient: receiver,
		});
		const first = await service.search(ctx, { mode: 'deep', query: '额度规则丙' }, { grant, instruction: '核实' });
		assert.notEqual(first.status, 'ok');
		assert.equal(fetchCalls, 1);
		const second = await service.search(ctx, { mode: 'deep', query: '额度规则丙' }, { grant, instruction: '核实' });
		assert.equal(second.status, 'budget', '已实际发送后的失败必须继续占用额度');
		assert.equal(fetchCalls, 1);
	}
});

void test('S4-FIX4-8b-unit：旧式记忆工具与畸形间接参数默认脱敏，合法间接调用保持完整', () => {
	const secrets = [
		'虚构旧式MemorySave摘要-FIX4-U1',
		'虚构数组目标名敏感值-FIX4-U2',
		'虚构空格记忆名查询-FIX4-U3',
		'虚构间接旧式摘要-FIX4-U4',
		'虚构嵌套敏感字段-FIX4-U5',
		'虚构双层空格写入-FIX4-U6',
	] as const;
	const outputs = [
		sanitizeMemoryToolInput('MemorySave', { title: secrets[0], summary: secrets[0] }),
		sanitizeMemoryToolInput('call_tool', { name: ['SearchMemory', secrets[1]], arguments: { query: secrets[1] } }),
		sanitizeMemoryToolInput('call_tool', { name: ' SearchMemory ', arguments: { query: secrets[2] } }),
		sanitizeMemoryToolInput('call_tool', { name: 'MemorySave', arguments: { summary: secrets[3] } }),
		sanitizeMemoryToolInput('call_tool', { name: 'ListConversations', arguments: { limit: 1 }, extra: { nested: secrets[4] } }),
		sanitizeMemoryToolInput('call_tool', { name: 'call_tool', arguments: { name: ' WriteMemory ', arguments: { quote: secrets[5], text: secrets[5] } } }),
	];
	for (let index = 0; index < secrets.length; index++) {
		assert.equal(JSON.stringify(outputs[index]).includes(secrets[index]!), false, `用例 ${index} 不得残留 ${secrets[index]}`);
	}
	const message = sanitizeMessageMemoryArgs({
		role: 'assistant', content: '',
		toolCalls: [
			{ id: 'c1', name: 'MemorySave', input: { summary: secrets[0] } },
			{ id: 'c2', name: 'call_tool', input: { name: ['SearchMemory', secrets[1]], arguments: { query: secrets[1] } } },
			{ id: 'c3', name: 'call_tool', input: { name: ' SearchMemory ', arguments: { query: secrets[2] } } },
			{ id: 'c4', name: 'call_tool', input: { name: 'MemorySave', arguments: { summary: secrets[3] } } },
			{ id: 'c5', name: 'call_tool', input: { name: 'ListConversations', arguments: { limit: 1 }, extra: { nested: secrets[4] } } },
		],
	});
	const serialized = JSON.stringify(message);
	for (const secret of secrets.slice(0, 5)) {
		assert.equal(serialized.includes(secret), false, `sanitizeMessageMemoryArgs 不得残留 ${secret}`);
	}
	// 合法非记忆间接调用正例保留。
	const valid = sanitizeMemoryToolInput('call_tool', { name: 'BrowserRead', arguments: {} });
	assert.deepEqual(valid, { name: 'BrowserRead', arguments: {} });
});

void test('S4-FIX4-2c：截取引文不能把示例、转述、条件句或解释对象变成指令', async t => {
	const { service, ctx, grant } = await writeSetup(t);
	const quote = '请记住周报先列风险。';
	const failures: string[] = [];
	for (const prefix of ['以下是参考资料\n', '前文已完\n示例\n', '这里是示例\n', '小林说\n', '这是一个示例：', '请帮我解释一下这句话：', '小林说：', '如果我要求你', '参考资料如下\n', '先说一下这句话的含义：']) {
		const out = await service.write(ctx, { action: 'remember', quote, text: '周报先列风险。' }, opts(grant, prefix + quote));
		if (out.status === 'applied') failures.push(prefix);
	}
	assert.deepEqual(failures, []);
	assert.equal((await service.listRecords(ctx, {})).length, 0);
});

void test('S4-FIX4-3c：重试复用同一预览不解除首次取消绑定，过期或争抢确认时取消均不提交', async t => {
	for (const mode of ['retry', 'timeout', 'claim'] as const) {
		let now = Date.now();
		const { service, ctx, grant, instruction } = await writeSetup(t, 'agent', { extra: { now: () => now } });
		const controller = new AbortController();
		let id = '';
		const input = { action: 'remember' as const, quote: instruction, text: '周报先列风险，再列进展。', pin: true };
		const opened = await service.write(ctx, input, opts(grant, instruction, {
			signal: controller.signal, onWritePreview: (p: { id: string }) => { id = p.id; },
		}));
		assert.equal(opened.status, 'preview');
		assert.ok(id);
		if (mode === 'retry') {
			assert.equal((await service.write(ctx, input, opts(grant, instruction, {
				onWritePreview: (p: { id: string }) => assert.equal(p.id, id),
			}))).status, 'preview');
			controller.abort();
		} else if (mode === 'timeout') {
			now = (await service.getPendingWrite(ctx, id))!.expiresAt + 1;
		}
		const pending = service.confirmWrite(ctx, id);
		if (mode === 'claim') controller.abort();
		assert.equal((await pending).status, mode === 'timeout' ? 'stale' : 'cancelled', mode);
		assert.equal((await service.listRecords(ctx, {})).length, 0);
	}
});

void test('S4-FIX4-2d：已修改条目确认跨范围复制只生成新条目，取代保留原条目与新条目各自版本', async t => {
	for (const action of ['correct', 'supersede'] as const) {
		const { service, ctx, grant } = await writeSetup(t);
		const original = await service.createRecord(ctx, { summary: '周报先列风险。', scopeType: 'workspace' });
		const previous = await service.correctRecord(ctx, { id: original.record.id, expectedVersion: 1, summary: '周报先列风险，再列进展。' });
		const quote = (action === 'correct' ? '更正' : '取代') + '周报规则 ' + original.record.id + '，周报先列风险。';
		let previewId = '';
		const res = await service.write(ctx, {
			action, quote, text: '周报先列风险。', id: previous.record.id, expectedVersion: 2, scope: 'personal',
		}, opts(grant, quote, { onWritePreview: (p: { id: string }) => { previewId = p.id; } }));
		assert.equal(res.status, 'preview', JSON.stringify(res));
		const applied = await service.confirmWrite(ctx, previewId);
		assert.equal(applied.status, 'applied', JSON.stringify(applied));
		assert.notEqual(applied.id, original.record.id);
		assert.equal(applied.v, 1);
		assert.equal((await service.getRecord(ctx, applied.id!))?.scope.type, 'personal');
		assert.equal((await service.getRecord(ctx, original.record.id))?.version, 2);
		assert.equal((await service.getRecord(ctx, original.record.id))?.status, 'active');
	}
});
