import { selectUiText } from '../uiLanguage';
import { videoNoticeText } from '../../orchestration/videoNotices';
import { tr } from '../locales/translate';
import { Button } from '../../ui/Button';
import type { App } from 'obsidian';
import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { SavedVideoJob } from '../../orchestration/storage/mediaVideoRecords';
import GeneratedMedia from './GeneratedMedia';

interface VideoJobService {
	list(conversationId: string): Promise<SavedVideoJob[]>;
	subscribe(conversationId: string, listener: () => void): () => void;
	recover(conversationId: string, confirmedJob?: string): Promise<void>;
}

export const GeneratedVideoJobsContext = createContext<{ jobs?: SavedVideoJob[]; recover(id: string): Promise<void> } | undefined>(undefined);

export function GeneratedVideoJobsProvider({ conversationId, service, children }: {
	conversationId: string; service?: VideoJobService; children: ReactNode;
}) {
	const [snapshot, setSnapshot] = useState<{ conversationId: string; jobs: SavedVideoJob[] }>();
	useEffect(() => {
		if (!service) return;
		let active = true;
		let revision = 0;
		const refresh = () => {
			const current = ++revision;
			void service.list(conversationId).then((jobs) => {
				if (active && current === revision) setSnapshot({ conversationId, jobs });
			}).catch(() => {});
		};
		const unsubscribe = service.subscribe(conversationId, refresh);
		refresh();
		void service.recover(conversationId).catch(() => {});
		return () => { active = false; unsubscribe(); };
	}, [conversationId, service]);
	return <GeneratedVideoJobsContext.Provider value={service && {
		jobs: snapshot?.conversationId === conversationId ? snapshot.jobs : undefined,
		recover: id => service.recover(conversationId, id),
	}}>{children}</GeneratedVideoJobsContext.Provider>;
}

export function GeneratedVideoJobCard({ app, id }: { app: App; id: string }) {
	const context = useContext(GeneratedVideoJobsContext);
	const [checking, setChecking] = useState(false);
	const [failed, setFailed] = useState(false);
	const job = context?.jobs?.find((candidate) => candidate.id === id);
	if (!job) return context?.jobs ? <p className="scribe-chat-media-error" role="status">
		{tr('the-saved-video-job-could-not-be-found')}
	</p> : null;
	const label = {
		submitting: tr('submitting-video-job'),
		queued: tr('video-generation-queued'),
		running: tr('generating-video'),
		downloading: tr('downloading-video'),
		ready: tr('video-generated'),
		failed: tr('video-generation-failed'),
		unknown: tr('could-not-confirm-whether-the-video-job-was-submitted'),
		paused: tr('video-job-checks-paused'),
	}[job.state];
	const canRecover = job.state === 'paused' && Boolean(job.remoteId);
	return <section className="scribe-generated-video-job" aria-label={label}>
		<div role="status">
			<strong>{label}</strong>
			{(job.error || job.detail) && <div>{job.error ? selectUiText(videoNoticeText(job.error)) : job.detail}</div>}
			{canRecover && failed && <div>{tr('could-not-check-the-video-job')}</div>}
		</div>
		{job.media && <GeneratedMedia app={app} media={[job.media]} />}
		{canRecover && <Button size="sm" disabled={checking} onClick={() => {
			if (!context) return;
			setChecking(true);
			setFailed(false);
			void context.recover(id).catch(() => setFailed(true)).finally(() => setChecking(false));
		}}>{tr('resume-checking')}</Button>}
	</section>;
}

export function UnlinkedGeneratedVideoJobs({ app, linkedJobIds }: { app: App; linkedJobIds: ReadonlySet<string> }) {
	const jobs = useContext(GeneratedVideoJobsContext)?.jobs;
	return jobs?.filter(({ id }) => !linkedJobIds.has(id)).map(({ id }) => <GeneratedVideoJobCard app={app} id={id} key={id} />) ?? null;
}
