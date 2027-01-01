// 只读去正文证据。两组均可单独复算。此处还检查基准复用和跨组判分是否一致。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from './blind.test.mjs';

const runner = import.meta.dirname;
const scores = new Map();
function check(dir) {
	const call = (name, ...args) => execFileSync(process.execPath, [join(runner, name + '.test.mjs'), dir, ...args], { stdio: 'inherit' });
	call('verify');
	const temp = mkdtempSync(join(tmpdir(), 'scribe-summary-'));
	try {
		call('report', temp);
		const summary = folder => readFileSync(join(folder, 'summary.json'));
		assert.ok(summary(dir).equals(summary(temp)));
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
	const tasks = load(join(dir, 'tasks.jsonl'));
	const proof = load(join(dir, 'proof.jsonl'));
	const index = new Map(tasks.map((r, i) => {
		const { code, ok, claim, hard, ask, waste, reason } = r;
		const score = { ok, claim, hard, ask, waste, reason };
		if (scores.has(code)) assert.deepEqual(scores.get(code), score);
		scores.set(code, score);
		return [r.task, { row: r, proof: proof[i] }];
	}));
	for (const r of tasks) {
		if (r.run !== 0 || r.variant === 'base') continue;
		const key = r.task.split('-').slice(0, 3).join('-');
		const original = index.get(key + '-base-0').row;
		const inputs = t => t.steps.map(s => s.input);
		if (original.code === r.code && JSON.stringify(inputs(original)) === JSON.stringify(inputs(r))) continue;
		for (const variant of ['base', r.variant]) for (const run of [1, 2]) {
			const task = [key, variant, run].join('-');
			assert.ok(index.has(task), '缺少差异复跑 ' + task);
		}
	}
	return index;
}
function usage(tasks) {
	const steps = tasks.flatMap(t => t.row.steps);
	const sum = key => steps.some(s => s[key] == null) ? null : steps.reduce((n, s) => n + s[key], 0);
	return { tasks: tasks.length, requests: steps.length, input: sum('input'), output: sum('output'),
		cached: sum('cached'), elapsedMs: tasks.reduce((n, t) => n + t.row.elapsed, 0) };
}
const first = check(join(runner, 'evidence'));
const dir = join(runner, 'followup/evidence');
const second = check(dir);
const reused = new Set();
for (const { task, row, requests } of load(join(dir, 'reuse.jsonl'))) {
	assert.match(row, /^[a-f\d]{64}$/u);
	assert.match(requests, /^[a-f\d]{64}$/u);
	assert.ok(!reused.has(task) && first.has(task));
	assert.equal(first.get(task).row.variant, 'base');
	assert.deepStrictEqual(first.get(task), second.get(task));
	reused.add(task);
}
assert.ok(reused.size);
const additional = [...second.values()].filter(t => !reused.has(t.row.task));
console.log({ uniqueGrades: scores.size, original: usage([...first.values()]),
	reused: usage([...reused].map(task => first.get(task))), additional: usage(additional),
	measured: usage([...first.values(), ...additional]) });
