// P 只在内存里叠加，沿用上一轮的 24 题及分段上限，新增真实工具与磁盘检查。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applyPatch, parsePatch, reversePatch } from 'diff';
import esbuild from 'esbuild';
import { createAnthropicResourcesPlugin } from '../../../anthropic-resources-plugin.mjs';
import { createMcpValidationPlugin } from '../../../mcp-validation-plugin.mjs';
import { createNodeFetchPlugin } from '../../../node-fetch-plugin.mjs';
import { nodeEntries } from '../../../node-entries-plugin.mjs';
import { createReactDomPlugin } from '../../../react-dom-plugin.mjs';

const root = resolve(import.meta.dirname, '../../../..');
const files = new Map();
const states = new Set();
const patch = await readFile(join(import.meta.dirname, '../P.patch'), 'utf8');
for (const change of parsePatch(patch)) {
	assert.match(change.oldFileName, /^a\/src\/orchestration\/context\/(?:systemPrompt|promptXml|contextBuilder)\.ts$/u);
	const path = join(root, change.oldFileName.slice(2));
	const text = await readFile(path, 'utf8');
	const forward = applyPatch(text, change);
	const reverse = applyPatch(text, reversePatch(change));
	assert.notEqual(forward === false, reverse === false, 'P 与产品源码不匹配 ' + change.oldFileName);
	states.add(forward === false ? 'candidate' : 'baseline');
	files.set(path, { baseline: reverse === false ? text : reverse, candidate: forward === false ? text : forward });
}
assert.equal(files.size, 3);
assert.equal(states.size, 1, 'P 仅部分应用，请先核对基准');

async function run(variant) {
	const outdir = await mkdtemp(join(tmpdir(), 'scribe-prompt-next-'));
	const used = new Set();
	const overlay = { name: 'prompt-overlay', setup(build) {
		build.onLoad({ filter: /\.ts$/ }, ({ path }) => {
			if (!files.has(path)) return;
			used.add(path);
			return { contents: files.get(path)[variant], loader: 'ts' };
		});
	} };
	try {
		await esbuild.build({
			absWorkingDir: root, outdir,
			entryPoints: { cases: 'scripts/runtime-eval/prompt/scenarios.ts',
				guards: join(import.meta.dirname, 'guards.ts'), providers: 'src/communication/providers.ts' },
			bundle: true, loader: { '.png': 'dataurl' }, platform: 'node', format: 'cjs', target: 'node22',
			define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: '"offline-prompt"' },
			plugins: [overlay, nodeEntries, createNodeFetchPlugin(), createMcpValidationPlugin(),
				createReactDomPlugin(), createAnthropicResourcesPlugin()],
			external: ['obsidian', 'electron', ...builtinModules], outExtension: { '.js': '.cjs' },
		});
		assert.equal(used.size, files.size);
		const record = join(outdir, 'measurements.json');
		for (const entry of ['cases', 'guards']) execFileSync(process.execPath,
			[join(outdir, entry + '.cjs'), variant, record], { stdio: 'inherit', env: { ...process.env, TZ: 'UTC' } });
		return JSON.parse(await readFile(record, 'utf8'));
	} finally {
		await rm(outdir, { recursive: true, force: true, maxRetries: 3 });
	}
}

const baseline = await run('baseline');
const candidate = await run('candidate');
assert.equal(baseline.length, 24);
assert.equal(candidate.length, baseline.length);
const sceneBudgets = { N2: 620, N3: 333, R2: 851, A1: 620, A2: 369, A3: 277, F1: 620, F3: 314 };
const totals = { baseline: 0, candidate: 0, firstBaseline: 0, firstCandidate: 0, requestsPerVersion: 0 };
for (const [i, before] of baseline.entries()) {
	const after = candidate[i];
	assert.equal(after.id, before.id);
	assert.equal(after.steps.length, before.steps.length);
	for (const [j, a] of before.steps.entries()) {
		const b = after.steps[j];
		const ref = before.id + '.' + j;
		assert.equal(b.surface, a.surface, ref);
		assert.equal(b.tools, a.tools, ref);
		assert.equal(b.skills, a.skills, ref);
		assert.equal(b.skills, 0, ref);
		const cap = sceneBudgets[before.id.slice(0, 2)] ?? 0;
		assert.equal(Boolean(b.scene), Boolean(cap), ref);
		assert.ok(b.scene <= cap * 1.05, ref + ' 场景说明过长 ' + b.scene);
		assert.ok(b.system < 8354 && b.system < a.system, ref + ' 常驻未继续缩短');
		assert.ok(b.input < a.input, ref + ' 整项输入未下降');
		totals.baseline += a.input;
		totals.candidate += b.input;
		totals.requestsPerVersion++;
		if (j === 0) {
			totals.firstBaseline += a.input;
			totals.firstCandidate += b.input;
		}
		const format = row => [row.system, row.skills, row.scene, row.tools, row.input].join('/');
		console.log(ref, format(a), '→', format(b));
	}
}
assert.equal(totals.requestsPerVersion, 34);
console.log('模拟回执，按产品预算计字节。', totals);
