import assert from 'node:assert/strict';
import { videoNotices, videoNoticeText, videoToolError } from '../videoNotices';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import fs, { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createArkVideo } from '../../communication/arkVisual';
import type { MediaAdapter } from '../../communication/mediaApi';
import type { MediaJobRoute } from '../settings/mediaConnection';
import { createMediaVideoJobs } from '../mediaVideoJobs';
import { createConversationStore } from '../storage/conversationStore';
import { scribeDataPaths } from '../storage/paths';

const conversationId = 'video-chat';
const id = '1234'.repeat(8);
const provider = { key: 'fixture-key', identity: 'a'.repeat(64) };

void test('video submission surfaces a provider error identifier without the private error payload', async () => {
	const send = (code: string) => createArkVideo(async () => Response.json({ error: { code, message: 'private details' } }, { status: 404 }),
		provider.key, 'doubao-seedance-2.0', '远山', {}, undefined, new AbortController().signal);
	await assert.rejects(send('InvalidEndpointOrModel.NotFound'), { message: 'Ark video submission failed (HTTP 404, InvalidEndpointOrModel.NotFound).' });
	await assert.rejects(send(provider.key), { message: 'Ark video submission failed (HTTP 404).' });
});

async function videoFixture(t: { after(action: () => Promise<void>): void }) {
	const cwd = await mkdtemp(join(tmpdir(), 'scribe-video-test-'));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const open = () => createConversationStore(scribeDataPaths(cwd).conversations);
	const store = open();
	await store.append(conversationId, [{ type: 'start', task: {
		id: 'task', status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId, instruction: '生成一段视频', refs: [] },
	}, model: { providerId: 'test', model: 'test' } }]);
	const history = store.mediaVideoHistory;
	assert.ok(history);
	return { cwd, configDir: 'fixture-config', history, open, store, connection: () => provider };
}

void test('video jobs recover from the saved provider receipt and never submit again', { timeout: 8_000 }, async (t) => {
	const fixture = await videoFixture(t);
	const { cwd, configDir, connection, open } = fixture;
	let queries = 0;
	let submits = 0;
	const events = new EventEmitter();
	const queried = once(events, 'queried');
	const first = createMediaVideoJobs({ ...fixture, fetcher: async (url, init) => {
		if (init?.method === 'POST') {
			submits++;
			assert.ok(typeof init.body === 'string');
			const body = JSON.parse(init.body) as { duration: number; ratio: string };
			assert.equal(body.duration, 5);
			assert.equal(body.ratio, '16:9');
			return Response.json({ id: 'remote-original' });
		}
		assert.match(new Request(url).url, /\/remote-original$/u);
		queries++;
		events.emit('queried');
		return Response.json({ id: 'remote-original', status: 'running' });
	} });
	t.after(() => { first.dispose(); });
	const signal = AbortSignal.timeout(5_000);
	const destination = { cwd, configDir, conversationId, directory: 'media/video' };
	const submit = () => first.submit(destination, id, provider, 'doubao-seedance-2.5', '远山', { duration: 5, ratio: '16:9' }, undefined, '5 秒', signal, () => {});
	assert.equal((await submit()).remoteId, 'remote-original');
	assert.equal((await submit()).remoteId, 'remote-original');
	await queried;
	first.dispose();
	const restored = open().mediaVideoHistory;
	assert.ok(restored);
	const mp4 = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
	const second = createMediaVideoJobs({ cwd, configDir, history: restored, connection, fetcher: async (url, request) => {
		assert.equal(request?.method, 'GET');
		assert.match(new Request(url).url, /\/remote-original$/u);
		queries++;
		return Response.json({ id: 'remote-original', status: 'succeeded', duration: 5, content: { video_url: 'https://fixture.test/video' } });
	}, download: async (url) => {
		assert.equal(url, 'https://fixture.test/video');
		return { body: new Response(mp4).body!, limit: 1024 };
	} });
	t.after(() => { second.dispose(); });
	const done = once(events, 'ready');
	const unsubscribe = second.subscribe(conversationId, () => {
		void second.list(conversationId).then(([job]) => { if (job?.state === 'ready') events.emit('ready'); }, (error: unknown) => events.emit('error', error));
	});
	t.after(unsubscribe);
	await second.recover(conversationId);
	await done;
	const [job] = await second.list(conversationId);
	assert.equal(submits, 1);
	assert.equal(queries, 2);
	assert.equal(job?.remoteId, undefined);
	assert.equal(job?.media?.kind, 'video');
	assert.match(job.media.path, /^media\/video\/video-.*\.mp4$/u);
	assert.deepEqual(await readFile(join(cwd, job.media.path)), mp4);
});

void test('external video editing records the original route and resumes it without a second submit', { timeout: 8_000 }, async (t) => {
	const fixture = await videoFixture(t);
	const events = new EventEmitter();
	const observed = once(events, 'poll');
	const route = { providerId: 'fixture-media', model: 'video/model', operation: 'video-edit' as const };
	const endpoint = 'https://video.example/edit';
	const remoteId = 'operation/' + 'a'.repeat(256);
	let sends = 0;
	let finish = false;
	const mp4 = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
	const adapter: MediaAdapter = {
		...route, models: [route.model], endpoint: () => endpoint,
		async run() { assert.fail('recovery must never restart the job'); },
		async poll(call, original) {
			assert.equal(call.endpoint, endpoint);
			assert.equal(original, remoteId);
			events.emit('poll');
			return finish ? { status: 'succeeded', result: { bytes: mp4, extension: 'mp4' } } : { status: 'running' };
		},
	};
	const externalConnection = (saved: MediaJobRoute) => {
		assert.deepEqual(saved, route);
		return { ...provider, adapter, endpoint, baseUrl: undefined };
	};
	const make = (history = fixture.history) => createMediaVideoJobs({
		...fixture, history, externalConnection, fetcher: () => assert.fail('unexpected transport'),
	});
	const first = make();
	t.after(() => { first.dispose(); });
	const destination = { cwd: fixture.cwd, configDir: fixture.configDir, conversationId };
	await first.submitExternal(destination, id, provider, route, AbortSignal.timeout(5000), () => {}, 'b'.repeat(64), async () => {
		sends++;
		return remoteId;
	});
	await observed;
	first.dispose();
	const history = fixture.open().mediaVideoHistory;
	assert.ok(history);
	const [saved] = await history.list(conversationId);
	assert.equal(saved?.remoteId, remoteId);
	assert.deepEqual(saved?.route, route);
	const second = make(history);
	t.after(() => { second.dispose(); });
	const ready = once(events, 'ready');
	t.after(second.subscribe(conversationId, () => {
		void second.list(conversationId).then(([job]) => { if (job?.state === 'ready') events.emit('ready'); });
	}));
	finish = true;
	await second.recover(conversationId);
	await ready;
	assert.equal(sends, 1);
	const [job] = await second.list(conversationId);
	assert.ok(job?.media);
	assert.deepEqual(await readFile(join(fixture.cwd, job.media.path)), mp4);
});

void test('recovery reuses a video already published before its completion record', { timeout: 8_000 }, async (t) => {
	const fixture = await videoFixture(t);
	const bytes = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
	const media = { kind: 'video' as const, path: 'already-downloaded.mp4',
		integrity: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } };
	await writeFile(join(fixture.cwd, media.path), bytes);
	await fixture.history.save(conversationId, { id, state: 'downloading', remoteId: 'remote-original', credential: provider.identity, pendingMedia: media });
	const videos = createMediaVideoJobs({ ...fixture, fetcher: () => {
		assert.fail('The completed file should be kept without a second network request');
	} });
	t.after(() => { videos.dispose(); });
	const events = new EventEmitter();
	const changed = once(events, 'changed');
	t.after(videos.subscribe(conversationId, () => { events.emit('changed'); }));
	await videos.recover(conversationId);
	await changed;
	const [job] = await videos.list(conversationId);
	assert.equal(job?.state, 'ready');
	assert.deepEqual(job.media, media);
	assert.equal(job.pendingMedia, undefined);
});

void test('loss of the video submission response persists an unknown state without a paid retry', async (t) => {
	const fixture = await videoFixture(t);
	let requests = 0;
	const videos = createMediaVideoJobs({ ...fixture, fetcher: () => {
		requests++;
		return Promise.reject(new Error('connection lost'));
	} });
	t.after(() => { videos.dispose(); });
	const submit = (callId = id) => videos.submit({ cwd: fixture.cwd, configDir: fixture.configDir, conversationId }, callId, provider,
		'doubao-seedance-2.5', '远山', {}, undefined, '5 秒', AbortSignal.timeout(1_000), () => {}, 'b'.repeat(64));
	assert.equal((await submit()).state, 'unknown');
	await videos.recover(conversationId);
	assert.equal((await submit('c'.repeat(32))).id, id);
	assert.equal(requests, 1);
});

void test('后台视频改名后撤权保留保存事实，重新授权后复核原文件，无需再次查询或下载', { timeout: 8_000 }, async t => {
	const fixture = await videoFixture(t);
	const mp4 = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
	let allowed = true;
	let queries = 0;
	let downloads = 0;
	const rename = fs.rename;
	const hook = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
		await rename(...args);
		if (String(args[1]).endsWith('.mp4')) allowed = false;
	});
	syncBuiltinESMExports();
	t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
	await fixture.history.save(conversationId, { id, state: 'queued', remoteId: 'remote-original', credential: provider.identity });
	const videos = createMediaVideoJobs({ ...fixture, canContinue: () => allowed, fetcher: async () => {
		queries++;
		return Response.json({ id: 'remote-original', status: 'succeeded', content: { video_url: 'https://fixture.test/video' } });
	}, download: async () => {
		downloads++;
		return { body: new Response(mp4).body!, limit: 1024 };
	} });
	t.after(() => videos.dispose());
	const events = new EventEmitter();
	t.after(videos.subscribe(conversationId, () => {
		void videos.list(conversationId).then(([job]) => { if (job) events.emit(job.state); }, (error: unknown) => events.emit('error', error));
	}));
	const paused = once(events, 'paused');
	await videos.recover(conversationId);
	await paused;
	const [job] = await fixture.open().mediaVideoHistory!.list(conversationId);
	assert.equal(job?.fileCommitted, true);
	assert.ok(job.pendingMedia && job.confirmationRequired && !job.media);
	assert.match(job.error!, /Video saved.*Do not resubmit/u);
	assert.deepEqual(await readFile(join(fixture.cwd, job.pendingMedia.path)), mp4);
	allowed = true;
	await videos.recover(conversationId);
	assert.equal((await videos.list(conversationId))[0]?.confirmationRequired, true);
	const ready = once(events, 'ready');
	await videos.recover(conversationId, id);
	await ready;
	assert.deepEqual((await videos.list(conversationId))[0]?.media, job.pendingMedia);
	assert.deepEqual([queries, downloads], [1, 1]);
});

void test('视频恢复拒绝旧版未校验记录和同路径替换件，恢复原件只交付原任务', { timeout: 8_000 }, async t => {
	for (const mode of ['legacy', 'short', 'same-size']) {
		const fixture = await videoFixture(t);
		const bytes = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
		const media = { kind: 'video' as const, path: 'pending.mp4', ...(mode !== 'legacy' && {
			integrity: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
		}) };
		const path = join(fixture.cwd, media.path);
		const replacement = Buffer.from(bytes);
		replacement[15] = 8;
		await writeFile(path, mode === 'legacy' ? bytes : mode === 'short' ? 'NEW' : replacement);
		await fixture.history.save(conversationId, { id, state: 'downloading', remoteId: 'remote-original', credential: provider.identity,
			pendingMedia: media, fileCommitted: true });
		const recover = async () => {
			const videos = createMediaVideoJobs({ ...fixture, history: fixture.open().mediaVideoHistory!,
				fetcher: () => assert.fail('本地恢复不应向服务商发出请求') });
			const events = new EventEmitter();
			const changed = once(events, 'changed');
			const unsubscribe = videos.subscribe(conversationId, () => { events.emit('changed'); });
			try {
				await videos.recover(conversationId);
				await changed;
				return (await videos.list(conversationId))[0]!;
			} finally { unsubscribe(); videos.dispose(); }
		};
		const paused = await recover();
		assert.equal(paused.state, 'paused');
		assert.equal(paused.remoteId, 'remote-original');
		assert.equal(paused.media, undefined);
		assert.deepEqual(paused.pendingMedia, media);
		if (mode !== 'legacy') {
			await writeFile(path, bytes);
			const recovered = await recover();
			assert.equal(recovered.id, id);
			assert.equal(recovered.state, 'ready');
			assert.deepEqual(recovered.media, media);
		}
	}
});

void test('old and new video jobs preserve submission safeguards across model and display languages', () => {
	for (const notice of Object.values(videoNotices)) {
		assert.equal(videoToolError(notice[1]), notice[0]);
		assert.doesNotMatch(notice[0], /\p{Script=Han}/u);
		assert.deepEqual(videoNoticeText(notice[0]), notice);
		assert.deepEqual(videoNoticeText(notice[1]), notice);
	}
	assert.match(videoToolError('未取得有效的视频任务编号，结果尚未确认。请先核对服务商记录，勿重复提交。')!, /Do not resubmit/u);
	assert.equal(videoToolError('原始消息 $&'), '原始消息 $&');
	assert.equal(videoToolError(undefined), undefined);
});
