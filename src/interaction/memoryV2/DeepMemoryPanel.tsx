import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ScribeServices } from '../../types';
import type { MemoryV2DeepJobInfo } from '../../orchestration/memoryV2/toolTypes';
import type { DeepPanelResult } from '../../orchestration/memoryV2/deepOps';
import { memoryV2ContextForApp } from './MemoryV2Center';
import { tr } from '../locales/translate';
import { selectUiText } from '../uiLanguage';

function jobLabel(status: MemoryV2DeepJobInfo['status']) {
	const labels: Record<MemoryV2DeepJobInfo['status'],string> = {
		pending:selectUiText(['Queued','排队中','排隊中']), running:selectUiText(['Running','进行中','進行中']),
		done:selectUiText(['Finished','已完成','已完成']), failed:selectUiText(['Failed','失败','失敗']),
		cancelled:selectUiText(['Cancelled','已取消','已取消']), stale:selectUiText(['Expired','已失效','已失效']),
		delivered:selectUiText(['Sent','已发送','已傳送']),
	};
	return labels[status];
}

/** 原任务面板中的深度回忆结果：只在本任务有效期间显示最小可见事实与状态，不触发新的模型请求。 */
export function DeepMemoryPanel({ services, conversationId, taskId, workspacePath, dialog, chatWorkspace }: {
	services: ScribeServices; conversationId: string; taskId?: string; workspacePath?: string;
	dialog?: boolean; chatWorkspace?: import('../../orchestration/workspace').Workspace;
}) {
	const [jobs, setJobs] = useState<MemoryV2DeepJobInfo[]>([]);
	const [results, setResults] = useState<Record<string, DeepPanelResult>>({});
	const seqRef = useRef(0);
	const refresh = useCallback(async () => {
		const seq = ++seqRef.current;
		// 任何影响可见性的通知都先撤下旧正文。读库慢、失败或结果乱序时也不能继续展示旧权限下的材料。
		setResults({});
		const memoryV2 = services.memoryV2;
		if (!memoryV2 || !taskId) {
			if (seq === seqRef.current) { setJobs([]); setResults({}); }
			return;
		}
		let context;
		try {
			const root = (services.app.vault.adapter as { getBasePath?: () => string }).getBasePath?.();
			const fallback = !dialog && !chatWorkspace && !workspacePath && root ? { mode: 'vault' as const, path: root } : undefined;
			context = memoryV2ContextForApp(services.app, chatWorkspace?.path ?? workspacePath ?? root, conversationId,
				services.localState?.memoryScope ?? '', {
					...(dialog ? { conversationKind: 'dialog' as const } : {}),
					...(chatWorkspace ? { workspace: chatWorkspace } : fallback ? { workspace: fallback } : {}),
				});
			context = { ...context, taskId };
		} catch {
			if (seq === seqRef.current) { setJobs([]); setResults({}); }
			return;
		}
		const list = await memoryV2.listDeepJobs(context).catch(() => [] as MemoryV2DeepJobInfo[]);
		if (seq !== seqRef.current) return;
		const relevant = list.filter(job => (!job.taskId || job.taskId === taskId)
			&& (!job.conversationId || job.conversationId === conversationId));
		const next: Record<string, DeepPanelResult> = {};
		for (const job of relevant) {
			if (job.status === 'pending' || job.status === 'running') continue;
			// 原任务面板只传任务标识，由服务从仍在途的原任务上下文恢复完整绑定并复核权限。
			const result = memoryV2.getDeepJobResultForTask
				? await memoryV2.getDeepJobResultForTask({
					jobId: job.id, conversationId, taskId,
					...(services.localState?.memoryScope ? { actor: services.localState.memoryScope } : {}),
					dialog: Boolean(dialog),
					...(context.workspace ? { workspace: context.workspace } : {}),
				}).catch(() => undefined)
				: await memoryV2.getDeepJobResult(context, job.id).catch(() => undefined);
			if (seq !== seqRef.current) return;
			if (result) next[job.id] = result;
		}
		if (seq !== seqRef.current) return;
		setJobs(relevant);
		setResults(next);
	}, [services, conversationId, taskId, workspacePath, dialog, chatWorkspace]);
	useLayoutEffect(() => {
		setJobs([]);
		void refresh();
		const unsubscribe = services.memoryV2?.subscribe?.(change => {
			if (change.kind === 'deep' && change.taskId && change.taskId !== taskId) return;
			void refresh();
		});
		return () => { ++seqRef.current; unsubscribe?.(); };
	}, [refresh, services, taskId]);
	if (!jobs.length) return null;
	return <div className="scribe-deep-memory-panel" role="group" aria-label={tr('memory-deep-panel')}>
		{jobs.map(job => {
			const result = results[job.id];
			return <div key={job.id} className="scribe-deep-memory-job" data-status={job.status}>
				<span className="scribe-deep-memory-status">{tr('memory-deep-status', { status: jobLabel(job.status) })}</span>
				{result?.status === 'stale' && <span className="scribe-deep-memory-stale">{tr('memory-deep-stale')}</span>}
				{result?.status === 'ok' && result.analysis?.facts.map((fact, index) => <span key={index} className="scribe-deep-memory-fact">{fact.text}</span>)}
				{result?.status === 'ok' && result.cards.map(card => <span key={card.id} className="scribe-deep-memory-card">{card.text}</span>)}
			</div>;
		})}
	</div>;
}

export default DeepMemoryPanel;
