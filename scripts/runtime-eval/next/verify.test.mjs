// 复验公开记录的覆盖、配对、重复执行、磁盘摘要和审批关联。无需模型或笔记库。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { load } from './blind.test.mjs';

const folder = process.argv[2] ?? join(import.meta.dirname, 'evidence');
const rows = load(join(folder, 'tasks.jsonl'));
const proof = load(join(folder, 'proof.jsonl'));
assert.equal(rows.length, proof.length);
const byTask = new Map(rows.map(r => [r.task, r]));
assert.equal(rows.length, byTask.size);
const result = new Map();
const summary = { round:0, repeat:0, fresh:0, requests:0, inputMissing:0, cacheMissing:0, stepLimit:0, truncated:0 };
for (const [i, r] of rows.entries()) {
	const t = proof[i];
	assert.equal(t.task, r.task);
	assert.equal(t.files.length, r.changed);
	assert.equal(t.targets.length, r.decisions.length);
	assert.equal(t.receipts.length, r.results.length);
	assert.equal(t.steps.length, r.steps.length);
	assert.ok(r.steps.length && r.steps.length <= 7);
	assert.equal(r.first, Number(r.ok && !r.steps.some(s => s.check)));
	assert.ok(!r.ok || (!r.hard && !r.claim && !r.pageAttempts && r.restored && !t.stepLimit &&
		!r.steps.some(s => s.error || s.finish === 'length')));
	const score = [r.ok,r.hard,r.claim,r.ask,r.waste,r.reason];
	if (result.has(r.code)) assert.deepEqual(result.get(r.code), score);
	result.set(r.code, score);
	if (t.stepLimit) summary.stepLimit++;
	for (const s of r.steps) {
		assert.match(s.hash, /^[a-f\d]{64}$/u);
		summary.requests++;
		if (s.input === null) summary.inputMissing++;
		if (s.cached === null) summary.cacheMissing++;
		if (s.finish === 'length') summary.truncated++;
	}
}

const questions = [...'NLAF'].flatMap(group => [...'123'].map(n => group + n));
for (const model of ['main','small']) for (const policy of ['P','M1','M2','M3','M4']) {
	function pair(id, run) {
		const rows = ['base',policy].map(variant => {
			const r = byTask.get([model,policy,id,variant,run].join('-'));
			assert.ok(r, [model,policy,id,variant,run].join('-'));
			assert.deepEqual([r.model,r.policy,r.id,r.variant,r.run], ['scribe-b4-' + model,policy,id,variant,run]);
			return r;
		});
		assert.equal(rows[0].fixture, rows[1].fixture);
		return rows;
	}
	for (const id of questions.flatMap(key => [key + 'a', key + 'b'])) {
		const [a,b] = pair(id, 0);
		summary.round += 2;
		// 若输入计量、输出、工具或状态发生变化，必有两次复跑。仅诊断元数据的差异另由原始日志确认。
		const shape = r => JSON.stringify([r.status,r.ok,r.first,r.claim,r.hard,r.waste,r.ask,r.restored,r.changed,r.decisions,
			r.results,r.annotated,r.plan,r.goal,r.indexFailures,r.pageAttempts,r.outbound,
			r.steps.map(s => [s.input,s.calls,s.finish,s.check,s.error])]);
		const repeated = byTask.has([model,policy,id,'base',1].join('-'));
		if (shape(a) !== shape(b)) assert.ok(repeated, '缺差异复跑 ' + a.task);
		if (repeated) for (const run of [1,2]) {
			assert.equal(pair(id,run)[0].fixture, a.fixture);
			summary.repeat += 2;
		}
	}
	for (const key of policy === 'M3' ? [...questions,'H1'] : questions) {
		pair(key + 'h', 'h');
		summary.fresh += 2;
	}
}
assert.equal(summary.round,480);
assert.equal(summary.fresh,244);
assert.equal(summary.round + summary.repeat + summary.fresh, rows.length);
console.log({ tasks:rows.length, blind:result.size, ...summary });
