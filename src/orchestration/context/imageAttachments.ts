import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isAbsolute, posix } from 'node:path';
import type { App } from 'obsidian';
import type { ImageContent } from '@earendil-works/pi-ai';
import { videoMime } from '../../communication/modelVideo';
import { mediaInstruction } from './videoAttachments';
import type { ImageReference, Message, ModelRequest, RunContext, TaskRequest, ToolContext } from '../../types';
import { isImageFile, MAX_IMAGES, MAX_REQUEST_IMAGE_BYTES, readCachedImage, readImageFile } from '../../tools/support/imageData';
import { isSensitiveFile } from '../../tools/support/fileBackups';
import { authorizedLineRange, normalizeVaultRelativePath, resolveToolPath } from '../../tools/support/pathUtils';
import { publicImageUrl, readRemoteImage } from '../../tools/support/remoteImage';
import type { SavedImageCredential, SavedImageSource } from './contextDelivery';

export function userImageReferences({ refs, instruction, imageSourcePath, imageLinkEnd, subagentCallerTaskId, workspace }: Pick<
	TaskRequest, 'refs' | 'instruction' | 'imageSourcePath' | 'imageLinkEnd' | 'subagentCallerTaskId' | 'workspace'
>): ImageReference[] {
	if (subagentCallerTaskId) return [];
	const images = new Map<string, ImageReference>();
	const add = (reference: ImageReference) => images.set(reference.path, images.get(reference.path) ?? reference);
	for (const { path, kind, lines, pastedImage, editorText } of refs) {
		if (!editorText && kind !== 'folder' && !lines && isImageFile(path)) add({ kind: pastedImage ? 'pasted' : 'file', path });
	}
	const links: { offset: number; path: string; explicitImage?: boolean }[] = [];
	const addLink = (value: string, explicitImage = false) => {
		const path = value.trim();
		const url = URL.parse(path);
		if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
			if (isImageFile(url.pathname) || (explicitImage && !videoMime(url.pathname))) add({ kind: 'url', path: url.href });
		} else if (workspace?.mode !== 'directory' && url?.protocol === 'obsidian:' && url.hostname === 'open') {
			if (isImageFile(url.searchParams.get('file') ?? '')) add({ kind: 'vault-link', path: url.href, sourcePath: imageSourcePath });
		} else if (workspace?.mode !== 'directory' && !url && isImageFile(path.split('#', 1)[0] ?? '')) {
			add({ kind: 'vault-link', path, sourcePath: imageSourcePath });
		}
	};
	const text = mediaInstruction({ instruction, imageLinkEnd })
		.replace(/!?\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/gu, (match, path: string, offset: number) => {
			links.push({ path, offset });
			return ' '.repeat(match.length);
		})
		.replace(/(!?)\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|((?:\\.|[^()\s]|\([^()\n]*\))+))\s*(?:["'][^"'\n]*["']\s*)?\)/gu,
			(match, mark: string, angled: string | undefined, path: string, offset: number) => {
				links.push({ path: (angled ?? path).replace(/\\([()])/gu, '$1'), offset, explicitImage: mark === '!' });
				return ' '.repeat(match.length);
			});
	for (const match of text.matchAll(/(?:https?|obsidian):\/\/[^\s<>"'\x60[\]]+/giu)) {
		links.push({ path: match[0].replace(/[。，、；！？）》),;!?.]+$/gu, ''), offset: match.index });
	}
	for (const { path, explicitImage } of links.sort((a, b) => a.offset - b.offset)) addLink(path, explicitImage);
	return [...images.values()].slice(0, MAX_IMAGES + 1);
}

function vaultLink(app: App | undefined, link: string, sourcePath: string): string | undefined {
	const uri = URL.parse(link);
	if (uri?.protocol === 'obsidian:') {
		const vault = uri.searchParams.get('vault');
		if (vault && vault !== app?.vault.getName()) throw new Error('只能读取当前笔记库中的图片。');
		return normalizeVaultRelativePath(uri.searchParams.get('file') ?? '');
	}
	const raw = link.split('#', 1)[0]!;
	let path = raw;
	try { path = decodeURIComponent(raw); } catch { /* Literal percent signs are valid in vault paths. */ }
	if (isAbsolute(path) || path.includes('\\')) return;
	const linked = app?.metadataCache?.getFirstLinkpathDest(path, sourcePath);
	if (linked) return normalizeVaultRelativePath(linked.path);
	return normalizeVaultRelativePath(path.startsWith('./') || path.startsWith('../')
		? posix.join(posix.dirname(sourcePath), path) : path);
}

/** 当前任务里一条消息的原始位置：决定图片凭据绑定到哪一条提问或回执。 */
export interface ImageMessageBinding {
	messageIndex: number;
	role: 'user' | 'tool';
	anchor?: string;
	toolCallId?: string;
	toolName?: string;
}

/** 实际加载选入一张图片时交给交付记录回调的数据；不包含图片字节。 */
export interface DeliveredImageInput {
	binding: ImageMessageBinding;
	imageIndex: number;
	ref: ImageReference;
	fingerprint: string;
	resolvedPath: string;
	source: SavedImageSource;
}

export interface ImageAttachmentOptions {
	/** 当前任务请求消息下标到原始任务消息位置的绑定。 */
	bindings?: ReadonlyMap<ImageReference[], ImageMessageBinding>;
	/** 当前工具是否仍按当前权限可用。 */
	toolAllowed?: (toolName: string) => boolean;
	onDelivered?: (entry: DeliveredImageInput) => void;
	/** 图片加载结束（真实模型通道在派发前完成，测试夹具可能在派发后调用）。 */
	onLoadFinished?: () => Promise<void> | void;
	/** 本次请求实际选入的历史图片登记表；发送前按当前权限与来源再次复核。 */
	replaySelections?: ImageReplaySelections;
}

/** 本次请求实际加载选入的一张历史图片（只记路径与指纹，不保留字节）。 */
export interface SelectedReplayImage {
	credential: SavedImageCredential;
	ref: ImageReference;
	refIndex: number;
	fingerprint: string;
	path: string;
}

/** 按请求隔离的最终复核登记表：每次加载重新登记，仅包含真正选入的图片。 */
export interface ImageReplaySelections {
	entries: SelectedReplayImage[];
}

export interface ImageAttachments {
	(ctx: RunContext, messages: Message[], current: Message[], options?: ImageAttachmentOptions): ModelRequest['images'];
	/** 真正派发前按当下接收方/工作区、工具权限、原路径及原件/缓存指纹复核本次选入的历史图片。 */
	revalidateSelected: (ctx: RunContext, selections: readonly SelectedReplayImage[],
		toolAllowed?: (toolName: string) => boolean, signal?: AbortSignal) => Promise<boolean>;
}

const hashBytes = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const hashImage = (image: ImageContent) => hashBytes(Buffer.from(image.data, 'base64'));

/** 按原始引用生成可复核来源：文件引用记录请求路径与解析位置，粘贴/工具缓存记录会话缓存路径；远程不回放。 */
function sourceOf(ref: ImageReference, loadedPath: string): SavedImageSource {
	if (ref.kind === 'url') return { kind: 'url', path: ref.path };
	if (ref.kind === 'pasted') return { kind: 'cache', path: ref.path };
	if (ref.kind === 'tool') return ref.source ?? { kind: 'cache', path: ref.path };
	return { kind: 'file', path: ref.path, resolved: loadedPath };
}

export function createImageAttachments(app?: App, fetchRemote = readRemoteImage): ImageAttachments {
	const remoteCache = new WeakMap<RunContext['task'], Map<string, ImageContent>>();
	const attachments = ((ctx, messages, current, options = {}): ModelRequest['images'] => {
		const active = new Set(current.map(({ imageRefs }) => imageRefs).filter(Boolean));
		interface SelectedImage {
			role: 'user' | 'tool';
			refs: { ref: ImageReference; refIndex: number }[];
			index: number;
			replay: boolean;
		}
		const selected: SelectedImage[] = messages.flatMap((message, index): SelectedImage[] => {
			const { role, imageRefs } = message;
			if (!imageRefs?.length || (role !== 'user' && role !== 'tool')) return [];
			const isActive = active.has(imageRefs);
			if (isActive) {
				return [{ role, refs: imageRefs.map((ref, refIndex) => ({ ref, refIndex })), index, replay: false }];
			}
			// 历史图片只回放已登记且已实际加载选入的凭据；远程图片与旧记录缺凭据都不回放。
			const refs = imageRefs.flatMap((ref, refIndex) => ref.replayCredential && ref.kind !== 'url'
				? [{ ref, refIndex }] : []);
			return refs.length ? [{ role, refs, index, replay: true }] : [];
		});
		if (!selected.length) return;
		const user = selected.filter(({ role, replay }) => role === 'user' && !replay);
		const tool = selected.filter(({ role, replay }) => role === 'tool' && !replay).reverse();
		const replayUser = selected.filter(({ role, replay }) => role === 'user' && replay);
		const replayTool = selected.filter(({ role, replay }) => role === 'tool' && replay).reverse();
		return {
			required: user.length > 0,
			references: new Map(selected.map(({ index, refs }) => [index, refs.map(({ ref }) => ref)])),
			async load(signal, onAsset) {
				if (user.reduce((sum, { refs }) => sum + refs.length, 0) > MAX_IMAGES) {
					throw new Error('一次模型请求最多发送 12 张图片。');
				}
				const output = new Map<number, ImageContent[]>();
				const loaded = new Map<string, { image: ImageContent; path: string }>();
				let available = MAX_REQUEST_IMAGE_BYTES;
				let count = 0;
				// 本轮图片先占用配额；历史图片只使用剩余额度，绝不挤掉本轮图片。
				for (const { role, refs, index, replay } of [...user, ...tool, ...replayUser, ...replayTool]) {
					const images: ImageContent[] = [];
					for (const { ref, refIndex } of refs) {
						signal.throwIfAborted();
						if (role === 'tool' && (ref.kind !== 'tool' || count >= MAX_IMAGES || available <= 0)) continue;
						if (replay && (count >= MAX_IMAGES || available <= 0 || ref.kind === 'url')) continue;
						try {
							const key = JSON.stringify([ref.kind, ref.path, 'sourcePath' in ref ? ref.sourcePath : undefined]);
							const input = loaded.get(key) ?? await loadImage(ctx, ref, signal);
							const { image, path } = input;
							const fingerprint = hashImage(image);
							const credential = replay ? ref.replayCredential : undefined;
							if (replay) {
								if (!credential || !(await verifyImageCredential(ctx, credential, ref, refIndex, input, fingerprint, options.toolAllowed, signal))) continue;
							}
							const size = Buffer.byteLength(image.data, 'base64');
							if (size > available || count >= MAX_IMAGES) {
								if (role === 'tool' || replay) continue;
								throw new Error('一次模型请求的图片合计不能超过 12 MiB。');
							}
							loaded.set(key, input);
							images.push(image);
							onAsset?.(index, path, image.data);
							available -= size;
							count++;
							if (replay && credential) {
								// 只登记真正选入本次请求的历史图片；未选中、缺凭据或被过滤的图片不登记也不额外读取。
								const selections = options.replaySelections?.entries;
								if (selections && !selections.some(entry => entry.credential === credential && entry.ref === ref
									&& entry.refIndex === refIndex && entry.fingerprint === fingerprint && entry.path === path)) {
									selections.push({ credential, ref, refIndex, fingerprint, path });
								}
							} else if (!replay) {
								// 当前任务消息按原消息 imageRefs 数组定位绑定（fit 复制后数组引用仍保留）。
								const binding = options.bindings?.get(messages[index]?.imageRefs ?? []);
								const source = sourceOf(ref, path);
								if (binding && source.kind !== 'url') {
									options.onDelivered?.({ binding, imageIndex: refIndex, ref, fingerprint, resolvedPath: path, source });
								}
							}
						} catch (error) {
							signal.throwIfAborted();
							if (!replay && role === 'user') throw new Error('无法发送图片。' + (error instanceof Error ? error.message : ''));
						}
					}
					if (images.length) output.set(index, images);
				}
				await options.onLoadFinished?.();
				return output;
			},
		};
	}) as ImageAttachments;
	attachments.revalidateSelected = async (ctx, selections, toolAllowed, signal = ctx.signal) => {
		for (const entry of selections) {
			try {
				if (!(await verifyImageCredential(ctx, entry.credential, entry.ref, entry.refIndex,
					{ path: entry.path }, entry.fingerprint, toolAllowed, signal))) return false;
			} catch {
				signal.throwIfAborted();
				return false;
			}
		}
		return true;
	};
	return attachments;

	/** 回放前复核凭据：原任务位置、工具与权限、原文件路径/范围/内容指纹或缓存副本，缺一不可。 */
	async function verifyImageCredential(ctx: RunContext, credential: SavedImageCredential, ref: ImageReference, refIndex: number,
		loaded: { path: string }, fingerprint: string, toolAllowed: ((name: string) => boolean) | undefined, signal: AbortSignal): Promise<boolean> {
		if (credential.role === 'tool' && (!credential.toolName || !toolAllowed?.(credential.toolName))) return false;
		const refSourcePath = 'sourcePath' in ref ? ref.sourcePath : undefined;
		if (credential.kind !== ref.kind || credential.path !== ref.path || credential.sourcePath !== refSourcePath
			|| credential.imageIndex !== refIndex || credential.fingerprint !== fingerprint) return false;
		const source = credential.source;
		if (!source || source.kind === 'url') return false;
		if (source.kind === 'file') {
			if (credential.role === 'user' && (loaded.path !== source.resolved || source.path !== ref.path)) return false;
			// 文件来源必须重新核对原文件路径、整文件范围与内容指纹，不能只看会话缓存副本。
			const path = credential.role === 'user' ? loaded.path : source.path;
			const target = await resolveToolPath({ ...ctx, signal }, path, 'read').catch(() => undefined);
			if (!target || target.requiresApproval || target.cacheOutput || !target.stat?.isFile() || target.stat.nlink !== 1) return false;
			if ((target.vaultPath ?? target.absolutePath) !== source.resolved) return false;
			const toolCtx = { ...ctx, app } as ToolContext;
			if (authorizedLineRange(toolCtx, target) || (app ? isSensitiveFile(toolCtx, target) : false) || !ctx.permissions.canRead(target.absolutePath)) return false;
			const image = await readImageFile(target, signal).catch(() => undefined);
			if (!image || hashImage(image) !== credential.fingerprint) return false;
		} else {
			// 会话缓存副本（粘贴图、部分工具截图）：必须仍属于当前会话且字节指纹一致。
			const cached = await readCachedImage(ctx.vaultRoot ?? ctx.cwd, source.path, signal,
				ctx.task.request.conversationId, ctx.subagentId).catch(() => undefined);
			if (!cached || hashImage(cached) !== credential.fingerprint) return false;
		}
		if (credential.role === 'tool') {
			// 工具回执自身缓存副本同样要在发送前仍是同一份字节，避免加载后缓存被替换。
			const own = await readCachedImage(ctx.vaultRoot ?? ctx.cwd, ref.path, signal,
				ctx.task.request.conversationId, ctx.subagentId).catch(() => undefined);
			if (!own || hashImage(own) !== credential.fingerprint) return false;
		}
		return true;
	}

	async function loadImage(ctx: RunContext, ref: ImageReference, signal: AbortSignal): Promise<{ image: ImageContent; path: string }> {
		if (ref.kind === 'pasted') return { path: ref.path, image: await readCachedImage(ctx.vaultRoot ?? ctx.cwd, ref.path, signal) };
		if (ref.kind === 'tool') return { path: ref.path,
			image: await readCachedImage(ctx.vaultRoot ?? ctx.cwd, ref.path, signal, ctx.task.request.conversationId, ctx.subagentId) };
		if (ref.kind === 'url') {
			const url = publicImageUrl(ref.path);
			let cache = remoteCache.get(ctx.task);
			if (!cache) remoteCache.set(ctx.task, cache = new Map<string, ImageContent>());
			const existing = cache.get(url.href);
			if (existing) return { image: existing, path: url.href };
			const image = await fetchRemote(url, signal, false, undefined, ctx.diagnosticOwner ?? ctx.task.request.conversationId);
			if (cache.size < MAX_IMAGES && [...cache.values()].reduce((sum, item) => sum + item.data.length, image.data.length)
				<= MAX_REQUEST_IMAGE_BYTES * 4 / 3 + MAX_IMAGES * 4) cache.set(url.href, image);
			return { image, path: url.href };
		}
		if (ctx.task.request.workspace?.mode === 'directory' && ref.kind === 'vault-link') throw new Error('此工作区不解析笔记链接。');
		const source = ref.kind === 'vault-link'
			? ref.sourcePath ?? ctx.task.request.skillNotePaths?.[0] ?? app?.workspace?.getActiveFile()?.path ?? '' : '';
		const path = ref.kind === 'vault-link' ? vaultLink(app, ref.path, source) : ref.path;
		if (!path) throw new Error('找不到笔记库中的图片。');
		const resolved = await resolveToolPath({ ...ctx, signal }, path, 'read');
		const configDir = app?.vault.configDir;
		if ((ref.kind === 'vault-link' && (!resolved.vaultPath || (configDir && resolved.vaultPath.startsWith(configDir + '/'))))
			|| ctx.permissions.readLines?.(resolved.absolutePath)) throw new Error('本次任务未授权读取整张图片。');
		return { image: await readImageFile(resolved, signal), path: ctx.task.request.workspace?.mode === 'directory' ? resolved.absolutePath : resolved.vaultPath ?? resolved.absolutePath };
	}
}
