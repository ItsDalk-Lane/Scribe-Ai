import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, createHmac } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { isMainEntry } from '../../orchestration/storage/taskStore';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ARK_ASR_URL, ARK_TTS_URL } from '../../communication/arkSpeech';
import type { recognizeSpeech } from '../../communication/arkSpeech';
import { ARK_IMAGE_URL, ARK_VIDEO_URL } from '../../communication/arkVisual';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createMediaVideoJobs } from '../../orchestration/mediaVideoJobs';
import { createRunContext } from '../../orchestration/runContext';
import { DEFAULT_SETTINGS } from '../../orchestration/settings/defaults';
import { AGENT_PLAN_PROVIDER_ID, resolveSpeechRecognitionOptions, resolveSpeechSynthesisOptions } from '../../orchestration/settings/mediaSettings';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { resolveGeneratedMediaPath } from '../../orchestration/storage/generatedMedia';
import { isGeneratedMediaCachePath, isGeneratedMediaRef, scribeDataPaths } from '../../orchestration/storage/paths';
import { createTask } from '../../orchestration/taskManager';
import { prepareWorkspace, type Workspace } from '../../orchestration/workspace';
import { TOOL_NOT_APPROVED, type ConversationAudit, type NoteRef, type ToolContext } from '../../types';
import { createToolRegistry } from '..';
import { createToolExecutor } from '../executor';
import { arkPlanConnection, createMediaTools } from '../external/mediaTools';
import { assertBuiltinTool, assertEnglishTool } from './toolLanguage';

const key = 'fixture-media-plan-key';
const credentialId = 'fixture-agent-plan';
const conversationId = 'media-fixture';
const imageModel = 'doubao-seedream-5.0-flash';
const videoModel = 'doubao-seedance-2.5-flash';
const voice = 'zh_female_gaolengyujie_uranus_bigtts';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0xc4, 0x10, 0x20, 0x30, 0x40]);
const mp4 = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');

async function fixture(t: TestContext, speech: { output?: Buffer; recognize?: typeof recognizeSpeech } = {},
	refreshRadiusLogin?: (credentials: Map<string, string>, check: () => void) => Promise<void>) {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'scribe-media-tools-')));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.communication.credentialIds[AGENT_PLAN_PROVIDER_ID] = credentialId;
	settings.providerModels[AGENT_PLAN_PROVIDER_ID] = ['doubao-seedream-5.5', imageModel, 'doubao-seedance-2.5', videoModel,
		'doubao-seed-tts-2.0', 'doubao-seed-asr-2.0'];
	settings.media = { models: { image: imageModel, video: videoModel }, speechDirectory: '素材/配音' };
	settings.modelOverrides[AGENT_PLAN_PROVIDER_ID] = {
		'doubao-seedream-5.5': { imageDefaults: { format: 'jpeg' } },
		[imageModel]: { imageDefaults: { size: '1.5K', background: 'opaque', format: 'png' } },
		'doubao-seedance-2.5': { videoDefaults: { resolution: '4k', duration: 12 } },
		[videoModel]: { videoDefaults: { resolution: '720p', duration: 7, ratio: '9:16' } },
		'doubao-seed-tts-2.0': { voice },
	};
	const credentials = new Map([[credentialId, key]]);
	const app = { vault: { configDir: 'vault-configuration' }, secretStorage: { getSecret: (id: string) => credentials.get(id) ?? null } } as ToolContext['app'];
	const paths = scribeDataPaths(cwd);
	const conversations = createConversationStore(paths.conversations, undefined, paths.cache);
	assert.ok(conversations.mediaVideoHistory);
	const transport: { requests: Request[]; beforeSend?: () => void; afterSend?: () => void; missingVideoId?: boolean } = { requests: [] };
	const videos = createMediaVideoJobs({ history: conversations.mediaVideoHistory, cwd, configDir: app.vault.configDir,
		connection: () => arkPlanConnection(settings, app.secretStorage), async fetcher(input, init, confirm) {
			const request = new Request(input, init);
			const url = new URL(request.url);
			assert.ok(confirm);
			await confirm(url);
			if (request.method === 'POST') {
				assert.equal(url.href, ARK_VIDEO_URL);
				transport.requests.push(request);
				transport.afterSend?.();
				return Response.json(transport.missingVideoId ? {} : { id: 'fixture-job' });
			}
			assert.equal(url.href, ARK_VIDEO_URL + '/fixture-job');
			assert.equal(request.method, 'GET');
			return Response.json({ id: 'fixture-job', status: 'succeeded', content: { video_url: 'https://fixture.example/video.mp4' } });
		}, async download(url) {
			assert.equal(url, 'https://fixture.example/video.mp4');
			return { body: new Response(mp4).body!, limit: 1024 };
		} });
	t.after(() => videos.dispose());
	const mediaTools = createMediaTools({ settings, secrets: app.secretStorage, conversations, videos,
		recognize: speech.recognize,
		refreshRadiusLogin: refreshRadiusLogin && ((_signal, check) => refreshRadiusLogin(credentials, check)),
		async fetcher(input, init, confirm) {
			const request = new Request(input, init);
			assert.ok(confirm);
			transport.beforeSend?.();
			await confirm(new URL(request.url));
			transport.requests.push(request);
			transport.afterSend?.();
			if (request.url === ARK_IMAGE_URL) return Response.json({ data: [{ b64_json: png.toString('base64') }], usage: { completion_tokens: 321 } });
			if (request.url === ARK_IMAGE_URL.replace('/plan/', '/')) return Response.json({ data: [{ b64_json: png.toString('base64') }] });
			if (request.url === 'https://radius.pi.dev/v1/image') return Response.json({ output: [{ type: 'image', data: png.toString('base64') }] });
			if (request.url === ARK_TTS_URL) return new Response(`${JSON.stringify({ code: 0, data: (speech.output ?? mp3).toString('base64') })}\n{"code":20000000}\n`);
			return assert.fail('unexpected request address');
		},
	});
	const registry = createToolRegistry([mediaTools]);
	const executor = createToolExecutor(registry, paths.cache);
	const model = { providerId: 'fixture', model: 'fixture' };
	const createRun = (refs: NoteRef[] = [], toolsEnabled = true, workspace?: Workspace) => createRunContext(
		createTask({ conversationId, instruction: '生成媒体', refs, workspace }),
		{ cwd: workspace?.path ?? cwd, ...(workspace && { vaultRoot: cwd }), signal: new AbortController().signal, model, observer: {} },
		app.vault.configDir, () => toolsEnabled, false, 'ask');
	const execute = async (name: string, input: unknown, approve?: ToolContext['approve'], refs?: NoteRef[], workspace?: Workspace) =>
		executor.execute({ id: 'fixture-call', name, input }, { ...await createRun(refs, true, workspace), app, approve });
	return { cwd, settings, credentials, transport, registry, createRun, execute, videos, conversations, app, executor };
}

void test('workspace AC-18: real image, speech and remote video artifacts stay in private plugin data', async (t) => {
	const { cwd, settings, credentials, transport, execute, videos, conversations } = await fixture(t);
	const project = await realpath(await mkdtemp(join(tmpdir(), 'scribe-media-workspace-')));
	t.after(() => rm(project, { recursive: true, force: true }));
	const { workspace } = await prepareWorkspace(project, cwd, 'vault-configuration', 'a'.repeat(64),
		payload => createHmac('sha256', 'fixture').update(payload).digest('hex'));
	const task = createTask({ conversationId, instruction: '生成媒体', refs: [], workspace });
	await conversations.append(conversationId, [{ type: 'start', task,
		model: { providerId: 'fixture', model: 'fixture' } }]);
	const attachments = join(cwd, 'attachments');
	await mkdir(attachments);
	await writeFile(join(attachments, 'existing.txt'), '现有附件');
	settings.media = { ...settings.media, imageDirectory: 'attachments/image', videoDirectory: 'attachments/video', speechDirectory: 'attachments/speech' };
	const source = join(project, 'reference.png');
	await writeFile(source, png);
	const approve: NonNullable<ToolContext['approve']> = async (approval) => {
		assert.equal(approval.kind, 'media');
		assert.equal((JSON.parse(approval.after!) as { directory: string }).directory, 'Chat media cache');
		return true;
	};
	const inputs: NoteRef[] = [{ path: source, kind: 'file' }];
	const image = await execute('GenerateImage', { prompt: '生成一张图片', source }, approve, inputs, workspace);
	assert.equal(image.isError, false, image.content);
	assert.ok(image.generatedMedia?.[0]);
	await conversations.append(conversationId, [{ type: 'messages', taskId: task.id, messages: [{ role: 'tool', toolCallId: 'image-from-history',
		content: image.content, toolName: 'GenerateImage', generatedMedia: image.generatedMedia }] }]);
	const savedImage = (await conversations.load(conversationId)).runs[0]?.state.messages.find(({ toolCallId }) => toolCallId === 'image-from-history');
	assert.deepEqual(savedImage?.generatedMedia, image.generatedMedia);
	const generatedPath = join(cwd, image.generatedMedia[0].path);
	const reused = await execute('GenerateImage', { prompt: '复用本次聊天生成的图片', source: generatedPath }, approve, undefined, workspace);
	const changed = Buffer.from(png);
	changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
	await writeFile(generatedPath, changed);
	const invalid = await execute('GenerateImage', { prompt: '复用被替换的历史图片', source: generatedPath },
		() => assert.fail('被替换的历史文件不得进入审批'), undefined, workspace);
	assert.ok(invalid.isError);
	assert.match(invalid.content, /reference image changed/u);
	assert.equal(transport.requests.length, 2);
	await writeFile(generatedPath, png);
	const denied = await execute('GenerateImage', { prompt: '尚未授权的文件', source }, approve, undefined, workspace);
	assert.equal(denied.isError, true);
	const speech = await execute('SynthesizeSpeech', { text: '测试语音' }, approve, undefined, workspace);
	const video = await execute('GenerateVideo', { prompt: '生成一个视频' }, approve, undefined, workspace);
	assert.equal(video.isError, false, video.content);
	assert.ok(video.generatedVideoJobId);
	let [job] = await videos.list(conversationId);
	for (let attempt = 0; attempt < 100 && ['submitting', 'queued', 'running', 'downloading'].includes(job?.state ?? ''); attempt++) {
		await delay(20);
		[job] = await videos.list(conversationId);
	}
	assert.equal(job?.state, 'ready', job?.error);
	assert.equal(job?.id, video.generatedVideoJobId);
	assert.equal(job.directory, undefined);
	const provider = 'volcengine-doubao';
	const model = 'doubao-seedream-5-5-261028';
	settings.providerModels[provider] = [model];
	settings.communication.credentialIds[provider] = 'fixture-other-key';
	credentials.set('fixture-other-key', 'fixture-other-credential');
	settings.media.selections = { image: { providerId: provider, model } };
	const configured = await execute('GenerateImage', { prompt: '从另一个配置生成图片' }, approve, undefined, workspace);
	for (const result of [image, reused, speech, configured]) {
		assert.equal(result.isError, false, result.content);
		assert.ok(result.generatedMedia?.[0]);
		assert.ok(result.content.includes(join(cwd, result.generatedMedia[0].path)), result.content);
	}
	assert.equal(transport.requests.length, 5);
	assert.equal((await transport.requests[1]?.json() as { image?: string }).image, 'data:image/png;base64,' + png.toString('base64'));
	for (const [media, bytes] of [[image.generatedMedia?.[0], png], [speech.generatedMedia?.[0], mp3],
		[configured.generatedMedia?.[0], png], [job.media, mp4]] as const) {
		assert.ok(media && isGeneratedMediaCachePath(media.path, conversationId));
		assert.deepEqual(await readFile(join(cwd, media.path)), bytes);
		assert.deepEqual(media.integrity, { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
		const path = join(cwd, media.path);
		assert.equal(await resolveGeneratedMediaPath(cwd, 'vault-configuration', media), path);
		const altered = Buffer.from(bytes);
		altered[altered.length - 1] = altered[altered.length - 1]! ^ 1;
		await writeFile(path, altered);
		await assert.rejects(resolveGeneratedMediaPath(cwd, 'vault-configuration', media));
		await writeFile(path, bytes);
		assert.equal(await resolveGeneratedMediaPath(cwd, 'vault-configuration', media), path);
		for (const integrity of [{}, null, { bytes: bytes.length }, { bytes: -1, sha256: 'a'.repeat(64) }]) {
			assert.equal(isGeneratedMediaRef({ ...media, integrity }), false);
		}
	}
	assert.deepEqual(await readdir(attachments), ['existing.txt']);
	assert.equal(await readFile(join(attachments, 'existing.txt'), 'utf8'), '现有附件');
	assert.deepEqual(await readdir(project), ['reference.png']);
	assert.deepEqual(await readFile(source), png);
});

void test('媒体登录凭据读取期间撤销外发时，停止刷新和付费请求', async t => {
	let allowed = true;
	let checked = false;
	const { app, settings, credentials, transport, createRun, executor } = await fixture(t, {}, async (_keys, check) => {
		await Promise.resolve();
		allowed = false;
		checked = true;
		check();
		assert.fail('不应再调用登录刷新服务');
	});
	const model = 'gemini-nano-banana-2.1';
	settings.providerModels.radius = [model];
	settings.communication.credentialIds.radius = 'radius-login';
	settings.media!.selections = { image: { providerId: 'radius', model } };
	credentials.set('radius-login', JSON.stringify({ type: 'oauth', access: 'expired', refresh: 'token', expires: 1 }));
	const ctx = await createRun();
	ctx.permissions.canSendOutbound = () => allowed;
	const result = await executor.execute({ id: 'auth', name: 'GenerateImage', input: { prompt: '风景' } },
		{ ...ctx, app, approve: async () => true });
	assert.ok(checked && result.isError, result.content);
	assert.match(result.content, /Outbound requests/u);
	assert.equal(transport.requests.length, 0);
});

void test('Radius image uses the linked login, refreshes expiry, and stops after a credential change at approval', async (t) => {
	const login = (access: string, expires: number) => JSON.stringify({ type: 'oauth', access, refresh: 'test-refresh', expires });
	let refreshes = 0;
	const { settings, credentials, transport, execute } = await fixture(t, {}, (credentials) => {
		refreshes++;
		credentials.set('radius-login', login('fresh-token', Date.now() + 60_000));
		return Promise.resolve();
	});
	const model = 'gemini-nano-banana-2.1';
	settings.providerModels.radius = [model];
	settings.communication.credentialIds.radius = 'radius-login';
	settings.media!.selections = { image: { providerId: 'radius', model } };
	credentials.set('radius-login', login('expired-token', 1));
	const input = { prompt: '生成一张明亮的风景照' };
	const changed = await execute('GenerateImage', input, async () => {
		credentials.set('radius-login', login('changed-token', Date.now() + 60_000));
		return true;
	});
	assert.match(changed.content, /settings or chat permissions changed/u);
	assert.equal(transport.requests.length, 0);
	const result = await execute('GenerateImage', input, async () => true);
	assert.equal(result.isError, false, result.content);
	assert.equal(refreshes, 1);
	assert.equal(transport.requests[0]?.headers.get('Authorization'), 'Bearer changed-token');
});

void test('the linked Agent Plan key enables explicitly added media models and preserves chat tools and attachment permissions', async (t) => {
	const { cwd, settings, credentials, transport, registry, createRun, execute } = await fixture(t);
	delete settings.media;
	const context = createContextBuilder(registry);
	const request = async (toolsEnabled = true) => context.build(await createRun([], toolsEnabled), [], 100_000);
	const added = settings.providerModels[AGENT_PLAN_PROVIDER_ID]!;
	settings.providerModels[AGENT_PLAN_PROVIDER_ID] = ['ark-code-latest'];
	assert.deepEqual((await request()).tools, []);
	settings.providerModels[AGENT_PLAN_PROVIDER_ID] = ['doubao-seed-tts-2.0'];
	// 只加了合成模型时只注册合成工具，识别工具不出现。
	assert.deepEqual((await request()).tools.map(({ name }) => name), ['SynthesizeSpeech']);
	assert.match((await execute('TranscribeSpeech', { audioPath: 'test.mp3' })).content, /Tool unavailable/u);
	settings.providerModels[AGENT_PLAN_PROVIDER_ID] = added;
	const available = (await request()).tools;
	assert.deepEqual(available.map(({ name }) => name), ['GenerateImage', 'GenerateVideo', 'SynthesizeSpeech', 'TranscribeSpeech']);
	available.forEach(assertEnglishTool);
	assert.deepEqual((await request(false)).tools, []);
	const speech = (await request()).tools.find(({ name }) => name === 'TranscribeSpeech');
	assert.ok(speech);
	// 拆开后各自写死必填项，不再用动作枚举。
	assert.deepEqual(speech.inputSchema.required, ['audioPath', 'intent']);
	assert.equal((speech.inputSchema.properties as Record<string, unknown>).action, undefined);
	const audioPath = '测试音频.mp3';
	await writeFile(join(cwd, audioPath), mp3);
	const input = { audioPath };
	assert.match((await execute('TranscribeSpeech', input, () => assert.fail('unexpected approval'))).content,
		/Explicitly attach/u);
	const denied = await execute('TranscribeSpeech', input, async (approval) => {
		assert.equal(approval.kind, 'media');
		assert.equal(approval.target, ARK_ASR_URL);
		assert.deepEqual(JSON.parse(approval.after!), { model: 'doubao-seed-asr-2.0', audioPath, format: 'mp3', bytes: mp3.length,
			...resolveSpeechRecognitionOptions() });
		return false;
	}, [{ path: audioPath, kind: 'file' }]);
	// 拒绝的结果也要带上审批关联号，便于回到成对的审批记录。
	assert.equal(denied.callId, 'fixture-call');
	assert.equal(denied.isError, true);
	assert.equal(denied.content, TOOL_NOT_APPROVED);
	assert.equal(typeof denied.approvalId, 'string');
	credentials.delete(credentialId);
	assert.deepEqual((await request()).tools, []);
	assert.match((await execute('TranscribeSpeech', {})).content, /Tool unavailable/u);
	assert.equal(transport.requests.length, 0);
});

void test('语音工具动态生成英文参数说明，保留服务商指定的中文音色标识', async t => {
	const { settings, credentials, registry } = await fixture(t);
	const model = 'mimo-v2.5-tts';
	settings.providerModels.xiaomi = [model];
	settings.communication.credentialIds.xiaomi = 'voice-key';
	credentials.set('voice-key', 'fixture-voice-secret');
	settings.media!.selections = { 'speech-synthesis': { providerId: 'xiaomi', model } };
	const speech = registry.find('SynthesizeSpeech')!;
	assertBuiltinTool(speech);
	const fields = speech.inputSchema.properties as { parameters: { properties: { voice: { enum: string[] } } } };
	assert.ok(fields.parameters.properties.voice.enum.includes('冰糖'));
});

void test('media selection binds the provider, operation-specific defaults, and attachment approval to the dispatched request', async (t) => {
	const { cwd, settings, credentials, transport, registry, createRun, execute } = await fixture(t);
	const model = 'doubao-seedream-5-5-261028';
	const providerId = 'volcengine-doubao';
	settings.providerModels[providerId] = [model];
	settings.communication.credentialIds[providerId] = 'paid-key';
	credentials.set('paid-key', 'fixture-paid-secret');
	settings.media!.selections = { 'image-edit': { providerId, model } };
	settings.modelOverrides[providerId] = { [model]: {
		mediaOptions: { image: { size: '1K' }, 'image-edit': { size: '2K', output_format: 'png' } },
	} };
	const request = await createContextBuilder(registry).build(await createRun(), [], 100_000);
	// 保留默认生成模型，单独指定编辑模型。两者共用名称和源素材入口。
	const edit = request.tools.find(({ name }) => name === 'GenerateImage');
	assert.deepEqual(edit?.inputSchema.required, ['prompt', 'intent']);
	assert.ok(edit && 'source' in (edit.inputSchema.properties as Record<string, unknown>));
	assertEnglishTool(edit);
	// 合并后省略 source 就是纯生成，不再报错；拒绝时不得外发。
	const previews: { title: string; after?: string }[] = [];
	const noSource = await execute('GenerateImage', { prompt: '把背景改为白色' }, async approval => {
		previews.push(approval);
		return false;
	});
	assert.equal(previews.length, 1);
	assert.equal(previews[0]!.title, 'Approve image generation');
	const preview = JSON.parse(previews[0]!.after!) as { model: string; source?: string };
	assert.equal(preview.model, imageModel);
	assert.equal(preview.source, undefined);
	assert.equal(noSource.isError, true);
	assert.equal(transport.requests.length, 0);
	const path = 'edit-source.png';
	await writeFile(join(cwd, path), png);
	const refs: NoteRef[] = [{ path, kind: 'file' }];
	const input = { prompt: '把背景改为白色', source: path };
	const wrong = await execute('GenerateImage', { ...input, parameters: { generate_audio: true } }, undefined, refs);
	assert.equal(wrong.isError, true);
	assert.match(wrong.content, /Unsupported parameters/u);
	assert.equal(transport.requests.length, 0);
	const revoked = await execute('GenerateImage', input, async () => {
		settings.modelOverrides[providerId]![model]!.mediaOptions!['image-edit']!.size = '1.5K';
		return true;
	}, refs);
	assert.equal(revoked.isError, true);
	assert.equal(transport.requests.length, 0);
	const performed = await execute('GenerateImage', input, async (approval) => {
		assert.equal(approval.title, 'Approve editing a user-supplied source image and returning a new image');
		assert.equal(approval.target, ARK_IMAGE_URL.replace('/plan/', '/'));
		assert.doesNotMatch(approval.after!, /fixture-paid-secret|base64/u);
		return true;
	}, refs);
	assert.equal(performed.isError, false);
	const submitted = transport.requests[0];
	assert.equal(submitted?.headers.get('authorization'), 'Bearer fixture-paid-secret');
	assert.deepEqual(await submitted?.json(), { model, prompt: input.prompt, response_format: 'b64_json', size: '1.5K', output_format: 'png',
		image: `data:image/png;base64,${png.toString('base64')}` });
	assert.deepEqual(await readFile(join(cwd, performed.generatedMedia![0]!.path)), png);
});

void test('image tool verifies approval and the latest settings and sends the approved prompt, options and attached reference', async (t) => {
	const { cwd, settings, credentials, transport, execute } = await fixture(t);
	const path = '参考图.png';
	await writeFile(join(cwd, path), png);
	const refs: NoteRef[] = [{ path, kind: 'file' }];
	const input = { prompt: '用参考图的用色生成封面', referenceImage: path, size: '2048x1024', background: 'transparent', intent: '生成封面' };
	const denied = await execute('GenerateImage', input, async (approval) => {
		assert.equal(approval.kind, 'media');
		assert.equal(approval.target, ARK_IMAGE_URL);
		assert.deepEqual(JSON.parse(approval.after!), { model: imageModel, prompt: input.prompt,
			size: '2048x1024', background: 'transparent', format: 'png', referenceImage: path, directory: 'Chat media cache' });
		assert.doesNotMatch(JSON.stringify(approval), /base64|fixture-media-plan-key/u);
		return false;
	}, refs);
	// 拒绝的结果也要带上审批关联号，便于回到成对的审批记录。
	assert.equal(denied.callId, 'fixture-call');
	assert.equal(denied.isError, true);
	assert.equal(denied.content, TOOL_NOT_APPROVED);
	assert.equal(typeof denied.approvalId, 'string');
	assert.equal(transport.requests.length, 0);

	const changed = await execute('GenerateImage', input, async () => {
		settings.modelOverrides[AGENT_PLAN_PROVIDER_ID]![imageModel]!.imageDefaults!.size = '2K';
		return true;
	}, refs);
	assert.ok(changed.isError);
	assert.match(changed.content, /configuration or chat permissions have changed/u);
	assert.equal(transport.requests.length, 0);

	const replaced = await execute('GenerateImage', input, async () => {
		await writeFile(join(cwd, path), Buffer.concat([png, Buffer.from([1])]));
		return true;
	}, refs);
	assert.ok(replaced.isError);
	assert.match(replaced.content, /Reference changed/u);
	assert.equal(transport.requests.length, 0);
	await writeFile(join(cwd, path), png);

	transport.beforeSend = () => { credentials.set(credentialId, 'rotated-fixture-key'); };
	const rotated = await execute('GenerateImage', input, async () => true, refs);
	assert.ok(rotated.isError);
	assert.match(rotated.content, /configuration or chat permissions have changed/u);
	assert.equal(transport.requests.length, 0);
	delete transport.beforeSend;
	credentials.set(credentialId, key);

	const result = await execute('GenerateImage', input, async () => true, refs);
	assert.equal(result.isError, false);
	assert.equal(transport.requests.length, 1);
	const [request] = transport.requests;
	assert.ok(request);
	assert.equal(request.method, 'POST');
	assert.equal(request.redirect, 'error');
	assert.equal(request.headers.get('Authorization'), `Bearer ${key}`);
	assert.deepEqual(await request.json(), { model: imageModel, prompt: input.prompt, response_format: 'b64_json',
		size: '2048x1024', background: 'transparent', output_format: 'png', image: `data:image/png;base64,${png.toString('base64')}` });
	assert.match(result.content, /321 token/u);
	assert.equal(result.imageRefs, undefined);
	const [output] = result.generatedMedia ?? [];
	assert.ok(output?.kind === 'image' && isGeneratedMediaCachePath(output.path, conversationId));
	assert.deepEqual(await readFile(join(cwd, output.path)), png);
});

void test('合并后的视频工具按素材类型分流，图片作首帧仍走生成且拒绝时不外发', async (t) => {
	const { cwd, transport, execute } = await fixture(t);
	const path = 'first-frame.png';
	await writeFile(join(cwd, path), png);
	const input = { prompt: '云缓慢掠过山脊', source: path };
	const preview = await execute('GenerateVideo', input, async (approval) => {
		assert.equal(approval.kind, 'media');
		assert.equal(approval.target, ARK_VIDEO_URL);
		assert.equal((JSON.parse(approval.after!) as { referenceImage?: string }).referenceImage, path);
		return false;
	}, [{ path, kind: 'file' }]);
	assert.equal(preview.isError, true);
	assert.equal(transport.requests.length, 0);
});

void test('video approval uses the selected model defaults and keeps the approved request bound to that model', async (t) => {
	const { settings, transport, execute } = await fixture(t);
	const input = { prompt: '云缓慢掠过山脊' };
	const changed = await execute('GenerateVideo', input, async (approval) => {
		assert.equal(approval.kind, 'media');
		assert.equal(approval.target, ARK_VIDEO_URL);
		assert.deepEqual(JSON.parse(approval.after!), { model: videoModel, prompt: input.prompt, resolution: '720p', duration: 7, ratio: '9:16',
			directory: 'Chat media cache' });
		settings.media!.models!.video = 'doubao-seedance-2.5';
		return true;
	});
	assert.ok(changed.isError);
	assert.match(changed.content, /configuration or chat permissions have changed/u);
	assert.equal(transport.requests.length, 0);
});

void test('speech synthesis writes the MP3 only to the configured vault directory and returns a playable reference', async (t) => {
	const { cwd, transport, execute } = await fixture(t);
	const text = '现在播放林间提示。';
	const result = await execute('SynthesizeSpeech', { text, intent: '生成朗读' }, async (approval) => {
		assert.equal(approval.kind, 'media');
		assert.equal(approval.target, ARK_TTS_URL);
		assert.deepEqual(JSON.parse(approval.after!), { model: 'doubao-seed-tts-2.0', text, voice, ...resolveSpeechSynthesisOptions(), directory: '素材/配音' });
		return true;
	});
	assert.equal(result.isError, false);
	assert.equal(transport.requests.length, 1);
	const [request] = transport.requests;
	assert.ok(request);
	assert.equal(request.method, 'POST');
	assert.equal(request.headers.get('X-Api-Key'), key);
	assert.equal(request.headers.get('X-Api-Resource-Id'), 'seed-tts-2.0');
	assert.deepEqual(await request.json(), { req_params: { text, speaker: voice, audio_params: { format: 'mp3', sample_rate: 24_000 } } });
	const [output] = result.generatedMedia ?? [];
	assert.ok(output?.kind === 'audio');
	assert.match(output.path, /^素材\/配音\/speech-[\da-f-]+\.mp3$/u);
	assert.deepEqual(await readFile(join(cwd, output.path)), mp3);
	assert.deepEqual(await readdir(join(cwd, '素材', '配音')), [basename(output.path)]);
});

void test('speech tools use the saved model audio and recognition settings in approval and execution', async (t) => {
	const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
	const synthesis = { format: 'pcm', sampleRate: 16_000, speechRate: -20, loudnessRate: 35 } as const;
	const recognition = { enablePunctuation: false, normalizeText: false, showUtterances: true };
	let recognitionRequests = 0;
	const { cwd, settings, transport, execute } = await fixture(t, { output: pcm,
		async recognize(apiKey, input, _signal, options) {
			await options?.beforeSend?.();
			assert.equal(apiKey, key);
			assert.deepEqual(input, { format: 'mp3', data: mp3, ...recognition });
			recognitionRequests++;
			return { text: '甲乙', utterances: [{ text: '甲', startMs: 250, endMs: 1_100 }, { text: '乙' }] };
		},
	});
	const overrides = settings.modelOverrides[AGENT_PLAN_PROVIDER_ID]!;
	overrides['doubao-seed-tts-2.0'] = { voice, speechSynthesis: synthesis };
	overrides['doubao-seed-asr-2.0'] = { speechRecognition: recognition };
	const text = '测试音频参数。';
	const generated = await execute('SynthesizeSpeech', { text }, async (approval) => {
		assert.deepEqual(JSON.parse(approval.after!), { model: 'doubao-seed-tts-2.0', text, voice, ...synthesis, directory: '素材/配音' });
		return true;
	});
	assert.equal(generated.isError, false, generated.content);
	assert.deepEqual(await transport.requests[0]?.json(), { req_params: { text, speaker: voice, audio_params: {
		format: 'pcm', sample_rate: 16_000, speech_rate: -20, loudness_rate: 35,
	} } });
	const output = generated.generatedMedia?.[0];
	assert.ok(output?.kind === 'audio');
	assert.equal(output.sampleRate, 16_000);
	assert.match(output.path, /\.pcm$/u);
	assert.deepEqual(await readFile(join(cwd, output.path)), pcm);

	const audioPath = '测试音频.mp3';
	await writeFile(join(cwd, audioPath), mp3);
	const input = { audioPath };
	const refs: NoteRef[] = [{ path: audioPath, kind: 'file' }];
	const stale = await execute('TranscribeSpeech', input, async () => {
		overrides['doubao-seed-asr-2.0'] = { speechRecognition: { ...recognition, showUtterances: false } };
		return true;
	}, refs);
	assert.match(stale.content, /configuration or chat permissions have changed/u);
	assert.equal(recognitionRequests, 0);
	overrides['doubao-seed-asr-2.0'] = { speechRecognition: recognition };
	const result = await execute('TranscribeSpeech', input, async (approval) => {
		assert.deepEqual(JSON.parse(approval.after!), { model: 'doubao-seed-asr-2.0', audioPath, format: 'mp3', bytes: mp3.length, ...recognition });
		return true;
	}, refs);
	assert.equal(recognitionRequests, 1);
	assert.equal(result.isError, false, result.content);
	assert.equal(result.content, 'Audio transcript (source text)\n\n甲乙\n\nSegments\n\n[0:00.250 – 0:01.100] 甲\n乙');
});

void test('媒体路由先选择实际模型，再校验该分支参数，拒绝审批不发送请求', async t => {
	const { settings, credentials, registry, execute, transport, cwd } = await fixture(t);
	const providerId = 'volcengine-doubao', model = 'doubao-seedream-5-5-261028';
	settings.providerModels[providerId] = [model];
	settings.communication.credentialIds[providerId] = 'other-key';
	credentials.set('other-key', 'fixture-separate-credential');
	settings.media!.selections = { image: { providerId: AGENT_PLAN_PROVIDER_ID, model: imageModel }, 'image-edit': { providerId, model } };
	const tool = registry.find('GenerateImage')!;
	assertBuiltinTool(tool);
	assert.equal(tool.concurrentSafe, undefined);
	assert.deepEqual(tool.effects, ['network', 'file-read', 'file-write']);
	assert.ok(!('delegate' in tool) && !('outputSchema' in tool));
	const source = 'source.png';
	await writeFile(join(cwd, source), png);
	const refs: NoteRef[] = [{ path: source, kind: 'file' }];
	const previews: string[] = [];
	const deny: NonNullable<ToolContext['approve']> = async approval => {
		previews.push(approval.title);
		assert.equal(approval.kind, 'media');
		assert.doesNotMatch(approval.after ?? '', /fixture-separate-credential|fixture-media-plan-key|base64/u);
		return false;
	};
	const generate = { prompt: '画树', size: '1K', format: 'png' };
	const edit = { prompt: '调整树叶', source, parameters: { output_format: 'png' } };
	for (const input of [{ ...generate, source }, { ...edit, source: undefined }, { ...edit, parameters: { output_format: 'invalid' } }]) {
		assert.equal((await execute(tool.name, input, deny, refs)).isError, true);
	}
	assert.equal(previews.length, 0);
	for (const input of [generate, edit]) assert.equal((await execute(tool.name, input, deny, refs)).isError, true);
	assert.deepEqual(previews, ['Approve image generation', 'Approve editing a user-supplied source image and returning a new image']);
	assert.equal(transport.requests.length, 0);
});

void test('视频模型保留大小写兼容和时长限制，预览阶段不会创建任务', async t => {
	const { execute, transport } = await fixture(t);
	let approvals = 0;
	const deny: NonNullable<ToolContext['approve']> = async approval => {
		approvals++;
		assert.equal((JSON.parse(approval.after!) as { resolution: string }).resolution, '720p');
		return false;
	};
	for (const duration of [0, 3, 31, 4.5]) {
		const bad = await execute('GenerateVideo', { prompt: 'test', duration }, deny);
		assert.equal(bad.isError, true);
	}
	assert.equal(approvals, 0);
	await execute('GenerateVideo', { prompt: 'test', duration: -1, resolution: '720P', ratio: undefined }, deny);
	assert.equal(approvals, 1);
	assert.equal(transport.requests.length, 0);
});

for (const stage of ['未发出', '响应丢失', '响应后改设置', '改名后取消', '改名后撤权', '交付查询失败', '交付关闭时改写', '改名后替换', '改名后等长覆盖', '已交付', '编辑响应后撤权', '语音改名后取消', '视频响应丢失'] as const) {
	void test('媒体操作事实 ' + stage, async t => {
		const { cwd, settings, credentials, transport, app, executor, createRun, videos } = await fixture(t);
		videos.markTemporary(conversationId);
		const audio = stage.startsWith('语音');
		const video = stage.startsWith('视频');
		const edit = stage.startsWith('编辑');
		const name = audio ? 'SynthesizeSpeech' : video ? 'GenerateVideo' : 'GenerateImage';
		const source = 'source.png';
		settings.media!.imageDirectory = 'images';
		if (edit) {
			const providerId = 'volcengine-doubao', model = 'doubao-seedream-5-5-261028';
			settings.providerModels[providerId] = [model];
			settings.communication.credentialIds[providerId] = 'edit-key';
			credentials.set('edit-key', 'fixture-edit-key');
			settings.media!.selections = { image: { providerId: AGENT_PLAN_PROVIDER_ID, model: imageModel }, 'image-edit': { providerId, model } };
			await writeFile(join(cwd, source), png);
		}
		const input = audio ? { text: '读音' } : { prompt: '远山', ...(edit && { source, parameters: { output_format: 'png' } }) };
		const task = await createRun(edit ? [{ path: source, kind: 'file' }] : []);
		const controller = new AbortController();
		const events: ConversationAudit[] = [];
		const ctx: ToolContext = { ...task, app, signal: controller.signal, approve: async () => true, recordAudit: async row => { events.push(row); } };
		let allowed = true;
		ctx.permissions.canSendOutbound = () => allowed;
		if (stage === '未发出') transport.beforeSend = () => { allowed = false; };
		transport.afterSend = () => {
			if (stage.endsWith('响应丢失')) throw new Error('transport lost ' + key);
			if (stage === '响应后改设置') settings.media!.imageDirectory = 'other';
			if (edit) allowed = false;
		};
		const { rename, lstat } = fs;
		let saved: string | undefined;
		const publish = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
			await rename(...args);
			if (basename(String(args[0])) !== 'partial') return;
			saved = String(args[1]);
			if (stage.endsWith('改名后取消')) controller.abort();
			if (stage === '改名后撤权') allowed = false;
			if (stage === '改名后替换') { await rename(saved, saved + '.original'); await writeFile(saved, 'NEW'); }
			if (stage === '改名后等长覆盖') await writeFile(saved, Buffer.concat([png.subarray(0, -1), Buffer.from([0])]));
		});
		const open = fs.open;
		let changed = false;
		const reader = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
			const handle = await open(...args);
			if (stage === '交付关闭时改写' && saved && args[0] === saved) {
				const file = saved;
				const close = handle.close.bind(handle);
				handle.close = async () => {
					await close();
					await writeFile(file, Buffer.alloc(png.length));
					changed = true;
				};
			}
			return handle;
		});
		const metadata = t.mock.method(fs, 'lstat', (...args: unknown[]) => {
			if (stage === '交付查询失败' && saved && args[0] === saved) throw new Error('metadata unavailable');
			return Reflect.apply(lstat, fs, args) as ReturnType<typeof lstat>;
		});
		syncBuiltinESMExports();
		try {
			const result = await executor.execute({ id: 'media-check', name, input }, ctx);
			assert.equal(transport.requests.length, stage === '未发出' ? 0 : 1, result.content);
			const committed = stage.includes('改名') || stage.startsWith('交付') || stage === '已交付';
			assert.equal(changed, stage === '交付关闭时改写');
			assert.equal(Boolean(saved), committed);
			if (saved && !changed && stage !== '改名后替换' && stage !== '改名后等长覆盖') assert.deepEqual(await readFile(saved), audio ? mp3 : png);
			if (saved) assert.deepEqual(result.execution?.externalRequest?.saved?.integrity, {
				bytes: (audio ? mp3 : png).length, sha256: createHash('sha256').update(audio ? mp3 : png).digest('hex'),
			});
			assert.equal(result.isError, stage !== '已交付', result.content);
			const facts = result.execution?.externalRequest;
			assert.equal(facts?.state, stage === '未发出' ? 'not-sent' : stage.endsWith('响应丢失') ? 'uncertain' : 'responded', result.content);
			assert.equal(Boolean(result.execution?.fileCommitted), committed);
			assert.equal(Boolean(result.generatedMedia), stage === '已交付');
			if (committed) assert.equal(join(cwd, facts.saved!.path), saved);
			if (stage !== '未发出' && result.isError) {
				assert.match(result.content, /Check (?:the original|server records|the provider records)/u);
				assert.doesNotMatch(result.content, /重新提交|任务已停止|Task stopped|fixture-media-plan-key/u);
				if (committed) {
					assert.equal(facts.deliveryFailed, true);
					assert.match(result.content, /已保存|file was saved/u);
					assert.match(result.content, /勿重复提交|do not resubmit/u);
				}
			}
			const ends = events.filter(row => row.kind === 'tool' && row.phase === 'end');
			assert.equal(ends.length, 1);
			const end = ends[0]!;
			assert.ok(end.kind === 'tool');
			assert.equal(end.approvalId, result.approvalId);
			assert.deepEqual(end.externalRequest, facts);
			assert.equal(end.ok, !result.isError);
			assert.equal(end.fileCommitted, result.execution?.fileCommitted);
			assert.ok(isMainEntry(JSON.parse(JSON.stringify({ type: 'audit', taskId: task.task.id, audit: end }))));
			const message = { role: 'tool', toolName: name, toolCallId: result.callId, content: result.content, isError: result.isError, execution: result.execution };
			assert.ok(isMainEntry(JSON.parse(JSON.stringify({ type: 'messages', taskId: task.task.id, messages: [message] }))));
			if (stage === '响应后改设置') await assert.rejects(readdir(join(cwd, 'other')), { code: 'ENOENT' });
		} finally {
			publish.mock.restore();
			reader.mock.restore();
			metadata.mock.restore();
			syncBuiltinESMExports();
		}
	});
}

for (const missingVideoId of [true, false]) {
	void test('视频任务不确定时区分无效响应与响应丢失，再次调用未发送新请求 ' + String(missingVideoId), async t => {
		const { app, transport, createRun, executor, videos } = await fixture(t);
		videos.markTemporary(conversationId);
		transport.missingVideoId = missingVideoId;
		if (!missingVideoId) transport.afterSend = () => { throw new Error('连接断开'); };
		const ctx = { ...await createRun(), app, approve: async () => true };
		const submit = (id: string) => executor.execute({ id, name: 'GenerateVideo', input: { prompt: '森林' } }, ctx);
		const first = await submit('v1');
		const second = await submit('v2');
		assert.equal(transport.requests.length, 1);
		assert.ok(first.isError && second.isError);
		assert.equal(first.execution?.externalRequest?.state, missingVideoId ? 'responded' : 'uncertain');
		assert.equal(second.execution?.externalRequest?.state, 'not-sent');
		assert.equal(second.execution.externalRequest.videoJobId, first.execution.externalRequest.videoJobId);
		assert.match(second.content, /Check the provider records first\. Do not resubmit/u);
		assert.doesNotMatch(first.content + second.content, /重新生成|请重新提交|regenerate|please resubmit/iu);
	});
}

void test('视频提交收到任务号后撤权保留原编号，不继续轮询、下载或重新提交', async t => {
	const { app, transport, createRun, executor, videos } = await fixture(t);
	videos.markTemporary(conversationId);
	const task = await createRun();
	let allowed = true;
	task.permissions.canSendOutbound = () => allowed;
	transport.afterSend = () => { allowed = false; };
	const call = { id: 'video', name: 'GenerateVideo', input: { prompt: '森林' } };
	const result = await executor.execute(call, { ...task, app, approve: async () => true });
	const [job] = await videos.list(conversationId);
	assert.equal(result.isError, true);
	assert.equal(result.execution?.externalRequest?.state, 'responded');
	assert.equal(result.execution.externalRequest.videoJobId, job?.id);
	assert.equal(job?.remoteId, 'fixture-job');
	assert.equal(job?.state, 'paused');
	await videos.recover(conversationId);
	assert.equal((await videos.list(conversationId))[0]?.state, 'paused');
	assert.equal(transport.requests.length, 1);
	assert.equal(result.generatedVideoJobId, undefined);
});

void test('语音转写返回后不再授权，保留响应事实且不展示原文', async t => {
	let allowed = true;
	const { app, cwd, createRun, executor } = await fixture(t, { async recognize() {
		allowed = false;
		return { text: '机密转写' };
	} });
	const audioPath = 'sample.mp3';
	await writeFile(join(cwd, audioPath), mp3);
	const run = await createRun([{ path: audioPath, kind: 'file' }]);
	run.permissions.canSendOutbound = () => allowed;
	const result = await executor.execute({ id: 'asr', name: 'TranscribeSpeech', input: { audioPath } },
		{ ...run, app, approve: async () => true });
	assert.ok(result.isError);
	assert.equal(result.execution?.externalRequest?.state, 'responded');
	assert.doesNotMatch(result.content, /机密转写|重新提交/u);
});

void test('旧图预览不授权重新发送，自定义目录内历史图片复用也要排除链接', async t => {
	for (const mode of ['legacy', 'hardlink', 'symlink']) {
		if (mode === 'symlink' && process.platform === 'win32') continue;
		const { execute, settings, conversations, transport, createRun, app, executor, cwd } = await fixture(t);
		settings.media = { ...settings.media, imageDirectory: 'out' };
		const task = createTask({ conversationId, instruction: '图像', refs: [] });
		await conversations.append(conversationId, [{ type: 'start', task, model: { providerId: 'fixture', model: 'fixture' } }]);
		const first = await execute('GenerateImage', { prompt: 'original' }, async () => true);
		const media = first.generatedMedia?.[0];
		assert.ok(media?.integrity);
		const image = mode === 'legacy' ? { path: media.path, kind: media.kind } : media;
		await conversations.append(conversationId, [{ type: 'messages', taskId: task.id, messages: [{
			role: 'tool', toolCallId: 'original', content: first.content, toolName: 'GenerateImage', generatedMedia: [image],
		}] }]);
		const file = join(cwd, image.path);
		const changed = Buffer.from(png);
		changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
		if (mode === 'legacy') {
			await writeFile(file, changed);
			assert.equal(await resolveGeneratedMediaPath(cwd, app.vault.configDir, image), file);
		} else {
			if (mode === 'hardlink') await fs.link(file, file + '.alias');
			else { await fs.rename(file, file + '.original'); await fs.symlink(file + '.original', file); }
			await assert.rejects(resolveGeneratedMediaPath(cwd, app.vault.configDir, image));
		}
		const input = { prompt: 'edit', referenceImage: image.path };
		const run = await createRun();
		const result = await executor.execute({ name: 'GenerateImage', input, id: mode },
			{ ...run, app, permissions: { ...run.permissions, executionMode: 'full-access' } });
		assert.ok(result.isError);
		assert.equal(transport.requests.length, 1);
		if (mode === 'legacy') {
			const attached = await execute('GenerateImage', input, async () => true, [{ path: image.path, kind: 'file' }]);
			assert.equal(attached.isError, false, attached.content);
			assert.ok((await transport.requests[1]!.text()).includes(changed.toString('base64')));
		}
	}
});

void test('配置图片编辑模型后，正式 source 参数仅能复用同一会话中有摘要的原图', async t => {
	const { execute, settings, conversations, transport, credentials, cwd } = await fixture(t);
	const task = createTask({ conversationId, instruction: '重用图片', refs: [] });
	await conversations.append(conversationId, [{ type: 'start', task, model: { providerId: 'fixture', model: 'fixture' } }]);
	const first = await execute('GenerateImage', { prompt: 'original' }, async () => true);
	const media = first.generatedMedia?.[0];
	assert.ok(media?.integrity);
	await conversations.append(conversationId, [{ type: 'messages', taskId: task.id, messages: [{
		role: 'tool', toolCallId: 'original', content: first.content, toolName: 'GenerateImage', generatedMedia: [media],
	}] }]);
	const providerId = 'volcengine-doubao';
	const model = 'doubao-seedream-5-5-261028';
	settings.providerModels[providerId] = [model];
	settings.communication.credentialIds[providerId] = 'paid-key';
	credentials.set('paid-key', 'fixture-paid-secret');
	settings.media!.selections = { image: { providerId: AGENT_PLAN_PROVIDER_ID, model: imageModel }, 'image-edit': { providerId, model } };
	const input = { prompt: 'edit', source: media.path };
	const edited = await execute('GenerateImage', input, async () => true);
	assert.equal(edited.isError, false, edited.content);
	assert.equal(transport.requests[1]?.url, ARK_IMAGE_URL.replace('/plan/', '/'));
	assert.ok((await transport.requests[1].text()).includes(png.toString('base64')));
	await writeFile(join(cwd, media.path), Buffer.alloc(png.length));
	const blocked = await execute('GenerateImage', input, () => assert.fail('替换后不可再次发出'));
	assert.ok(blocked.isError);
	assert.match(blocked.content, /reference image changed/u);
	assert.equal(transport.requests.length, 2);
});
