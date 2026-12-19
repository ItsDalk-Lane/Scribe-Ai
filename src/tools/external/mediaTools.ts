import { videoToolError } from '../../orchestration/videoNotices';
import { defineTool, omitUnsetOptions, textOutput, type InferSchema, type ToolOperation } from '../defineTool';
import { mediaResult, renderMedia, savedMedia } from './mediaResults';
import { registerModule } from '../toolRegistry';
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
	selectedMedia, toolMediaOptions, videoDurationLimit, videoResolutions, VIDEO_RATIOS, type MediaModelKind } from '../../orchestration/settings/mediaSettings';
import { createConfiguredMediaBranches, createConfiguredMediaTools, type ConfiguredMediaBranch } from './configuredMediaTools';
import {
	branchEffects, buildCombinedModelSchema, combinedEffects, combinedMediaDescription,
	mediaBranchInput,
} from './mediaDeclarations';
import type { MediaVideoJobs } from '../../orchestration/mediaVideoJobs';
import { isCachedImagePath, isGeneratedMediaCachePath, isGeneratedMediaRef } from '../../orchestration/storage/paths';
import type { ConversationStore, GeneratedMediaRef, ScribeSettings, ToolApproval, ToolContext, ToolDefinition } from '../../types';
import { authorizedLineRange, sameVersion, openToolFile, resolveToolPath, recheckToolPath, toolAbsolutePath } from '../support/pathUtils';
import { nonEmptyText } from '../support/toolInput';
import { imageContent, MAX_IMAGE_BYTES } from '../support/imageData';
import { trackExternal } from '../support/completion';
import { checkMediaDirectory, mediaResultPath, saveGeneratedMedia } from '../support/generatedMediaFiles';
import type { MediaDestination } from '../support/generatedMediaFiles';

const imageName = 'GenerateImage';
const videoName = 'GenerateVideo';
const synthesizeName = 'SynthesizeSpeech';
const transcribeName = 'TranscribeSpeech';
const maxPrompt = 8_000;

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

function prompt(value: string, name: string, limit: number) {
	const text = nonEmptyText(value, name).trim();
	if (Buffer.byteLength(text) > limit || text.includes('\0')) throw new Error(`Supply nonempty text up to ${limit} bytes.`);
	return text;
}

function destination(ctx: ToolContext, directory?: string): MediaDestination {
	return { cwd: ctx.vaultRoot ?? ctx.cwd, conversationId: ctx.task.request.conversationId, subagentId: ctx.subagentId, directory: ctx.task.request.workspace?.mode === 'directory' ? undefined : directory, configDir: ctx.app.vault.configDir };
}

function transcriptTime(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	const seconds = Math.floor(ms / 1_000) % 60;
	return `${minutes}:${String(seconds).padStart(2, '0')}.${String(ms % 1_000).padStart(3, '0')}`;
}

function approved<T>(ctx: ToolContext, title: string, endpoint: string, after: object, identity: string, run: ToolOperation<T>['run']): ToolOperation<T> {
	if (ctx.permissions.executionMode === 'full-access') return { independent: true, run };
	const approval: ToolApproval = {
		kind: 'media', title, target: endpoint, after: JSON.stringify(after, null, 2),
		reason: 'Prompt or listed materials will be sent to Volcengine Ark Agent Plan and may consume quota.',
	};
	return { approval, approvalIdentity: identity, run };
}

async function loadMediaInput(ctx: ToolContext, path: string, limit: number, generated?: GeneratedMediaRef) {
	const attached = ctx.task.request.refs.find((ref) => ref.path === path && ref.kind !== 'folder' && !ref.lines);
	if ((!attached && !generated) || (ctx.task.request.workspace?.mode !== 'directory' && (isAbsolute(path) || path.includes('\\')))) throw new Error(ctx.task.request.workspace?.mode === 'directory' ? 'Explicitly attach the file to send.' : 'Explicitly attach the vault file to send.');
	const cache = attached?.pastedImage && isCachedImagePath(path) ? path
		: generated && isGeneratedMediaCachePath(generated.path) ? generated.path : undefined;
	const stored = cache ?? generated?.path;
	const original = stored ? join(await realpath(ctx.vaultRoot ?? ctx.cwd), stored) : undefined;
	const canonical = cache ? original : undefined;
	const resolved = canonical ? {
		absolutePath: canonical, requestedPath: canonical, displayPath: path, vaultPath: path,
		stat: await stat(canonical), cacheOutput: true as const,
	} : await resolveToolPath(ctx, path, 'read');
	const configDir = ctx.app.vault.configDir.toLowerCase();
	if ((ctx.task.request.workspace?.mode !== 'directory' && (!resolved.vaultPath || resolved.vaultPath.toLowerCase().startsWith(configDir + '/')))
		|| (!cache && authorizedLineRange(ctx, resolved))) throw new Error('This task lacks permission to read the entire media file.');
	const check = async () => {
		const current = canonical ? (await realpath(canonical) === canonical ? await stat(canonical) : undefined)
			: (await recheckToolPath(ctx, resolved, 'read')).stat;
		// 普通附件的路径和文件身份由 recheckToolPath 核定。历史成品还必须是发布位置的单链接文件。
		if (!current || !resolved.stat || (original
			? resolved.absolutePath !== original || !sameVersion(current, resolved.stat)
			: !current.isFile() || current.size !== resolved.stat.size || current.mtimeMs !== resolved.stat.mtimeMs)) {
			throw new Error('Reference changed. Select it again.');
		}
	};
	await check();
	const { file, size } = await openToolFile(resolved);
	try {
		if (!size || size > limit) throw new Error(`File size must be between 1 byte and ${limit / 1024 / 1024} MiB.`);
		const data = Buffer.alloc(size + 1);
		let offset = 0;
		while (offset < data.length) {
			ctx.signal.throwIfAborted();
			const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== size) throw new Error('Media changed. Select it again.');
		await check();
		const bytes = data.subarray(0, size);
		// 复用历史成品时核对将实际发送的字节。用户重新附加的文件仍按新附件授权。
		const expected = generated?.integrity;
		if (expected && (expected.bytes !== size || createHash('sha256').update(bytes).digest('hex') !== expected.sha256)) {
			throw new Error('Generated reference image changed. Check and attach it again.');
		}
		return { data: bytes, check };
	} finally { await file.close(); }
}

/** 生成与编辑合成一个工具：模型声明、参数校验和行为分类都从同一组分支定义推导。 */
function combinedMedia(
	name: typeof imageName | typeof videoName,
	mediaKind: 'image' | 'video',
	generate?: ConfiguredMediaBranch,
	edit?: ConfiguredMediaBranch,
): ToolDefinition | undefined {
	const branches = [generate, edit].filter((branch): branch is ConfiguredMediaBranch => Boolean(branch));
	if (!branches.length) return;
	const modelInputSchema = buildCombinedModelSchema(mediaKind, generate?.spec, edit?.spec);
	const description = combinedMediaDescription(mediaKind, generate?.spec, edit?.spec);
	const effects = combinedEffects(branches.map((branch) => branch.spec));
	const tool: ToolDefinition = defineTool({
		name, description, isReadOnly: false, effects,
		// 两个分支的同名参数可以有不同取值，由同一份分支定义按选定分支校验。
		...mediaBranchInput(mediaKind, generate?.spec, edit?.spec),
		modelInputSchema,
		outputSchema: mediaResult,
		render: renderMedia,
		resultError: 'media',
		asyncPreparation: true,
		classify(input) {
			const branch = input.generate ? generate! : edit!;
			return { effects: branchEffects(branch.spec, (input.generate ?? input.edit)!.source !== undefined) };
		},
		async prepare(input, ctx) {
			const branch = input.generate ? generate! : edit!;
			const args = (input.generate ?? input.edit)!;
			const operation = await branch.prepare(args, ctx, tool);
			return { ...operation, effects: branchEffects(branch.spec, args.source !== undefined) };
		},
	});
	return tool;
}

export function createMediaTools(options: {
	settings: ScribeSettings;
	secrets: ToolContext['app']['secretStorage'];
	fetcher: ArkFetch;
	recognize?: typeof recognizeSpeech;
	videos?: MediaVideoJobs;
	refreshRadiusLogin?: (signal: AbortSignal, check: () => void) => Promise<void>;
	conversations: Pick<ConversationStore, 'load'>;
}) {
	const { settings, secrets, fetcher, videos, conversations, recognize = recognizeSpeech, refreshRadiusLogin } = options;
	const configuredDeps = {
		settings, secrets, fetcher, videos, refreshRadiusLogin,
		loadMediaInput: (ctx: ToolContext, path: string, limit: number, reuseImage: boolean) => reuseImage
			? loadImageInput(ctx, path) : loadMediaInput(ctx, path, limit),
	};
	const configuredBranch = createConfiguredMediaBranches(configuredDeps);
	const configured = createConfiguredMediaTools(configuredDeps);

	async function loadImageInput(ctx: ToolContext, path: string) {
		let generated: GeneratedMediaRef | undefined;
		if (!ctx.subagentId && !ctx.task.request.refs.some((ref) => ref.path === path)) {
			const { conversationId, workspace } = ctx.task.request;
			const generic = workspace?.mode === 'directory';
			const history = await conversations.load(conversationId);
			const local = generic
				? relative(await realpath(ctx.vaultRoot ?? ctx.cwd), toolAbsolutePath(ctx.cwd, path)).split(sep).join('/') : path;
			for (const { state } of history.runs) {
				for (const { generatedMedia } of state.messages) {
					generated = generatedMedia?.find(media => isGeneratedMediaRef(media) && media.kind === 'image'
						// 无发布摘要的旧记录仅供预览，重新外发需要本轮的明确附件。
						&& media.integrity
						&& (!generic || isGeneratedMediaCachePath(media.path, conversationId))
						&& (media.path === path || media.path === local));
					if (generated) break;
				}
				if (generated) break;
			}
		}
		return loadMediaInput(ctx, path, MAX_IMAGE_BYTES, generated);
	}

	async function reference(value: string | undefined, ctx: ToolContext) {
		if (value === undefined) return;
		const path = nonEmptyText(value, 'referenceImage');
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
			const checked = ctx.checkAccess?.();
			if (!connection || connection.identity !== arkPlanConnection(settings, secrets)?.identity || selected !== JSON.stringify(config())
				|| !ctx.permissions.executionMode || (checked !== tool && !ctx.permissions.canCallTool(tool)) || !ctx.permissions.canSendOutbound()) {
				throw new Error('Generation service configuration or chat permissions have changed. Resubmit.');
			}
		};
		if (!connection) throw new Error('Link a dedicated API key for Volcengine Agent Plan in model settings.');
		check();
		const request = trackExternal(ctx, 'media', check);
		const outgoing = auditedMediaFetch(diagnosticFetch(fetcher, ctx.diagnosticOwner ?? ctx.task.request.conversationId, check),
			{ providerId: AGENT_PLAN_PROVIDER_ID, model, api, baseUrl: endpoint }, toolMediaScope(ctx), request.sent, request.responded);
		return { check, request, connection, fetch: authorizedArkFetch(outgoing, check) };
	}

	function imageBranch(model: string): ConfiguredMediaBranch {
		return {
			spec: {
				role: 'generate',
				mediaKind: 'image',
				model,
				source: { kind: 'image-file', required: false, field: 'referenceImage' },
				topOptions: {
					size: { type: 'string', description: 'Use 1K, 1.5K, 2K or pixel dimensions such as 2048x1024. For a preset, specify the aspect ratio in the prompt.' },
					format: { type: 'string', enum: IMAGE_FORMATS },
					background: { type: 'string', enum: imageBackgrounds(model, true), description: 'Transparency only. Describe background color, scene and style in the prompt.' },
				},
				writesFile: true,
			},
			async prepare(input, ctx, tool): Promise<ToolOperation<InferSchema<typeof mediaResult>>> {
				const config = imageConfig();
				if (!config) throw new Error('Add a supported image generation model first.');
				const guarded = guard(ctx, tool, () => [imageConfig(), settings.media?.imageDirectory], config.model, 'image', ARK_IMAGE_URL);
				const { prompt: value, source: referenceImage, ...overrides } = input;
				const description = prompt(typeof value === 'string' ? value : '', 'prompt', maxPrompt);
				if (description.includes(guarded.connection.key)) throw new Error('Prompts must not contain a service key.');
				const asset = await reference(typeof referenceImage === 'string' ? referenceImage : undefined, ctx);
				const parameters = toolMediaOptions(() => resolveImageOptions(config.model, config.imageDefaults, overrides, asset?.alpha));
				const output = destination(ctx, settings.media?.imageDirectory);
				await checkMediaDirectory(output);
				return approved(ctx, 'Approve image generation', ARK_IMAGE_URL, { model: config.model, prompt: description, ...parameters,
					referenceImage: asset?.path, directory: output.directory ?? 'Chat media cache' }, guarded.connection.identity, async () => {
					await asset?.check();
					await checkMediaDirectory(output);
					guarded.check();
					const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(180_000)]);
					const { bytes, extension, tokens } = await generateArkImage(guarded.fetch, guarded.connection.key, config.model,
						description, parameters, asset?.uri, signal, ctx.diagnosticOwner ?? ctx.task.request.conversationId, guarded.check);
					guarded.check();
					const media = await saveGeneratedMedia({ ...output, verify: guarded.check, request: guarded.request }, 'image', extension, bytes, signal);
					return { content: `Image generated and displayed in chat. File: ${await mediaResultPath(ctx, media)}${tokens === undefined ? '' : `. Generation usage: ${tokens} tokens`}.`, generatedMedia: [media] };
				});
			},
		};
	}

	function videoBranch(model: string): ConfiguredMediaBranch {
		return {
			spec: {
				role: 'generate',
				mediaKind: 'video',
				model,
				source: { kind: 'image-file', required: false, field: 'referenceImage' },
				topOptions: {
					resolution: { type: 'string', enum: videoResolutions(model) },
					ratio: { type: 'string', enum: VIDEO_RATIOS },
					duration: { type: 'integer', minimum: -1, maximum: videoDurationLimit(model), description: 'Duration in seconds. Use -1 for automatic duration or at least 4 seconds.' },
					generateAudio: { type: 'boolean', description: 'Generate audio with the video.' },
				},
				adapt(args) {
					if (typeof args.resolution === 'string') args.resolution = args.resolution.toLowerCase();
				},
				writesFile: true,
			},
			async prepare(input, ctx, tool): Promise<ToolOperation<InferSchema<typeof mediaResult>>> {
				const config = videoConfig();
				if (!videos || !ctx.toolCallId) throw new Error('Cannot create video generation job.');
				if (!config) throw new Error('Add a supported video generation model first.');
				const guarded = guard(ctx, tool, () => [videoConfig(), settings.media?.videoDirectory], config.model, 'video', ARK_VIDEO_URL);
				const { prompt: value, source: referenceImage, ...overrides } = input;
				const description = prompt(typeof value === 'string' ? value : '', 'prompt', maxPrompt);
				if (description.includes(guarded.connection.key)) throw new Error('Prompts must not contain a service key.');
				const asset = await reference(typeof referenceImage === 'string' ? referenceImage : undefined, ctx);
				const parameters = toolMediaOptions(() => resolveVideoOptions(config.model, config.videoDefaults, overrides, Boolean(asset)));
				const output = destination(ctx, settings.media?.videoDirectory);
				await checkMediaDirectory(output);
				const id = createHash('sha256').update(JSON.stringify([ctx.task.id, ctx.toolCallId])).digest('hex').slice(0, 32);
				const requestKey = createHash('sha256').update(JSON.stringify([ctx.task.id, config.model, description, parameters, asset?.uri])).digest('hex');
				const requested = [config.model, parameters.duration === undefined ? undefined : `${parameters.duration} seconds`, parameters.resolution, parameters.ratio].filter(Boolean).join(' · ');
				return approved(ctx, 'Approve video generation', ARK_VIDEO_URL, { model: config.model, prompt: description, ...parameters,
					referenceImage: asset?.path, directory: output.directory ?? 'Chat media cache' }, guarded.connection.identity, async () => {
					await asset?.check();
					await checkMediaDirectory(output);
					const job = await videos.submit({ ...output, callerModel: ctx.callerModel, request: guarded.request }, id, guarded.connection, config.model, description, parameters, asset?.uri, requested, ctx.signal, guarded.check, requestKey, ctx.recordRequest ? ctx.task.id : undefined);
					guarded.request.facts.videoJobId = job.id;
					return { content: videoToolError(job.error) ?? (job.state === 'ready' ? 'Video displayed in the original chat.' : 'Video generation submitted. Progress and results will appear in this message.'),
						...(job.id === id && { generatedVideoJobId: job.id }), isError: job.state === 'failed' || job.state === 'unknown' };
				});
			},
		};
	}

	function legacySynthesis(): ToolDefinition {
		const tool: ToolDefinition = defineTool({
			name: synthesizeName,
			description: 'Synthesize playable audio from the supplied text.',
			inputSchema: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string' } } },
			isReadOnly: false, effects: ['network', 'file-write'],
			outputSchema: savedMedia, render: renderMedia,
			resultError: 'media',
			asyncPreparation: true,
			reportUnknownFields: true,
			adaptLegacyInput: omitUnsetOptions,
			async prepare(input, ctx) {
				const config = legacy('speech-synthesis');
				if (!config) throw new Error('Add the corresponding speech model first.');
				const guarded = guard(ctx, tool, () => [mediaModelConfig(settings, 'speech-synthesis'), settings.media?.speechDirectory], config.model, 'speech-synthesis', ARK_TTS_URL);
				const text = prompt(input.text, 'text', ARK_MAX_SPEECH_TEXT_BYTES);
				if (text.includes(guarded.connection.key)) throw new Error('Speech synthesis accepts only the text to read aloud.');
				const voice = config.voice ?? DEFAULT_MEDIA_VOICE;
				const synthesis = toolMediaOptions(() => resolveSpeechSynthesisOptions(config.speechSynthesis));
				const output = destination(ctx, settings.media?.speechDirectory);
				await checkMediaDirectory(output);
				return approved(ctx, 'Approve speech synthesis', ARK_TTS_URL, { model: config.model, text, voice, ...synthesis, directory: output.directory ?? 'Chat media cache' },
					guarded.connection.identity, async () => {
						await checkMediaDirectory(output);
						const bytes = await synthesizeSpeech(guarded.fetch, guarded.connection.key, { text, voice, ...synthesis }, ctx.signal, guarded.check);
						guarded.check();
						const { format, sampleRate } = synthesis;
						const outputFormat = format === 'pcm' ? { extension: 'pcm' as const, sampleRate } : format === 'ogg_opus' ? 'ogg' : format;
						const media = await saveGeneratedMedia({ ...output, verify: guarded.check, request: guarded.request }, 'audio', outputFormat, bytes, ctx.signal);
						return { content: `Speech synthesized and available in the chat player. File: ${await mediaResultPath(ctx, media)}.`, generatedMedia: [media] };
					});
			},
		});
		return tool;
	}

	function legacyRecognition(): ToolDefinition {
		const tool: ToolDefinition = defineTool({
			name: transcribeName,
			description: 'Transcribe an audio file explicitly attached this turn.',
			inputSchema: { type: 'object', required: ['audioPath'], additionalProperties: false, properties: { audioPath: { type: 'string' } } },
			isReadOnly: false, effects: ['network', 'file-read'],
			...textOutput,
			resultError: 'media',
			asyncPreparation: true,
			reportUnknownFields: true,
			adaptLegacyInput: omitUnsetOptions,
			async prepare(input, ctx) {
				const config = legacy('speech-recognition');
				if (!config) throw new Error('Add the corresponding speech model first.');
				const guarded = guard(ctx, tool, () => [mediaModelConfig(settings, 'speech-recognition'), settings.media?.speechDirectory], config.model, 'speech-synthesis', ARK_TTS_URL);
				const path = nonEmptyText(input.audioPath, 'audioPath');
				const format = extname(path).slice(1).toLowerCase() as ArkSpeechAudioFormat;
				if (!['mp3', 'wav', 'ogg'].includes(format)) throw new Error('Speech recognition accepts only MP3, WAV or OGG files attached this turn.');
				const { data, check } = await loadMediaInput(ctx, path, ARK_MAX_ASR_BYTES);
				const recognition = toolMediaOptions(() => resolveSpeechRecognitionOptions(config.speechRecognition));
				return approved(ctx, 'Approve speech recognition', ARK_ASR_URL, { model: config.model, audioPath: path, format, bytes: data.length,
					...recognition }, guarded.connection.identity, async () => {
					await check();
					guarded.check();
					const { text, utterances } = await recognize(guarded.connection.key, { data, format, ...recognition }, ctx.signal, {
						beforeSend: guarded.check, beforeDispatch: guarded.check, onDispatch: guarded.request.sent, onResponse: guarded.request.responded,
						audit: mediaCapture(toolMediaScope(ctx, undefined, [{ kind: 'audio', path,
							fingerprint: createHash('sha256').update(data).digest('hex') }])),
							auditModel: { providerId: AGENT_PLAN_PROVIDER_ID, model: config.model } });
					guarded.request.responded();
					guarded.check();
					const segments = recognition.showUtterances ? utterances?.map(({ text, startMs, endMs }) => {
						const time = [startMs, endMs].filter((value) => value !== undefined).map(transcriptTime).join(' – ');
						return time ? `[${time}] ${text}` : text;
					}) : undefined;
					return `Audio transcript (source text)\n\n${text}${segments?.length ? '\n\nSegments\n\n' + segments.join('\n') : ''}`;
				});
			},
		});
		return tool;
	}

	return registerModule('media', () => {
		const ark = arkPlanConnection(settings, secrets);
		const image = ark && imageConfig();
		const video = ark && videoConfig();
		const synthesize = configured('speech-synthesis');
		const transcribe = configured('speech-recognition');
		return [combinedMedia(imageName, 'image', image ? imageBranch(image.model) : configuredBranch('image'), configuredBranch('image-edit')),
		combinedMedia(videoName, 'video', video && videos ? videoBranch(video.model) : configuredBranch('video'), configuredBranch('video-edit')),
		synthesize ?? (ark && legacy('speech-synthesis') ? legacySynthesis() : undefined),
		transcribe ?? (ark && legacy('speech-recognition') ? legacyRecognition() : undefined)]
			.filter((tool): tool is ToolDefinition => tool !== undefined);
	}, {
		accepts: name => [imageName, videoName, synthesizeName, transcribeName].includes(name),
		configuration(name) {
			const kind = name === imageName ? 'image' : name === videoName ? 'video'
				: name === synthesizeName ? 'speech-synthesis' : 'speech-recognition';
			const selection = selectedMedia(settings, kind);
			const edit = kind === 'image' || kind === 'video' ? selectedMedia(settings, `${kind}-edit`) : undefined;
			const directory = kind === 'image' ? settings.media?.imageDirectory : kind === 'video' ? settings.media?.videoDirectory : settings.media?.speechDirectory;
			return [directory, ...[selection, edit].map(item => item && [item, settings.modelOverrides[item.providerId]?.[item.model]])];
		},
	});
}
