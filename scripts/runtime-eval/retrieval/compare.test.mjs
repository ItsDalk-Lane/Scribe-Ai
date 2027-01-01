// node scripts/runtime-eval/retrieval/compare.test.mjs [M1|M2] [--details]
// 一次只在 esbuild 内存中应用一份候选差异。产品源码和已部署插件均不参与写入。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applyPatch, parsePatch } from 'diff';
import esbuild from 'esbuild';
import { createAnthropicResourcesPlugin } from '../../anthropic-resources-plugin.mjs';
import { createMcpValidationPlugin } from '../../mcp-validation-plugin.mjs';
import { createNodeFetchPlugin } from '../../node-fetch-plugin.mjs';
import { nodeEntries } from '../../node-entries-plugin.mjs';
import { createReactDomPlugin } from '../../react-dom-plugin.mjs';

const options = process.argv.slice(2);
const policies = options.filter(arg => arg !== '--details');
if (!policies.length) policies.push('M1', 'M2');
assert.ok(policies.every(id => id === 'M1' || id === 'M2'), 'Expected M1 or M2');
const temp = await mkdtemp(join(tmpdir(), 'scribe-retrieval-'));

async function bundle(variant) {
	const files = new Map();
	if (variant !== 'baseline') {
		const changes = parsePatch(await readFile(join(import.meta.dirname, variant + '.patch'), 'utf8'));
		for (const change of changes) {
			const path = resolve(change.oldFileName);
			const updated = applyPatch(await readFile(path, 'utf8'), change);
			assert.ok(updated, '候选与当前源码不匹配，请复核 ' + change.oldFileName);
			files.set(path, updated);
		}
		assert.equal(files.size, variant === 'M1' ? 1 : 2);
	}
	const substitute = { name: 'single-policy', setup(build) {
		build.onLoad({ filter: /(?:contextBuilder|toolDiscovery)\.ts$/ }, ({ path }) => {
			if (!files.has(path)) return;
			const contents = files.get(path);
			files.delete(path);
			return { contents, loader: 'ts' };
		});
	} };
	const outdir = join(temp, variant);
	await esbuild.build({
		entryPoints: [join(import.meta.dirname, 'replay.ts'), 'src/communication/providers.ts'],
		bundle: true, platform: 'node', format: 'cjs', target: 'node22', loader: { '.png': 'dataurl' },
		define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: '"offline-evaluation"' },
		plugins: [substitute, nodeEntries, createNodeFetchPlugin(), createMcpValidationPlugin(),
			createReactDomPlugin(), createAnthropicResourcesPlugin()],
		external: ['obsidian', 'electron', ...builtinModules],
		outdir, entryNames: '[name]', outExtension: { '.js': '.cjs' },
	});
	assert.equal(files.size, 0, '有差异未进入候选程序');
	return join(outdir, 'replay.cjs');
}

function replay(bundle, policy, variant) {
	const output = execFileSync(process.execPath, [bundle, policy, variant], {
		stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 4_000_000,
	});
	return JSON.parse(output);
}

function summarize(results) {
	const paired = results.filter(row => row.kind === 'fresh');
	const requests = paired.flatMap(row => row.requests);
	return {
		tasks: paired.length, requests: requests.length, discoveries: requests.filter(r => r.next === 'search_tools').length,
		firstInputBytes: paired.reduce((n, row) => n + row.requests[0].bytes, 0),
		taskInputBytes: requests.reduce((n, request) => n + request.bytes, 0),
		withoutUsage: requests.length, tokens: null, cache: null, modelQuality: null,
	};
}

try {
	const baseline = await bundle('baseline');
	for (const policy of policies) {
		const original = replay(baseline, policy, 'baseline');
		const trial = replay(await bundle(policy), policy, 'candidate');
		assert.equal(original.length, 26);
		assert.deepEqual(trial.map(r => [r.id, r.answer, r.receipts]), original.map(r => [r.id, r.answer, r.receipts]));
		const affected = [];
		for (const [i, row] of trial.entries()) {
			const base = original[i];
			assert.deepEqual(row.available, base.available, row.id + ' 可发现范围改变');
			if (row.kind !== 'fresh') continue;
			if (row.requests.some((r, j) => r.bytes !== base.requests[j]?.bytes)
				|| row.requests.length !== base.requests.length) affected.push(row.id);
			if (i % 2 && policy === 'M1') {
				assert.deepEqual(row.requests[0].names, trial[i - 1].requests[0].names, row.id);
				assert.deepEqual(row.available, trial[i - 1].available, row.id);
			}
		}
		const f1 = rows => rows.slice(0, 2).map(r => r.requests[0].names.length);
		if (policy === 'M1') {
			assert.deepEqual(f1(original), [3, 9]);
			assert.deepEqual(f1(trial), [9, 9]);
		}
		const before = summarize(original), after = summarize(trial);
		assert.ok(affected.length > 0);
		console.log(JSON.stringify({ policy, baseline: before, candidate: after, affected,
			...(policy === 'M1' && { f1: [f1(original), f1(trial)] }),
			continuation: trial.slice(-2).map(r => ({ kind: r.kind, steps: r.requests.length })),
			...(options.includes('--details') && { original, trial }) }));
	}
} finally {
	await esbuild.stop();
	await rm(temp, { force: true, recursive: true, maxRetries: 3 });
}
