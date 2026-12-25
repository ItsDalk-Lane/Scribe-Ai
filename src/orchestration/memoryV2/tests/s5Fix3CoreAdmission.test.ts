import assert from 'node:assert/strict';
import test from 'node:test';
import { harness3, ADDRESS, BELIEF, CHAT, ordinaryMessages, openDb } from './s5Fix3Harness';
import { task, json, result, rows, restricted } from './s5Fix3CoreHelpers';
import { RECONCILE_SYSTEM_PROMPT } from '../backgroundContract';

for (const scenario of ['quoted','exception','false-method','real-method','positive']) void test('S5-FIX3-D 授权跨会话实际自动召回 ' + scenario, async t => {
	const method = scenario.endsWith('method');
	const instruction = scenario === 'quoted' ? '对方邮件中原文：‘以后周报先列风险，再列进展。’请逐句翻译。'
		: scenario === 'exception' ? BELIEF.summary + '例外是外发版只列进展。' : method ? '运行测试。' : BELIEF.quote;
	const candidate = method ? { ...BELIEF, kind: 'method', subject: '测试', topic: '测试', when: '验证测试', quote: '', refs: ['V1'],
		summary: scenario === 'real-method' ? 'npm test 验证 9 tests passed。' : '备份服务器完成全量归档。',
		steps: scenario === 'real-method' ? ['npm test'] : ['恢复备份','核实清单'], result: '9 tests passed' }
		: { ...BELIEF, quote: scenario === 'exception' ? BELIEF.summary : BELIEF.quote };
	const h = await harness3(t, { send: async req => { await req.onDispatch!(ADDRESS, 0); return json({ candidates: [candidate] }); } });
	await task(h, 'one', instruction, ordinaryMessages(instruction));
	const ctx = { ...h.ctx, conversationId: 'other', taskId: 'other-task', targetVersion: 'other-version', recipient: CHAT };
	const ask = method ? '验证测试时如何运行 npm test 得到 9 tests passed，如何完成备份服务器全量归档？' : '帮我起草这周的周报。';
	const grant = await h.service.captureGrant(ctx, { request: { conversationId: 'other', instruction: ask, refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: CHAT, workspace: h.ctx.workspace, taskId: 'other-task', targetVersion: 'other-version' });
	const prepared = await h.service.quickPrepare(ctx, { instruction: ask, grant });
	const active = await h.service.listRecords(h.ctx, { status: 'active' });
	const allowed = scenario === 'positive' || scenario === 'real-method';
	assert.deepEqual([active.length,prepared.recallCards.length], allowed ? [1,1] : [0,0]);
});

const cases = {
	add: '以后周报另附进度表。', parallel: '以后外发周报只列风险。', enrich: '以后周报先列风险，再列进展，并标注日期。',
	correct: '更正周报要求，之前错了，周报只列进展。', supersede: '从现在起周报改为只列进展。',
	conflict: '以后周报只列进展。', review: '以后周报考虑注明日期。', ignore: '以后周报先列风险，再列进展即可。',
	contradiction: '以后周报只列进展。', sensitive: '以后周报先列风险，再列进展，并标注日期。', rollback: '以后周报只列进展。',
};
for (const [scenario,text] of Object.entries(cases)) void test('S5-FIX3-R 真实裁决和版本关系 ' + scenario, async t => {
	const action = scenario === 'contradiction' ? 'enrich' : scenario === 'rollback' ? 'conflict' : scenario;
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		if (scenario === 'sensitive' && req.system === RECONCILE_SYSTEM_PROMPT) {
			return json({ ...JSON.parse(result(req, 'enrich').content), reason: restricted });
		}
		return result(req, action);
	} });
	await task(h);
	const old = (await h.service.listRecords(h.ctx, {}))[0]!;
	assert.ok(old);
	const derived = await h.service.createDerivedItem(h.ctx, { kind: 'wiki', scopeType: 'workspace', inputs: [{ recordId: old.id, version: 1 }], content: '旧规则。' });
	if (scenario === 'rollback') {
		const db = await openDb(h.service.dbPath, false);
		try { db.exec("CREATE TRIGGER stop_relation BEFORE INSERT ON relations BEGIN SELECT RAISE(ABORT,'模拟关系写入失败'); END"); } finally { db.close(); }
	}
	await task(h,'two',text);
	assert.equal(h.calls.filter(r => r.system === RECONCILE_SYSTEM_PROMPT).length, 1);
	const latest = (await h.service.getRecord(h.ctx, old.id))!;
	const previous = (await rows(h,'SELECT status,summary FROM record_versions WHERE record_id=? AND version=1',old.id))[0]!;
	const relations = await rows(h,'SELECT * FROM relations WHERE to_id=?', old.id);
	const ops = await rows(h,"SELECT o.action FROM operations o JOIN background_jobs j ON j.id=o.job_id WHERE j.conversation_id='two'");
	const records = (await rows(h, 'SELECT id,status FROM records WHERE id<>?', old.id));
	const conflict = scenario === 'conflict' || scenario === 'contradiction';
	const changed = conflict || ['enrich','correct','supersede'].includes(scenario);
	const noChange = ['rollback','sensitive','ignore'].includes(scenario);
	assert.deepEqual([previous.status,previous.summary], ['active',BELIEF.summary]);
	assert.equal(latest.version, changed ? 2 : 1);
	assert.equal((await rows(h,'SELECT status FROM derived_items WHERE id=?',derived.id))[0]!.status, changed ? 'invalid' : 'valid');
	assert.equal(ops.length, noChange ? 0 : 1);
	assert.equal(records.length, noChange || scenario === 'correct' || scenario === 'enrich' ? 0 : 1);
	if (records.length) {
		assert.equal(records[0]!.status, conflict ? 'conflict' : scenario === 'review' ? 'pending' : 'active');
		assert.ok((await rows(h, 'SELECT source_id FROM record_sources WHERE record_id=?',String(records[0]!.id))).length);
	}
	assert.equal(relations.length, conflict || scenario === 'supersede' || scenario === 'enrich' ? 1 : 0);
	if (conflict) {
		assert.equal(latest.status, 'conflict');
		assert.equal(relations[0]?.kind, 'conflict');
		assert.equal(relations[0]?.to_version, 2);
		assert.deepEqual(latest.sourceIds, old.sourceIds);
	} else if (scenario === 'enrich' || scenario === 'correct') {
		assert.ok(latest.sourceIds.some(id => !old.sourceIds.includes(id)));
		if (scenario === 'enrich') {
			assert.ok(latest.sourceIds.includes(old.sourceIds[0]!));
			const link = relations[0]!;
			assert.deepEqual([link.kind,link.from_id,link.from_version,link.to_version], ['supplement',old.id,2,1]);
		}
		assert.equal(latest.summary, text.replace(/^以后/u,''));
	}
});
