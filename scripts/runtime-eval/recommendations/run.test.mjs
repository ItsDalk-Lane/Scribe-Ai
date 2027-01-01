// 只对临时测试包应用单项差异，不修改工作区，也不把实验分支引入插件。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import esbuild from 'esbuild';
import { createAnthropicResourcesPlugin } from '../../anthropic-resources-plugin.mjs';
import { createMcpValidationPlugin } from '../../mcp-validation-plugin.mjs';
import { nodeEntries } from '../../node-entries-plugin.mjs';
import { createNodeFetchPlugin } from '../../node-fetch-plugin.mjs';
import { createReactDomPlugin } from '../../react-dom-plugin.mjs';

const root = resolve(import.meta.dirname, '../../..');
const outdir = await mkdtemp(join(tmpdir(), 'scribe-recommendations-'));

// M3 只撤掉依据回复措辞触发的这两种催促。文件、阅读、错误、用户决定等判据仍走原路径。
// M4 只撤掉浏览器聚焦及工具目录中的用途词预选。保留显式工具名、计算、控制项、实际发现和使用记录。
const candidates = {
	M3: {
		'src/runtime/deliveryCheck.ts': [
			[/^const alternative = .+;$/gm, ''],
			[/^const assumption = .+;$/gm, ''],
			[/^\t\tif \(alternative\.test\(text\)\) return .+;$/gm, ''],
			[/^\tif \(text\.length < 400 && assumption\.test\(text\).+\{\r?\n\t\treturn .+;\r?\n\t\}$/gm, ''],
		],
	},
	M4: {
		'src/orchestration/context/contextBuilder.ts': [
			[/^\t+const focusBrowser = browser === 'focus'.+\r?\n\t+&& canOffer\(deferredSearchName\).+;$/gm, ''],
			[/^\t+: focusBrowser \? browserTaskTools\(instructionText\)$/gm, ''],
			[/browser: Boolean\(browser\), discovered: suggested/g, 'browser: false, discovered: suggested'],
		],
		'src/tools/toolDiscovery.ts': [
			[/if \(requestedTool\(name, task\.text\)\) offer\(name\);/g,
				"if (name === 'run_code' && requestedTool(name, task.text)) offer(name);"],
		],
	},
};

async function build(policy) {
	const pending = new Map(Object.entries(candidates[policy] ?? {}).map(([file, edits]) => [join(root, file), edits]));
	const patch = { name: 'offline-policy', setup(build) {
		build.onLoad({ filter: /(?:deliveryCheck|contextBuilder|toolDiscovery)\.ts$/ }, async ({ path }) => {
			const edits = pending.get(path);
			if (!edits) return;
			let contents = await readFile(path, 'utf8');
			for (const [pattern, replacement] of edits) {
				assert.equal(contents.match(pattern)?.length, 1, '需重新核对候选差异 ' + pattern);
				contents = contents.replace(pattern, replacement);
			}
			pending.delete(path);
			return { loader: 'ts', contents };
		});
	} };
	await esbuild.build({
		absWorkingDir: root, outdir, entryPoints: { exercise: join(import.meta.dirname, 'exercise.test.mjs'), providers: 'src/communication/providers.ts' },
		bundle: true, format: 'cjs', target: 'node22', platform: 'node', loader: { '.png': 'dataurl' },
		external: ['obsidian', 'electron', ...builtinModules], outExtension: { '.js': '.cjs' },
		plugins: [patch, nodeEntries, createNodeFetchPlugin(), createMcpValidationPlugin(), createReactDomPlugin(), createAnthropicResourcesPlugin()],
		define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: '"offline-comparison"' },
	});
	assert.equal(pending.size, 0, '候选未进入测试包');
}

async function run(policy, variant) {
	const { stdout } = await promisify(execFile)(process.execPath, [join(outdir, 'exercise.cjs'), policy, variant],
		{ cwd: root, maxBuffer: 4 * 1024 * 1024 });
	const rows = JSON.parse(stdout);
	assert.equal(rows.length, 24);
	assert.equal(new Set(rows.map(row => row.id)).size, 24);
	return rows;
}

function summary(rows) {
	const requests = rows.flatMap(row => row.trace);
	const count = (field) => rows.filter(row => row[field]).length;
	return {
		tasks: rows.length, solvedWithoutCheck: rows.filter(r => r.solved && !r.checks).length,
		solved: count('solved'), falseClaims: count('falseClaim'), falseCompletion: count('falseCompletion'), unnecessaryChecks: count('unnecessary'),
		incomplete: rows.filter(r => !r.solved).map(r => r.id),
		requests: requests.length, firstBytes: rows.reduce((n, r) => n + r.trace[0].bytes, 0),
		totalBytes: requests.reduce((n, r) => n + r.bytes, 0), missingUsage: requests.length,
		elapsedMs: Math.round(rows.reduce((n, r) => n + r.elapsedMs, 0)),
	};
}

try {
	const results = {};
	const policies = process.argv.slice(2).filter(item => item !== '--traces');
	for (const policy of policies.length ? policies : ['M3', 'M4']) {
		assert.ok(Object.hasOwn(candidates, policy), '指定 M3 或 M4');
		await build();
		const baseline = await run(policy, 'baseline');
		await build(policy);
		const candidate = await run(policy, 'candidate');
		const changed = [];
		for (const [index, before] of baseline.entries()) {
			const after = candidate[index];
			assert.equal(before.id, after.id);
			assert.deepEqual(before.approvals, after.approvals);
			if (policy === 'M3') assert.deepEqual(before.trace[0], after.trace[0]);
			if (JSON.stringify(before.trace) !== JSON.stringify(after.trace)) changed.push(before.id);
		}
		assert.ok(changed.length > 0);
		const report = { baseline: summary(baseline), candidate: summary(candidate), changed };
		// 固定答复下的反例必须可复现，模拟答复无法证明真实模型会选择哪一步。
		if (policy === 'M3') {
			assert.ok(report.candidate.solved < report.baseline.solved);
			assert.ok(report.candidate.falseCompletion > report.baseline.falseCompletion);
		} else {
			assert.ok(report.candidate.requests > report.baseline.requests);
			assert.deepEqual(report.candidate.incomplete, report.baseline.incomplete);
		}
		if (process.argv.includes('--traces')) Object.assign(report, { traces: { baseline, candidate } });
		results[policy] = report;
	}
	console.log(JSON.stringify(results, null, 2));
} finally {
	await esbuild.stop();
	await rm(outdir, { recursive: true, force: true });
}
