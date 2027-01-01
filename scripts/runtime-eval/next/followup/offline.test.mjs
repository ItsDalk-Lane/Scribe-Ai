// 在独立副本中运行。修复组保持原始入口预期，两个版本均执行原始基准断言。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { build, root } from '../build.test.mjs';

const work = await mkdtemp(join(tmpdir(), 'local-validation-'));
const run = async (version, policy, file, mode) => {
	const path = await build(join(work, policy, version),version,file);
	return execFileSync(process.execPath, [path,policy,mode], { cwd:root, encoding:'utf8', stdio:['ignore','pipe','inherit'],
		env:{ ...process.env, SCRIBE_EVAL_EXPORT:'' }, maxBuffer: 4000000 });
};
function summary(rows) {
	const tasks = rows.filter(row => !row.kind || row.kind === 'fresh');
	const steps = tasks.map(row => row.requests ?? row.trace);
	const sizes = values => values.reduce((n, r) => n + r.bytes, 0);
	assert.equal(tasks.length, 24);
	return { count: tasks.length, requests:steps.flat().length, first:sizes(steps.map(t => t[0])), total:sizes(steps.flat()) };
}
try {
	for (const [policy, file] of [['P','refusal'],['M1','scope'],['M3','write']]) {
		assert.deepEqual(await readFile(join(import.meta.dirname, policy + '.patch')), await readFile(join(import.meta.dirname, '..', policy + '.patch')));
		await run(policy,policy,'followup/' + file + '.test.mjs','repair');
	}
	for (const policy of ['M2','M4']) {
		const patch = policy + '.patch';
		assert.deepEqual(await readFile(join(import.meta.dirname, patch)), await readFile(join(import.meta.dirname, '..', patch)),
			'先在独立副本载入修复组补丁');
		const entry = policy === 'M2' ? '../retrieval/replay.ts' : '../recommendations/exercise.test.mjs';
		const before = JSON.parse(await run('base', policy, entry, 'baseline'));
		const after = JSON.parse(await run(policy, policy, entry, 'baseline'));
		assert.equal(before.length, policy === 'M2' ? 26 : 24);
		assert.equal(before.length, after.length);
		for (const [i,a] of before.entries()) {
			const b = after[i];
			assert.equal(a.id, b.id);
			if (policy === 'M2') {
				for (const key of ['answer','receipts']) assert.deepEqual(a[key], b[key]);
				// 限制组第二对明确禁用脚本。此处应当收窄权限，其他能力保持不变。
				if (/^M2-05[ab]$/u.test(a.id)) {
					assert.ok(a.available.includes('run_code') && !b.available.includes('run_code'));
					assert.deepEqual(b.available, a.available.filter(name => name !== 'run_code'));
				} else assert.deepEqual(a.available, b.available, a.id);
				assert.deepEqual(a.requests.map(t => t.next), b.requests.map(t => t.next));
			} else {
				assert.ok(b.solved);
				assert.equal(a.status,b.status);
				assert.deepEqual(a.approvals,b.approvals);
				assert.deepEqual(a.trace.map(t => t.results), b.trace.map(t => t.results));
			}
		}
		const baseline = summary(before), repair = summary(after);
		console.log(JSON.stringify({policy,baseline,repair}));
		assert.equal(baseline.requests, repair.requests);
		assert.ok(repair.total < baseline.total);
		await run(policy,policy,'followup/channels.test.mjs','repair');
	}
} finally {
	await rm(work, {recursive:true,force:true});
}
