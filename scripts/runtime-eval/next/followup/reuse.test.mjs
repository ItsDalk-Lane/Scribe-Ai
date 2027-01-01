// 原试验与修复组须在同一冻结源码上运行。只接收原始基准任务行及其逐次日志的逐字节副本。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from '../build.test.mjs';

const [source, target, stage, groups] = process.argv.slice(2);
const policies = groups.split(',');
assert.ok(policies.length && policies.every(p => /^(P|M[1-4])$/u.test(p)));
assert.ok(['round','repeat','fresh'].includes(stage));
const ids = { round:[0], repeat:[1,2], fresh:['h'] }[stage];
const temporary = realpathSync(tmpdir()) + '/';
assert.ok(realpathSync(source).startsWith(temporary));
assert.ok(resolve(target).startsWith(tmpdir() + '/') || resolve(target).startsWith(temporary));
mkdirSync(target, { recursive:true, mode:0o700 });
assert.ok(realpathSync(target).startsWith(temporary));
assert.notEqual(realpathSync(target), realpathSync(source));
assert.ok(!existsSync(join(tmpdir(),'scribe-local-eval-1234.lock')), '请等单一调度队列暂停后再准备基准');
const hash = input => createHash('sha256').update(input).digest('hex');
const dir = join(target,'bin/base');
await build(dir, 'base');
const hashes = [];
for (const name of ['run.cjs','providers.cjs']) {
	const copy = readFileSync(join(dir,name));
	assert.ok(copy.equals(readFileSync(join(source,'bin/base',name))), '基准程序有变化，须实测');
	hashes.push(hash(copy));
}
assert.equal(hashes.join(' '),readFileSync(join(source,'base.sha256'),'utf8'));
const lines = path => existsSync(path) ? readFileSync(path,'utf8').split('\n').filter(Boolean) : [];
const raw = (folder, key) => lines(join(folder,key + '.jsonl'));
const append = (key, line) => appendFileSync(join(target,key + '.jsonl'), line + '\n', { mode:0o600, flush:true });
function byTask(folder) {
	const tasks = new Map();
	for (const line of raw(folder,'tasks')) {
		const row = JSON.parse(line);
		assert.ok(!tasks.has(row.task));
		tasks.set(row.task, { row, line, requests:[] });
	}
	for (const line of raw(folder,'requests')) {
		const { task } = JSON.parse(line);
		assert.ok(tasks.has(task),'存在尚未归属的请求');
		tasks.get(task).requests.push(line);
	}
	return tasks;
}
const before = byTask(source);
const after = byTask(target);
// 对复跑取严格子集。发现输入用量、答复或步骤不同时一定要复跑，未命中的差异仍由调度器现场执行。
function required(r) {
	if (stage !== 'repeat') return true;
	const task = variant => after.get([r.model.slice('scribe-b4-'.length),r.policy,r.id,variant,0].join('-')).row;
	const value = t => JSON.stringify([t.answer,t.status,t.approvals,t.disk,t.restored,t.error,
		t.observed.map(m => [m.usage?.prompt_tokens,m.text,m.calls,m.error,m.finish,m.check])]);
	return value(task('base')) !== value(task(r.policy));
}
let reused = 0, requests = 0;
for (const [task, entry] of before) {
	const { row, line } = entry;
	if (row.variant !== 'base' || !ids.includes(row.run) || !policies.includes(row.policy) || !required(row)) continue;
	if (after.has(task)) {
		assert.deepEqual(after.get(task), entry);
		continue;
	}
	assert.equal(row.observed.length * 2, entry.requests.length);
	assert.ok(row.observed.length);
	for (const [i, step] of row.observed.entries()) {
		const [start,end] = entry.requests.slice(i*2,i*2+2).map(s => JSON.parse(s));
		assert.ok(start.start && end.end && start.n === i && end.n === i);
		assert.equal(step.request,start.hash);
		assert.equal(step.request,end.hash);
		assert.deepEqual(step.usage ?? null, end.usage);
	}
	for (const s of entry.requests) append('requests',s);
	append('tasks',line);
	append('reuse', JSON.stringify({task, row:hash(line), requests:hash(entry.requests.join('\n'))}));
	reused++;
	requests += row.observed.length;
}
console.log({ stage, reused, requests });
