import esbuild from 'esbuild';
import { builtinModules } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { glob, mkdtemp, rm } from 'node:fs/promises';
import { createAnthropicResourcesPlugin } from './anthropic-resources-plugin.mjs';
import { createMcpValidationPlugin } from './mcp-validation-plugin.mjs';
import { createNodeFetchPlugin } from './node-fetch-plugin.mjs';
import { nodeEntries } from './node-entries-plugin.mjs';
import { createReactDomPlugin } from './react-dom-plugin.mjs';
import { runWithMemoryWatchdog } from './test-watchdog.mjs';
import { buildDigest } from './build-id.mjs';
import { macos, powershell, testPattern } from './platform-tests.mjs';

const suite = process.argv[2] ?? 'all';
const wiki = ['wiki', 'wiki-local', 'wiki-live', 'wiki-benchmark'].includes(suite);
if (!wiki && !['all', 'agent', 'communication', 'powershell', 'macos', 'paired-restart'].includes(suite)) throw new Error(`Unknown test suite: ${suite}`);
if (suite === 'macos' && process.platform !== 'darwin') throw new Error('The macOS suite requires macOS.');
if (suite === 'powershell' && process.platform !== 'win32') throw new Error('The PowerShell suite requires Windows.');
const focused = suite === 'macos' ? macos : suite === 'powershell' ? powershell : undefined;
const tests = focused ? Object.keys(focused).map(file => path.join('src', file))
	: suite === 'paired-restart' ? [path.join('src', 'runtime', 'tests', 'pairedRestartCache.test.ts')] : [];
if (wiki) {
	const directory = path.join('src', 'orchestration', 'memoryV2', 'tests');
	if (suite === 'wiki-live') tests.push(path.join(directory, 'wikiLive.ts'));
	else if (suite === 'wiki-benchmark') tests.push(path.join(directory, 'wikiBenchmark.ts'));
	else if (suite === 'wiki-local') tests.push(path.join(directory, 'wikiLocal.ts'));
	else {
		for await (const file of glob('wiki*.test.ts', { cwd: directory })) tests.push(path.join(directory, file));
		tests.push(path.join('src','interaction','tests','wikiPanel.test.tsx'));
	}
} else if (!focused && suite !== 'paired-restart') {
	for await (const file of glob('src/**/*.test.{ts,tsx}')) {
		const communication = file.startsWith(path.join('src', 'communication') + path.sep);
		if (suite === 'all' || suite === (communication ? 'communication' : 'agent')) tests.push(file);
	}
}
tests.sort();
const buildId = await buildDigest();
if (!tests.length) throw new Error(`No tests found for suite: ${suite}`);
const outdir = await mkdtemp(path.join(tmpdir(), 'scribe-tests-'));
try {
	// Each CommonJS entry embeds its own dependencies. Bound linker memory before the test runner starts.
	const batchSize = 40;
	for (let start = 0; start < tests.length; start += batchSize) {
		const batch = tests.slice(start, start + batchSize);
		if (tests.length > batchSize || wiki) {
			console.log(`Bundling test files ${start + 1}–${start + batch.length} of ${tests.length}`);
			// Even a UI-only batch must exercise the SDK hook checks. Only test files run below.
			batch.push('src/communication/providers.ts');
		}
		await esbuild.build({
			entryPoints: batch,
			outbase: 'src',
			bundle: true,
			loader: { '.png': 'dataurl' },
			platform: 'node',
			format: 'cjs',
			target: 'node22',
			define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: JSON.stringify(buildId) },
			// The focused shell bundle does not load the model adapters required by the Node fetch plugin.
			plugins: [nodeEntries, ...(suite === 'powershell' ? [] : [createNodeFetchPlugin()]),
				createMcpValidationPlugin(), createReactDomPlugin(), createAnthropicResourcesPlugin()],
			external: ['obsidian', 'electron', ...builtinModules],
			outdir,
			outExtension: { '.js': '.cjs' },
			entryNames: '[dir]/[name]',
			logLevel: 'silent',
		});
		await esbuild.stop();
	}
	const bundles = tests.map((file) => path.join(outdir, path.relative('src', file).replace(/\.tsx?$/u, '.cjs')));
	// 高并发机器上并行测试的临时文件 I/O 竞争更重，all/agent 将文件并发限制到 3；低并发沿用默认。
	const concurrency = (suite === 'all' || suite === 'agent') && availableParallelism() - 1 > 3
		? ['--test-concurrency=3'] : [];
	const args = ['--test', ...concurrency];
	if (focused || (suite === 'all' && process.env.SCRIBE_CHECK_PLATFORM_TESTS === '1')) {
		args.push('--test-reporter=./scripts/platform-tests.mjs');
	}
	if (focused) args.push(`--test-name-pattern=${testPattern(process.platform)}`);
	const exitCode = await runWithMemoryWatchdog(process.execPath, [...args, ...bundles]);
	if (exitCode !== 0) process.exitCode = Number(exitCode);
} finally {
	await rm(outdir, { recursive: true, force: true, maxRetries: 3 });
}
