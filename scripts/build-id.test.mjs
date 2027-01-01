import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildDigest, buildIdentity, verifyBundledInputs } from './build-id.mjs';

void test('发布样式、内嵌图标与内置资源按原始字节参与构建标识，帮助中心和生成的主程序不参与', async t => {
	const root = await mkdtemp(join(tmpdir(), 'scribe-build-resources-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const [name, first, second] of [
		['styles.css', '.example{color:#111}', '.example{color:#222}'],
		['docs/brand/scribe-ribbon.png', Buffer.from([0x89, 0x80]), Buffer.from([0x89, 0x81])],
		['src/skills/library/builtinSkillAssets.ts', 'export default ["A"]', 'export default ["B"]'],
		['src/communication/modelEfforts.json', '{"rows":[1]}', '{"rows":[2]}'],
		['src/orchestration/semantic/transformers.worker.ts', 'postMessage(1)', 'postMessage(2)'],
		['THIRD_PARTY_NOTICES.md', 'notice A', 'notice B'],
	]) {
		const file = join(root, name);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, first);
		const original = await buildDigest(root);
		await writeFile(file, second);
		assert.notEqual(await buildDigest(root), original, name);
	}
	const baseline = await buildDigest(root);
	for (const file of ['main.js', 'docs/brand/scribe-ai-logo.png', 'docs/guide/README.md', 'docs/site/dist/index.html']) {
		await mkdir(dirname(join(root, file)), { recursive: true });
		await writeFile(join(root, file), 'unrelated');
		assert.equal(await buildDigest(root), baseline, file);
	}
});

void test('主程序和检索组件均核对实际写入的资源，漏算时列出路径', async t => {
	const root = await mkdtemp(join(tmpdir(), 'scribe-build-check-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, 'src'));
	await writeFile(join(root, 'src/main.ts'), 'export const example = 1;');
	const { digest, inputs } = await buildIdentity(root);
	assert.equal(digest, await buildDigest(root));
	const meta = files => ({ outputs: { bundle: { inputs: files } } });
	const used = { bytesInOutput: 1 };
	const main = meta({ 'src\\main.ts': used, 'dev/preview.ts': { bytesInOutput: 0 }, 'node_modules/example/index.js': used });
	const worker = meta({ '../shared/node_modules/example/worker.js': used });
	verifyBundledInputs(inputs, main, worker);
	assert.throws(() => verifyBundledInputs(inputs, meta({ 'assets/new.png': used }), worker), /assets\/new\.png/u);
	assert.throws(() => verifyBundledInputs(inputs, main, meta({ 'src/cache/worker.ts': used })), /src\/cache\/worker\.ts/u);
});

void test('构建内容标识可复现、随源码内容变化且不受路径与测试文件影响', async t => {
	const rootA = await mkdtemp(join(tmpdir(), 'scribe-build-id-a-'));
	const rootB = await mkdtemp(join(tmpdir(), 'scribe-build-id-b-'));
	t.after(() => Promise.all([rm(rootA, { recursive: true, force: true }), rm(rootB, { recursive: true, force: true })]));
	for (const root of [rootA, rootB]) {
		await mkdir(join(root, 'src'), { recursive: true });
		await mkdir(join(root, 'scripts'), { recursive: true });
		await writeFile(join(root, 'src/main.ts'), 'export const value = 1;\n');
		await writeFile(join(root, 'src/main.test.ts'), 'test("ignored");\n');
		await writeFile(join(root, 'scripts/plugin.mjs'), 'export const plugin = true;\n');
		await writeFile(join(root, 'package.json'), '{"name":"fixture","version":"1.2.5"}\n');
	}
	const first = await buildDigest(rootA);
	const second = await buildDigest(rootB);
	assert.match(first, /^[a-f0-9]{16}$/u);
	assert.equal(first, second, '相同内容在不同目录构建得到相同标识');
	await writeFile(join(rootA, 'src/main.ts'), 'export const value = 2;\n');
	const changed = await buildDigest(rootA);
	assert.notEqual(changed, first, '源码内容变化时构建标识变化');
	await writeFile(join(rootB, 'src/main.test.ts'), 'test("changed");\n');
	assert.equal(await buildDigest(rootB), second, '测试文件不参与生产构建内容标识');
});

void test('源码与脚本目录中的本地状态、临时文件和测试产物不影响构建标识', async t => {
	const root = await mkdtemp(join(tmpdir(), 'scribe-build-id-local-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	async function write(relative, content) {
		const file = join(root, relative);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, content);
	}
	await write('src/tools/state.json', '{"version":1}');
	await write('scripts/build/plugin.mjs', 'export default 1;');
	const baseline = await buildDigest(root);
	for (const file of [
		'src/.mimosa/hook-state/session.json',
		'src/.mimosa/hook-status/session.json',
		'src/tools/.mimosa/state.json',
		'scripts/build/.mimosa/plugin.mjs',
		'src/.DS_Store', 'src/tools/._state.json', 'src/Thumbs.db', 'src/desktop.ini',
		'src/.vscode/settings.json', 'src/.idea/workspace.xml', 'src/.history/main.ts',
		'src/tools/.scribe-ai/cache/state.json', 'scripts/.playwright-mcp/run.mjs',
		'src/.eslintcache', 'src/tsconfig.tsbuildinfo', 'src/.cache/index.json', 'scripts/.vite/chunk.mjs',
		'src/tools/index.cache', 'src/debug.log.1', 'src/.nyc_output/run.json', 'scripts/.vitest/run.mjs',
		'src/communication/modelEfforts.json.123.tmp', 'src/main.ts~', 'src/main.ts.swp', 'src/file.ts.bak',
		'scripts/plugin.tmp.mjs', 'scripts/build/.tmp/plugin.mjs', 'scripts/cache/generated.mjs',
		'src/tmp/preview.ts', 'src/tools/trace.log', 'src/bundle.js.map', 'src/dist/bundle.js',
		'src/__tests__/case.ts', 'src/__snapshots__/result.json', 'src/result.snap', 'src/ui/component.spec.tsx',
		'src/coverage/coverage-final.json', 'src/playwright-report/index.html',
		'scripts/tests/plugin.mjs', 'scripts/test-results/run.mjs', 'scripts/build/plugin.spec.mjs',
	]) {
		await write(file, 'first');
		assert.equal(await buildDigest(root), baseline, file);
		await write(file, 'second');
		assert.equal(await buildDigest(root), baseline, file);
		await rm(join(root, file));
		assert.equal(await buildDigest(root), baseline, file);
	}
	// 正式文件可与临时文件同名，也可包含 cache、test 等字样。
	let previous = baseline;
	for (const file of [
		'src/tools/state.json', 'src/communication/modelEfforts.json', 'src/cacheWarmer.ts',
		'src/ui/icon.png', 'src/types.d.ts', 'scripts/build/plugin.mjs', 'scripts/test-bundle.mjs',
		'manifest.json', 'package-lock.json', 'esbuild.config.mjs',
	]) {
		await write(file, 'changed');
		const next = await buildDigest(root);
		assert.notEqual(next, previous, file);
		previous = next;
	}
});
