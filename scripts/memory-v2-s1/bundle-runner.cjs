// 把本次 S1 基线用的 TypeScript 入口临时打包成 CJS 后运行，不修改仓库源码和产物。
// 运行方式：node scripts/memory-v2-s1/bundle-runner.cjs <入口.ts> [参数...]
const path = require('node:path');
const fs = require('node:fs/promises');
const { spawnSync } = require('node:child_process');

async function main() {
	const repoRoot = path.resolve(__dirname, '..', '..');
	process.chdir(repoRoot);
	const [entryArg, ...args] = process.argv.slice(2);
	if (!entryArg) throw new Error('缺少入口脚本');
	const entry = path.resolve(repoRoot, entryArg);
	const esbuild = require('esbuild');
	const [{ createAnthropicResourcesPlugin }, { createMcpValidationPlugin }, { createNodeFetchPlugin },
		{ createReactDomPlugin }, { nodeEntries }] = await Promise.all([
		import(path.join(repoRoot, 'scripts/anthropic-resources-plugin.mjs')),
		import(path.join(repoRoot, 'scripts/mcp-validation-plugin.mjs')),
		import(path.join(repoRoot, 'scripts/node-fetch-plugin.mjs')),
		import(path.join(repoRoot, 'scripts/react-dom-plugin.mjs')),
		import(path.join(repoRoot, 'scripts/node-entries-plugin.mjs')),
	]);
	// 局部入口不包含完整 Bedrock SDK，跳过测试打包脚本里的整包补丁计数校验；其余钩子照常保留。
	const fetchPlugin = createNodeFetchPlugin();
	const patchedFetch = {
		name: fetchPlugin.name,
		setup(build) {
			fetchPlugin.setup({ ...build, onEnd: () => {} });
		},
	};
	const outdir = path.join(repoRoot, 'docs/agent-memory-v2/s1-impl/.work/bundles');
	await fs.mkdir(outdir, { recursive: true });
	const outfile = path.join(outdir, `${path.basename(entry).replace(/\W+/gu, '-')}-${process.pid}.cjs`);
	try {
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			loader: { '.png': 'dataurl' },
			platform: 'node',
			format: 'cjs',
			target: 'node22',
			define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: '"s1-baseline"' },
			plugins: [nodeEntries, patchedFetch, createMcpValidationPlugin(), createReactDomPlugin(), createAnthropicResourcesPlugin()],
			external: ['obsidian', 'electron', ...require('node:module').builtinModules],
			outfile,
			logLevel: 'warning',
		});
		const result = spawnSync(process.execPath, [outfile, ...args], {
			cwd: repoRoot,
			stdio: 'inherit',
			env: process.env,
		});
		if (result.error) throw result.error;
		process.exitCode = result.status ?? 1;
	} finally {
		await fs.rm(outfile, { force: true }).catch(() => {});
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
