import { videoToolError } from '../../orchestration/videoNotices';
import { auditedMediaFetch, toolMediaScope } from '../../communication/mediaRequestAudit';
import { checkOutbound } from '../toolErrors';
import { diagnosticFetch } from '../../communication/nodeFetch';
import { createHash } from 'node:crypto';
import type { Buffer } from 'node:buffer';
import { basename, extname } from 'node:path';
import { mediaFields, mediaOptions, type MediaAdapter, type MediaCall, type MediaField, type MediaOperation } from '../../communication/mediaApi';
import type { ArkFetch } from '../../communication/arkVisual';
import { mediaAdapter } from '../../communication/mediaRegistry';
import { videoMime } from '../../communication/modelVideo';
import { mediaInstruction } from '../../orchestration/context/videoAttachments';
import { guardedMediaFetch, mediaConnection } from '../../orchestration/settings/mediaConnection';
import { selectedMedia } from '../../orchestration/settings/mediaSettings';
import type { MediaVideoJobs } from '../../orchestration/mediaVideoJobs';
import type { ScribeSettings, ToolContext, ToolDefinition } from '../../types';
import { defineTool, isPlainObject, omitUnsetOptions, type InferSchema, type ToolOperation } from '../defineTool';
import { mediaResult, renderMedia } from './mediaResults';
import {
	adapterSourceSpec, branchEffects, buildStandaloneMediaSchema, missingRequiredParameterKeys,
	type MediaBranchSpec, type MediaSourceSpec,
} from './mediaDeclarations';
import { legacyCall } from '../toolCompatibility';
import { nonEmptyText } from '../support/toolInput';
import { imageContent, MAX_IMAGE_BYTES } from '../support/imageData';
import { trackExternal } from '../support/completion';
import { checkMediaDirectory, mediaResultPath, publishMediaOutput } from '../support/generatedMediaFiles';
import { publicImageUrl } from '../support/remoteImage';

export type VisualMediaOperation = 'image' | 'image-edit' | 'video' | 'video-edit';

export interface ConfiguredMediaBranch {
	readonly spec: MediaBranchSpec;
	readonly prepare: (
		args: Readonly<Record<string, unknown>>,
		ctx: ToolContext,
		tool: ToolDefinition,
	) => Promise<ToolOperation<InferSchema<typeof mediaResult>>>;
}

export interface ConfiguredMediaDeps {
	settings: ScribeSettings;
	secrets: ToolContext['app']['secretStorage'];
	fetcher: ArkFetch;
	videos?: MediaVideoJobs;
	loadMediaInput: (ctx: ToolContext, path: string, limit: number, reuseImage: boolean) => Promise<{ data: Buffer; check: () => Promise<void> }>;
	refreshRadiusLogin?: (signal: AbortSignal, check: () => void) => Promise<void>;
}

const toolNames: Record<MediaOperation, string> = {
	image: 'GenerateImage', 'image-edit': 'EditImage', video: 'GenerateVideo', 'video-edit': 'EditVideo',
	'speech-synthesis': 'SynthesizeSpeech', 'speech-recognition': 'TranscribeSpeech',
};
const descriptions: Record<MediaOperation, string> = {
	image: 'Generate an image from a prompt.',
	'image-edit': 'Edit a single image explicitly supplied by the user according to the prompt and return a new image.',
	video: 'Generate a video from a prompt. Progress is checked automatically.',
	'video-edit': 'Edit an existing video explicitly supplied by the user according to the prompt. Progress is checked automatically.',
	'speech-synthesis': 'Synthesize playable audio from the supplied text.',
	'speech-recognition': 'Transcribe an audio file explicitly attached this turn.',
};
const approvalTitles: Record<MediaOperation, string> = {
	image: 'Approve image generation from the prompt',
	'image-edit': 'Approve editing a user-supplied source image and returning a new image',
	video: 'Approve video generation from the prompt',
	'video-edit': 'Approve editing the user-supplied video',
	'speech-synthesis': 'Approve speech synthesis from text',
	'speech-recognition': 'Approve transcription of audio attached this turn',
};
const audioTypes: Readonly<Record<string, string>> = {
	'.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
	'.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.webm': 'audio/webm',
};

interface ResolvedMediaOperation {
	readonly operation: MediaOperation;
	readonly providerId: string;
	readonly model: string;
	readonly adapter: MediaAdapter;
	readonly route: { providerId: string; model: string; operation: MediaOperation };
	readonly fields: readonly MediaField[];
	readonly source: MediaSourceSpec;
	readonly promptKey: 'prompt' | 'text' | undefined;
	readonly requiredParameterKeys: readonly string[];
	readonly writesFile: boolean;
}

function resolveConfiguredOperation(deps: ConfiguredMediaDeps, operation: MediaOperation): ResolvedMediaOperation | undefined {
	const { settings, secrets, videos, refreshRadiusLogin } = deps;
	const selection = selectedMedia(settings, operation);
	if (!selection) return;
	const { providerId, model } = selection;
	const adapter = mediaAdapter(providerId, model, operation);
	if (!adapter || !settings.communication.credentialIds[providerId] || (adapter.poll && !videos)) return;
	const route = { providerId, model, operation };
	try { if (!mediaConnection(settings, secrets, route, adapter, Boolean(refreshRadiusLogin))) return; }
	catch { return undefined; }
	const fields = mediaFields(adapter, model);
	const source = adapterSourceSpec(adapter);
	const saved = settings.modelOverrides[providerId]?.[model]?.mediaOptions?.[operation];
	const requiredParameterKeys = missingRequiredParameterKeys(fields, saved);
	const promptKey = operation === 'speech-recognition' ? undefined : operation === 'speech-synthesis' ? 'text' : 'prompt';
	return {
		operation, providerId, model, adapter, route, fields, source, promptKey, requiredParameterKeys,
		writesFile: operation !== 'speech-recognition',
	};
}

async function prepareConfiguredOperation(
	deps: ConfiguredMediaDeps,
	resolved: ResolvedMediaOperation,
	args: Readonly<Record<string, unknown>>,
	ctx: ToolContext,
	tool: ToolDefinition,
	sourceKey: string | undefined,
): Promise<ToolOperation<InferSchema<typeof mediaResult>>> {
	const { settings, secrets, fetcher, videos, loadMediaInput, refreshRadiusLogin } = deps;
	const { operation, providerId, model, adapter, route, fields, source, promptKey, writesFile } = resolved;
	if (providerId === 'radius' && refreshRadiusLogin && ctx.permissions.canCallTool(tool) && ctx.permissions.canSendOutbound()
		&& !mediaConnection(settings, secrets, route, adapter) && mediaConnection(settings, secrets, route, adapter, true)) {
		const verify = () => {
			checkOutbound(ctx);
			const current = selectedMedia(settings, operation);
			if (current?.providerId !== providerId || current.model !== model || !ctx.permissions.canCallTool(tool)) {
				throw new Error('Media connection or permissions changed.');
			}
		};
		verify();
		await refreshRadiusLogin(ctx.signal, verify);
	}
	const connection = mediaConnection(settings, secrets, route, adapter);
	if (!connection) throw new Error('Link a valid API key for the selected media service.');
	const info = settings.modelOverrides[providerId]?.[model]?.mediaOptions?.[operation];
	const savedOptions = JSON.stringify(info);
	const options = mediaOptions(fields, info, args.parameters);
	const promptText = promptKey ? nonEmptyText(typeof args[promptKey] === 'string' ? args[promptKey] : undefined, promptKey) : '';
	const rawSource = sourceKey ? args[sourceKey] : undefined;
	const path = sourceKey && rawSource !== undefined
		? nonEmptyText(typeof rawSource === 'string' ? rawSource : undefined, sourceKey) : undefined;
	if (source.required && !path) throw new Error('Attach the source material.');
	if (promptText.includes('\0') || JSON.stringify([promptText, path, options]).includes(connection.key)) {
		throw new Error('Invalid media parameters or embedded service key.');
	}
	let asset: MediaCall['source'];
	let sourceUrl: string | undefined;
	let checkAsset: (() => Promise<void>) | undefined;
	if (path && source.kind.endsWith('-url')) {
		const url = publicImageUrl(path);
		const authorized = [...mediaInstruction(ctx.task.request).matchAll(/https:\/\/[^\s<>\])"'，。]+/gu)]
			.some(([candidate]) => URL.parse(candidate)?.href === URL.parse(path)?.href);
		if (url.protocol !== 'https:' || !authorized) throw new Error('Explicitly provide the public HTTPS source URL in this turn.');
		sourceUrl = url.href;
	} else if (path) {
		const image = adapter.input === 'image';
		// 仅开放声明允许的历史图片来源，视频文件、语音和外部 URL 不继承图片资格。
		const reuseImage = image && (ctx.task.request.workspace?.mode === 'directory'
			|| operation === 'image-edit' || (operation === 'image' && !source.required));
		const { data, check } = await loadMediaInput(ctx, path, image ? MAX_IMAGE_BYTES : 32 * 1024 * 1024, reuseImage);
		const mimeType = adapter.input === 'image' ? imageContent(data).mimeType
			: adapter.input === 'video' ? videoMime(path) : audioTypes[extname(path).toLowerCase()];
		if (!mimeType) throw new Error('Invalid media file type.');
		asset = { bytes: data, mimeType, filename: basename(path) };
		checkAsset = check;
	}
	const directoryField = operation.startsWith('image') ? 'imageDirectory'
		: operation.startsWith('video') ? 'videoDirectory' : 'speechDirectory';
	const directory = settings.media?.[directoryField];
	const destination = { cwd: ctx.vaultRoot ?? ctx.cwd, configDir: ctx.app.vault.configDir,
		conversationId: ctx.task.request.conversationId, subagentId: ctx.subagentId, directory: ctx.task.request.workspace?.mode === 'directory' ? undefined : directory };
	const confirm = () => {
		ctx.signal.throwIfAborted();
		const checked = ctx.checkAccess?.();
		const current = selectedMedia(settings, operation);
		if (!ctx.permissions.executionMode || (checked !== tool && !ctx.permissions.canCallTool(tool)) || !ctx.permissions.canSendOutbound()
			|| current?.providerId !== providerId || current.model !== model
			|| settings.media?.[directoryField] !== directory
			|| JSON.stringify(settings.modelOverrides[providerId]?.[model]?.mediaOptions?.[operation]) !== savedOptions
			|| mediaConnection(settings, secrets, route, adapter)?.identity !== connection.identity) {
			throw new Error('Media settings or chat permissions changed. Resubmit.');
		}
	};
	confirm();
	const request = trackExternal(ctx, 'media', confirm);
	if (writesFile) await checkMediaDirectory(destination);
	const run = async (): Promise<InferSchema<typeof mediaResult>> => {
		await checkAsset?.();
		if (writesFile) await checkMediaDirectory(destination);
		confirm();
		const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(adapter.poll ? 60_000 : 180_000)]);
		const jobId = adapter.poll && ctx.toolCallId
			? createHash('sha256').update(JSON.stringify([ctx.task.id, ctx.toolCallId])).digest('hex').slice(0, 32) : undefined;
		const inputPath = path ?? sourceUrl;
		const inputKind = operation === 'speech-recognition' ? 'audio' : adapter.input?.startsWith('video') ? 'video' : 'image';
		const scope = toolMediaScope(ctx, jobId, inputPath ? [{ path: inputPath, kind: inputKind,
			fingerprint: asset && createHash('sha256').update(asset.bytes).digest('hex') }] : undefined);
		const outgoing = auditedMediaFetch(diagnosticFetch(fetcher, ctx.diagnosticOwner ?? ctx.task.request.conversationId, confirm),
			{ providerId, model, api: operation, baseUrl: connection.baseUrl ?? connection.endpoint }, scope, request.sent, request.responded);
		const call: MediaCall = { ...connection, model, prompt: promptText, source: asset, sourceUrl,
			fetch: guardedMediaFetch(outgoing, connection.endpoint, confirm), signal, options };
		if (adapter.poll && videos) {
			if (!jobId) throw new Error('Could not create video job.');
			const id = jobId;
			const requestKey = createHash('sha256').update(JSON.stringify([ctx.task.id, route, promptText, options, path]))
				.update(asset?.bytes ?? '').digest('hex');
			const job = await videos.submitExternal({ ...destination, callerModel: ctx.callerModel, request }, id, connection, route, ctx.signal, confirm, requestKey, async () => {
				const result = await adapter.run(call);
				if (!('id' in result)) throw new Error('Provider returned no video job ID.');
				return result.id;
			}, () => request.facts.state !== 'not-sent', ctx.recordRequest ? ctx.task.id : undefined);
			request.facts.videoJobId = job.id;
			return { content: videoToolError(job.error) ?? 'Video job submitted. Progress and results will appear in the original chat.',
				generatedVideoJobId: job.id, isError: job.state === 'failed' || job.state === 'unknown' };
		}
		const result = await adapter.run(call);
		confirm();
		if ('text' in result) {
			const text = result.text.replaceAll(connection.key, '[redacted key]').trim();
			if (!text) throw new Error('No transcript returned.');
			return `Audio transcript (source text)\n\n${text}`;
		}
		if ('id' in result) throw new Error('This media connection cannot query jobs.');
		const kind = operation.startsWith('image') ? 'image' : operation.startsWith('video') ? 'video' : 'audio';
		const media = await publishMediaOutput({ ...destination, verify: confirm, request }, kind, result, signal);
		return { content: `Media saved and shown in the chat. File: ${await mediaResultPath(ctx, media)}.`, generatedMedia: [media] };
	};
	const safeRun = async (): Promise<InferSchema<typeof mediaResult>> => {
		try { return await run(); }
		catch (error) {
			ctx.signal.throwIfAborted();
			const message = error instanceof Error ? error.message.replaceAll(connection.key, '[redacted key]') : 'Media operation failed.';
			throw new Error(message.slice(0, 480));
		}
	};
	const effects = branchEffects({ source, writesFile }, path !== undefined);
	return ctx.permissions.executionMode === 'full-access' ? { independent: true, effects, run: safeRun } : {
		approval: { kind: 'media', title: approvalTitles[operation], target: connection.endpoint,
			after: JSON.stringify({ model, prompt: promptText, ...options, source: path, directory: destination.directory ?? 'Chat media cache' }, null, 2),
			reason: `The prompt and listed materials will be sent to ${settings.communication.providerNames[providerId] ?? providerId} and may consume quota.` },
		approvalIdentity: connection.identity, effects, run: safeRun,
	};
}

export function createConfiguredMediaBranches(deps: ConfiguredMediaDeps) {
	return (operation: VisualMediaOperation): ConfiguredMediaBranch | undefined => {
		const resolved = resolveConfiguredOperation(deps, operation);
		if (!resolved) return;
		const spec: MediaBranchSpec = {
			role: operation.endsWith('-edit') ? 'edit' : 'generate',
			mediaKind: operation.startsWith('image') ? 'image' : 'video',
			model: resolved.model,
			source: resolved.source,
			parameterFields: resolved.fields,
			requiredParameterKeys: resolved.requiredParameterKeys,
			writesFile: resolved.writesFile,
		};
		return {
			spec,
			prepare: (args, ctx, tool) => prepareConfiguredOperation(deps, resolved, args, ctx, tool, resolved.source.kind === 'none' ? undefined : 'source'),
		};
	};
}

export function createConfiguredMediaTools(deps: ConfiguredMediaDeps) {
	return (operation: MediaOperation): ToolDefinition | undefined => {
		const resolved = resolveConfiguredOperation(deps, operation);
		if (!resolved) return;
		const { model, fields, source, promptKey, requiredParameterKeys, writesFile } = resolved;
		const schema = buildStandaloneMediaSchema(operation, source, fields, requiredParameterKeys);
		const fieldKeys = fields.map((field) => field.key);
		const effects = branchEffects({ source, writesFile });
		const tool: ToolDefinition = defineTool({
			name: toolNames[operation], description: `${descriptions[operation]} Uses ${model}.`,
			inputSchema: schema,
			isReadOnly: false, effects,
			outputSchema: mediaResult, render: renderMedia, resultError: 'media',
			asyncPreparation: true,
			reportUnknownFields: true,
			adaptLegacyInput(raw, keys, origin) {
				const args = legacyCall(origin) ? omitUnsetOptions(raw, keys) : { ...raw };
				if (promptKey && typeof args[promptKey] === 'string') args[promptKey] = args[promptKey].trim();
				if (legacyCall(origin) && isPlainObject(args.parameters) && fieldKeys.length > 0) {
					args.parameters = omitUnsetOptions(args.parameters, fieldKeys);
				}
				return args;
			},
			classify(args) {
				const record = args as Readonly<Record<string, unknown>>;
				const hasSource = source.field !== undefined && typeof record[source.field] === 'string' && record[source.field] !== '';
				return { effects: branchEffects({ source, writesFile }, hasSource) };
			},
			fieldError(field, _property, rules) {
				if (field === 'parameters') {
					if (rules.some((rule) => rule.endsWith('/additionalProperties'))) return 'Unsupported parameters for this model and operation.';
					if (rules.some((rule) => rule.endsWith('/required'))) return 'Configure required media parameters.';
					return 'Invalid media parameter value.';
				}
				if (field === source.field && source.required) return 'Attach the source material.';
				return `${field} must be nonempty text.`;
			},
			prepare: (args, ctx) => prepareConfiguredOperation(deps, resolved, args as Readonly<Record<string, unknown>>, ctx, tool, source.field),
		});
		return tool;
	};
}
