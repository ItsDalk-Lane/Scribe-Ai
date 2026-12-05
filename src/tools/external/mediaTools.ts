import { auditedMediaFetch, mediaCapture, toolMediaScope } from '../../communication/mediaRequestAudit';
import { diagnosticFetch } from '../../communication/nodeFetch';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { parseCredential } from '../../communication/credentials';
import { ARK_IMAGE_URL, ARK_VIDEO_URL, authorizedArkFetch, generateArkImage } from '../../communication/arkVisual';
import type { ArkFetch } from '../../communication/arkVisual';
import { ARK_ASR_URL, ARK_MAX_ASR_BYTES, ARK_MAX_SPEECH_TEXT_BYTES, ARK_TTS_URL, recognizeSpeech, synthesizeSpeech } from '../../communication/arkSpeech';
import type { ArkSpeechAudioFormat } from '../../communication/arkSpeech';
import { AGENT_PLAN_PROVIDER_ID, DEFAULT_MEDIA_VOICE, hasPngAlpha, imageBackgrounds, IMAGE_FORMATS, mediaModelConfig,
	resolveImageOptions, resolveSpeechRecognitionOptions, resolveSpeechSynthesisOptions, resolveVideoOptions,
	selectedMedia, videoDurationLimit, videoResolutions, VIDEO_RATIOS, type MediaModelKind } from '../../orchestration/settings/mediaSettings';
import { createConfiguredMediaTools } from './configuredMediaTools';
import type { MediaVideoJobs } from '../../orchestration/mediaVideoJobs';
import { isCachedImagePath, isGeneratedMediaCachePath, isGeneratedMediaRef } from '../../orchestration/storage/paths';
import { videoMime } from '../../communication/modelVideo';
import type { ConversationStore, PreparedTool, ScribeSettings, ToolApproval, ToolContext, ToolDefinition } from '../../types';
import { authorizedLineRange, openToolFile, resolveToolPath, recheckToolPath, toolAbsolutePath } from '../support/pathUtils';
import { fileToolInput, requiredText } from '../support/fileAccess';
import { imageContent, MAX_IMAGE_BYTES } from '../support/imageData';
import { checkMediaDirectory, mediaResultPath, saveGeneratedMedia } from '../support/generatedMediaFiles';
import type { MediaDestination } from '../support/generatedMediaFiles';

const imageName = 'GenerateImage';
const videoName = 'GenerateVideo';
const synthesizeName = 'SynthesizeSpeech';
const transcribeName = 'TranscribeSpeech';
const maxPrompt = 8_000;
const imageFields = ['size', 'format', 'background'];
const videoFields = ['resolution', 'ratio', 'duration', 'generateAudio'];
const promptField = { type: 'string', minLength: 1, maxLength: maxPrompt };
const referenceField = { type: 'string', description: '本轮明确附加的图片或用户要求复用的本聊天成品的完整路径。' };

export function arkPlanConnection(settings: ScribeSettings, secrets: ToolContext['app']['secretStorage']) {
	const id = settings.communication.credentialIds[AGENT_PLAN_PROVIDER_ID];
	if (!id) return;
	try {
		const credential = parseCredential(secrets.getSecret(id));
		if (credential?.type !== 'api_key' || !credential.key?.trim()) return;
		const key = credential.key.trim();
		return { key, identity: createHash('sha256').update(JSON.stringify([id, key])).digest('hex') };
	} catch { return undefined; }
}

function prompt(input: Record<string, unknown>, name: string, limit: number) {
	const text = requiredText(input, name).trim();
	if (Buffer.byteLength(text) > limit || text.includes('\0')) throw new Error(`请输入不超过 ${limit} 字节的有效文本。`);
	return text;
}

function destination(ctx: ToolContext, directory?: string): MediaDestination {
	return { cwd: ctx.vaultRoot ?? ctx.cwd, conversationId: ctx.task.request.conversationId, subagentId: ctx.subagentId, directory: ctx.task.request.workspace?.mode === 'directory' ? undefined : directory, configDir: ctx.app.vault.configDir };
}

function overrideValues(input: Record<string, unknown>, fields: string[]) {
	return Object.fromEntries(fields.filter((field) => Object.prototype.hasOwnProperty.call(input, field)).map((field) => [field, input[field]]));
}

function transcriptTime(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	const seconds = Math.floor(ms / 1_000) % 60;
	return `${minutes}:${String(seconds).padStart(2, '0')}.${String(ms % 1_000).padStart(3, '0')}`;
}

function approved(ctx: ToolContext, title: string, endpoint: string, after: object, identity: string, run: PreparedTool['run']): PreparedTool {
	if (ctx.permissions.executionMode === 'full-access') return { independent: true, run };
	const approval: ToolApproval = {
		kind: 'media', title, target: endpoint, after: JSON.stringify(after, null, 2),
		reason: '提示词或所列素材将发送给火山方舟 Agent Plan，可能消耗套餐额度。',
	};
	return { approval, approvalIdentity: identity, run };
}

async function loadMediaInput(ctx: ToolContext, path: string, limit: number, generated?: string) {
	const attached = ctx.task.request.refs.find((ref) => ref.path === path && ref.kind !== 'folder' && !ref.lines);
	if ((!attached && !generated) || (ctx.task.request.workspace?.mode !== 'directory' && (isAbsolute(path) || path.includes('\\')))) throw new Error(ctx.task.request.workspace?.mode === 'directory' ? '请明确附加本次要发送的文件。' : '请明确附加本次要发送的笔记库文件。');
	const cache = attached?.pastedImage && isCachedImagePath(path) ? path
		: generated && isGeneratedMediaCachePath(generated) ? generated : undefined;
	const canonical = cache ? join(await realpath(ctx.vaultRoot ?? ctx.cwd), cache) : undefined;
	const resolved = canonical ? {
		absolutePath: canonical, requestedPath: canonical, displayPath: path, vaultPath: path,
		stat: await stat(canonical), cacheOutput: true as const,
	} : await resolveToolPath(ctx, path, 'read');
	const configDir = ctx.app.vault.configDir.toLowerCase();
	if ((ctx.task.request.workspace?.mode !== 'directory' && (!resolved.vaultPath || resolved.vaultPath.toLowerCase().startsWith(configDir + '/')))
		|| (!cache && authorizedLineRange(ctx, resolved))) throw new Error('本次任务未授权读取整个媒体文件。');
	const check = async () => {
		const current = canonical ? (await realpath(canonical) === canonical ? await stat(canonical) : undefined)
			: (await recheckToolPath(ctx, resolved, 'read')).stat;
		if (!current?.isFile() || current.ino !== resolved.stat?.ino || current.dev !== resolved.stat?.dev
			|| current.size !== resolved.stat?.size || current.mtimeMs !== resolved.stat?.mtimeMs) {
			throw new Error('参考素材已变化，请重新选择。');
		}
	};
	await check();
	const { file, size } = await openToolFile(resolved);
	try {
		if (!size || size > limit) throw new Error(`文件大小必须在 1 字节到 ${limit / 1024 / 1024} MiB 之间。`);
		const data = Buffer.alloc(size + 1);
		let offset = 0;
		while (offset < data.length) {
			ctx.signal.throwIfAborted();
			const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== size) throw new Error('媒体文件已变化，请重新选择。');
		await check();
		return { data: data.subarray(0, size), check };
	} finally { await file.close(); }
}

const sourceKeys = ['referenceImage', 'sourcePath', 'sourceUrl'] as const;
const propertiesOf = (tool: ToolDefinition) => tool.inputSchema.properties as Record<string, unknown>;
const sourceKeyOf = (tool: ToolDefinition) => sourceKeys.find((key) => key in propertiesOf(tool));

/** 生成与编辑合成一个工具：按有没有源素材、素材是图片还是视频，选原来那套实现执行。 */
function combinedMedia(name: string, description: string, generate?: ToolDefinition, edit?: ToolDefinition): ToolDefinition | undefined {
	const branches = [generate, edit].filter((tool): tool is ToolDefinition => Boolean(tool));
	if (!branches.length) return;
	const properties: Record<string, unknown> = {};
	for (const tool of branches) for (const [key, value] of Object.entries(propertiesOf(tool))) {
		if (!sourceKeys.includes(key as typeof sourceKeys[number])) properties[key] = value;
	}
	const hasSource = branches.some((tool) => sourceKeyOf(tool) !== undefined);
	if (hasSource) properties.source = { type: 'string',
		description: '本轮明确附加的素材完整路径，或用户本轮明确提供的公开 HTTPS 链接。省略则纯生成。' };
	const base = generate ?? branches[0]!;
	return {
		name, description, isReadOnly: false,
		inputSchema: { type: 'object', additionalProperties: false, properties,
			required: ((base.inputSchema.required as string[] | undefined) ?? []).filter((key) => !sourceKeys.includes(key as typeof sourceKeys[number])) },
		prepare(input, ctx) {
			const args = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
			const source = args.source;
			// 图片素材走生成（视频用作首帧），视频素材走编辑；没有源素材就是纯生成。
			const wantsEdit = typeof source === 'string' && (name === imageName || videoMime(source) !== undefined);
			const picked = (wantsEdit && edit) || generate || edit!;
			const allowed = propertiesOf(picked);
			const unknown = Object.keys(args).filter((key) => key !== 'source' && !(key in allowed));
			if (unknown.length) throw new Error(`当前所选模型不支持参数：${unknown.join('、')}。`);
			const key = sourceKeyOf(picked);
			const rest = Object.fromEntries(Object.entries(args).filter(([field]) => field !== 'source'));
			return picked.prepare(key && source !== undefined ? { ...rest, [key]: source } : rest, ctx);
		},
	};
}

export function createMediaTools(options: {
	settings: ScribeSettings;
	secrets: ToolContext['app']['secretStorage'];
	fetcher: ArkFetch;
	recognize?: typeof recognizeSpeech;
	videos?: MediaVideoJobs;
	refreshRadiusLogin?: (signal: AbortSignal) => Promise<void>;
	conversations: Pick<ConversationStore, 'load'>;
}) {
	const { settings, secrets, fetcher, videos, conversations, recognize = recognizeSpeech, refreshRadiusLogin } = options;
	const configured = createConfiguredMediaTools({ settings, secrets, fetcher, videos, refreshRadiusLogin,
		loadMediaInput: (ctx, path, limit, image) => image && ctx.task.request.workspace?.mode === 'directory'
			? loadImageInput(ctx, path) : loadMediaInput(ctx, path, limit) });

	async function loadImageInput(ctx: ToolContext, path: string) {
		let generated: string | undefined;
		if (!ctx.subagentId && !ctx.task.request.refs.some((ref) => ref.path === path)) {
			const { conversationId, workspace } = ctx.task.request;
			const generic = workspace?.mode === 'directory';
			const history = await conversations.load(conversationId);
			const local = generic
				? relative(await realpath(ctx.vaultRoot ?? ctx.cwd), toolAbsolutePath(ctx.cwd, path)).split(sep).join('/') : path;
			for (const { state } of history.runs) {
				for (const { generatedMedia } of state.messages) {
					generated = generatedMedia?.find(media => isGeneratedMediaRef(media) && media.kind === 'image'
						&& (!generic || isGeneratedMediaCachePath(media.path, conversationId))
						&& (media.path === path || media.path === local))?.path;
					if (generated) break;
				}
				if (generated) break;
			}
		}
		return loadMediaInput(ctx, path, MAX_IMAGE_BYTES, generated);
	}

	async function reference(input: Record<string, unknown>, ctx: ToolContext) {
		if (input.referenceImage === undefined) return;
		const path = requiredText(input, 'referenceImage');
		const inputFile = await loadImageInput(ctx, path);
		const image = imageContent(inputFile.data);
		return { path, check: inputFile.check, alpha: hasPngAlpha(inputFile.data), uri: `data:${image.mimeType};base64,${image.data}` };
	}

	const legacy = (kind: MediaModelKind) => selectedMedia(settings, kind)?.providerId === AGENT_PLAN_PROVIDER_ID
		? mediaModelConfig(settings, kind) : undefined;
	const imageConfig = () => legacy('image');
	const videoConfig = () => legacy('video');

	function guard(ctx: ToolContext, tool: ToolDefinition, config: () => unknown, model: string, api: string, endpoint: string) {
		const connection = arkPlanConnection(settings, secrets);
		const selected = JSON.stringify(config());
		const check = () => {
			ctx.signal.throwIfAborted();
			if (!connection || connection.identity !== arkPlanConnection(settings, secrets)?.identity || selected !== JSON.stringify(config())
				|| !ctx.permissions.executionMode || !ctx.permissions.canCallTool(tool) || !ctx.permissions.canSendOutbound()) {
				throw new Error('生成服务配置或聊天权限已变化，请重新提交。');
			}
		};
		if (!connection) throw new Error('请先在模型设置的火山 Agent Plan 服务商中关联专属 API 密钥。');
		check();
		const outgoing = auditedMediaFetch(diagnosticFetch(fetcher, ctx.diagnosticOwner ?? ctx.task.request.conversationId),
			{ providerId: AGENT_PLAN_PROVIDER_ID, model, api, baseUrl: endpoint }, toolMediaScope(ctx));
		return { check, connection, fetch: authorizedArkFetch(outgoing, check) };
	}

	function imageTool(model: string): ToolDefinition {
		const tool: ToolDefinition = {
			name: imageName,
			description: '用已配置的方舟模型生成一张图片。用户要求实际出图时使用。参数省略时沿用已保存默认值。',
			inputSchema: { type: 'object', required: ['prompt'], additionalProperties: false, properties: {
				prompt: promptField, referenceImage: referenceField,
				size: { type: 'string', description: '1K、1.5K、2K 或宽x高像素，例如 2048x1024。使用档位时在提示词描述比例。' },
				format: { type: 'string', enum: IMAGE_FORMATS },
				background: { type: 'string', enum: imageBackgrounds(model, true), description: '透明度参数。背景颜色、场景及风格写入提示词。' },
			} },
			isReadOnly: false,
			async prepare(input, ctx) {
				const config = imageConfig();
				if (!config) throw new Error('请先添加一款支持的图片生成模型。');
				const guarded = guard(ctx, tool, () => [imageConfig(), settings.media?.imageDirectory], config.model, 'image', ARK_IMAGE_URL);
				const args = fileToolInput(input, ['prompt', 'referenceImage', ...imageFields]);
				const description = prompt(args, 'prompt', maxPrompt);
				if (description.includes(guarded.connection.key)) throw new Error('提示词不能包含服务密钥。');
				const asset = await reference(args, ctx);
				const parameters = resolveImageOptions(config.model, config.imageDefaults, overrideValues(args, imageFields), asset?.alpha);
				const output = destination(ctx, settings.media?.imageDirectory);
				await checkMediaDirectory(output);
				return approved(ctx, '批准生成图片', ARK_IMAGE_URL, { model: config.model, prompt: description, ...parameters,
					referenceImage: asset?.path, directory: output.directory ?? '聊天媒体缓存' }, guarded.connection.identity, async () => {
					await asset?.check();
					await checkMediaDirectory(output);
					guarded.check();
					const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(180_000)]);
				const { bytes, extension, tokens } = await generateArkImage(guarded.fetch, guarded.connection.key, config.model,
					description, parameters, asset?.uri, signal, ctx.diagnosticOwner ?? ctx.task.request.conversationId);
					guarded.check();
					const media = await saveGeneratedMedia(output, 'image', extension, bytes, signal);
					return { content: `已生成图片并在聊天中展示。文件：${await mediaResultPath(ctx, media)}${tokens === undefined ? '' : `。生成用量：${tokens} token`}。`, generatedMedia: [media] };
				});
			},
		};
		return tool;
	}

	function videoTool(model: string): ToolDefinition {
		const tool: ToolDefinition = {
			name: videoName,
			description: '用已配置的方舟模型生成一段视频，可用已授权的图片作首帧。规格用独立参数填写，提示词只写内容。插件在原聊天更新进度及成品。请勿重复提交来查询进度。',
			inputSchema: { type: 'object', required: ['prompt'], additionalProperties: false, properties: {
				prompt: promptField, referenceImage: referenceField,
				resolution: { type: 'string', enum: videoResolutions(model) }, ratio: { type: 'string', enum: VIDEO_RATIOS },
				duration: { type: 'integer', minimum: -1, maximum: videoDurationLimit(model), description: '视频秒数，取值为 -1（自动）或至少 4 秒。' },
				generateAudio: { type: 'boolean', description: '同时生成声音。' },
			} },
			isReadOnly: false,
			async prepare(input, ctx) {
				const config = videoConfig();
				if (!videos || !ctx.toolCallId) throw new Error('无法建立视频生成任务。');
				if (!config) throw new Error('请先添加一款支持的视频生成模型。');
				const guarded = guard(ctx, tool, () => [videoConfig(), settings.media?.videoDirectory], config.model, 'video', ARK_VIDEO_URL);
				const args = fileToolInput(input, ['prompt', 'referenceImage', ...videoFields]);
				const description = prompt(args, 'prompt', maxPrompt);
				if (description.includes(guarded.connection.key)) throw new Error('提示词不能包含服务密钥。');
				const asset = await reference(args, ctx);
				const parameters = resolveVideoOptions(config.model, config.videoDefaults, overrideValues(args, videoFields), Boolean(asset));
				const output = destination(ctx, settings.media?.videoDirectory);
				await checkMediaDirectory(output);
				const id = createHash('sha256').update(JSON.stringify([ctx.task.id, ctx.toolCallId])).digest('hex').slice(0, 32);
				const requestKey = createHash('sha256').update(JSON.stringify([ctx.task.id, config.model, description, parameters, asset?.uri])).digest('hex');
				const requested = [config.model, parameters.duration === undefined ? undefined : `${parameters.duration} 秒`, parameters.resolution, parameters.ratio].filter(Boolean).join(' · ');
				return approved(ctx, '批准生成视频', ARK_VIDEO_URL, { model: config.model, prompt: description, ...parameters,
					referenceImage: asset?.path, directory: output.directory ?? '聊天媒体缓存' }, guarded.connection.identity, async () => {
					await asset?.check();
					await checkMediaDirectory(output);
					const job = await videos.submit(output, id, guarded.connection, config.model, description, parameters, asset?.uri, requested, ctx.signal, guarded.check, requestKey, ctx.recordRequest ? ctx.task.id : undefined);
					return { content: job.error ?? (job.state === 'ready' ? '视频已在原聊天中展示。' : '已提交视频生成，进度和成品会在本条消息中自动显示。'),
						...(job.id === id && { generatedVideoJobId: job.id }), isError: job.state === 'failed' };
				});
			},
		};
		return tool;
	}

	function legacySynthesis(): ToolDefinition {
		const tool: ToolDefinition = {
			name: synthesizeName,
			description: '把 text 中的文字合成为可播放的音频。',
			inputSchema: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string' } } },
			isReadOnly: false,
			async prepare(input, ctx) {
				const config = legacy('speech-synthesis');
				if (!config) throw new Error('请先添加对应的语音模型。');
				const guarded = guard(ctx, tool, () => [mediaModelConfig(settings, 'speech-synthesis'), settings.media?.speechDirectory], config.model, 'speech-synthesis', ARK_TTS_URL);
				const text = prompt(fileToolInput(input, ['text']), 'text', ARK_MAX_SPEECH_TEXT_BYTES);
				if (text.includes(guarded.connection.key)) throw new Error('语音合成只接受要朗读的文本。');
				const voice = config.voice ?? DEFAULT_MEDIA_VOICE;
				const synthesis = resolveSpeechSynthesisOptions(config.speechSynthesis);
				const output = destination(ctx, settings.media?.speechDirectory);
				await checkMediaDirectory(output);
				return approved(ctx, '批准语音合成', ARK_TTS_URL, { model: config.model, text, voice, ...synthesis, directory: output.directory ?? '聊天媒体缓存' },
					guarded.connection.identity, async () => {
						await checkMediaDirectory(output);
						const bytes = await synthesizeSpeech(guarded.fetch, guarded.connection.key, { text, voice, ...synthesis }, ctx.signal, guarded.check);
						guarded.check();
						const { format, sampleRate } = synthesis;
						const outputFormat = format === 'pcm' ? { extension: 'pcm' as const, sampleRate } : format === 'ogg_opus' ? 'ogg' : format;
						const media = await saveGeneratedMedia(output, 'audio', outputFormat, bytes, ctx.signal);
						return { content: `已合成语音并在聊天中提供播放器。文件：${await mediaResultPath(ctx, media)}。`, generatedMedia: [media] };
					});
			},
		};
		return tool;
	}

	function legacyRecognition(): ToolDefinition {
		const tool: ToolDefinition = {
			name: transcribeName,
			description: '转写本轮明确附加的音频文件。',
			inputSchema: { type: 'object', required: ['audioPath'], additionalProperties: false, properties: { audioPath: { type: 'string' } } },
			isReadOnly: false,
			async prepare(input, ctx) {
				const config = legacy('speech-recognition');
				if (!config) throw new Error('请先添加对应的语音模型。');
				const guarded = guard(ctx, tool, () => [mediaModelConfig(settings, 'speech-recognition'), settings.media?.speechDirectory], config.model, 'speech-synthesis', ARK_TTS_URL);
				const path = requiredText(fileToolInput(input, ['audioPath']), 'audioPath');
				const format = extname(path).slice(1).toLowerCase() as ArkSpeechAudioFormat;
				if (!['mp3', 'wav', 'ogg'].includes(format)) throw new Error('语音识别只接受本轮附加的 MP3、WAV 或 OGG 文件。');
				const { data, check } = await loadMediaInput(ctx, path, ARK_MAX_ASR_BYTES);
				const recognition = resolveSpeechRecognitionOptions(config.speechRecognition);
				return approved(ctx, '批准语音识别', ARK_ASR_URL, { model: config.model, audioPath: path, format, bytes: data.length,
					...recognition }, guarded.connection.identity, async () => {
					await check();
					guarded.check();
					const { text, utterances } = await recognize(guarded.connection.key, { data, format, ...recognition }, ctx.signal, { beforeSend: guarded.check, audit: mediaCapture(toolMediaScope(ctx, undefined, [{ kind: 'audio', path,
							fingerprint: createHash('sha256').update(data).digest('hex') }])),
							auditModel: { providerId: AGENT_PLAN_PROVIDER_ID, model: config.model } });
					const segments = recognition.showUtterances ? utterances?.map(({ text, startMs, endMs }) => {
						const time = [startMs, endMs].filter((value) => value !== undefined).map(transcriptTime).join(' – ');
						return time ? `[${time}] ${text}` : text;
					}) : undefined;
					return `音频转写结果（资料原文）\n\n${text}${segments?.length ? '\n\n分句结果\n\n' + segments.join('\n') : ''}`;
				});
			},
		};
		return tool;
	}

	return () => {
		const ark = arkPlanConnection(settings, secrets);
		const image = ark && imageConfig();
		const video = ark && videoConfig();
		const synthesize = configured('speech-synthesis');
		const transcribe = configured('speech-recognition');
		return [combinedMedia(imageName, '生成图片；提供 source 时改为按提示词编辑这张图片并返回新图。参数省略时沿用已保存默认值。',
			image ? imageTool(image.model) : configured('image'), configured('image-edit')),
		combinedMedia(videoName, '生成视频；提供视频素材时改为按提示词修改它，提供图片时作为首帧。规格用独立参数填写，提示词只写内容。插件在原聊天更新进度及成品，请勿重复提交来查询进度。',
			video && videos ? videoTool(video.model) : configured('video'), configured('video-edit')),
		synthesize ?? (ark && legacy('speech-synthesis') ? legacySynthesis() : undefined),
		transcribe ?? (ark && legacy('speech-recognition') ? legacyRecognition() : undefined)]
			.filter((tool): tool is ToolDefinition => tool !== undefined);
	};
}
