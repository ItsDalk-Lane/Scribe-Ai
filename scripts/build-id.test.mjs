import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildDigest } from './build-id.mjs';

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
