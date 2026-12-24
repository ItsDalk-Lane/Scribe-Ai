import { videoNotices } from './videoNotices';
import { diagnosticFetch } from '../communication/nodeFetch';
import { setTimeout as wait } from 'node:timers/promises';
import { ARK_VIDEO_URL, ArkHttpError, authorizedArkFetch, boundedMedia, createArkVideo, downloadArkMedia, queryArkVideo } from '../communication/arkVisual';
import { auditedMediaFetch, type MediaAuditWriter } from '../communication/mediaRequestAudit';
import { AGENT_PLAN_PROVIDER_ID } from './settings/mediaSettings';
import type { ArkFetch } from '../communication/arkVisual';
import { MediaHttpError } from '../communication/mediaApi';
import type { MediaCall } from '../communication/mediaApi';
import { MissingConversationError } from '../types';
import { publishMediaOutput, saveGeneratedMedia } from '../tools/support/generatedMediaFiles';
import type { MediaDestination } from '../tools/support/generatedMediaFiles';
import type { VideoOptions } from './settings/mediaSettings';
import { validRemoteVideoId, type SavedVideoJob, type VideoJobHistory } from './storage/mediaVideoRecords';
import { guardedMediaFetch, type MediaJobRoute, type mediaConnection } from './settings/mediaConnection';
import { resolveGeneratedMediaPath } from './storage/generatedMedia';
import { hasFileErrorCode } from '../tools/support/pathUtils';

const pollMs = 5_000;
const pauseMs = 15 * 60_000;

interface VideoConnection { identity: string; key: string }

export function createMediaVideoJobs(options: {
	history: VideoJobHistory;
	fetcher: ArkFetch;
	connection: () => VideoConnection | undefined;
	externalConnection?: (route: MediaJobRoute) => ReturnType<typeof mediaConnection>;
	cwd: string;
	configDir: string;
	intervalMs?: number;
	download?: typeof downloadArkMedia;
	recordAudit?: MediaAuditWriter;
	canContinue?: (job: SavedVideoJob) => boolean;
}) {
	const { history, fetcher, cwd, configDir } = options;
	const lifetime = new AbortController();
	const polling = new Map<string, Map<string, AbortController>>();
	const changes = new Map<string, Set<() => void>>();
	const submitting = new Set<string>();
	const recovering = new Map<string, Promise<void>>();
	const removed = new Set<string>();
	const temporary = new Map<string, Map<string, SavedVideoJob>>();
	const listJobs = (id: string) => temporary.has(id) ? Promise.resolve([...temporary.get(id)!.values()]) : history.list(id);

	async function update(conversationId: string, previous: SavedVideoJob, values?: Partial<SavedVideoJob>) {
		if (removed.has(conversationId)) throw new MissingConversationError('Conversation deleted.');
		const job = { ...previous, ...values };
		const transient = temporary.get(conversationId);
		if (transient) transient.set(job.id, job);
		else await history.save(conversationId, job);
		changes.get(conversationId)?.forEach((listener) => listener());
		return job;
	}

	function currentConnection(job: SavedVideoJob) {
		return job.route ? options.externalConnection?.(job.route) : options.connection();
	}

	function jobFetch(conversationId: string, id: string, taskId: string | undefined,
		route: { providerId: string; model: string; api: string; baseUrl: string }, verify: () => void, request?: MediaDestination['request']): ArkFetch {
		const diagnostic = diagnosticFetch(fetcher, conversationId, verify);
		const write = options.recordAudit;
		if (!write || temporary.has(conversationId)) return auditedMediaFetch(diagnostic, route, undefined, request?.sent, request?.responded);
		const owner = taskId ?? `media-job:${id}`;
		return auditedMediaFetch(diagnostic, route, {
			taskId: owner, media: { jobId: id },
			record: (record) => write(conversationId, owner, record),
			audit: (record) => write(conversationId, owner, record),
		}, request?.sent, request?.responded);
	}

	const permissionPause = { state: 'paused', confirmationRequired: true, error: videoNotices.permission[0] } as const;

	function track(conversationId: string, saved: SavedVideoJob, verify?: () => void) {
		const remoteId = saved.remoteId;
		if (!remoteId || saved.state === 'ready' || saved.state === 'failed' || lifetime.signal.aborted || removed.has(conversationId)) return;
		const active = polling.get(conversationId) ?? new Map<string, AbortController>();
		if (active.has(saved.id)) return;
		const controller = new AbortController();
		active.set(saved.id, controller);
		polling.set(conversationId, active);
		const signal = AbortSignal.any([controller.signal, lifetime.signal]);
		void (async () => {
			let job = saved;
			const start = Date.now();
			let blocked = false;
			let published = job.fileCommitted === true;
			const checkAccess = () => {
				signal.throwIfAborted();
				try {
					verify?.();
					if (options.canContinue && !options.canContinue(job)) throw new Error('Original video settings changed.');
				} catch (error) { blocked = true; throw error; }
			};
			const deliver = async (media: NonNullable<SavedVideoJob['media']>, confirm: () => void) => {
				published = true;
				confirm();
				await resolveGeneratedMediaPath(cwd, configDir, media);
				confirm();
				await update(conversationId, job, { state: 'ready', media, fileCommitted: true,
					pendingMedia: undefined, remoteId: undefined, credential: undefined, error: undefined });
			};
			try {
				checkAccess();
				if (job.pendingMedia) {
					const media = job.pendingMedia;
					if (currentConnection(job)?.identity !== job.credential) {
						await update(conversationId, job, permissionPause);
						return;
					}
					if (!media.integrity) {
						await update(conversationId, job, { state: 'paused', error: videoNotices.legacy[0] });
						return;
					}
					const exists = await resolveGeneratedMediaPath(cwd, configDir, media).then(() => true, (error: unknown) => {
						if (hasFileErrorCode(error, 'ENOENT')) return false;
						throw error;
					});
					checkAccess();
					if (!exists && published) {
						await update(conversationId, job, { state: 'paused', error: videoNotices.moved[0] });
						return;
					}
					if (exists) {
						await update(conversationId, job, { state: 'ready', media, fileCommitted: true, pendingMedia: undefined, remoteId: undefined, credential: undefined, error: undefined });
						return;
					}
				}
				for (;;) {
					checkAccess();
					const connection = currentConnection(job);
					if (!connection || connection.identity !== job.credential) {
						if (job.state !== 'paused') await update(conversationId, job, { state: 'paused', error: videoNotices.credentials[0] });
						return;
					}
					if (Date.now() - start > pauseMs) {
						await update(conversationId, job, { state: 'paused', error: videoNotices.timeout[0] });
						return;
					}
					const confirm = () => {
						checkAccess();
						if (currentConnection(job)?.identity !== connection.identity) throw new Error('Original video connection changed.');
					};
					if (job.route && 'endpoint' in connection) {
						const active = connection as NonNullable<ReturnType<typeof mediaConnection>>;
						if (!active.adapter.poll) throw new Error('The current connection cannot query the original video job.');
						const poll: MediaCall = { ...active, model: job.route.model, prompt: '', options: {},
							signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
							fetch: guardedMediaFetch(jobFetch(conversationId, job.id, job.auditTaskId, {
								providerId: job.route.providerId, model: job.route.model, api: 'video-poll', baseUrl: active.endpoint,
							}, confirm), active.endpoint, confirm) };
						const reply = await active.adapter.poll(poll, remoteId);
						confirm();
						if (reply.status === 'succeeded') {
							job = await update(conversationId, job, { state: 'downloading', error: undefined });
							const media = await publishMediaOutput({ cwd, configDir, conversationId, directory: job.directory, verify: confirm }, 'video', reply.result,
								AbortSignal.any([signal, AbortSignal.timeout(180_000)]), async (pendingMedia) => {
									confirm();
									job = await update(conversationId, job, { pendingMedia });
								});
							await deliver(media, confirm);
							return;
						}
						if (reply.status === 'failed') {
							await update(conversationId, job, { state: 'failed', error: videoNotices.failed[0], remoteId: undefined, credential: undefined });
							return;
						}
						if (reply.status !== job.state) job = await update(conversationId, job, { state: reply.status, error: undefined });
						await wait(options.intervalMs ?? pollMs, undefined, { signal });
						continue;
					}
					const guardedFetch = authorizedArkFetch(jobFetch(conversationId, job.id, job.auditTaskId, {
						providerId: AGENT_PLAN_PROVIDER_ID, model: job.auditModel ?? 'unknown', api: 'video-poll', baseUrl: ARK_VIDEO_URL,
					}, confirm), confirm);
					const reply = await queryArkVideo(guardedFetch, connection.key, remoteId, AbortSignal.any([signal, AbortSignal.timeout(25_000)]));
					signal.throwIfAborted();
					if (options.connection()?.identity !== connection.identity) {
						await update(conversationId, job, { state: 'paused', error: videoNotices.connection[0] });
						return;
					}
					if (reply.status === 'queued' || reply.status === 'running') {
						if (job.state !== reply.status) job = await update(conversationId, job, { state: reply.status, error: undefined });
					} else if (reply.status === 'succeeded') {
						const detail = [reply.duration !== undefined ? `${reply.duration} 秒` : '', reply.resolution,
							reply.tokens !== undefined ? `${reply.tokens} 生成 token` : ''].filter(Boolean).join(' · ');
						job = await update(conversationId, job, { state: 'downloading', detail, error: undefined });
						const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
						confirm();
						const { body, limit } = await (options.download ?? downloadArkMedia)(reply.url, 'video', downloadSignal, conversationId, confirm);
						const media = await saveGeneratedMedia({ cwd, configDir, conversationId, directory: job.directory, verify: confirm }, 'video', 'mp4',
							boundedMedia(body, limit, downloadSignal), downloadSignal, async (pendingMedia) => {
								job = await update(conversationId, job, { pendingMedia });
							});
						await deliver(media, confirm);
						return;
					} else {
						const error = reply.status === 'expired' ? videoNotices.expired[0]
							: reply.status === 'cancelled' ? videoNotices.cancelled[0] : videoNotices.arkFailed[0];
						await update(conversationId, job, { state: 'failed', error, pendingMedia: undefined, remoteId: undefined, credential: undefined });
						return;
					}
					await wait(options.intervalMs ?? pollMs, undefined, { signal });
				}
			} catch (error) {
				if (signal.aborted || error instanceof MissingConversationError) return;
				if (published && job.pendingMedia) {
					await update(conversationId, job, { state: 'paused', fileCommitted: true,
						confirmationRequired: blocked ? true : undefined,
						error: videoNotices.saved[0] });
					return;
				}
				if (blocked) { await update(conversationId, job, permissionPause); return; }
				const missing = (error instanceof ArkHttpError || error instanceof MediaHttpError) && error.status === 404;
				await update(conversationId, job, missing
					? { state: 'failed', error: videoNotices.unavailable[0], pendingMedia: undefined, remoteId: undefined, credential: undefined }
					: { state: 'paused', error: job.pendingMedia ? videoNotices.pending[0]
						: job.state === 'downloading' ? videoNotices.download[0] : videoNotices.query[0] });
			} finally {
				active.delete(saved.id);
				if (!active.size && polling.get(conversationId) === active) polling.delete(conversationId);
			}
		})().catch(() => {});
	}

	function recover(conversationId: string, confirmedJob?: string): Promise<void> {
		const existing = recovering.get(conversationId);
		if (existing) return confirmedJob ? existing.then(() => recover(conversationId, confirmedJob)) : existing;
		const recovery = (async () => {
			for (const job of await listJobs(conversationId)) {
				if (lifetime.signal.aborted || removed.has(conversationId)) break;
				if (confirmedJob && confirmedJob !== job.id) continue;
				if (job.confirmationRequired) {
					if (confirmedJob === job.id) track(conversationId, await update(conversationId, job, { confirmationRequired: undefined, error: undefined }));
					continue;
				}
				if (job.state === 'submitting' && !submitting.has(conversationId + job.id)) {
					await update(conversationId, job, { state: 'unknown', error: videoNotices.unknown[0] });
				} else track(conversationId, job);
			}
		})().finally(() => recovering.delete(conversationId));
		recovering.set(conversationId, recovery);
		return recovery;
	}

	async function submitVideo(destination: MediaDestination, id: string, connection: VideoConnection, requested: string,
		confirm: () => void, send: () => Promise<string>, requestKey?: string, route?: MediaJobRoute, wasSent?: () => boolean, auditTaskId?: string, auditModel?: string) {
		const { conversationId, directory } = destination;
		const key = conversationId + id;
		if (submitting.has(key)) throw new Error('This video job is already being submitted.');
		submitting.add(key);
		try {
			const jobs = await listJobs(conversationId);
			const found = jobs.find((job) => job.id === id) ?? jobs.find((job) => requestKey && job.requestKey === requestKey && job.state === 'unknown');
			if (found) return found;
			confirm();
			let job = await update(conversationId, { id, state: 'submitting', credential: connection.identity, callerModel: destination.callerModel, directory, requested, requestKey, route, auditTaskId, auditModel });
			try { confirm(); }
			catch { return await update(conversationId, job, { state: 'failed', error: videoNotices.changed[0] }); }
			let remoteId: string;
			try {
				remoteId = await send();
				if (!validRemoteVideoId(remoteId, Boolean(route))) throw new Error('The service returned an invalid video job ID.');
			} catch (error) {
				if (wasSent && !wasSent()) return await update(conversationId, job, { state: 'failed', error: videoNotices.unsent[0] });
				const rejected = (error instanceof ArkHttpError || error instanceof MediaHttpError) && error.status >= 400 && error.status < 500;
				return await update(conversationId, job, rejected
					? { state: 'failed', error: error.message } : { state: 'unknown', error: videoNotices.unknown[0] });
			}
			// 收到有效编号与保存编号是两件事。记账异常不能把已确认的提交降级成响应丢失。
			if (destination.request) destination.request.facts.videoJobId = id;
			try { job = await update(conversationId, job, { remoteId, state: 'queued' }); }
			catch {
				return await update(conversationId, job, { state: 'paused', remoteId, error: videoNotices.accepted[0] });
			}
			try { confirm(); }
			catch { return await update(conversationId, job, permissionPause); }
			track(conversationId, job, confirm);
			return job;
		} finally { submitting.delete(key); }
	}

	return {
		list: listJobs,
		hasActiveCache: () => !!(temporary.size || submitting.size || recovering.size || polling.size),
		markTemporary(id: string) { temporary.set(id, new Map()); },
		subscribe(conversationId: string, listener: () => void) {
			const subscribers = changes.get(conversationId) ?? new Set();
			subscribers.add(listener);
			changes.set(conversationId, subscribers);
			return () => {
				subscribers.delete(listener);
				if (!subscribers.size) changes.delete(conversationId);
			};
		},
		recover,
		async recoverAll() {
			for (const id of await history.conversationIds()) {
				if (lifetime.signal.aborted) break;
				await recover(id).catch(() => {});
			}
		},
		async submit(destination: MediaDestination, id: string, connection: VideoConnection, model: string, prompt: string,
			parameters: VideoOptions, reference: string | undefined, requested: string, signal: AbortSignal, confirm: () => void, requestKey?: string, auditTaskId?: string) {
			return submitVideo(destination, id, connection, requested, confirm, () =>
				createArkVideo(authorizedArkFetch(jobFetch(destination.conversationId, id, auditTaskId, {
					providerId: AGENT_PLAN_PROVIDER_ID, model, api: 'video', baseUrl: ARK_VIDEO_URL,
				}, confirm, destination.request), confirm), connection.key, model, prompt, parameters, reference,
					AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(45_000)])), requestKey, undefined,
				destination.request && (() => destination.request!.facts.state !== 'not-sent'), auditTaskId, model);
		},
		submitExternal(destination: MediaDestination, id: string, connection: VideoConnection, route: MediaJobRoute,
			signal: AbortSignal, confirm: () => void, requestKey: string, send: () => Promise<string>, wasSent?: () => boolean, auditTaskId?: string) {
			const check = () => { signal.throwIfAborted(); lifetime.signal.throwIfAborted(); confirm(); };
			return submitVideo(destination, id, connection, route.model, check, send, requestKey, route, wasSent, auditTaskId);
		},
		forget(conversationId: string) {
			removed.add(conversationId);
			temporary.delete(conversationId);
			for (const controller of polling.get(conversationId)?.values() ?? []) controller.abort();
			polling.delete(conversationId);
		},
		restore(conversationId: string) {
			removed.delete(conversationId);
			void recover(conversationId).catch(() => {});
		},
		dispose() { lifetime.abort(); },
	};
}

export type MediaVideoJobs = ReturnType<typeof createMediaVideoJobs>;
