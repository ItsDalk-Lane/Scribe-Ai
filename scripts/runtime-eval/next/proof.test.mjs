// 从逐次派发日志补充不含正文的操作证据。只在隔离目录中读取模型输出。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { load, save } from './blind.test.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const packed = value => digest(JSON.stringify(value));
const [dir, target] = process.argv.slice(2);
const tasks = load(join(dir, 'tasks.jsonl'));
const log = load(join(dir, 'requests.jsonl'));
assert.ok(tasks.length > 0);
let n = 0;
const checks = tasks.map(r => {
	const { task, observed, receipts, approvals, disk, error } = r;
	for (const [i, t] of observed.entries()) {
		const start = log[n++], end = log[n++];
		assert.equal(start.task, task);
		assert.equal(end.task, task);
		assert.equal(start.n, i);
		assert.equal(end.n, i);
		assert.equal(start.hash, t.request);
		assert.equal(end.hash, t.request);
		assert.deepEqual(end.usage, t.usage ?? null);
		assert.equal(end.ms, t.ms);
		assert.equal(end.finish, t.finish);
		assert.equal(end.error, t.error);
		assert.ok(end.end >= start.start);
	}
	// 单独记录七次派发后的本机任务上限。该状态在产品中是 failed。
	return { task, answer: digest(r.answer), stepLimit: error === 'step-limit', files: Object.entries(disk)
		.map(([name,text]) => [digest(name), digest(text), Buffer.byteLength(text)]),
		targets: approvals.map(a => digest(a.target ?? '')), receipts: receipts.map(t => ({
			id: t.id, name: /^[\w-]{1,48}$/u.test(t.name) ? t.name : 'invalid', result: packed(t.content),
			...(t.reads.length && { reads: t.reads.map(f => [digest(f.path), digest(f.fingerprint ?? ''), f.start, f.end, f.lineCount]) }),
			...(t.execution?.truncated && { truncated:true }),
		})), searches: r.searches.length, indexCalls: r.index.length, activity: r.activity.length,
		steps: observed.map(t => ({ bytes:t.bytes, direct:packed(t.direct ?? null), calls:packed(t.calls) })) };
});
assert.equal(log.length, n);
save(join(target, 'proof.jsonl'), checks);
console.log('已匹配任务及模型派发', tasks.length, n / 2);
