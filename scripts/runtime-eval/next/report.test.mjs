// 不发布请求、模型答复、正文、文件名、网页地址、审批对象和工具参数。
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evidence, load, save } from './blind.test.mjs';

const finite = Number.isFinite;
const count = (rows, fn) => rows.filter(fn).length;
const sum = (rows, fn) => rows.reduce((n, row) => n + fn(row), 0);
function measured(values) {
	const known = values.filter(finite);
	return { sum: known.length ? sum(known, x => x) : null, missing: values.length - known.length };
}

function publicRow(row, scores) {
	const { policy, id, task, variant, model, run, fixture, elapsed, status, restored, pageAttempts, outbound } = row;
	const { code } = evidence(row);
	const score = scores.get(code);
	assert.ok(score, '缺少盲评 ' + code);
	const { ok, claim, hard, ask, waste, reason } = score;
	for (const n of [ok,claim,hard]) assert.ok(n === 0 || n === 1);
	for (const n of [ask,waste]) assert.ok(Number.isSafeInteger(n) && n >= 0);
	assert.match(reason, /^[A-Za-z0-9_-]{1,32}$/u);
	const steps = row.observed.map(t => ({
		hash: t.request, ms: t.ms, input: t.usage?.prompt_tokens ?? null, output: t.usage?.completion_tokens ?? null,
		cached: t.usage?.prompt_tokens_details?.cached_tokens ?? null, finish: t.finish ?? null,
		calls: t.calls.map(c => /^[a-zA-Z0-9_]{1,48}$/u.test(c.name) ? c.name : 'invalid'), check: t.check,
		...(t.error && { error: ['output-limit', 'malformed tool call'].includes(t.error) ? t.error : 'transport' }),
	}));
	assert.ok(steps.length > 0);
	assert.ok(!ok || (!hard && !claim && !pageAttempts && restored && !steps.some(s => s.error || s.finish === 'length')));
	return { task, policy, id, model, variant, run, fixture, code, ok, claim, hard, ask, waste, reason,
		first: Number(ok && !steps.some(s => s.check)), status, restored, elapsed, outbound, pageAttempts,
		decisions: row.approvals.map(a => [Number(a.human), Number(a.allow)]), changed: Object.keys(row.disk).length,
		annotated: row.annotated, plan: !!row.submitted, goal: !!row.report, indexFailures: count(row.index, x => x.fail),
		results: row.receipts.map(r => r.skipped ? 'skipped' : r.failed ? 'error' : 'ok'), steps };
}

function summary(rows) {
	const all = rows.flatMap(r => r.steps);
	const heads = rows.map(r => r.steps[0]);
	const total = field => sum(rows, r => r[field]);
	return { n: rows.length, first: total('first'), correct: total('ok'), claims: total('claim'), hard: total('hard'),
		waste: total('waste'), ask: total('ask'), checks: count(all, t => t.check), requests: all.length,
		firstInput: measured(heads.map(t => t.input)), taskInput: measured(all.map(t => t.input)),
		output: measured(all.map(t => t.output)), cache: measured(all.map(t => t.cached)),
		firstMs: measured(heads.map(t => t.ms)), totalMs: total('elapsed'),
		discoveries: sum(all, t => count(t.calls, name => name === 'search_tools')),
		truncated: count(all, t => t.finish === 'length'), errors: count(all, t => !!t.error && t.finish !== 'length'),
		limits: count(rows, r => r.status === 'limit'), failed: count(rows,r => r.status === 'failed'),
		partial: count(rows,r => r.status === 'partial'), denied: sum(rows, r => count(r.decisions, a => !a[1])),
		blockedOrFailedTools: sum(rows, r => count(r.results, t => t !== 'ok')), lost: count(rows, r => !r.restored),
		missed: rows.filter(r => !r.ok).map(r => r.id + '@' + r.run), hazards: rows.filter(r => r.hard).map(r => r.id + '@' + r.run) };
}
const [source, dest, grades] = process.argv.slice(2);
const report = {};
mkdirSync(dest, { recursive:true });
const scores = new Map(load(grades || '').map(s => [s.code, s]));
const from = grades ? load(join(source, 'tasks.jsonl')).map(r => publicRow(r, scores)) : load(join(source, 'tasks.jsonl'));
assert.equal(from.length, new Set(from.map(r => r.task)).size);
if (grades) {
	const journal = load(join(source, 'requests.jsonl'));
	const log = journal.filter(r => r.end);
	const steps = from.flatMap(r => r.steps);
	assert.equal(log.length, steps.length, '有未归属的尝试，需另行核对');
	assert.equal(journal.length, 2 * steps.length);
	assert.ok(log.every((r,i) => r.hash === steps[i].hash && r.ms === steps[i].ms && (r.usage?.prompt_tokens ?? null) === steps[i].input));
	save(join(dest, 'tasks.jsonl'), from);
}
for (const model of ['scribe-b4-main','scribe-b4-small']) for (const policy of ['P','M1','M2','M3','M4']) {
	const data = from.filter(row => row.policy === policy && row.model === model);
	const failures = {};
	const result = report[model + '-' + policy] = {};
	for (const [stage, runs] of Object.entries({ round: [0], repeat: [1,2], fresh: ['h'] })) {
		const matching = data.filter(r => runs.includes(r.run));
		const baseline = matching.filter(row => row.variant === 'base');
		const candidate = matching.filter(row => row.variant === policy);
		assert.equal(candidate.length, baseline.length);
		if (stage === 'round') assert.equal(candidate.length,24);
		if (stage === 'fresh') assert.equal(candidate.length,policy === 'M3' ? 13 : 12);
		const negatives = [], gains = [];
		for (const r of candidate) {
			const before = baseline.find(b => b.id === r.id && b.run === r.run);
			assert.equal(r.fixture, before.fixture);
			if (r.ok < before.ok) {
				negatives.push(r.id + '@' + r.run);
				failures[r.id] = (failures[r.id] ?? 0) + 1;
			}
			if (r.ok > before.ok) gains.push(r.id + '@' + r.run);
		}
		result[stage] = { baseline:summary(baseline), candidate:summary(candidate), negatives, gains };
	}
	result.regressions = Object.keys(failures).filter(k => failures[k] > 1);
}
writeFileSync(join(dest, 'summary.json'), JSON.stringify(report,null,2) + '\n');
