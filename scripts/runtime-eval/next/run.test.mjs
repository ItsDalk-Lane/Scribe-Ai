// 只向本机已经加载且名字、窗口都匹配的实例发送。每次只有一个任务可以使用模型。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, appendFileSync, realpathSync } from 'node:fs';
import { join, resolve, dirname as dirnameOf } from 'node:path';
import { tmpdir } from 'node:os';
import { build, root } from './build.test.mjs';

const [mode, folder, requested, selector, ...selection] = process.argv.slice(2);
assert.ok(['trial', 'round', 'repeat', 'fresh', 'joint'].includes(mode));
assert.match(requested, /^(main|small|both)$/u);
const models = requested === 'both' ? ['main', 'small'] : [requested];
const groups = ['P', 'M1', 'M2', 'M3', 'M4'];
const strategies = selector === 'all' ? groups : selector.split(',');
assert.ok(strategies.length && strategies.every(p => groups.includes(p)));
assert.ok(mode !== 'joint' || strategies.length > 1);
const entries = [...'NLAF'].flatMap(label => [1, 2, 3].map(n => label + n));
const ids = mode === 'fresh' ? entries.map(key => key + 'h') : mode === 'trial' ?
	selection : entries.flatMap(key => [key + 'a', key + 'b']);
assert.ok(ids.length && ids.every(id => /^[NLAF][123][abh]$/u.test(id)));
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const path = resolve(folder);
assert.ok(path.startsWith(realpathSync(tmpdir()) + '/') || path.startsWith(tmpdir() + '/'), '输出须位于本机临时目录');
mkdirSync(path, { recursive: true, mode: 0o700 });
assert.ok(realpathSync(path).startsWith(realpathSync(tmpdir()) + '/'));
const dir = realpathSync(path);
const lock = join(tmpdir(), 'scribe-local-eval-1234.lock');
const result = join(dir, 'tasks.jsonl');
const journal = join(dir, 'requests.jsonl');
const rows = path => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(row => JSON.parse(row)) : [];
const append = record => appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({ ts: Date.now(), ...record }) + '\n', { mode: 0o600, flush: true });
const key = (model, policy, id, version, run) => [model, policy, id, version, run].join('-');

function different(a, b) {
	assert.ok(a && b, '两版均完成才进入追加复测');
	assert.equal(a.fixture, b.fixture);
	const behavior = row => JSON.stringify([row.status, row.answer, row.disk, row.annotated, row.restored, row.approvals, row.activity,
		row.submitted, row.report, row.pageAttempts, row.searches, row.index, row.error, row.outbound,
		row.observed.map(r => [r.calls, r.text, r.finish, r.check, r.error, r.usage?.prompt_tokens]),
		row.receipts.map(t => [t.name, t.failed, t.skipped, t.review, t.reads, t.content])]);
	return behavior(a) !== behavior(b);
}

writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
try {
	const finished = new Map(rows(result).map(r => [r.task, r]));
	const partial = rows(journal).filter(r => !finished.has(r.task));
	if (partial.length) append({ partialRequests: partial.filter(r => r.start).length, tasks: [...new Set(partial.map(r => r.task))] });
	const bins = {};
	for (const variant of ['base', ...(mode === 'joint' ? [strategies.join('+')] : strategies)]) {
		const bin = await build(join(dir, 'bin', variant), variant);
		const fingerprint = join(dir, variant + '.sha256');
		const hash = [sha(bin), sha(join(dirnameOf(bin), 'providers.cjs')), ...variant === 'base' ? [] :
			variant.split('+').map(p => sha(join(import.meta.dirname, p + '.patch')))].join(' ');
		if (existsSync(fingerprint)) assert.equal(readFileSync(fingerprint, 'utf8'), hash, '冻结对照已变动，须另建评测目录');
		else writeFileSync(fingerprint, hash);
		bins[variant] = bin;
	}
	append({ mode, models, strategies, ids });
	for (const model of models) for (const policy of strategies) {
		const rerun = mode === 'repeat' ? ids.filter(id => different(
			finished.get(key(model, policy, id, 'base', 0)), finished.get(key(model, policy, id, policy, 0)))) : mode === 'fresh' && policy === 'M3' ? [...ids, 'H1h'] : ids;
		const runs = mode === 'repeat' ? [1, 2] : [mode === 'fresh' ? 'h' : mode === 'joint' ? 'j' : mode === 'trial' ? 't' : 0];
		append({ model, policy, runs, selected: rerun });
		for (const run of runs) {
			const versions = ['base', mode === 'joint' ? strategies.join('+') : policy];
			if ((groups.indexOf(policy) + Number(model === 'small') + Number(run === 1)) % 2) versions.reverse();
			for (const variant of versions) for (const id of rerun) {
				const task = key(model, policy, id, variant, run);
				if (finished.has(task)) continue;
				const job = { model: 'scribe-b4-' + model, policy, id, variant, run, task };
				const res = spawnSync(process.execPath, [bins[variant], JSON.stringify(job), dir],
					{ cwd: root, stdio: 'inherit', timeout: 1800000, env: { ...process.env, SCRIBE_EVAL_EXPORT: '' } });
				if (res.error || res.status !== 0) throw res.error ?? Error('执行异常 ' + task);
				const current = JSON.parse(readFileSync(result, 'utf8').trimEnd().split('\n').at(-1));
				assert.equal(current.task, task);
				finished.set(task, current);
				if (!current.observed.length || current.observed.some(r => r.error && /fetch failed|local HTTP 5|timed out/iu.test(r.error))) {
					append({ interrupted: task, reason: current.error });
					throw Error('检查本机服务或夹具，原记录已保留 ' + task);
				}
			}
		}
	}
	append({ mode, complete: true });
} finally {
	unlinkSync(lock);
}
