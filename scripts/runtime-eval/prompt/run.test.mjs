// 在内存中只替换候选版改动的文件。生产源码和测试输入始终只读。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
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

const root = resolve(import.meta.dirname, '../../..');
const changes = new Map();
for (const patch of parsePatch(await readFile(join(import.meta.dirname, 'candidate.patch'), 'utf8'))) {
	const file = resolve(root, patch.oldFileName.replace(/^a\//, ''));
	const contents = applyPatch(await readFile(file, 'utf8'), patch);
	assert.notEqual(contents, false, '提示候选与当前源码不匹配，请先核对 ' + patch.oldFileName);
	changes.set(file, contents);
}
assert.equal(changes.size, 3);

async function run(variant) {
	const outdir = await mkdtemp(join(tmpdir(), 'scribe-prompt-'));
	const used = new Set();
	const overlay = { name: 'prompt-candidate', setup(build) {
		build.onLoad({ filter: /\.ts$/ }, ({ path }) => {
			if (!changes.has(path)) return;
			used.add(path);
			return { contents: changes.get(path), loader: 'ts' };
		});
	} };
	try {
		await esbuild.build({
			absWorkingDir: root,
			entryPoints: { scenarios: 'scripts/runtime-eval/prompt/scenarios.ts', providers: 'src/communication/providers.ts' },
			bundle: true, loader: { '.png': 'dataurl' }, platform: 'node', format: 'cjs', target: 'node22',
			define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: '"offline-prompt"' },
			plugins: [...(variant === 'candidate' ? [overlay] : []), nodeEntries, createNodeFetchPlugin(),
				createMcpValidationPlugin(), createReactDomPlugin(), createAnthropicResourcesPlugin()],
			external: ['obsidian', 'electron', ...builtinModules], outdir, outExtension: { '.js': '.cjs' },
		});
		assert.equal(used.size, variant === 'candidate' ? changes.size : 0);
		const record = join(outdir, 'measurements.json');
		const child = spawnSync(process.execPath, [join(outdir, 'scenarios.cjs'), variant, record],
			{ stdio: 'inherit', env: { ...process.env, TZ: 'UTC' } });
		if (child.error) throw child.error;
		assert.equal(child.status, 0, variant);
		return JSON.parse(await readFile(record, 'utf8'));
	} finally {
		await rm(outdir, { recursive: true, force: true, maxRetries: 3 });
	}
}

const baseline = await run('baseline');
const candidate = await run('candidate');
assert.equal(baseline.length, 24);
assert.equal(candidate.length, baseline.length);
// 仅预期出现的说明可从零变为非零。新增段落对照候选首次实测，单独给出 5% 波动余量。
const sceneBudgets = { N2: 620, N3: 333, R2: 851, A1: 620, A2: 369, A3: 277, F1: 620, F3: 314 };
const totals = { baseline: 0, candidate: 0, firstBaseline: 0, firstCandidate: 0, requestsPerVersion: 0 };
console.log('离线逻辑请求 UTF-8 字节。每项依次为常驻、技能目录、临时说明、工具声明、整项预算字节。');
for (const [i, first] of baseline.entries()) {
	const second = candidate[i];
	assert.equal(first.id, second.id);
	assert.equal(first.steps.length, second.steps.length);
	const sum = steps => steps.reduce((total, step) => total + step.input, 0);
	const format = step => [step.system, step.skills, step.scene, step.tools, step.input].join('/');
	for (const [j, before] of first.steps.entries()) {
		const after = second.steps[j];
		assert.deepEqual(after.surface, before.surface, first.id + ' 工具范围变化');
		assert.equal(after.skills, before.skills);
		assert.equal(before.skills, 0);
		const sceneBudget = sceneBudgets[first.id.slice(0, 2)] ?? 0;
		assert.equal(Boolean(after.scene), Boolean(sceneBudget), first.id + ' 临时说明触发条件变化');
		assert.ok(after.scene <= sceneBudget * 1.05, first.id + ' 临时说明超出预算');
		assert.ok(after.system <= 8354 * 1.05, first.id + ' 候选常驻超出预算');
		assert.equal(after.tools, before.tools);
		assert.ok(after.system <= before.system * 1.05, first.id + ' 常驻增长超过 5%');
		console.log(first.id + '.' + j, format(before), '→', format(after));
	}
	assert.ok(sum(second.steps) < sum(first.steps), first.id + ' 整项逻辑输入未下降');
	totals.baseline += sum(first.steps);
	totals.candidate += sum(second.steps);
	totals.firstBaseline += first.steps[0].input;
	totals.firstCandidate += second.steps[0].input;
	totals.requestsPerVersion += first.steps.length;
}
console.log('固定模拟回执，不代表模型正确率、输入词元、缓存或速度。', JSON.stringify(totals));
