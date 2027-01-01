// 一次只向隔离测试包应用一份产品差异。旧题的执行步骤、回执检查和范围限制保持原样。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applyPatch, parsePatch } from 'diff';
import esbuild from 'esbuild';
import { createAnthropicResourcesPlugin } from '../../../anthropic-resources-plugin.mjs';
import { createMcpValidationPlugin } from '../../../mcp-validation-plugin.mjs';
import { createNodeFetchPlugin } from '../../../node-fetch-plugin.mjs';
import { nodeEntries } from '../../../node-entries-plugin.mjs';
import { createReactDomPlugin } from '../../../react-dom-plugin.mjs';

const root = resolve(import.meta.dirname, '../../../..');
const fixtures = resolve(import.meta.dirname, '../..');
const replay = join(fixtures, 'retrieval/replay.ts');
const exercise = join(fixtures, 'recommendations/exercise.test.mjs');
const windows = join(fixtures, 'recommendations/guards.test.mjs');
const diagnostics = join(import.meta.dirname, 'guards.test.mjs');

// 第三批把“首轮没有该能力”和“多发现一次”写入了候选断言。新版对两版都要求无这笔额外开销。
// 只替换旧的策略预期，基准与候选的指令、模拟回答、工具执行、审批和记录验证均不改动。
async function replaceAssertions(file, edits) {
	let source = await readFile(file, 'utf8');
	for (const [original, current] of edits) {
		assert.equal(source.split(original).length, 2, '需复核评测入口 ' + original);
		source = source.replace(original, current);
	}
	return source;
}

async function compile(outdir, policy, variant) {
	const files = new Map();
	if (policy === 'M2') {
		files.set(replay, await replaceAssertions(replay, [
			[`if (number === 2) assert.equal(names.includes('run_code'), variant === 'baseline' || kind !== 'fresh');`,
				`if (number === 2) assert.ok(names.includes('run_code'));`],
		]));
	} else {
		files.set(exercise, await replaceAssertions(exercise, [
			['assert.equal(first.includes(target), !candidate);', 'assert.ok(first.includes(target));'],
			['assert.equal(trace.length, candidate ? 2 : 1);', 'assert.equal(trace.length, 1);'],
		]));
		files.set(windows, await replaceAssertions(windows, [
			['[false, true, true, true, true]', `[process.argv[3] === 'candidate', true, true, true, true]`],
		]));
	}
	if (variant === 'candidate') {
		const changes = parsePatch(await readFile(resolve(import.meta.dirname, '..', policy + '.patch'), 'utf8'));
		assert.ok(changes.length);
		for (const change of changes) {
			assert.match(change.oldFileName, /^a\/src\/[\w/]+\.ts$/u);
			const path = join(root, change.oldFileName.slice(2));
			const updated = applyPatch(await readFile(path, 'utf8'), change);
			assert.ok(updated, '请复核 ' + change.oldFileName);
			files.set(path, updated);
		}
	}
	const overlay = { name: 'route-trial', setup(build) {
		build.onLoad({ filter: /\.(?:ts|mjs)$/ }, ({ path }) => {
			const contents = files.get(path);
			if (contents === undefined) return;
			files.delete(path);
			return { contents, loader: path.endsWith('.ts') ? 'ts' : 'js' };
		});
	} };
	await esbuild.build({
		absWorkingDir: root, outdir, outExtension: { '.js': '.cjs' },
		entryPoints: { run: policy === 'M2' ? replay : exercise, guards: diagnostics, providers: 'src/communication/providers.ts' },
		bundle: true, platform: 'node', format: 'cjs', target: 'node22', loader: { '.png': 'dataurl' },
		define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: '"offline-evaluation"' },
		plugins: [overlay, nodeEntries, createNodeFetchPlugin(), createMcpValidationPlugin(),
			createReactDomPlugin(), createAnthropicResourcesPlugin()],
		external: ['obsidian', 'electron', ...builtinModules],
	});
	assert.equal(files.size, 0, '有差异未进入测试包');
}

async function run(policy, variant) {
	const outdir = await mkdtemp(join(tmpdir(), 'scribe-route-'));
	try {
		await compile(outdir, policy, variant);
		const exec = name => execFileSync(process.execPath, [join(outdir, name + '.cjs'), policy, variant], {
			cwd: root, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 4_000_000,
		});
		const rows = JSON.parse(exec('run'));
		exec('guards');
		assert.equal(rows.length, policy === 'M2' ? 26 : 24);
		return rows;
	} finally {
		await rm(outdir, { force: true, recursive: true, maxRetries: 3 });
	}
}

function evidence(row) {
	return row.receipts.map(([tool, failed, receipt]) => {
		if (tool === 'run_code' && failed && receipt.includes('Results differ with reversed file order. No answer accepted.')) {
			const shape = receipt.match(/Parsed values \(keys\/types\): (\{.*\}) /u);
			assert.ok(shape, '换序失败也必须保留结构信息');
			return [tool, failed, 'order-mismatch', JSON.parse(shape[1])];
		}
		return [tool, failed, receipt];
	});
}

function compare(policy, baseline, candidate) {
	for (const [index, before] of baseline.entries()) {
		const after = candidate[index];
		assert.equal(after.id, before.id);
		if (policy === 'M2') {
			assert.deepEqual(after.available, before.available);
			assert.equal(after.answer, before.answer);
			assert.deepEqual(evidence(after), evidence(before));
			if (after.id.startsWith('M2-11')) {
				assert.match(before.receipts[0][2], /Retry the calculation directly/u);
				assert.doesNotMatch(after.receipts[0][2], /Retry the calculation directly/u);
			}
			assert.deepEqual(after.requests.map(r => r.next), before.requests.map(r => r.next));
			if (after.kind === 'fresh' && index % 2) {
				assert.deepEqual(after.requests[0].names, candidate[index - 1].requests[0].names, after.id);
			}
		} else {
			assert.equal(after.solved, true);
			assert.equal(after.status, before.status);
			assert.deepEqual(after.approvals, before.approvals);
			assert.deepEqual(after.trace.map(r => r.results), before.trace.map(r => r.results));
			if (index % 2) assert.deepEqual(after.trace[0].direct, candidate[index - 1].trace[0].direct, after.id);
		}
	}
}

function summary(rows) {
	const fresh = rows.filter(row => !row.kind || row.kind === 'fresh');
	const steps = fresh.flatMap(row => row.requests ?? row.trace);
	return {
		tasks: fresh.length,
		requests: steps.length,
		firstBytes: fresh.reduce((sum, row) => sum + (row.requests ?? row.trace)[0].bytes, 0),
		totalBytes: steps.reduce((sum, step) => sum + step.bytes, 0),
		missingUsage: steps.length, tokens: null, cache: null, modelQuality: null,
	};
}

try {
	const requested = process.argv.slice(2);
	for (const policy of requested.length ? requested : ['M2', 'M4']) {
		assert.ok(['M2', 'M4'].includes(policy));
		const baseline = await run(policy, 'baseline');
		const candidate = await run(policy, 'candidate');
		compare(policy, baseline, candidate);
		const before = summary(baseline), after = summary(candidate);
		assert.equal(before.tasks, 24);
		assert.equal(after.requests, before.requests);
		assert.ok(after.totalBytes < before.totalBytes);
		console.log(JSON.stringify({ policy, baseline: before, candidate: after }));
	}
} finally {
	await esbuild.stop();
}
