// 从项目根目录运行。复用第三批的虚构资料、真实会话和固定调用，变更仅作用于内存测试包。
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

const here = import.meta.dirname;
const source = resolve(here, '../../retrieval/replay.ts');
const candidate = new Map();
for (const change of parsePatch(await readFile(join(here, '../M1.patch'), 'utf8'))) {
	const path = resolve(change.oldFileName.replace(/^a\//u, ''));
	const contents = applyPatch(await readFile(path, 'utf8'), change);
	assert.ok(contents, '候选与当前源码不匹配，请复核 ' + path);
	candidate.set(path, contents);
}
assert.equal(candidate.size, 2);
// 旧回放要求“来源”继续漏字段。仅替换候选的这条预期，仍以旧回放的实际文件与行号核对。
const prior = await readFile(source, 'utf8');
const updated = prior.replace("if (named && source === '出处')", 'if (named)');
assert.notEqual(updated, prior);
candidate.set(source, updated);

async function run(variant) {
	const outdir = await mkdtemp(join(tmpdir(), 'scribe-tags-'));
	const used = new Set();
	const overlay = { name: 'tag-fields', setup(build) {
		build.onLoad({ filter: /\.ts$/ }, ({ path }) => {
			if (!candidate.has(path)) return;
			used.add(path);
			return { contents: candidate.get(path), loader: 'ts' };
		});
	} };
	try {
		await esbuild.build({
			entryPoints: { replay: source, checks: join(here, 'checks.ts'), providers: 'src/communication/providers.ts' },
			bundle: true, platform: 'node', format: 'cjs', target: 'node22', loader: { '.png': 'dataurl' },
			define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: '"offline-evaluation"' },
			plugins: [...(variant === 'candidate' ? [overlay] : []), nodeEntries, createNodeFetchPlugin(),
				createMcpValidationPlugin(), createReactDomPlugin(), createAnthropicResourcesPlugin()],
			external: ['obsidian', 'electron', ...builtinModules], outdir, outExtension: { '.js': '.cjs' },
		});
		assert.equal(used.size, variant === 'candidate' ? candidate.size : 0);
		const execute = name => execFileSync(process.execPath, [join(outdir, name + '.cjs'), 'M1', variant],
			{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
		execute('checks');
		return JSON.parse(execute('replay'));
	} finally {
		await rm(outdir, { recursive: true, force: true, maxRetries: 3 });
	}
}

function summarize(rows) {
	const fresh = rows.filter(r => r.kind === 'fresh');
	const all = fresh.flatMap(r => r.requests);
	return { tasks: fresh.length, steps: all.length, discoveries: all.filter(r => r.next === 'search_tools').length,
		initialBytes: fresh.reduce((sum, r) => sum + r.requests[0].bytes, 0),
		totalBytes: all.reduce((sum, r) => sum + r.bytes, 0), tokens: null, cache: null };
}

try {
	const baseline = await run('baseline');
	const trial = await run('candidate');
	assert.equal(trial.length, 26);
	const facts = rows => rows.map(({ id, available, answer, receipts, requests }) =>
		[id, available, answer, receipts, requests.map(r => r.next)]);
	assert.deepEqual(facts(trial), facts(baseline));
	for (let i = 0; i < 24; i += 2) {
		assert.deepEqual(trial[i].requests.map(r => r.names), trial[i + 1].requests.map(r => r.names), trial[i].id);
	}
	const first = rows => rows.slice(0, 2).map(r => r.requests[0].names.length);
	assert.deepEqual(first(baseline), [3, 9]);
	assert.deepEqual(first(trial), [3, 3]);
	for (const row of trial.slice(-2)) assert.deepEqual(row.requests[0].names, trial[0].requests[0].names);
	const before = summarize(baseline), after = summarize(trial);
	assert.ok(after.totalBytes < before.totalBytes);
	console.log(JSON.stringify({ baseline: before, candidate: after, first: [first(baseline), first(trial)],
		continuation: trial.slice(-2).map(r => ({ kind: r.kind, steps: r.requests.length })) }));
} finally {
	await esbuild.stop();
}
