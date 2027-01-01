import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('release gates check development identifiers, emitted bytes and build ID coverage before writing', async t => {
	const root = fileURLToPath(new URL('../', import.meta.url));
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-test-gallery-build-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await Promise.all([
		cp(path.join(root, 'src'), path.join(dir, 'src'), { recursive: true }), mkdir(path.join(dir, 'dev')),
		copyFile(path.join(root, 'esbuild.config.mjs'), path.join(dir, 'esbuild.config.mjs')),
		mkdir(path.join(dir, 'docs', 'brand'), { recursive: true })
			.then(() => copyFile(path.join(root, 'docs', 'brand', 'scribe-ribbon.png'), path.join(dir, 'docs', 'brand', 'scribe-ribbon.png'))),
		symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction'),
		symlink(path.join(root, 'scripts'), path.join(dir, 'scripts'), 'junction'),
		copyFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), path.join(dir, 'THIRD_PARTY_NOTICES.md')),
	]);
	await writeFile(path.join(dir, 'dev/gallery.ts'), 'export const fixture = "unexpected feature";');
	const entry = path.join(dir, 'src/main.ts');
	const productionSource = await readFile(entry, 'utf8');
	async function build(extra) {
		await writeFile(entry, productionSource + '\n' + extra);
		return spawnSync(process.execPath, ['esbuild.config.mjs', 'production'], { cwd: dir, encoding: 'utf8' });
	}
	const clean = await build('');
	assert.equal(clean.status, 0, clean.stderr);
	const bundle = path.join(dir, 'main.js');
	const before = await readFile(bundle);
	for (const extra of ['export const feature = "open-ui-gallery";', 'export { fixture } from "../dev/gallery";']) {
		const result = await build(extra);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Development UI gallery included/u);
		assert.deepEqual(await readFile(bundle), before);
	}
	await writeFile(path.join(dir, 'docs/brand/extra.json'), '{"label":"test-only"}');
	const missing = await build('export { default as extra } from "../docs/brand/extra.json";');
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr, /构建标识遗漏.*docs\/brand\/extra\.json/u);
	assert.deepEqual(await readFile(bundle), before);
});
