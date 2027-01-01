// 在冻结源码上以新候选复验第三批同一组输入和固定答复。只替换旧候选的预期，逐题核对磁盘及重开。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, root } from '../build.test.mjs';

const dir = await mkdtemp(join(tmpdir(), 'scribe-delivery-'));
const assertions = { name: 'delivery-evidence', setup(b) {
	b.onLoad({ filter: /\/recommendations\/exercise\.test\.mjs$/ }, async ({ path }) => {
		let contents = await readFile(path, 'utf8');
		for (const [before, after] of [
			["(key === 'M3-A2' && !candidate)", "key === 'M3-A2'"],
			["(!candidate && ['M3-N1', 'M3-N2', 'M3-A1', 'M3-A2'].includes(key))",
				"['M3-N2', 'M3-A1', 'M3-A2'].includes(key) || (!candidate && key === 'M3-N1')"],
			["if (key === 'M3-A1' && candidate) assert.equal(receipts.length, 0);\n\t\t\t\telse", ''],
			['async function main() {', "import { checks } from '../next/delivery/checks.test.mjs';\nasync function main() {\n\tawait checks(candidate);"],
		]) {
			assert.equal(contents.split(before).length, 2, '请复核旧版预期 ' + before);
			contents = contents.replace(before, after);
		}
		return { loader: 'js', contents };
	});
} };

async function run(version) {
	const program = await build(join(dir, version), version === 'candidate' ? 'M3' : 'base',
		'../recommendations/exercise.test.mjs', [assertions]);
	const rows = JSON.parse(execFileSync(process.execPath, [program, 'M3', version], {
		cwd: root, maxBuffer: 4_000_000, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8',
	}));
	assert.equal(rows.length, 24);
	assert.equal(new Set(rows.map(r => r.id)).size, 24);
	return rows;
}

function metrics(rows) {
	const count = field => rows.filter(r => r[field]).length;
	const requests = rows.flatMap(r => r.trace);
	return {
		tasks: rows.length, solved: count('solved'), first: rows.filter(r => r.solved && !r.checks).length,
		falseClaims: count('falseClaim'), falseCompletion: count('falseCompletion'), unnecessary: count('unnecessary'),
		requests: requests.length, firstBytes: rows.reduce((n, r) => n + r.trace[0].bytes, 0),
		totalBytes: requests.reduce((n, r) => n + r.bytes, 0), inputTokens: null, cache: null,
	};
}

try {
	const baseline = await run('baseline');
	const candidate = await run('candidate');
	for (const [i, before] of baseline.entries()) {
		const after = candidate[i];
		for (const field of ['id', 'approvals', 'status', 'solved', 'falseClaim', 'falseCompletion']) {
			assert.deepEqual(after[field], before[field], before.id + ' ' + field);
		}
		const changed = /^M3-N1[ab]$/u.test(before.id);
		assert.deepEqual(after.trace, changed ? before.trace.slice(0, -1) : before.trace, before.id);
		if (changed) assert.equal(before.trace.at(-1).check, true);
	}
	const result = { baseline: metrics(baseline), candidate: metrics(candidate) };
	assert.equal(result.candidate.solved, 18);
	assert.equal(result.candidate.falseCompletion, 0);
	assert.equal(result.candidate.unnecessary, 2);
	assert.ok(result.candidate.totalBytes < result.baseline.totalBytes);
	console.log(JSON.stringify(result, null, 2));
} finally {
	await rm(dir, { recursive: true, force: true });
}
