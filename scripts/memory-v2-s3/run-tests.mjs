// S3 第三阶段局部测试打包器：只打包指定的测试文件，不污染 npm test 与仓库产物。
// 运行方式：node scripts/memory-v2-s3/run-tests.mjs <仓库相对测试文件...>
import esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createAnthropicResourcesPlugin } from '../anthropic-resources-plugin.mjs';
import { createMcpValidationPlugin } from '../mcp-validation-plugin.mjs';
import { createNodeFetchPlugin } from '../node-fetch-plugin.mjs';
import { createReactDomPlugin } from '../react-dom-plugin.mjs';
import { nodeEntries } from '../node-entries-plugin.mjs';
import { buildDigest } from '../build-id.mjs';

const files = process.argv.slice(2);
if (!files.length) throw new Error('请传入测试文件路径');
const repo = process.cwd();
const absoluteFiles = files.map(file => path.resolve(repo, file));
const buildId = await buildDigest();
const outdir = await mkdtemp(path.join(tmpdir(), 'scribe-memv2-s3-tests-'));
try {
	// 局部打包不包含完整 Bedrock SDK，跳过整包补丁计数校验；其余钩子照常保留。
	const fetchPlugin = createNodeFetchPlugin();
	const patchedFetch = {
		name: fetchPlugin.name,
		setup(build) { fetchPlugin.setup({ ...build, onEnd: () => {} }); },
	};
	await esbuild.build({
		entryPoints: absoluteFiles,
		absWorkingDir: repo,
		outbase: path.join(repo, 'src'),
		bundle: true,
		loader: { '.png': 'dataurl' },
		platform: 'node',
		format: 'cjs',
		target: 'node22',
		define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: JSON.stringify(buildId) },
		plugins: [nodeEntries, patchedFetch, createMcpValidationPlugin(), createReactDomPlugin(), createAnthropicResourcesPlugin()],
		external: ['obsidian', 'electron', ...builtinModules],
		outdir,
		outExtension: { '.js': '.cjs' },
		entryNames: '[dir]/[name]',
		logLevel: 'silent',
	});
	const bundles = absoluteFiles.map(file => path.join(outdir, path.relative(path.join(repo, 'src'), file).replace(/\.tsx?$/u, '.cjs')));
	const result = spawnSync(process.execPath, ['--test', ...bundles], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 1;
} finally {
	await rm(outdir, { recursive: true, force: true, maxRetries: 3 });
}