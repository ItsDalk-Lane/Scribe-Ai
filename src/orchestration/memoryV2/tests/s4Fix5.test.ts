import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { conversationStore, makeService, ownerContext, seedConversation, tempVault, TEST_OWNER } from './fixtures';
import type { MemoryV2Context } from '../types';
import type { MemoryV2WriteInput } from '../toolTypes';

const { DatabaseSync } = createRequire(join(process.cwd(), 'package.json'))('node:sqlite') as {
	DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => DatabaseSyncType;
};
const main = { providerId: 'main', model: 'fixture', protocol: 'openai-completions', baseUrl: 'https://main.fixture.invalid/v1', fingerprint: 'main' };
const receiver = { providerId: 'deep', model: 'fixture', protocol: 'anthropic-messages', baseUrl: 'https://deep.fixture.invalid/v1', fingerprint: 'deep' };
const marker = 'FICTION_ONLY_VALUE_S4F5';
const sensitive = '周报校验 API_KEY=' + marker;

function tableHits(path: string): string[] {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
		return tables.filter(({ name }) => JSON.stringify(db.prepare('SELECT * FROM "' + name + '"').all()).includes(marker)).map(({ name }) => name);
	} finally { db.close(); }
}

async function setup(t: TestContext, sourceText = '虚构测试通过 9 项。') {
	const vault = await tempVault(t);
	const { id: conversationId, taskId } = await seedConversation(vault, {
		instruction: '核对周报校验',
		messages: [
			{ role: 'user', content: '核对周报校验' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'fixture-call', name: 'Bash', input: { command: 'npm test' } }] },
			{ role: 'tool', toolCallId: 'fixture-call', toolName: 'Bash', content: sourceText, shellStatus: 'success', isError: false },
			{ role: 'assistant', content: '完成。' },
		],
	});
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault },
		conversationId, taskId, targetVersion: 'fixture-target', recipient: main };
	const sent: { items: { text: string; id: string }[]; evidence: { text: string }[]; question: string; context: string }[] = [];
	const hooks: { beforeTransmission?: () => void; responseText?: string } = {};
	const service = makeService(t, vault, {
		conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
		authorization: () => ({ originalTextAuthorized: true, deepOriginalAuthorized: true }),
		deep: {
			resolveReceiver: () => receiver, limits: { taskLimit: 5, dailyLimit: 10, monthlyLimit: 10 },
			send: async request => {
				const address = receiver.baseUrl + '/messages';
				await request.beforeSend?.(address);
				hooks.beforeTransmission?.();
				await request.onTransmission?.(address);
				await request.onDispatch?.(address, 0);
				const wire = request.messages[0]!.content;
				const payload = JSON.parse(wire.slice(wire.indexOf('\n') + 1)) as typeof sent[number];
				sent.push(payload);
				const id = payload.items[0]!.id;
				return { content: JSON.stringify({ selected: [id], facts: [{ text: hooks.responseText ?? '周报须复核。', ids: [id] }],
					inferences: [], gaps: [], advice: '' }), toolCalls: [], stopReason: 'end', raw: {} as never };
			},
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const grant = await service.captureGrant(ownerContext(), {
		request: { conversationId, instruction: '核对周报校验', refs: [] }, entry: 'agent', capturedBy: 'submit', recipient: main,
		workspace: ctx.workspace!, taskId, targetVersion: ctx.targetVersion, deepAuthorized: true, originalTextAuthorized: true,
		deepOriginalAuthorized: true, deepRecipient: receiver,
	});
	const write = (instruction: string, input: MemoryV2WriteInput) => service.write(ctx, input, { grant, instruction, userTexts: [instruction] });
	const query = { mode: 'deep' as const, query: '周报校验' };
	const options = { grant, instruction: '核对周报校验', parallelDeep: false };
	const withReceipt = async () => {
		const source = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'fixture-call' });
		return (await service.createRecord(ctx, { summary: '周报校验规则甲，先复核。', scopeType: 'workspace', kind: 'episode',
			eventDate: '2026-06-08', sourceIds: [source.id] })).record;
	};
	// 只改隔离库内的虚构记录，复现旧版本已留存的受限卡片，不依赖新写入入口是否允许。
	const simulateOldCard = (id: string, text = sensitive) => {
		const db = new DatabaseSync(service.dbPath);
		try {
			assert.equal(db.prepare('UPDATE record_versions SET summary = ? WHERE record_id = ? AND version = 1').run(text, id).changes, 1);
		} finally { db.close(); }
	};
	return { service, ctx, write, grant, withReceipt, sent, simulateOldCard, hooks, query, options };
}

void test('S4-FIX5-1：完整要求中记忆动词的对象仍须是记忆，不得改同名文件、界面或任务', async t => {
	const failures: number[] = [];
	const cases = [
		['请删除周报规则', '删除周报规则', 'forget'],
		['请移除周报提醒按钮', '移除周报提醒', 'forget'],
		['请禁用周报提醒定时任务', '禁用周报提醒', 'disable'],
		['请关闭周报窗口中的记忆提示', '关闭周报', 'disable'],
		['请修改周报标题为周报摘要', '修改周报标题为周报摘要', 'correct'],
		['请把周报规则.md 改为周报摘要', '把周报规则.md 改为周报摘要', 'supersede'],
	] as const;
	for (const [i, [instruction, quote, action]] of cases.entries()) {
		const { service, ctx, write } = await setup(t);
		const { record } = await service.createRecord(ctx, { summary: '周报规则周报提醒周报标题周报摘要周报窗口 ' + i });
		const result = await write(instruction, { action, quote, id: record.id, expectedVersion: 1,
			...(action === 'correct' || action === 'supersede' ? { text: '周报摘要' } : {}) });
		if (!['invalid', 'denied'].includes(result.status)) failures.push(i);
		const after = await service.getRecord(ctx, record.id, { includeForgotten: true });
		assert.deepEqual([after?.status, after?.version], ['active', 1]);
	}
	assert.deepEqual(failures, []);
});

void test('S4-FIX5-2：范围出现在动作之前或之后，不能截掉范围后共享到其他会话', async t => {
	for (const instruction of ['仅在当前对话记住：周报先列结论。', '记住：周报先列结论。只在本次对话生效。']) {
		const { service, ctx, write } = await setup(t);
		const result = await write(instruction, { action: 'remember', quote: '记住：周报先列结论。', text: '周报先列结论。', scope: 'workspace' });
		assert.equal(result.status, 'applied', '明确范围由宿主直接收窄');
		const record = await service.getRecord(ctx, result.id!);
		assert.equal(record?.scope.type, 'conversation');
		assert.equal(await service.getRecord({ ...ctx, conversationId: 'different' }, result.id!), undefined);
	}
});

void test('S4-FIX5-2：同对话允许更正，仅本对话的条件不得改动其他范围中的原条目', async t => {
	const { service, ctx, write } = await setup(t);
	const text = '仅本对话中周报先校验。';
	const quote = '记住：' + text;
	const created = await write(quote, { action: 'remember', quote, text });
	assert.equal(created.status, 'applied');
	const corrected = '更正周报规则：仅本对话中周报先校验再归档。';
	const correction = await write(corrected, { action: 'correct', quote: corrected, id: created.id!, expectedVersion: 1,
		text: '仅本对话中周报先校验再归档。' });
	assert.equal(correction.status, 'applied');
	assert.equal((await service.getRecord(ctx, created.id!))?.scope.type, 'conversation');
	const original = await service.createRecord(ctx, { summary: '归档前先校验清单。', scopeType: 'workspace' });
	const change = '更正归档规则：仅本对话中归档前先校验清单并留档。';
	const changed = await write(change, { action: 'correct', quote: change, id: original.record.id, expectedVersion: 1, text: '仅本对话中归档前先校验清单并留档。' });
	assert.notEqual(changed.status, 'applied');
	assert.equal((await service.getRecord(ctx, original.record.id))?.version, 1);
});

void test('S4-FIX5-2：不允许把有条件的更正或取代写成无条件规则', async t => {
	for (const action of ['correct', 'supersede'] as const) {
		const { service, ctx, write } = await setup(t);
		const { record } = await service.createRecord(ctx, { summary: '归档前先校验清单。' });
		const quote = (action === 'correct' ? '更正' : '取代') + '归档规则：归档前先校验清单。';
		const result = await write(quote + '但只有主管审批后才能归档。', { action, quote, text: '归档前先校验清单。', id: record.id, expectedVersion: 1 });
		assert.notEqual(result.status, 'applied');
		assert.equal((await service.getRecord(ctx, record.id))?.version, 1);
	}
});

void test('S4-FIX5-3：禁止保留的资料和仅本轮的临时要求不进入条目、预览和撤销记录', async t => {
	const { service, ctx, write } = await setup(t);
	const blocked = [
		sensitive, '周报账户的密码是 ' + marker, '周报访问令牌：' + marker, '周报密钥为' + marker,
		'周报 Authorization: Bearer ' + marker, '周报凭据 ' + marker, '周报仅本轮使用' + marker,
		'仅这一次周报按此格式 ' + marker, '禁止留存的资料 ' + marker, '周报 token=' + marker,
	];
	const failures: number[] = [];
	for (const [i, text] of blocked.entries()) {
		const quote = '记住：' + text;
		const result = await write(quote, { action: 'remember', quote, text, pin: i % 2 === 0 });
		if (!['denied', 'invalid'].includes(result.status)) failures.push(i);
	}
	assert.deepEqual(tableHits(service.dbPath), [], '虚构唯一文字不应出现于任何记忆逻辑表');
	assert.deepEqual(failures, []);
	assert.equal((await service.listPendingWrites(ctx)).length, 0);
	const normal = '周报发布前检查密码是否已轮换，禁止在周报中披露密钥。';
	assert.equal((await write('记住：' + normal, { action: 'remember', quote: '记住：' + normal, text: normal })).status, 'applied');
});

void test('S4-FIX5-3：禁止留存的条件在引文外仍有效，也不能截去凭据标签只保留值', async t => {
	const { service, write } = await setup(t);
	for (const [instruction, quote, text] of [
		['记住：周报方案' + marker + '。该资料不得留存。', '记住：周报方案' + marker, '周报方案' + marker],
		['记住：周报密码是' + marker, '记住：周报密码是' + marker, marker],
	]) {
		const result = await write(instruction!, { action: 'remember', quote: quote!, text: text!, pin: true });
		assert.ok(['denied', 'invalid'].includes(result.status));
	}
	assert.deepEqual(tableHits(service.dbPath), []);
});

void test('S4-FIX5-3：手工表单预览、新建、更正和取代共用阻断规则，正常编辑不受影响', async t => {
	const { service, ctx } = await setup(t);
	const { record } = await service.createRecord(ctx, { summary: '周报规则先检查来源。' });
	const target = { id: record.id, expectedVersion: 1 };
	const attempted = [
		() => service.previewForm(ctx, { summary: '周报', body: sensitive }),
		() => service.createRecord(ctx, { summary: '周报', title: sensitive }),
		() => service.createRecord(ctx, { summary: '周报', conditions: sensitive }),
		() => service.createRecord(ctx, { summary: '周报', subject: sensitive }),
		() => service.createRecord(ctx, { summary: '周报', topic: sensitive }),
		() => service.supersedeRecord(ctx, { ...target, summary: sensitive }),
		() => service.correctRecord(ctx, { ...target, body: sensitive }),
	];
	const accepted: number[] = [];
	for (const [i, run] of attempted.entries()) {
		try { await run(); accepted.push(i); }
		catch (error) {
			assert.equal(String(error).includes(marker), false);
			assert.ok(['invalid', 'denied'].includes((error as { code: string }).code));
		}
	}
	assert.deepEqual(accepted, []);
	assert.deepEqual(tableHits(service.dbPath), []);
	assert.equal((await service.correctRecord(ctx, { ...target, summary: '周报先核对来源和日期。' })).record.version, 2);
});

void test('S4-FIX5-3：已存在的敏感待办不能通过恢复确认写入', async t => {
	const { service, ctx, write } = await setup(t);
	const quote = '请记住：周报先核对来源。';
	const preview = await write(quote, { action: 'remember', quote, text: '周报先核对来源。', pin: true });
	assert.equal(preview.status, 'preview');
	const pending = (await service.listPendingWrites(ctx))[0]!;
	const db = new DatabaseSync(service.dbPath);
	try { db.prepare('UPDATE pending_writes SET text = ?, quote = ? WHERE id = ?').run(sensitive, '记住：' + sensitive, pending.id); }
	finally { db.close(); }
	assert.notEqual((await service.confirmWrite(ctx, pending.id)).status, 'applied');
	assert.deepEqual(tableHits(service.dbPath), []);
	assert.equal((await service.listRecords(ctx)).length, 0);
});

void test('S4-FIX5-3：深度候选仅有受限条目时不审批、不派发，混合时只发送合规卡片', async t => {
	const { service, ctx, sent, simulateOldCard, query, options } = await setup(t);
	const { record } = await service.createRecord(ctx, { summary: '周报校验待核对。' });
	simulateOldCard(record.id);
	assert.equal((await service.searchDeepPreflight(ctx, query, options)).allowed, false);
	assert.equal((await service.search(ctx, query, options)).status, 'empty');
	assert.equal(sent.length, 0);
	await service.createRecord(ctx, { summary: '周报校验先复核来源。' });
	assert.equal((await service.search(ctx, query, options)).status, 'ok');
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0]!.items.map(card => card.text.includes(marker)), [false]);
	const fast = await service.search(ctx, { query: query.query }, options);
	assert.equal(JSON.stringify(fast).includes(marker), false);
});

void test('S4-FIX5-3：已授权的正常原文可发送，含凭据或禁止转交的原文必须排除', async t => {
	for (const source of ['虚构测试通过 9 项。', sensitive, '仅供本地核对，禁止转交：' + marker, 'a'.repeat(485) + sensitive]) {
		const { service, ctx, sent, withReceipt, query, options } = await setup(t, source);
		const card = await withReceipt();
		const result = await service.search(ctx, query, options);
		assert.equal(result.status, 'ok');
		assert.equal(sent.length, 1);
		assert.equal(sent[0]!.items.length, 1);
		assert.equal(sent[0]!.evidence.length, source.includes(marker) ? 0 : 1, '截断前须检查完整原文');
		if (!source.includes(marker)) assert.equal(sent[0]!.evidence[0]!.text, source);
		const ref = card.sourceIds[0]!;
		const excerpt = await service.search(ctx, { mode: 'source', id: card.id, ref }, options);
		assert.equal(Boolean(excerpt.excerpt), !source.includes(marker));
	}
});

void test('S4-FIX5-3：审批白名单不能越过发出前的最后一次资料复核', async t => {
	const { service, ctx, sent, withReceipt, hooks, simulateOldCard, query, options } = await setup(t);
	const card = await withReceipt();
	const preflight = await service.searchDeepPreflight(ctx, query, options);
	assert.ok(preflight.allowed);
	hooks.beforeTransmission = () => simulateOldCard(card.id);
	const result = await service.search(ctx, query, { ...options, approvedDigest: preflight.approval.digest });
	assert.equal(sent.length, 0);
	assert.equal(result.status, 'stale');
});

void test('S4-FIX5-3：深度推理生成的受限文字不进入主模型回执', async t => {
	const { service, ctx, hooks, withReceipt, query, options } = await setup(t);
	await withReceipt();
	hooks.responseText = sensitive;
	const result = await service.search(ctx, query, options);
	assert.equal(JSON.stringify(result).includes(marker), false);
	assert.equal(result.analysis, null);
});

void test('S4-FIX5-1：文件主题的记忆可以被明确删除，停用同名提醒服务不能停用规则', async t => {
	const { service, ctx, write } = await setup(t);
	const { record } = await service.createRecord(ctx, { summary: '周报文件的归档规则。' });
	const quote = '请删除关于周报文件的记忆。';
	assert.equal((await write(quote, { action: 'forget', quote, id: record.id, expectedVersion: 1 })).status, 'applied');
	const reminder = await service.createRecord(ctx, { summary: '周报规则的提醒服务每周一发送。' });
	const instruction = '请停用周报规则的提醒服务。';
	const action = await write(instruction, { action: 'disable', quote: '停用周报规则', id: reminder.record.id, expectedVersion: 1 });
	assert.equal(action.status, 'invalid');
	assert.equal((await service.getRecord(ctx, reminder.record.id))?.status, 'active');
});

void test('S4-FIX5-2：完整的多句规则可保存，省略后续否定或截止日期则不能生效', async t => {
	const { service, ctx, write } = await setup(t);
	for (const suffix of ['未签字的不发。', '有效至本周日。', '不含附件。']) {
		const quote = '记住：周报可以发送。';
		const out = await write(quote + suffix, { action: 'remember', quote, text: '周报可以发送。' });
		assert.notEqual(out.status, 'applied');
	}
	const text = '周报可以发送。但只有主管审批后才发送。';
	const quote = '记住：' + text;
	const written = await write(quote, { action: 'remember', quote, text });
	assert.equal(written.status, 'applied');
	assert.deepEqual((await service.listRecords(ctx)).map(x => x.summary), [text]);
});

void test('S4-FIX5-2：插话收窄到本对话时不能沿用最初的工作区范围，禁止留存同样有效', async t => {
	for (const later of ['只允许在这个对话中使用。', '以上内容请勿留存。']) {
		const { service, ctx, grant } = await setup(t);
		const text = '周报按来源核验。';
		const quote = '记住：' + text;
		const result = await service.write(ctx, { action: 'remember', quote, text, scope: 'workspace' },
			{ grant, instruction: quote, userTexts: [quote, later], steeringTexts: [later] });
		if (later.startsWith('只')) {
			assert.equal(result.status, 'applied');
			assert.equal((await service.getRecord(ctx, result.id!))?.scope.type, 'conversation');
		} else {
			assert.ok(['denied', 'invalid', 'cancelled'].includes(result.status));
			assert.equal((await service.listRecords(ctx)).length, 0);
		}
	}
});

void test('S4-FIX5-3：禁止留存的多种表述不能通过表单或文本写入，普通的带条件规则仍可保存', async t => {
	const { service, ctx, write } = await setup(t);
	const blocked = ['这是一条一次性要求。', '此内容不应留存。', '不要把这段资料保存到记忆。', '我的登录口令是：', 'API Key 为', '密码：'];
	const failures: number[] = [];
	for (const [i, prefix] of blocked.entries()) {
		try { await service.createRecord(ctx, { summary: prefix + marker }); failures.push(i); }
		catch (error) { assert.equal((error as { code: string }).code, 'invalid'); }
	}
	assert.deepEqual(failures, []);
	assert.deepEqual(tableHits(service.dbPath), []);
	const text = '审批失败后不能保存草稿。';
	const quote = '记住：' + text;
	assert.equal((await write(quote, { action: 'remember', quote, text })).status, 'applied');
});

void test('S4-FIX5-3：审批前检查完整问题、长上下文和插话，禁止转给模型的资料不能被截短再发送', async t => {
	const { service, ctx, sent, withReceipt, query, options } = await setup(t);
	await withReceipt();
	for (const extra of [
		{ instruction: '周报'.repeat(230) + sensitive },
		{ steeringTexts: ['本段请勿发送给模型。' + marker] },
		{ instruction: '请深入核实周报，不允许向其他模型发送这段资料。' + marker },
		{ instruction: '这一段仅在本地处理。' + marker },
	]) {
		assert.equal((await service.searchDeepPreflight(ctx, query, { ...options, ...extra })).allowed, false);
		assert.equal((await service.search(ctx, query, { ...options, ...extra })).status, 'denied');
	}
	assert.equal(sent.length, 0);
});

void test('S4-FIX5-1：引文不能缩短遗忘对象，更正后的新内容不能用来匹配旧目标', async t => {
	const { service, ctx, write } = await setup(t);
	const { record } = await service.createRecord(ctx, { summary: '周报先列风险，再列进展。' });
	const target = { id: record.id, expectedVersion: 1 };
	for (const input of [
		{ action: 'correct' as const, quote: '更正汽车规则：周报先列风险，再列进展。', text: record.summary },
		{ action: 'forget' as const, quote: '忘记周报' },
	]) {
		const instruction = input.action === 'correct' ? input.quote : '忘记周报颜色提醒。';
		assert.equal((await write(instruction, { ...input, ...target })).status, 'invalid');
	}
	assert.equal((await service.getRecord(ctx, record.id))?.version, 1);
});

void test('S4-FIX5-2：另起一句的礼貌限制或补充约束不能省略，也不能由模型截取后常驻', async t => {
	const { service, ctx, write } = await setup(t);
	const text = '周报可对外发送。';
	const quote = '请记住：' + text;
	for (const suffix of ['请勿发送附件。', '另外，主管审核通过才可以发。', '仅工作日适用。']) {
		for (const pin of [true, false]) {
			const out = await write(quote + suffix, { action: 'remember', quote, text, pin });
			assert.equal(out.status, 'invalid', '需要补充原始条件，不能生成截短的待办');
		}
	}
	assert.equal((await service.listPendingWrites(ctx)).length, 0);
	assert.equal((await service.listRecords(ctx)).length, 0);
});

void test('S4-FIX5-3：明示用完后不得留存、非转交资料与令牌值不能通过深度问题或卡片发送', async t => {
	for (const restricted of ['用完后不要保存以下资料。', '本资料不可传给外部模型。', '身份令牌为', '登录凭证：', '私钥：']) {
		const { service, ctx, sent, simulateOldCard, options, query } = await setup(t);
		const text = restricted + marker;
		const { record } = await service.createRecord(ctx, { summary: '周报校验先看来源。' });
		assert.equal((await service.search(ctx, { ...query, query: query.query + text }, options)).status, 'denied');
		simulateOldCard(record.id, query.query + text);
		assert.equal((await service.search(ctx, query, options)).status, 'empty');
		assert.equal(sent.length, 0);
	}
});
