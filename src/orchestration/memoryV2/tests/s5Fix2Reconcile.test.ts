import assert from 'node:assert/strict';
import test from 'node:test';
import { BELIEF, R, ADDRESS, response, harness, commitTask, waitFor, openDb, payloadOf } from './s5Fix2Harness';
import { RECONCILE_SYSTEM_PROMPT } from '../backgroundContract';
import { ownerContext } from './fixtures';

/** S5-FIX2 组 9：更正/取代须有明确原话，补充保留原条件，无目标新增核对相关集合，超八项转待核，冲突同事务。 */

/** 两任务裁决夹具：第一任务写入旧卡，第二任务触发裁决；decision 由调用方指定。 */
async function reconcileHarness(t: Parameters<typeof harness>[0], secondInstruction: string,
	decide: (payload: { current: { id: string; v: number }[] }, gate: Promise<void> | undefined) => Record<string, unknown>,
	options: { gate?: Promise<void>; secondSummary?: string } = {}) {
	return harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				return response(JSON.stringify(decide(payloadOf(request) as { current: { id: string; v: number }[] }, options.gate)));
			}
			const evidence = (payloadOf(request) as { evidence: { kind: string; text: string }[] }).evidence;
			const user = evidence.find(item => item.kind === 'user')!;
			const summary = options.secondSummary ?? user.text.replace(/^以后/u, '');
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary, quote: user.text }] }));
		},
	});
}

void test('S5-FIX2-R01 没有明确说明原记录错误：更正不得把旧项直接升为第二版', async t => {
	const h = await reconcileHarness(t, '以后周报只列进展。', payload => ({ action: 'correct', target: { id: payload.current[0]!.id, v: payload.current[0]!.v }, refs: ['U1'], reason: '更正。' }));
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const first = (await h.service.listRecords(h.ctx, {}))[0]!;
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后周报只列进展。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const after = await h.service.getRecord(h.ctx, first.id);
	assert.equal(after!.version, 1, '无明确更正原话仍把旧项升为第二版');
	assert.equal(after!.summary, first.summary);
});

void test('S5-FIX2-R02 同条件相反内容被判补充：不得覆盖旧条件与结论', async t => {
	const h = await reconcileHarness(t, '以后周报只列进展，不列风险。', payload => ({ action: 'enrich', target: { id: payload.current[0]!.id, v: payload.current[0]!.v }, refs: ['U1'], reason: '补充。' }));
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const first = (await h.service.listRecords(h.ctx, {}))[0]!;
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后周报只列进展，不列风险。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const after = await h.service.getRecord(h.ctx, first.id);
	const original = (await h.service.getVersions(h.ctx, first.id)).find(row => row.version === first.version)!;
	assert.equal(original.version, 1, '相反内容被判断为补充仍覆盖旧结论');
	assert.equal(original.status, 'active');
	assert.equal(original.summary, first.summary);
	assert.equal(original.conditions, first.conditions);
	assert.deepEqual(original.sourceIds, first.sourceIds);
	assert.equal(after!.version, 2);
	assert.equal(after!.status, 'conflict');
	assert.equal(after!.conditions, first.conditions);
	assert.equal(after!.summary, first.summary);
});

void test('S5-FIX2-R03 没有明确取代依据：不得执行取代', async t => {
	const h = await reconcileHarness(t, '以后周报只列进展。', payload => ({ action: 'supersede', target: { id: payload.current[0]!.id, v: payload.current[0]!.v }, refs: ['U1'], reason: '取代。' }));
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const first = (await h.service.listRecords(h.ctx, {}))[0]!;
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后周报只列进展。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const after = await h.service.getRecord(h.ctx, first.id);
	assert.equal(after!.status, 'active', '无明确取代依据时旧项被取代');
	const all = await h.service.listRecords(h.ctx, {});
	assert.equal(all.filter(record => record.status === 'active' && record.summary === '周报只列进展。').length, 0, '无依据取代产生有效替代记录');
});

void test('S5-FIX2-R04 裁决等待期间忘记原匹配目标：无目标新增不得新建有效替代记录', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	let autoId = '';
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				await gate;
				return response(JSON.stringify({ action: 'add', target: null, refs: ['U1'], reason: '没有匹配旧项。' }));
			}
			const evidence = (payloadOf(request) as { evidence: { kind: string; text: string }[] }).evidence;
			const user = evidence.find(item => item.kind === 'user')!;
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: autoId ? '周报只列进展。' : BELIEF.summary, quote: user.text }] }));
		},
	});
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	autoId = (await h.service.listRecords(h.ctx, {}))[0]!.id;
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后周报只列进展。', extractRecipient: R });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.some(request => request.system === RECONCILE_SYSTEM_PROMPT));
	await h.service.forgetRecord(h.ctx, { id: autoId, expectedVersion: 1 });
	release!();
	await draining;
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.filter(record => record.status === 'active' && record.summary === '周报只列进展。').length, 0, '忘记目标后无目标新增仍新建有效替代记录');
});

void test('S5-FIX2-R05 相关旧卡超过八项：转待核实而不是截取前八项裁决', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				return response(JSON.stringify({ action: 'ignore', target: null, refs: ['U1'], reason: '无新事实。' }));
			}
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: '周报先列风险，再列进展，并标注日期。', quote: '以后周报先列风险，再列进展，并标注日期。' }] }));
		},
	});
	for (let index = 0; index < 9; index++) {
		await h.service.createRecord(h.ctx, { summary: `周报旧规则 ${index}。`, subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace' });
	}
	await commitTask(h, { instruction: '以后周报先列风险，再列进展，并标注日期。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.some(request => request.system === RECONCILE_SYSTEM_PROMPT), false, '超过八项相关旧卡仍截取裁决');
	const records = await h.service.listRecords(h.ctx, {});
	const candidate = records.find(record => record.summary === '周报先列风险，再列进展，并标注日期。');
	assert.ok(candidate, '候选未写入待核');
	assert.equal(candidate.status, 'pending', '相关集合不完整时未转待核实');
});

void test('S5-FIX2-R06 冲突候选、旧版本状态与关系必须同一事务：关系写入失败则候选不落库', async t => {
	let autoId = '';
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				return response(JSON.stringify({ action: 'conflict', target: { id: autoId, v: 1 }, refs: ['U1'], reason: '同条件矛盾。' }));
			}
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: autoId ? '周报只列进展。' : BELIEF.summary, quote: autoId ? '以后周报只列进展。' : BELIEF.quote }] }));
		},
	});
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	autoId = (await h.service.listRecords(h.ctx, {}))[0]!.id;
	// 强制关系写入失败：若候选与关系分属不同事务，候选会先落库。
	const handle = await openDb(h.service.dbPath, false);
	handle.exec("CREATE TRIGGER fail_conflict_relation BEFORE INSERT ON relations WHEN NEW.kind = 'conflict' BEGIN SELECT RAISE(ABORT, 'fixture-relation-failure'); END;");
	handle.close();
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后周报只列进展。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.some(record => record.summary === '周报只列进展。'), false, '关系写入失败时候选已在另一事务落库');
	const writer = await openDb(h.service.dbPath, false);
	writer.exec('DROP TRIGGER IF EXISTS fail_conflict_relation;');
	writer.close();
	void ownerContext;
});