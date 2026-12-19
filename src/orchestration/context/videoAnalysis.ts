import type { AnalysisReport } from './analysisReports';
import { analyzeAttachmentItems, attachmentEvidenceKey, attachmentEvidenceMessage, attachmentEvidenceScope, savedAnalysisPreview } from './analysisReports';
import { systemXml } from './promptXml';
import { statusPhaseIntent } from '../../runtime/responseIntent';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { videoMime } from '../../communication/modelVideo';
import type { ModelRequest, ModelService, ModelVideo, RunContext, RunObserver, SavedMediaAnalysisItem, ScribeSettings, VideoSourceKind } from '../../types';
import { meteredService, type UsagePreview, type UsageRecord } from '../meteredService';
import { isModelAvailable, videoModelFor } from '../settings/modelAvailability';
import { guardModelConnection } from '../settings/modelConnection';
import { prepareVideo, transcodableVideo } from './videoEncoding';
import { videoAttachments, videoSourceKind, videoSources, type VideoSource } from './videoAttachments';
import { resolveToolPath } from '../../tools/support/pathUtils';

type VideoModels = Pick<ModelService, 'send' | 'contextLimits' | 'modelOrigin' | 'modelCapabilities' | 'modelType' | 'prepareModel'>
	& Partial<Pick<ModelService, 'modelConnection'>>;

export async function createVideoAnalysis(ctx: RunContext, settings: ScribeSettings, models: VideoModels,
	record: UsageRecord, save: (content: string, kinds: VideoSourceKind[], keys: string[]) => Promise<void>,
	items: { previous?: readonly SavedMediaAnalysisItem[]; alreadySaved: boolean; retryLinks?: ReadonlySet<string>; save(item: SavedMediaAnalysisItem): Promise<void> },
	confirmResume?: RunObserver['confirmResume'], preview?: UsagePreview,
	historicalFile?: { path: string; mimeType: string; nativeMime?: string }): Promise<RunContext['videoAnalysis']> {
	const { task, observer, signal } = ctx;
	const currentModel = () => historicalFile?.nativeMime
		&& models.modelCapabilities?.(ctx.model.providerId, ctx.model.model).videoAnalysis === 'file' ? ctx.model : undefined;
	const modelFor = (kind: VideoSourceKind) => videoModelFor(settings, kind) ?? (kind === 'file' ? currentModel() : undefined);
	const files: VideoSource[] = historicalFile ? [{ path: historicalFile.path, mimeType: historicalFile.mimeType }]
		: videoSources(task.request, transcodableVideo);
	const selected = files.flatMap((source) => {
		const kind = videoSourceKind(source);
		const choice = modelFor(kind);
		return choice ? [{ source, kind, choice }] : [];
	});
	if (!selected.length) return;
	if (models.prepareModel && ctx.permissions.canSendOutbound()) {
		for (const [kind, choice] of new Map(selected.map(({ kind, choice }) => [kind, choice] as const))) {
			if (modelFor(kind) === choice && isModelAvailable(settings, choice, models.modelType)) {
				await models.prepareModel(choice, signal);
			}
		}
		signal.throwIfAborted();
	}
	const sources = selected.map(({ source, kind, choice }) => {
		const origin = models.modelOrigin?.(choice);
		const guard = guardModelConnection(settings, choice, models.modelConnection, models.modelType);
		const check = () => {
			const input = models.modelCapabilities?.(choice.providerId, choice.model).videoAnalysis;
			if (modelFor(kind) !== choice || !isModelAvailable(settings, choice, models.modelType) || !input
				|| (kind === 'file' && input !== 'file')) {
				throw new Error('视频解析模型已停用或连接已变更，请在「服务」中重新选择后提交。');
			}
			guard();
			if (!ctx.permissions.canSendOutbound()) throw new Error('本次任务未授权使用视频解析服务。');
			return input;
		};
		return { source, kind, choice, origin, check };
	});
	const kinds = [...new Set(sources.map(({ kind }) => kind))];
	const videoModels = meteredService(models, 'video', record, preview, ctx.recordRequest && { taskId: ctx.task.id, conversationId: ctx.diagnosticOwner ?? ctx.task.request.conversationId, record: ctx.recordRequest, audit: ctx.recordAudit });
	const approved = new Set<string>();
	const completed = new Map(items.previous?.map((item) => [item.key, item]));
	const saved = new Set(items.alreadySaved ? completed.keys() : []);
	const question = task.request.instruction.slice(0, task.request.imageLinkEnd);
	let pending: Promise<AnalysisReport[]> | undefined;

	async function analyze(previewBytes: number) {
		observer.onEvent?.({ type: 'model-intent', intent: statusPhaseIntent('video-prepare-parse', ctx.uiLanguage) });
		const reports = await analyzeAttachmentItems(ctx, sources, async ({ source, choice, origin, check }, index) => {
			const label = 'Video ' + (index + 1) + ' (' + basename(source.path ?? new URL(source.url).pathname) + ')';
			try {
				signal.throwIfAborted();
				const input = check();
				const file = source.path && await resolveToolPath(ctx, source.path, 'read');
				const recheck = async () => {
					check();
					if (!file || !source.path) return;
					const current = await resolveToolPath(ctx, source.path, 'read');
					if (ctx.permissions.readLines?.(current.absolutePath) || current.absolutePath !== file.absolutePath
						|| current.stat?.ino !== file.stat?.ino || current.stat?.dev !== file.stat?.dev
						|| current.stat?.size !== file.stat?.size || current.stat?.mtimeMs !== file.stat?.mtimeMs
						|| current.stat?.ctimeMs !== file.stat?.ctimeMs) {
						throw new Error('视频附件已变化，请重新选择后发送。');
					}
				};
				let video: (ModelVideo & { sourceFingerprint?: string }) | undefined;
				if (input === 'link') {
					const mimeType = source.url && videoMime(new URL(source.url).pathname);
					if (!source.url || !mimeType || mimeType === 'video/webm') {
						throw new Error('所选视频连接需要 MP4、MOV 或 MKV 的 HTTPS 直链，请更换视频链接。');
					}
					video = { mimeType, url: source.url };
				} else if (historicalFile?.nativeMime && !videoModelFor(settings, 'file')) {
					const native = videoAttachments(ctx, 0, [{ path: historicalFile.path, mimeType: historicalFile.nativeMime }]);
					video = (await native?.load(signal))?.[0];
					if (!video) throw new Error('当前模型无法读取历史视频。');
				} else video = await prepareVideo(ctx, source, signal);
				await recheck();
				ctx.attachmentReportChecks?.push(recheck);
				const version = source.path && video.sourceFingerprint ? { path: source.path, fingerprint: video.sourceFingerprint } : undefined;
				const inputFingerprint = video.data === undefined ? undefined : createHash('sha256').update(video.data, 'base64').digest('hex');
				const route = models.modelConnection?.(choice.providerId, choice.model);
				const oldKey = createHash('sha256').update(JSON.stringify([choice.providerId, choice.model, route?.api, route?.baseUrl, origin,
					settings.communication.credentialIds[choice.providerId], question, source, inputFingerprint ?? video.url])).digest('hex');
				const key = attachmentEvidenceKey(oldKey, items.alreadySaved && completed.has(oldKey));
				// 可变的远程视频直链只复用已经开始的同一次解析。
				const previous = video.data !== undefined || items.alreadySaved || items.retryLinks?.has(key) ? completed.get(key) : undefined;
				if (previous) {
					if (!saved.has(key) || !previous.label) { await items.save({ key, content: previous.content, label, source: version }); saved.add(key); }
					return { label, content: previous.content, key, source: version };
				}
				const checkAddress = (address: string) => {
					check();
					if (!origin || URL.parse(address)?.origin !== origin) throw new Error('视频解析请求的实际接收地址已变更。');
				};
				const request: ModelRequest = {
					...choice,
					system: systemXml({ task: attachmentEvidenceScope + 'Start every line with [MM:SS] or [HH:MM:SS] describing the visuals, text, or audio at that timestamp. Do not add un-timestamped headings; explicitly mark any uncertain details.'
						+ ` The initial context budget is approximately ${previewBytes} bytes; provide the most important timestamped evidence first, followed by other moments.` }),
					messages: [attachmentEvidenceMessage(question)],
					auditInputs: [{ kind: 'video', messageIndex: 0, path: source.path ?? source.url,
						fingerprint: inputFingerprint }],
					tools: [], signal, maxTokens: 2_000, reasoning: null,
					video: { messageIndex: 0, hasFiles: video.data !== undefined, load: (active) => {
						active.throwIfAborted();
						return Promise.resolve([video]);
					} },
					async beforeSend(address) {
						checkAddress(address);
						await recheck();
						const key = JSON.stringify([address, choice.providerId, choice.model]);
						if (confirmResume && !approved.has(key)) {
							observer.onWork?.(task.id, false);
							if (!await confirmResume({ request, address, source: task.request }, signal)) {
								throw new Error('未确认向视频解析模型重新发送视频。');
							}
							approved.add(key);
							observer.onWork?.(task.id, true);
							checkAddress(address);
							await recheck();
						}
					},
				};
				observer.onWork?.(task.id, true);
				const response = await videoModels.send(request).finally(() => observer.onWork?.(task.id, false));
				if (!response.reportedUsage?.videoInput) throw new Error('服务商未确认处理视频输入。');
				if (response.stopReason !== 'end') throw new Error('视频解析结果未完整返回。');
				const lines = response.content.trim().split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
				if (!lines.length || lines.some((line) => !/^\[(?:\d{1,3}:[0-5]\d|\d{1,3}):[0-5]\d\]\s*\S/u.test(line))) {
					throw new Error('视频模型没有返回有效的带时间戳解析结果。');
				}
				const content = lines.join('\n');
				if (Buffer.byteLength(content) > 16_384) throw new Error('视频解析结果过长。');
				const item = { key, content, label, source: version };
				await items.save(item);
				completed.set(key, item);
				saved.add(key);
				signal.throwIfAborted();
				return { label, content, key, source: version };
			} catch (error) {
				signal.throwIfAborted();
				throw Object.assign(new Error(label + '解析失败。' + (error instanceof Error ? error.message : String(error))), { cause: error });
			}
		});
		await save(savedAnalysisPreview(reports), kinds, reports.map(({ key }) => key));
		observer.onEvent?.({ type: 'model-intent', intent: statusPhaseIntent('video-handoff', ctx.uiLanguage) });
		return reports;
	}
	return { sources: kinds, read: (previewBytes) => pending ??= analyze(previewBytes) };
}
