import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { resolve, join } from 'node:path';
import { parsePatch, applyPatch } from 'diff';
import esbuild from 'esbuild';
import { createAnthropicResourcesPlugin } from '../../anthropic-resources-plugin.mjs';
import { createMcpValidationPlugin } from '../../mcp-validation-plugin.mjs';
import { createNodeFetchPlugin } from '../../node-fetch-plugin.mjs';
import { nodeEntries } from '../../node-entries-plugin.mjs';
import { createReactDomPlugin } from '../../react-dom-plugin.mjs';

export const root = resolve(import.meta.dirname, '../../..');
export async function build(outdir, policy, entry = 'live.test.mjs', extra = []) {
	const sources = new Map();
	for (const part of policy === 'base' ? [] : policy.split('+')) {
		assert.match(part, /^(P|M[1234])$/u);
		const patch = await readFile(join(import.meta.dirname, part + '.patch'), 'utf8');
		const edits = parsePatch(patch);
		assert.ok(edits.length);
		for (const edit of edits) {
			const file = edit.oldFileName.replace(/^a\//u, '');
			assert.equal(file, edit.newFileName.replace(/^b\//u, ''));
			const path = resolve(root, file);
			assert.ok(path.startsWith(join(root, 'src/')));
			const text = applyPatch(sources.get(path) ?? await readFile(path, 'utf8'), edit);
			assert.ok(text, '请重新核对差异 ' + file);
			sources.set(path, text);
		}
	}
	const substitute = { name: 'isolated-candidate', setup(b) {
		b.onLoad({ filter: /\.tsx?$/ }, ({ path }) => {
			if (!sources.has(path)) return;
			const contents = sources.get(path);
			sources.delete(path);
			return { contents, loader: path.endsWith('tsx') ? 'tsx' : 'ts' };
		});
	} };
	await esbuild.build({
		absWorkingDir: root, outdir, entryPoints: { run: join(import.meta.dirname, entry), providers: 'src/communication/providers.ts' },
		bundle: true, format: 'cjs', target: 'node22', platform: 'node', loader: { '.png': 'dataurl' },
		external: ['obsidian', 'electron', ...builtinModules], outExtension: { '.js': '.cjs' },
		plugins: [substitute, ...extra, nodeEntries, createNodeFetchPlugin(), createMcpValidationPlugin(), createReactDomPlugin(), createAnthropicResourcesPlugin()],
		define: { 'process.env.NODE_ENV': '"production"', __SCRIBE_BUILD_ID__: '"isolated-comparison"' },
	});
	assert.equal(sources.size, 0, '候选差异没有全部进入构建');
	return join(outdir, 'run.cjs');
}
