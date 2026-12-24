import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifacts, loadArtifact } from '../semantic/builtin';

const sample = new Uint8Array([1, 2, 3, 4]);
const asset = { name: 'fixture.onnx', size: sample.length, url: 'https://huggingface.co/fixture', hash: createHash('sha256').update(sample).digest('hex') };
const signal = new AbortController().signal;

void test('内置推理组件的版本、字节数和固定摘要与构建时的浏览器引擎一致', async () => {
	const file = artifacts.find(row => row.name === 'runtime.wasm')!;
	const dir = join(process.cwd(), 'node_modules', 'onnxruntime-web');
	const installed = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { version: string };
	assert.ok(file.url.includes('@' + installed.version + '/dist/'));
	const wasm = await readFile(join(dir, 'dist', file.url.split('/').at(-1)!));
	assert.equal(wasm.length, file.size);
	assert.equal(createHash('sha256').update(wasm).digest('hex'), file.hash);
});

void test('首次下载仅请求固定资源，离线重用已校验文件，损坏后只重新下载受影响组件', async t => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'scribe-weights-')));
	t.after(() => rm(dir, { recursive: true, force: true }));
	let calls = 0;
	const fetcher: typeof fetch = async (url, init) => {
		calls++;
		assert.equal(init?.credentials, 'omit');
		assert.equal(init?.redirect, 'manual');
		assert.equal(init?.body, undefined);
		return new Request(url).url === asset.url ? Response.redirect('https://cdn-lfs.hf.co/test') : new Response(sample);
	};
	const load = () => loadArtifact(dir, asset, fetcher, signal, () => {});
	assert.deepEqual(await load(), sample);
	assert.equal(calls, 2);
	assert.deepEqual(await loadArtifact(dir, asset, () => assert.fail('offline'), signal, () => {}), sample);
	await writeFile(join(dir, asset.hash), new Uint8Array(sample.length));
	assert.deepEqual(await load(), sample);
	assert.equal(calls, 4);
	assert.deepEqual(await readdir(dir), [asset.hash]);
});

void test('下载时拒绝未知接收方、过大或不完整的文件以及校验失败的模型', async t => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'scribe-weights-')));
	t.after(() => rm(dir, { recursive: true, force: true }));
	for (const response of [Response.redirect('https://unrelated.invalid/data'), new Response(new Uint8Array(6)),
		new Response(new Uint8Array(1)), new Response(new Uint8Array(4)), new Response(null, { status: 503 })]) {
		let calls = 0;
		await assert.rejects(loadArtifact(dir, asset, async () => { calls++; return response; }, signal, () => {}));
		assert.equal(calls, 1);
		assert.deepEqual(await readdir(dir), []);
	}
});
