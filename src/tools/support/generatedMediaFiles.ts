import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { GENERATED_MEDIA_CACHE_PREFIX, isGeneratedMediaRef, scribeConversationPaths } from '../../orchestration/storage/paths';
import { normalizeMediaDirectory } from '../../orchestration/settings/mediaSettings';
import { withinWorkspace } from '../../orchestration/workspace';
import type { GeneratedMediaRef, ToolContext } from '../../types';
import type { trackExternal } from './completion';
import { hasFileErrorCode } from './pathUtils';
import { createSpillDirectory } from './resultSpill';
import type { MediaExtension } from '../../communication/mediaApi';
import type { MediaOutput } from '../../communication/mediaApi';
import { boundedMedia } from '../../communication/arkVisual';
import { openRemoteMedia } from './remoteImage';

export interface MediaDestination {
	callerModel?: ToolContext['callerModel'];
	verify?: () => void;
	request?: ReturnType<typeof trackExternal>;
	cwd: string;
	conversationId: string;
	subagentId?: string;
	directory?: string;
	configDir: string;
}

export async function mediaResultPath(ctx: ToolContext, media: GeneratedMediaRef): Promise<string> {
	if (ctx.task.request.workspace?.mode !== 'directory') return media.path;
	const absolute = join(await realpath(ctx.vaultRoot ?? ctx.cwd), media.path);
	return withinWorkspace(ctx.cwd, absolute) ? relative(ctx.cwd, absolute).split(sep).join('/') : absolute;
}

export async function publishMediaOutput(destination: MediaDestination, kind: GeneratedMediaRef['kind'], output: MediaOutput,
	signal: AbortSignal, beforePublish?: (media: GeneratedMediaRef) => Promise<void>): Promise<GeneratedMediaRef> {
	const limit = kind === 'video' ? 200 * 1024 * 1024 : 32 * 1024 * 1024;
	const format = output.extension === 'pcm'
		? { extension: 'pcm' as const, sampleRate: 'sampleRate' in output ? output.sampleRate ?? 0 : 0 } : output.extension;
	if ('bytes' in output) {
		if (!output.bytes.length || output.bytes.length > limit) throw new Error('Invalid media file size returned by service.');
		return saveGeneratedMedia(destination, kind, format, output.bytes, signal, beforePublish);
	}
	const url = URL.parse(output.url);
	if (url?.protocol !== 'https:') throw new Error('No valid HTTPS download URL returned.');
	destination.verify?.();
	const { body, length } = await openRemoteMedia(url, signal, kind, false, undefined, undefined, destination.verify);
	if (length > limit) {
		await body.cancel();
		throw new Error('Generated media exceeds local storage size limit.');
	}
	return saveGeneratedMedia(destination, kind, format, boundedMedia(body, limit, signal), signal, beforePublish);
}

export async function checkMediaDirectory({ cwd, directory, configDir, verify }: MediaDestination, create = false) {
	const selected = directory ? normalizeMediaDirectory(directory) : '';
	if (!selected) return;
	const config = configDir.replace(/\\/gu, '/').toLowerCase();
	if (config && (selected.toLowerCase() === config || selected.toLowerCase().startsWith(config + '/'))) {
		throw new Error('Select an attachment directory in the vault.');
	}
	let path = await realpath(cwd);
	for (const part of selected.split('/')) {
		path = join(path, part);
		let item = await lstat(path).catch((error: unknown) => {
			if (!hasFileErrorCode(error, 'ENOENT')) throw error;
			return undefined;
		});
		if (!item) {
			if (!create) return path;
			verify?.();
			await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
				if (!hasFileErrorCode(error, 'EEXIST')) throw error;
			});
			item = await lstat(path);
		}
		if (!item.isDirectory() || await realpath(path) !== path) throw new Error('Media directory contains a file or symlink. Choose another directory.');
	}
	return path;
}

export async function saveGeneratedMedia(destination: MediaDestination, kind: GeneratedMediaRef['kind'],
	format: Exclude<MediaExtension, 'pcm'> | { extension: 'pcm'; sampleRate: number },
	bytes: Uint8Array | AsyncIterable<Uint8Array>, signal: AbortSignal,
	beforePublish?: (media: GeneratedMediaRef) => Promise<void>): Promise<GeneratedMediaRef> {
	signal.throwIfAborted();
	const root = await realpath(destination.cwd);
	const custom = await checkMediaDirectory(destination, true);
	destination.verify?.();
	const stage = custom ? await mkdtemp(join(custom, '.scribe-media-')) : createSpillDirectory({
		cacheDirectory: scribeConversationPaths(destination.cwd).conversations,
		conversationId: destination.conversationId, subagentId: destination.subagentId,
	}, GENERATED_MEDIA_CACHE_PREFIX);
	if (!stage) throw new Error('Cannot create generated media cache.');
	const partial = join(stage, 'partial');
	const name = kind === 'audio' ? 'speech' : kind;
	const extension = typeof format === 'string' ? format : format.extension;
	const target = custom ? join(custom, `${name}-${randomUUID()}.${extension}`) : join(stage, `${name}.${extension}`);
	const media: GeneratedMediaRef = { kind, path: relative(root, target).split(sep).join('/'),
		...(typeof format !== 'string' && { sampleRate: format.sampleRate }) };
	let saved = false;
	try {
		if (await realpath(stage) !== stage) throw new Error('Media directory moved.');
		const hash = createHash('sha256');
		const header = kind === 'video' ? Buffer.alloc(8) : undefined;
		let size = 0;
		async function* measured() {
			for await (const chunk of bytes instanceof Uint8Array ? [bytes] : bytes) {
				if (header && size < header.length) header.set(chunk.subarray(0, header.length - size), size);
				hash.update(chunk);
				size += chunk.length;
				yield chunk;
			}
		}
		await pipeline(measured(), createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal });
		if (header && (size < 8 || header.toString('ascii', 4) !== 'ftyp')) throw new Error('Service did not return a playable MP4.');
		media.integrity = { bytes: size, sha256: hash.digest('hex') };
		if (!isGeneratedMediaRef(media)) throw new Error('Invalid media format or path.');
		await beforePublish?.(media);
		if (await realpath(stage) !== stage || (custom && await checkMediaDirectory(destination) !== custom)) {
			throw new Error('Media directory moved.');
		}
		signal.throwIfAborted();
		destination.verify?.();
		await rename(partial, target);
		saved = true;
		destination.request?.saved(media);
		return media;
	} finally {
		if (await realpath(stage).catch(() => undefined) === stage) {
			await rm(custom || !saved ? stage : partial, { recursive: Boolean(custom || !saved), force: true }).catch(() => {});
		}
	}
}
