import esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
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

const suite = process.argv[2] ?? 'all';
if (!['all', 'agent', 'communication', 'powershell', 'paired-restart'].includes(suite)) throw new Error(`Unknown test suite: ${suite}`);
const powershell = suite === 'powershell';
const tests = powershell ? [path.join('src', 'tools', 'tests', 'searchShell.test.ts')]
	: suite === 'paired-restart' ? [path.join('src', 'runtime', 'tests', 'pairedRestartCache.test.ts')] : [];
if (powershell) {
	if (process.platform !== 'win32') throw new Error('The PowerShell suite requires Windows.');
} else if (suite !== 'paired-restart') {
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
		if (tests.length > batchSize) {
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
			plugins: [nodeEntries, ...(powershell ? [] : [createNodeFetchPlugin()]),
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
	if (powershell) {
		const titles = [
			'reports both live streams and returns the approved command result',
			'background results and their read state survive reopening',
			'hands off its running process and collected output',
			'preserves both ends of long stdout and stderr on failure',
		];
		const filter = `^PowerShell (?:${titles.join('|')})$`;
		const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${filter}`, ...bundles], {
			encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
		});
		if (result.error) throw result.error;
		process.stdout.write(result.stdout);
		if (result.status !== 0 || !/^# tests 4\r?$/mu.test(result.stdout)
			|| !/^# pass 4\r?$/mu.test(result.stdout) || !/^# skipped 0\r?$/mu.test(result.stdout)) {
			throw new Error('Expected exactly four passing PowerShell tests with zero skips.');
		}
	} else {
		const exitCode = await runWithMemoryWatchdog(process.execPath, ['--test', ...concurrency, ...bundles]);
		if (exitCode !== 0) process.exitCode = Number(exitCode);
	}
} finally {
	await rm(outdir, { recursive: true, force: true, maxRetries: 3 });
}
