import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { mediaFields, type MediaAdapter, type MediaOperation } from '../../communication/mediaApi';
import { mediaAdapter, mediaAdapters } from '../../communication/mediaRegistry';
import { createMediaVideoJobs } from '../../orchestration/mediaVideoJobs';
import { createRunContext } from '../../orchestration/runContext';
import { DEFAULT_SETTINGS } from '../../orchestration/settings/defaults';
import { AGENT_PLAN_PROVIDER_ID, arkMediaModelType } from '../../orchestration/settings/mediaSettings';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { scribeDataPaths } from '../../orchestration/storage/paths';
import { createTask } from '../../orchestration/taskManager';
import type { NoteRef, ScribeSettings, ToolCallOrigin, ToolContext, ToolDefinition } from '../../types';
import { createToolRegistry } from '..';
import { createToolExecutor } from '../executor';
import { classifyTool } from '../toolBehavior';
import { arkPlanConnection, createMediaTools } from '../external/mediaTools';
import { createConfiguredMediaTools } from '../external/configuredMediaTools';
import { adapterSourceSpec, branchEffects } from '../external/mediaDeclarations';
import { assertBuiltinTool, assertEnglishTool } from './toolLanguage';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
const mp4 = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');

function configureProvider(settings: ScribeSettings, credentials: Map<string, string>, providerId: string, model: string) {
	const existing = settings.providerModels[providerId] ?? [];
	if (!existing.includes(model)) settings.providerModels[providerId] = [...existing, model];
	const credId = `cred-${providerId}`;
	settings.communication.credentialIds[providerId] = credId;
	if (!credentials.has(credId)) {
		credentials.set(credId, providerId.startsWith('minimax-m-plan') ? 'sk-cp-fixture-key' : 'fixture-secret-key');
	}
	if (providerId === 'azure') settings.communication.baseUrls[providerId] = 'https://fixture.openai.azure.com';
	if (providerId === 'cloudflare-ai-gateway' || providerId === 'cloudflare-workers-ai') {
		settings.communication.baseUrls[providerId] = 'https://api.cloudflare.com/client/v4/accounts/' + 'a'.repeat(32) + '/ai';
	}
	if (providerId === 'amazon-bedrock') settings.communication.baseUrls[providerId] = 'https://bedrock-runtime.us-west-2.amazonaws.com';
}

async function createMediaFixture(t: TestContext) {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'scribe-media-branches-')));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.media = { selections: {} };
	const credentials = new Map<string, string>();
	const app = {
		vault: { configDir: 'vault-configuration' },
		secretStorage: { getSecret: (id: string) => credentials.get(id) ?? null },
	} as ToolContext['app'];
	const paths = scribeDataPaths(cwd);
	const conversations = createConversationStore(paths.conversations, undefined, paths.cache);
	let networkCalls = 0;
	const videos = createMediaVideoJobs({
		history: conversations.mediaVideoHistory!, cwd, configDir: app.vault.configDir,
		connection: () => arkPlanConnection(settings, app.secretStorage),
		async fetcher() {
			networkCalls++;
			return assert.fail('unexpected video network request');
		},
	});
	t.after(() => videos.dispose());
	const mediaTools = createMediaTools({
		settings, secrets: app.secretStorage, conversations, videos,
		async fetcher() {
			networkCalls++;
			return assert.fail('unexpected media network request');
		},
	});
	const standalone = createConfiguredMediaTools({ settings, secrets: app.secretStorage, videos,
		fetcher: async () => assert.fail('检查声明时不能联网'),
		loadMediaInput: async () => assert.fail('检查声明时不能读取素材'),
	});
	const registry = createToolRegistry([mediaTools]);
	const executor = createToolExecutor(registry, paths.cache);

	const runContext = async (opts: { instruction?: string; refs?: NoteRef[]; callOrigin?: ToolCallOrigin } = {}) => {
		const run = await createRunContext(
			createTask({ conversationId: 'branch-fixture', instruction: opts.instruction ?? '生成媒体', refs: opts.refs ?? [] }),
			{ cwd, signal: new AbortController().signal, model: { providerId: 'fixture', model: 'fixture' }, observer: {} },
			app.vault.configDir, () => true, false, 'ask',
		);
		return { ...run, app, ...(opts.callOrigin !== undefined && { callOrigin: opts.callOrigin }) };
	};

	const execute = async (
		name: string,
		input: unknown,
		opts: { instruction?: string; refs?: NoteRef[]; callOrigin?: ToolCallOrigin; approve?: ToolContext['approve'] } = {},
	) => executor.execute({ id: 'call-1', name, input }, { ...await runContext(opts), approve: opts.approve });

	return {
		cwd, settings, credentials, registry, runContext, execute, standalone,
		get networkCalls() { return networkCalls; },
	};
}

function assertProviderCompatibleRoot(tool: ToolDefinition) {
	assertBuiltinTool(tool);
	assertEnglishTool(tool);
	assert.equal(tool.inputSchema.type, 'object', tool.name);
	assert.equal('oneOf' in tool.inputSchema, false, `${tool.name} must not have top-level oneOf`);
	assert.equal('anyOf' in tool.inputSchema, false, `${tool.name} must not have top-level anyOf`);
	assert.equal('allOf' in tool.inputSchema, false, `${tool.name} must not have top-level allOf`);
}

void test('所有内置媒体适配器的单分支与配对模型声明均符合英文、对象根结构、必填源素材与影响上界约束', async (t) => {
	const { settings, credentials, registry, standalone } = await createMediaFixture(t);
	const reset = () => {
		settings.providerModels = {};
		settings.communication.credentialIds = {};
		settings.communication.baseUrls = {};
		settings.media = { selections: {} };
		credentials.clear();
	};
	const toolNameFor = (op: MediaOperation) => op.startsWith('image') ? 'GenerateImage'
		: op.startsWith('video') ? 'GenerateVideo'
			: op === 'speech-synthesis' ? 'SynthesizeSpeech' : 'TranscribeSpeech';

	// 1. 逐一验证全部内置适配器（涵盖全部提供商、全部操作、全部模型）。
	for (const adapter of mediaAdapters) {
		for (const model of adapter.models) {
			reset();
			configureProvider(settings, credentials, adapter.providerId, model);
			settings.media!.selections = { [adapter.operation]: { providerId: adapter.providerId, model } };
			const tool = registry.find(toolNameFor(adapter.operation));
			assert.ok(tool, `missing tool for ${adapter.providerId}/${adapter.operation}/${model}`);
			assertProviderCompatibleRoot(tool);
			// 正式入口合并生成与编辑，独立构造仍能产生历史名称的工具声明。
			if (adapter.operation === 'image-edit' || adapter.operation === 'video-edit') {
				const edit = standalone(adapter.operation);
				assert.ok(edit);
				assert.equal(edit.name, adapter.operation === 'image-edit' ? 'EditImage' : 'EditVideo');
				assertProviderCompatibleRoot(edit);
			}

			const props = tool.inputSchema.properties as Record<string, { properties?: Record<string, unknown> }>;
			const required = (tool.inputSchema.required as string[] | undefined) ?? [];
			const spec = adapterSourceSpec(adapter);
			const isSpeech = adapter.operation.startsWith('speech-');
			const baseOp = adapter.operation.startsWith('image') ? 'image' : adapter.operation.startsWith('video') ? 'video' : undefined;
			const editOp = baseOp ? `${baseOp}-edit` as const : undefined;
			const hasArkGen = !isSpeech && baseOp !== undefined && arkMediaModelType(adapter.providerId, model) === baseOp;
			const genAdapter = !isSpeech && baseOp && !hasArkGen ? mediaAdapter(adapter.providerId, model, baseOp) : undefined;
			const editAdapter = !isSpeech && editOp ? mediaAdapter(adapter.providerId, model, editOp) : undefined;
			const activeSources = isSpeech
				? [spec]
				: [
					...(hasArkGen ? [{ kind: 'image-file' as const, required: false }] : genAdapter ? [adapterSourceSpec(genAdapter)] : []),
					...(editAdapter ? [adapterSourceSpec(editAdapter)] : []),
				];
			const expectedSourceKey = isSpeech ? spec.field
				: activeSources.some((item) => item.kind !== 'none') ? 'source' : undefined;
			const expectedSourceRequired = activeSources.length > 0 && activeSources.every((item) => item.required);

			if (expectedSourceKey) {
				assert.ok(expectedSourceKey in props, `${adapter.providerId}/${adapter.operation}/${model} should expose ${expectedSourceKey}`);
				assert.equal(required.includes(expectedSourceKey), expectedSourceRequired, `${adapter.providerId}/${adapter.operation}/${model} source required mismatch`);
			} else {
				assert.equal('source' in props, false, `${adapter.providerId}/${adapter.operation}/${model} must not expose source`);
			}

			const fields = mediaFields(adapter, model);
			if (fields.length > 0) {
				assert.ok(props.parameters?.properties, `${adapter.providerId}/${adapter.operation}/${model} missing parameters`);
				for (const field of fields) {
					assert.ok(field.key in props.parameters.properties, `missing field ${field.key} on ${adapter.providerId}/${adapter.operation}/${model}`);
				}
			} else if (isSpeech || (!genAdapter && !editAdapter)) {
				assert.equal('parameters' in props, false, `${adapter.providerId}/${adapter.operation}/${model} should omit empty parameters`);
			}

			const writesFile = adapter.operation !== 'speech-recognition';
			const expectedEffects = (['network', 'file-read', 'file-write'] as const).filter((effect) =>
				activeSources.some((source) => branchEffects({ source, writesFile }).includes(effect)));
			assert.deepEqual(tool.effects, expectedEffects, `${adapter.providerId}/${adapter.operation}/${model} effects mismatch`);
		}
	}

	// 2. 验证所有同提供商同模型的生成 + 编辑配对不会覆盖参数或丢失枚举。
	const pairs = new Map<string, { gen?: { adapter: MediaAdapter; model: string }; edit?: { adapter: MediaAdapter; model: string } }>();
	for (const adapter of mediaAdapters) {
		if (!['image', 'image-edit', 'video', 'video-edit'].includes(adapter.operation)) continue;
		const kind = adapter.operation.startsWith('image') ? 'image' : 'video';
		for (const model of adapter.models) {
			const key = `${adapter.providerId}::${kind}::${model}`;
			const entry = pairs.get(key) ?? {};
			if (adapter.operation.endsWith('-edit')) entry.edit = { adapter, model };
			else entry.gen = { adapter, model };
			pairs.set(key, entry);
		}
	}
	for (const [key, pair] of pairs) {
		if (!pair.gen || !pair.edit) continue;
		reset();
		const { adapter: genA, model } = pair.gen;
		const { adapter: editA } = pair.edit;
		configureProvider(settings, credentials, genA.providerId, model);
		settings.media!.selections = {
			[genA.operation]: { providerId: genA.providerId, model },
			[editA.operation]: { providerId: editA.providerId, model },
		};
		const tool = registry.find(toolNameFor(genA.operation))!;
		assertProviderCompatibleRoot(tool);
		const props = tool.inputSchema.properties as Record<string, { properties?: Record<string, { enum?: unknown[] }> }>;
		const genFields = mediaFields(genA, model);
		const editFields = mediaFields(editA, model);
		const allFieldKeys = new Set([...genFields.map(f => f.key), ...editFields.map(f => f.key)]);
		if (allFieldKeys.size > 0) {
			const paramProps = props.parameters?.properties ?? {};
			for (const fieldKey of allFieldKeys) {
				assert.ok(fieldKey in paramProps, `pair ${key} lost parameter ${fieldKey}`);
			}
			for (const field of [...genFields, ...editFields]) {
				const declared = paramProps[field.key];
				if (field.choices && declared?.enum) {
					for (const choice of field.choices) {
						assert.ok(declared.enum.includes(choice), `pair ${key} lost choice ${String(choice)} for ${field.key}`);
					}
				}
			}
		}
	}
});

void test('GPT Image 1.5：区分生成与编辑专属参数，不支持源素材时拒绝传入，审批前拦截非法参数', async (t) => {
	const fixture = await createMediaFixture(t);
	const { cwd, settings, credentials, registry, runContext, execute } = fixture;
	const imgPath = 'photo.png';
	await writeFile(join(cwd, imgPath), png);
	const refs: NoteRef[] = [{ path: imgPath, kind: 'file' }];

	// 场景 A：同时配置 image + image-edit（gpt-image-1.5）
	configureProvider(settings, credentials, 'openai', 'gpt-image-1.5');
	settings.media!.selections = {
		image: { providerId: 'openai', model: 'gpt-image-1.5' },
		'image-edit': { providerId: 'openai', model: 'gpt-image-1.5' },
	};
	const tool = registry.find('GenerateImage')!;
	assertProviderCompatibleRoot(tool);
	assert.deepEqual(tool.effects, ['network', 'file-read', 'file-write']);
	const paramProps = (tool.inputSchema.properties as { parameters: { properties: Record<string, { description?: string; enum?: string[] }> } }).parameters.properties;
	assert.match(paramProps.input_fidelity?.description ?? '', /edit only/iu);

	// 动态 classify：纯生成不读取本地文件，编辑读取本地文件，永不提权。
	const ctx = await runContext({ callOrigin: 'model' });
	assert.deepEqual(classifyTool(tool, { prompt: 'draw a tree' }, ctx).effects, ['network', 'file-write']);
	assert.deepEqual(classifyTool(tool, { prompt: 'edit tree', source: imgPath }, ctx).effects, ['network', 'file-read', 'file-write']);

	let approvals = 0;
	const targets: string[] = [];
	const deny: NonNullable<ToolContext['approve']> = async (approval) => {
		approvals++;
		targets.push(approval.target);
		return false;
	};

	// 纯生成误传编辑专属参数 input_fidelity -> 审批前阻断
	const badGen = await execute('GenerateImage', { prompt: 'draw a tree', parameters: { input_fidelity: 'high' } }, { callOrigin: 'model', approve: deny });
	assert.equal(badGen.isError, true);
	assert.match(badGen.content, /Unsupported parameters/u);
	assert.equal(approvals, 0);

	// 编辑传入非法枚举 -> 审批前阻断
	const badEdit = await execute('GenerateImage', { prompt: 'edit tree', source: imgPath, parameters: { input_fidelity: 'ultra' } }, { callOrigin: 'model', refs, approve: deny });
	assert.equal(badEdit.isError, true);
	assert.equal(approvals, 0);

	// 合法生成和合法编辑分别路由到真实端点
	await execute('GenerateImage', { prompt: 'draw a tree', parameters: { size: '1024x1024' } }, { callOrigin: 'model', approve: deny });
	await execute('GenerateImage', { prompt: 'edit tree', source: imgPath, parameters: { input_fidelity: 'high' } }, { callOrigin: 'model', refs, approve: deny });
	assert.deepEqual(targets, ['https://api.openai.com/v1/images/generations', 'https://api.openai.com/v1/images/edits']);

	// 场景 B：仅配置不支持源素材的 image 分支 -> 不暴露 source，静态无 file-read，传入 source 必须在审批前明确拒绝
	settings.media!.selections = { image: { providerId: 'openai', model: 'gpt-image-1.5' } };
	// 仅配 image 模型时使用不含 image-edit 的纯生成模型（glm-image）
	settings.providerModels = {};
	configureProvider(settings, credentials, 'zai-payg', 'glm-image');
	settings.media!.selections = { image: { providerId: 'zai-payg', model: 'glm-image' } };
	const genOnly = registry.find('GenerateImage')!;
	assertProviderCompatibleRoot(genOnly);
	assert.equal('source' in (genOnly.inputSchema.properties as Record<string, unknown>), false);
	assert.deepEqual(genOnly.effects, ['network', 'file-write']);
	approvals = 0;
	const extraSource = await execute('GenerateImage', { prompt: 'draw', source: imgPath }, { callOrigin: 'model', refs, approve: deny });
	assert.equal(extraSource.isError, true);
	assert.match(extraSource.content, /does not accept/u);
	assert.equal(approvals, 0);

	// 场景 C：仅配置 image-edit 分支（FLUX.2-dev）-> source 为必填，缺失时审批前阻断
	settings.providerModels = {};
	configureProvider(settings, credentials, 'huggingface', 'black-forest-labs/FLUX.2-dev');
	settings.media!.selections = { 'image-edit': { providerId: 'huggingface', model: 'black-forest-labs/FLUX.2-dev' } };
	const editOnly = registry.find('GenerateImage')!;
	assertProviderCompatibleRoot(editOnly);
	assert.ok((editOnly.inputSchema.required as string[]).includes('source'));
	const missingSource = await execute('GenerateImage', { prompt: 'recolor' }, { callOrigin: 'model', approve: deny });
	assert.equal(missingSource.isError, true);
	assert.match(missingSource.content, /source material/u);
	assert.equal(approvals, 0);
	assert.equal(fixture.networkCalls, 0);
});

void test('Seedance 2.5：生成参数 ratio/duration 不被编辑覆盖，无后缀 HTTPS 视频链接准确路由到编辑并按分支校验', async (t) => {
	const fixture = await createMediaFixture(t);
	const { cwd, settings, credentials, registry, runContext, execute } = fixture;
	const framePath = 'first-frame.png';
	const localVideoPath = 'clip.mp4';
	await writeFile(join(cwd, framePath), png);
	await writeFile(join(cwd, localVideoPath), mp4);
	const videoUrl = 'https://cdn.example.com/media/render?id=42&sig=ok';
	const refs: NoteRef[] = [{ path: framePath, kind: 'file' }, { path: localVideoPath, kind: 'file' }];

	const model = 'doubao-seedance-2-5-260628';
	configureProvider(settings, credentials, 'volcengine-doubao', model);
	settings.media!.selections = {
		video: { providerId: 'volcengine-doubao', model },
		'video-edit': { providerId: 'volcengine-doubao', model },
	};
	const tool = registry.find('GenerateVideo')!;
	assertProviderCompatibleRoot(tool);
	const paramProps = (tool.inputSchema.properties as { parameters: { properties: Record<string, { description?: string; enum?: unknown[] }> } }).parameters.properties;
	assert.ok('ratio' in paramProps && 'duration' in paramProps, 'ratio and duration must not be overwritten by video-edit');
	assert.match(paramProps.ratio?.description ?? '', /generate only/iu);
	assert.match(paramProps.duration?.description ?? '', /generate only/iu);
	assert.ok(paramProps.duration?.enum?.includes(30));

	// classify 按真实输入细化影响：纯生成/远端视频链接均无 file-read，首帧图片有 file-read。
	const ctx = await runContext({ callOrigin: 'model' });
	assert.deepEqual(classifyTool(tool, { prompt: 'ocean wave' }, ctx).effects, ['network', 'file-write']);
	assert.deepEqual(classifyTool(tool, { prompt: 'animate', source: framePath }, ctx).effects, ['network', 'file-read', 'file-write']);
	assert.deepEqual(classifyTool(tool, { prompt: 'make it night', source: videoUrl }, ctx).effects, ['network', 'file-write']);

	const titles: string[] = [];
	const deny: NonNullable<ToolContext['approve']> = async (approval) => {
		titles.push(approval.title);
		return false;
	};

	// 编辑模式传生成专属 duration 或本地 mp4 文件 -> 审批前阻断
	for (const bad of [
		{ prompt: 'edit', source: videoUrl, parameters: { duration: 10 } },
		{ prompt: 'edit', source: videoUrl, parameters: { ratio: '16:9' } },
		{ prompt: 'edit', source: localVideoPath, parameters: { resolution: '720p' } },
	]) {
		const res = await execute('GenerateVideo', bad, { callOrigin: 'model', instruction: `编辑 ${videoUrl}`, refs, approve: deny });
		assert.equal(res.isError, true);
	}
	assert.equal(titles.length, 0);

	// 合法文生视频、首帧图生视频、无 .mp4 后缀的 HTTPS 链接编辑分别命中正确分支
	await execute('GenerateVideo', { prompt: 'ocean wave', parameters: { resolution: '1080p', ratio: '16:9', duration: 10 } },
		{ callOrigin: 'model', approve: deny });
	await execute('GenerateVideo', { prompt: 'animate', source: framePath, parameters: { resolution: '720p', duration: 8 } },
		{ callOrigin: 'model', refs, approve: deny });
	await execute('GenerateVideo', { prompt: 'make it snow', source: videoUrl, parameters: { resolution: '720p', generate_audio: true } },
		{ callOrigin: 'model', instruction: `编辑 ${videoUrl}`, approve: deny });
	assert.deepEqual(titles, ['Approve video generation from the prompt', 'Approve video generation from the prompt', 'Approve editing the user-supplied video']);
	assert.equal(fixture.networkCalls, 0);
});

void test('HappyHorse 1.1 T2V/I2V 与编辑分支：不静默丢弃图片素材，按真实必填条件和同名枚举差异校验', async (t) => {
	const fixture = await createMediaFixture(t);
	const { cwd, settings, credentials, registry, execute } = fixture;
	const framePath = 'horse.png';
	await writeFile(join(cwd, framePath), png);
	const refs: NoteRef[] = [{ path: framePath, kind: 'file' }];
	const videoUrl = 'https://cdn.example.com/horse.mp4';

	let approvals = 0;
	const deny: NonNullable<ToolContext['approve']> = async () => { approvals++; return false; };

	// 场景 A：HappyHorse 1.1 T2V 单独配置 -> 无 source，传入图片必须拒绝而非静默丢弃
	configureProvider(settings, credentials, 'bailian-payg', 'happyhorse-1.1-t2v');
	settings.media!.selections = { video: { providerId: 'bailian-payg', model: 'happyhorse-1.1-t2v' } };
	const t2vOnly = registry.find('GenerateVideo')!;
	assertProviderCompatibleRoot(t2vOnly);
	assert.equal('source' in (t2vOnly.inputSchema.properties as Record<string, unknown>), false);
	assert.deepEqual(t2vOnly.effects, ['network', 'file-write']);
	const droppedAttempt = await execute('GenerateVideo', { prompt: 'a running horse', source: framePath }, { callOrigin: 'model', refs, approve: deny });
	assert.equal(droppedAttempt.isError, true);
	assert.match(droppedAttempt.content, /does not accept/u);
	assert.equal(approvals, 0);

	// 场景 B：HappyHorse 1.1 T2V + HappyHorse 1.0 Video Edit 配对
	configureProvider(settings, credentials, 'bailian-payg', 'happyhorse-1.0-video-edit');
	settings.media!.selections = {
		video: { providerId: 'bailian-payg', model: 'happyhorse-1.1-t2v' },
		'video-edit': { providerId: 'bailian-payg', model: 'happyhorse-1.0-video-edit' },
	};
	const paired = registry.find('GenerateVideo')!;
	assertProviderCompatibleRoot(paired);
	assert.deepEqual(paired.effects, ['network', 'file-write']);
	const pairedParams = (paired.inputSchema.properties as { parameters: { properties: Record<string, { enum?: string[]; description?: string }> } }).parameters.properties;
	assert.deepEqual(pairedParams.resolution?.enum, ['480P', '720P', '1080P']);
	assert.match(pairedParams.resolution?.description ?? '', /Generation accepts 480P, 720P, 1080P\. Editing accepts 720P, 1080P/u);

	// T2V+Edit 传入图片必须报错，不能静默忽略图片
	const imgToT2v = await execute('GenerateVideo', { prompt: 'animate', source: framePath }, { callOrigin: 'model', refs, approve: deny });
	assert.equal(imgToT2v.isError, true);
	// 编辑传入 480P（仅 T2V 支持）必须审批前阻断
	const badEditRes = await execute('GenerateVideo', { prompt: 'restyle', source: videoUrl, parameters: { resolution: '480P' } },
		{ callOrigin: 'model', instruction: `编辑 ${videoUrl}`, approve: deny });
	assert.equal(badEditRes.isError, true);
	assert.equal(approvals, 0);

	// T2V 480P 与 Edit 720P 均合法放行至审批
	await execute('GenerateVideo', { prompt: 'a horse', parameters: { resolution: '480P', duration: 5 } }, { callOrigin: 'model', approve: deny });
	await execute('GenerateVideo', { prompt: 'restyle', source: videoUrl, parameters: { resolution: '720P' } },
		{ callOrigin: 'model', instruction: `编辑 ${videoUrl}`, approve: deny });
	assert.equal(approvals, 2);

	// 场景 C：HappyHorse 1.0 Video Edit 单独配置（编辑必须提供源视频）
	settings.providerModels = {};
	configureProvider(settings, credentials, 'bailian-payg', 'happyhorse-1.0-video-edit');
	settings.media!.selections = { 'video-edit': { providerId: 'bailian-payg', model: 'happyhorse-1.0-video-edit' } };
	const editOnly = registry.find('GenerateVideo')!;
	assertProviderCompatibleRoot(editOnly);
	assert.ok((editOnly.inputSchema.required as string[]).includes('source'));
	approvals = 0;
	const editMissing = await execute('GenerateVideo', { prompt: 'restyle' }, { callOrigin: 'model', approve: deny });
	assert.equal(editMissing.isError, true);
	assert.equal(approvals, 0);

	// 场景 D：HappyHorse 1.1 I2V（图生视频必须有源图片）
	settings.providerModels = {};
	configureProvider(settings, credentials, 'bailian-payg', 'happyhorse-1.1-i2v');
	settings.media!.selections = { video: { providerId: 'bailian-payg', model: 'happyhorse-1.1-i2v' } };
	const i2v = registry.find('GenerateVideo')!;
	assertProviderCompatibleRoot(i2v);
	assert.ok((i2v.inputSchema.required as string[]).includes('source'));
	const i2vMissing = await execute('GenerateVideo', { prompt: 'animate' }, { callOrigin: 'model', approve: deny });
	assert.equal(i2vMissing.isError, true);
	assert.equal(approvals, 0);
	await execute('GenerateVideo', { prompt: 'animate', source: framePath }, { callOrigin: 'model', refs, approve: deny });
	assert.equal(approvals, 1);
	assert.equal(fixture.networkCalls, 0);
});

void test('同名参数冲突合并保留全部有效选项，且实际执行严格按选中分支校验，含必填参数与语音 effects', async (t) => {
	const fixture = await createMediaFixture(t);
	const { cwd, settings, credentials, registry, execute } = fixture;
	const imgPath = 'base.png';
	await writeFile(join(cwd, imgPath), png);
	const refs: NoteRef[] = [{ path: imgPath, kind: 'file' }];

	// 冲突 1：gpt-image-2.6-sunburst（7 尺寸 + xhigh/max）+ gpt-image-1.5（4 尺寸 + input_fidelity）
	configureProvider(settings, credentials, 'openai', 'gpt-image-2.6-sunburst');
	configureProvider(settings, credentials, 'openai', 'gpt-image-1.5');
	settings.media!.selections = {
		image: { providerId: 'openai', model: 'gpt-image-2.6-sunburst' },
		'image-edit': { providerId: 'openai', model: 'gpt-image-1.5' },
	};
	const tool = registry.find('GenerateImage')!;
	assertProviderCompatibleRoot(tool);
	const params = (tool.inputSchema.properties as { parameters: { properties: Record<string, { enum?: string[]; description?: string }> } }).parameters.properties;
	assert.ok(params.size?.enum?.includes('3840x2160'));
	assert.ok(params.quality?.enum?.includes('max'));
	assert.match(params.size?.description ?? '', /Generation accepts .*3840x2160.*Editing accepts /u);
	assert.match(params.quality?.description ?? '', /Generation accepts .*max.*Editing accepts /u);

	let approvals = 0;
	const deny: NonNullable<ToolContext['approve']> = async () => { approvals++; return false; };
	// 编辑分支传 3840x2160 或 max -> 审批前阻断
	assert.equal((await execute('GenerateImage', { prompt: 'edit', source: imgPath, parameters: { size: '3840x2160' } }, { callOrigin: 'model', refs, approve: deny })).isError, true);
	assert.equal((await execute('GenerateImage', { prompt: 'edit', source: imgPath, parameters: { quality: 'max' } }, { callOrigin: 'model', refs, approve: deny })).isError, true);
	assert.equal(approvals, 0);
	// 生成分支传 3840x2160 + max -> 合法到达审批
	await execute('GenerateImage', { prompt: 'gen', parameters: { size: '3840x2160', quality: 'max' } }, { callOrigin: 'model', approve: deny });
	assert.equal(approvals, 1);

	// 冲突 2：自由字符串 size（doubao-seedream-5-5）+ 枚举 size（gpt-image-1.5）
	configureProvider(settings, credentials, 'volcengine-doubao', 'doubao-seedream-5-5-261028');
	settings.media!.selections = {
		image: { providerId: 'volcengine-doubao', model: 'doubao-seedream-5-5-261028' },
		'image-edit': { providerId: 'openai', model: 'gpt-image-1.5' },
	};
	const mixedSize = registry.find('GenerateImage')!;
	assertProviderCompatibleRoot(mixedSize);
	const sizeSchema = (mixedSize.inputSchema.properties as { parameters: { properties: { size: { type?: string; enum?: string[]; description?: string } } } }).parameters.properties.size;
	assert.equal(sizeSchema.type, 'string');
	assert.equal(sizeSchema.enum, undefined);
	assert.match(sizeSchema.description ?? '', /Generation accepts string\. Editing accepts auto/u);
	approvals = 0;
	assert.equal((await execute('GenerateImage', { prompt: 'edit', source: imgPath, parameters: { size: '2K' } }, { callOrigin: 'model', refs, approve: deny })).isError, true);
	assert.equal(approvals, 0);
	await execute('GenerateImage', { prompt: 'gen', parameters: { size: '2K' } }, { callOrigin: 'model', approve: deny });
	assert.equal(approvals, 1);

	// 必填参数：Bedrock search-replace 缺少 search_prompt 时在声明与运行态均强制校验
	settings.providerModels = {};
	configureProvider(settings, credentials, 'amazon-bedrock', 'us.stability.stable-image-search-replace-v1:0');
	settings.media!.selections = { 'image-edit': { providerId: 'amazon-bedrock', model: 'us.stability.stable-image-search-replace-v1:0' } };
	const bedrock = registry.find('GenerateImage')!;
	assertProviderCompatibleRoot(bedrock);
	assert.ok((bedrock.inputSchema.required as string[]).includes('parameters'));
	approvals = 0;
	assert.equal((await execute('GenerateImage', { prompt: 'replace', source: imgPath }, { callOrigin: 'model', refs, approve: deny })).isError, true);
	assert.equal(approvals, 0);
	await execute('GenerateImage', { prompt: 'replace', source: imgPath, parameters: { search_prompt: 'dog' } }, { callOrigin: 'model', refs, approve: deny });
	assert.equal(approvals, 1);

	// 语音工具精确 effects：转写无 file-write，普通合成无 file-read，声音克隆有 file-read + file-write
	settings.providerModels = {};
	configureProvider(settings, credentials, 'xiaomi', 'mimo-v2.5-tts');
	configureProvider(settings, credentials, 'xiaomi', 'mimo-v2.5-asr');
	settings.media!.selections = {
		'speech-synthesis': { providerId: 'xiaomi', model: 'mimo-v2.5-tts' },
		'speech-recognition': { providerId: 'xiaomi', model: 'mimo-v2.5-asr' },
	};
	assert.deepEqual(registry.find('SynthesizeSpeech')?.effects, ['network', 'file-write']);
	assert.deepEqual(registry.find('TranscribeSpeech')?.effects, ['network', 'file-read']);
	configureProvider(settings, credentials, 'xiaomi', 'mimo-v2.5-tts-voiceclone');
	settings.media!.selections = { 'speech-synthesis': { providerId: 'xiaomi', model: 'mimo-v2.5-tts-voiceclone' } };
	assert.deepEqual(registry.find('SynthesizeSpeech')?.effects, ['network', 'file-read', 'file-write']);
	assert.equal(fixture.networkCalls, 0);
});

void test('按 callOrigin 区分协议边界：model/internal 拒绝历史 referenceImage 与未知 action，旧调用保持兼容', async (t) => {
	const fixture = await createMediaFixture(t);
	const { cwd, settings, credentials, execute } = fixture;
	const imgPath = 'ref.png';
	await writeFile(join(cwd, imgPath), png);
	const refs: NoteRef[] = [{ path: imgPath, kind: 'file' }];

	configureProvider(settings, credentials, AGENT_PLAN_PROVIDER_ID, 'doubao-seedream-5.0-flash');
	configureProvider(settings, credentials, 'xiaomi', 'mimo-v2.5-tts');
	settings.media = { models: { image: 'doubao-seedream-5.0-flash' }, selections: { 'speech-synthesis': { providerId: 'xiaomi', model: 'mimo-v2.5-tts' } } };

	let approvals = 0;
	const deny: NonNullable<ToolContext['approve']> = async () => { approvals++; return false; };

	// model 与 internal 均拒绝历史字段 referenceImage 和未知 action
	for (const callOrigin of ['model', 'internal'] as const) {
		assert.equal((await execute('GenerateImage', { prompt: 'draw', referenceImage: imgPath }, { callOrigin, refs, approve: deny })).isError, true);
		assert.equal((await execute('GenerateImage', { prompt: 'draw', action: 'generate' }, { callOrigin, approve: deny })).isError, true);
		assert.equal((await execute('SynthesizeSpeech', { text: 'hello', action: 'synthesize' }, { callOrigin, approve: deny })).isError, true);
	}
	// 旧调用也不放开未知 action，且同时传 source + referenceImage 会报错
	assert.equal((await execute('GenerateImage', { prompt: 'draw', action: 'generate' }, { callOrigin: 'legacy', approve: deny })).isError, true);
	assert.equal((await execute('GenerateImage', { prompt: 'draw', source: imgPath, referenceImage: imgPath }, { callOrigin: 'legacy', refs, approve: deny })).isError, true);
	assert.equal(approvals, 0);

	// model 使用正式参数 source 正常到达审批
	await execute('GenerateImage', { prompt: 'draw', source: imgPath }, { callOrigin: 'model', refs, approve: deny });
	assert.equal(approvals, 1);

	// legacy / history / 未标记调用继续兼容 referenceImage
	for (const callOrigin of ['legacy', 'history', undefined] as const) {
		await execute('GenerateImage', { prompt: 'draw', referenceImage: imgPath }, { callOrigin, refs, approve: deny });
	}
	assert.equal(approvals, 4);
	assert.equal(fixture.networkCalls, 0);
});
