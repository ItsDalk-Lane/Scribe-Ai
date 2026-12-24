import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { brotliCompressSync, brotliDecompressSync, gzipSync } from 'node:zlib';
import { createPublicCatalogCache } from '../../communication/publicCatalogCache';
import type { ConversationEntry, Transport } from '../../types';
import { clearSpillFiles, sweepSpillFiles } from '../../tools/support/spillCleanup';
import { createCatalogFiles } from '../storage/catalogFiles';
import { migrateConversationDirectories } from '../storage/conversationMigration';
import { createConversationStore } from '../storage/conversationStore';
import { openVaultStorage } from '../storage/vaultStorage';
import { scribeDataPaths } from '../storage/paths';
import { retainDraftImages, retainedImagePaths } from '../storage/retainedImages';

const future = Date.now() + 3 * 86_400_000;
const signal = new AbortController().signal;
const query = { signal, archived: false, scopes: [{ limit: 24 }] };
const model = { providerId: 'test', model: 'local' };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const offline = (): Promise<Response> => Promise.reject(new Error('offline'));

function turn(id: string, task: string, text: string): ConversationEntry[] {
	return [
		{ type: 'start', task: { id: task, status: 'pending', createdAt: 1, updatedAt: 1,
			request: { conversationId: id, instruction: text, refs: [] } }, model },
		{ type: 'request', taskId: task, snapshot: { taskId: task, requestId: task, attempt: 0, send: 0, at: 2,
			...model, api: 'test', address: 'https://local.invalid', baseUrl: 'https://local.invalid',
			method: 'POST', headers: {}, body: { text }, source: 'wire', bodyBytes: Buffer.byteLength(text) } },
		{ type: 'finish', taskId: task, status: 'done', turn: 1 },
	];
}

async function fixture(t: TestContext) {
	const vault = await realpath(await mkdtemp(join(tmpdir(), 'scribe-maintenance-')));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const { cache, conversations: root } = scribeDataPaths(vault);
	for (const path of [cache, root]) await mkdir(path, { recursive: true, mode: 0o700 });
	const open = () => createConversationStore(root, undefined, root, undefined, true);
	const path = (id: string) => join(root, id, id + '.jsonl');
	const legacy = join(root, 'models-dev-catalog.json');
	const packed = join(cache, 'models-dev-catalog.json.br');
	const retired = join(cache, 'model-catalog.json');
	const image = async (name: string, filename = 'image.png') => {
		const prefix = filename.endsWith('.mp4') ? 'generated-' : 'image-';
		const relative = '.scribe-ai/conversations/owner/cache/root/scribe-ai-' + prefix + name + '/' + filename;
		const file = join(vault, relative);
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		await writeFile(file, name);
		await utimes(file, 1, 1);
		return { file, relative };
	};
	return { vault, root, open, path, legacy, packed, retired, image };
}

const models = { demo: { models: { text: { limit: { context: 8192 } } } } };
const old = JSON.stringify({ fetchedAt: 100, data: models, etag: '"cached"' }, null, 2) + '\n';
const v1 = JSON.stringify({ version: 1, providers: { demo: { key: 'sample', source: 'bundled',
	models: ['text'], updatedAt: new Date(100).toISOString(), details: {} } } });

void test('公共目录原字节迁出并支持离线、条件刷新和并发冷读，旧版会话迁移不会把它搬回去', async t => {
	const { vault, legacy, packed, retired, open } = await fixture(t);
	await writeFile(legacy, old);
	await writeFile(retired, v1);
	let now = 101;
	const cache = () => createPublicCatalogCache({ files: createCatalogFiles(vault), ttlMs: 30, now: () => now });
	const c = cache();
	const [first, second] = await Promise.all([c.readModelsDev(offline), c.readModelsDev(offline), c.maintain!(() => true)]);
	assert.deepEqual(first, { data: models });
	assert.deepEqual(second, first);
	assert.equal(existsSync(legacy) || existsSync(retired), false);
	await migrateConversationDirectories(vault, open());
	assert.equal(brotliDecompressSync(await readFile(packed)).toString(), old);
	assert.deepEqual(await cache().readModelsDev(offline), first);
	now += 100;
	const revalidate: Transport['fetch'] = async (_, init) => {
		assert.equal(new Headers(init?.headers).get('if-none-match'), '"cached"');
		return new Response(null, { status: 304 });
	};
	assert.deepEqual(await cache().readModelsDev(revalidate), first);
	assert.equal((JSON.parse(brotliDecompressSync(await readFile(packed)).toString()) as { fetchedAt: number }).fetchedAt, now);
	now += 100;
	assert.equal((await cache().readModelsDev(offline)).notice?.status, 'stale-fallback');
});

void test('模型目录遇到截断、同名不同内容、取消、链接和未知旧格式时保留原件', async t => {
	const { vault, legacy, packed, retired } = await fixture(t);
	const files = createCatalogFiles(vault);
	await writeFile(legacy, old);
	const unknown = JSON.stringify({ version: 1, providers: { demo: { models: ['custom'] } } });
	await writeFile(retired, unknown);
	await files.maintain(() => false);
	assert.equal(existsSync(packed), false);
	await writeFile(packed, 'truncated');
	await assert.rejects(files.maintain(() => true));
	assert.deepEqual(await files.read(), JSON.parse(old));
	await writeFile(packed, brotliCompressSync(old + '\n'));
	await files.maintain(() => true);
	assert.equal(await readFile(retired, 'utf8'), unknown);
	assert.equal(await readFile(legacy, 'utf8'), old);
	await rm(packed);
	await symlink(legacy, packed);
	await assert.rejects(files.maintain(() => true));
	assert.equal(await readFile(legacy, 'utf8'), old);
	await rm(packed);
	await writeFile(packed, brotliCompressSync(old));
	await files.maintain(() => true);
	assert.equal(existsSync(legacy), false);
	assert.equal(await readFile(retired, 'utf8'), unknown);
});

void test('Gzip、明文和 Brotli 共存时按序回放，旧段仅通过校验后转换，清掉轨迹索引可重建', async t => {
	const { open, path, root } = await fixture(t);
	const id = 'mixed', file = path(id);
	const db = open();
	await db.append(id, turn(id, 'a', '过去🌿'));
	const first = await readFile(file);
	const gzip = gzipSync(first);
	await writeFile(file + '.gz', gzip);
	await rm(file);
	const rows = async () => (await open().historyPage!(query)).rows.map(r => r.id);
	assert.deepEqual(await rows(), [id]);
	await db.archiveInactive(0, future);
	assert.deepEqual(await readFile(file + '.gz'), gzip);
	await db.append(id, turn(id, 'b', '第二段'));
	const secondPath = join(dirname(file), id + '.seg2.jsonl');
	const second = await readFile(secondPath);
	await writeFile(secondPath + '.br', brotliCompressSync(second));
	await rm(secondPath);
	await db.append(id, turn(id, 'c', '第三段'));
	const traces = () => open().modelTraces!.read(id, undefined, signal);
	const before = await traces();
	assert.equal(before.length, 3);
	assert.deepEqual(await rows(), [id]);
	const chat = await open().load(id);
	await open().archiveInactive(1, future);
	assert.equal(existsSync(file + '.gz'), false);
	assert.deepEqual(brotliDecompressSync(await readFile(file + '.br')), first);
	assert.deepEqual(brotliDecompressSync(await readFile(secondPath + '.br')), second);
	await rm(join(root, '.model-trace-index.json'), { force: true });
	assert.deepEqual(await traces(), before);
	assert.deepEqual(await open().load(id), chat);
	assert.deepEqual(await rows(), [id]);
	const preview = await db.readDetail!(id, id + '.jsonl.br', 0, { bytes: first.length, entries: 10 }, signal);
	assert.ok(preview.kind === 'file' && preview.decompressed);
	assert.equal(preview.content, first.toString());
	await open().append(id, turn(id, 'd', '接着说'));
	assert.equal((await open().load(id)).runs.length, 4);
	assert.deepEqual((await traces()).slice(0, 3), before);
});

void test('转存中途停止、目标已损坏或内容不同时原 Gzip 仍可读取，正确副本可以安全接管', async t => {
	const { open, path } = await fixture(t);
	const id = 'interrupted', file = path(id);
	await open().append(id, turn(id, 'a', '必须保留'));
	const raw = await readFile(file), gzip = gzipSync(raw);
	await writeFile(file + '.gz', gzip);
	await rm(file);
	for (const target of [Buffer.from('corrupt'), brotliCompressSync('different\n')]) {
		await writeFile(file + '.br', target);
		await assert.rejects(open().archiveInactive(1, future));
		assert.deepEqual(await readFile(file + '.gz'), gzip);
		assert.equal((await open().load(id)).runs[0]!.request.instruction, '必须保留');
	}
	await writeFile(file + '.br', brotliCompressSync(raw));
	await open().archiveInactive(1, future);
	assert.equal(existsSync(file + '.gz'), false);
	assert.deepEqual(brotliDecompressSync(await readFile(file + '.br')), raw);
});

void test('定期与手动清理保留跨会话、隐藏队列、后台任务、归档轨迹、草稿和新文件，仅释放已无引用的缓存', async t => {
	const { open, image, root } = await fixture(t);
	const store = open();
	const [record, queued, video, draft, fresh, orphan] = await Promise.all([
		image('trace1'), image('queue1'), image('video1', 'clip.mp4'), image('draft1'), image('fresh1'), image('orphan'),
	]);
	const id = 'reader';
	const entries = turn(id, 'a', '正常文字');
	const request = entries[1]!;
	assert.ok(request.type === 'request');
	request.snapshot.body = { attachment: record.relative };
	await store.append(id, entries);
	await store.setArchived(id, true);
	await store.enqueue('queued', { id: 'waiting',
		request: { instruction: '还没发送', conversationId: 'queued', refs: [{ path: queued.relative, pastedImage: true }] } });
	await store.mediaVideoHistory!.save(id, { id: 'a'.repeat(32), state: 'ready', media: { kind: 'video', path: video.relative } });
	await store.archiveInactive(1, future);
	// 检索服务和用量轨迹分别包装会话存储，草稿登记和清理收到的对象可以不同。
	const release = retainDraftImages({ ...store }, 'new', [{ path: draft.relative, pastedImage: true }]);
	t.after(release);
	await utimes(fresh.file, new Date(), new Date());
	const protectedFiles = [record, queued, video, draft, fresh];
	const keep = () => retainedImagePaths(store);
	await sweepSpillFiles({ cacheDirectory: root, cleanupPeriodDays: 0 }, keep);
	assert.ok(existsSync(orphan.file));
	await sweepSpillFiles({ cacheDirectory: root, cleanupPeriodDays: 1 }, keep);
	assert.equal(existsSync(orphan.file), false);
	await clearSpillFiles(root, keep);
	for (const item of protectedFiles) assert.ok(existsSync(item.file), item.relative);
	release();
	await clearSpillFiles(root, keep);
	assert.equal(existsSync(draft.file), false);
	assert.deepEqual((await open().modelTraces!.read(id, undefined, signal))[0]!.snapshot.body, request.snapshot.body);
});

void test('扫描后出现新引用、新草稿、活跃任务或同名替换时不删除，未知文件和多链接文件不参与清理', async t => {
	const { open, image, root, vault } = await fixture(t);
	const store = open();
	const first = await image('image1');
	const keep = () => retainedImagePaths(store);
	await assert.rejects(clearSpillFiles(root, async () => {
		const found = await keep();
		await store.append('changed', turn('changed', 't', first.relative));
		return found;
	}), /核对期间/u);
	assert.ok(existsSync(first.file));
	const draft = await image('draft2');
	await clearSpillFiles(root, async () => {
		const found = await keep();
		t.after(retainDraftImages(store, 'new', [{ path: draft.relative, pastedImage: true }]));
		return found;
	});
	assert.ok(existsSync(draft.file));
	const target = await image('image2');
	await clearSpillFiles(root, async () => {
		const found = await keep();
		await rename(target.file, join(vault, 'previous'));
		await writeFile(target.file, 'newest');
		await utimes(target.file, 1, 1);
		return found;
	});
	assert.equal(await readFile(target.file, 'utf8'), 'newest');
	let idle = true;
	await assert.rejects(clearSpillFiles(root, async () => { idle = false; return keep(); }, () => idle));
	assert.ok(existsSync(target.file));
	const empty = join(root, 'owner', 'cache', 'root', 'scribe-ai-tools-A1c2D3');
	await mkdir(empty, { mode: 0o700 });
	const unrecognized = await image('image3', 'private.txt');
	const unexpected = await image('unknown');
	const linked = await image('image4');
	await link(linked.file, join(vault, 'second-link'));
	const alias = await image('image5');
	await rm(alias.file);
	await symlink(unrecognized.file, alias.file);
	await clearSpillFiles(root, keep);
	assert.equal(existsSync(target.file), false);
	assert.ok(existsSync(empty));
	for (const item of [unrecognized, unexpected, linked, alias, first, draft]) assert.ok(existsSync(item.file), item.relative);
});

void test('遇到半行、损坏归档、重复段、损坏的任务文件时整轮保留附件', async t => {
	const { open, image, root, path } = await fixture(t);
	const store = open();
	const candidate = await image('sample');
	const file = path('hidden');
	await store.append('hidden', turn('hidden', 'a', '测试'));
	const plain = await readFile(file);
	const clear = () => clearSpillFiles(root, () => retainedImagePaths(store));
	await appendFile(file, '{"missing":');
	await assert.rejects(clear());
	assert.ok(existsSync(candidate.file));
	await writeFile(file, plain);
	await writeFile(file + '.br', brotliCompressSync(plain));
	await assert.rejects(clear());
	await rm(file);
	await writeFile(file + '.br', 'corrupt');
	await assert.rejects(clear());
	await writeFile(file + '.br', brotliCompressSync(plain));
	const jobs = join(dirname(file), 'hidden.media-videos.json');
	await writeFile(jobs, '{');
	await assert.rejects(clear());
	assert.ok(existsSync(candidate.file));
	await rm(jobs);
	await clear();
	assert.equal(existsSync(candidate.file), false);
});

void test('只清理已提交历史目录之外的可验证旧页，指针损坏、取消、页名不符或仍在写入时保留', async t => {
	const { open, root } = await fixture(t);
	const store = open();
	await store.append('history', turn('history', 't', '历史'));
	await store.historyPage!(query);
	const folder = join(root, '.history-order-v1'), pointer = join(folder, 'order');
	const order = await readFile(pointer, 'utf8');
	const active = (await readdir(folder)).filter(name => name.endsWith('.page'));
	assert.ok(active.length);
	const oldBody = JSON.stringify([{ id: 'orphan', updatedAt: 15 }]);
	const orphan = join(folder, sha(oldBody) + '.page');
	const invalid = join(folder, 'b'.repeat(64) + '.page');
	const newerBody = JSON.stringify([{ id: 'pending', updatedAt: 99 }]);
	const pending = join(folder, sha(newerBody) + '.page');
	await writeFile(pending, newerBody);
	await utimes(pending, new Date(future), new Date(future));
	for (const file of [orphan, invalid]) {
		await writeFile(file, oldBody);
		await utimes(file, 1, 1);
	}
	await store.reclaimHistoryPages!(() => false);
	assert.ok(existsSync(orphan));
	await writeFile(pointer, 'invalid');
	await assert.rejects(store.reclaimHistoryPages!(() => true));
	assert.ok(existsSync(orphan));
	await writeFile(pointer, order);
	const live = join(folder, active[0]!);
	const content = await readFile(live);
	await writeFile(live, 'damaged');
	await assert.rejects(store.reclaimHistoryPages!(() => true));
	assert.ok(existsSync(orphan));
	await writeFile(live, content);
	await store.reclaimHistoryPages!(() => true);
	assert.equal(existsSync(orphan), false);
	for (const file of [invalid, pending, ...active.map(name => join(folder, name))]) assert.ok(existsSync(file));
	assert.equal((await open().historyPage!(query)).rows[0]?.id, 'history');
});

void test('旧插件迁移期间 Gzip 转 Brotli，第二次启动发现损坏时保留旧目录，复核通过才收尾', async t => {
	const vault = await realpath(await mkdtemp(join(tmpdir(), 'scribe-migrate-archive-')));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const legacy = join(vault, 'legacy');
	const id = 'older', data = { model: 'legacy' };
	const original = createConversationStore(legacy);
	await original.append(id, turn(id, 'first', '过去'));
	const file = join(legacy, id + '.jsonl');
	const body = await readFile(file);
	await writeFile(file + '.gz', gzipSync(body));
	await rm(file);
	await original.append(id, turn(id, 'second', '现在'));
	const first = await openVaultStorage(vault, legacy, data);
	const root = first.paths.conversations;
	const store = createConversationStore(root, first.recordConversationChange, root, undefined, true);
	await migrateConversationDirectories(vault, store);
	await writeFile(first.paths.settings, JSON.stringify(data));
	assert.equal(await first.stageMigration(() => false), true);
	await store.archiveInactive(1, future);
	const migrated = join(root, id, id + '.jsonl.br');
	assert.deepEqual(brotliDecompressSync(await readFile(migrated)), body);
	const again = await openVaultStorage(vault, legacy, data);
	const finish = () => again.complete(async () => {}, async () => {});
	const second = join(root, id, id + '.seg2.jsonl.br');
	const saved = await readFile(second);
	await writeFile(second, brotliCompressSync('wrong\\n'));
	await assert.rejects(finish());
	assert.ok(existsSync(file + '.gz'));
	await writeFile(second, saved);
	await finish();
	assert.equal(existsSync(legacy), false);
	assert.equal((await store.load(id)).runs.length, 2);
	assert.equal((await store.modelTraces!.read(id, undefined, signal)).length, 2);
});
