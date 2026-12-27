import { useEffect, useState } from 'react';
import { Button } from '../../ui/Button';
import { builtinRef } from '../../orchestration/semantic/backend';
import type { BackgroundJobInfo, BackgroundJobStatus } from '../../orchestration/memoryV2/backgroundOps';
import { ConfirmAction, Section, SettingSwitch } from './SettingsControls';
import { SettingsError, ui, type SettingsPanel } from './SettingsData';

function jobState(status: BackgroundJobStatus) {
	const labels: Record<BackgroundJobStatus, string> = {
		queued: ui('Queued', '排队中', '排隊中'),
		running: ui('Running', '进行中', '進行中'),
		'waiting-model': ui('Waiting for model','等待模型','等待模型'),
		success: ui('Completed', '已完成', '已完成'),
		failed: ui('Failed', '失败', '失敗'),
		cancelled: ui('Cancelled', '已取消', '已取消'),
		stale: ui('Expired', '已失效', '已失效'),
	};
	return labels[status];
}

function useIndexJob({ service, context, locked }: SettingsPanel, revision: number) {
	const [job, setJob] = useState<BackgroundJobInfo | null>();
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		let ticket = 0;
		setJob(undefined);
		setFailed(false);
		if (locked) return undefined;
		const read = () => {
			const current = ++ticket;
			void service.backgroundListJobs(context).then(jobs => {
				if (ticket !== current) return;
				setFailed(false);
				const newest = jobs.filter(item => item.kind === 'index').sort((a, b) => b.createdAt - a.createdAt)[0];
				setJob(newest ?? null);
			}, () => {
				if (ticket !== current) return;
				setJob(undefined);
				setFailed(true);
			});
		};
		read();
		const unsubscribe = service.subscribe(event => {
			if (event.kind === 'record' || event.kind === 'settings') read();
		});
		return () => { ticket++; unsubscribe(); };
	}, [service, context, locked, revision]);
	return { job, failed };
}

function useLocalModel({ host, locked }: SettingsPanel, revision: number) {
	const embeddings = host?.services.embeddings;
	const builtin = embeddings?.builtin;
	const [installed, setInstalled] = useState<boolean>();
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		setInstalled(undefined);
		setFailed(false);
		if (!builtin || locked) return undefined;
		let live = true;
		const read = () => {
			void builtin.inspect().then(available => {
				if (!live) return;
				setInstalled(available);
				setFailed(false);
			}, () => { if (live) setFailed(true); });
		};
		read();
		return () => { live = false; };
	}, [builtin, revision, locked]);
	let local = false;
	try {
		const target = installed && embeddings?.target(builtinRef);
		local = Boolean(target && target.local && !target.restricted);
	} catch { /* 本地目标无法确认时，不使用远程模型。 */ }
	const state = !builtin || failed || locked ? ui('Unknown', '状态未知', '狀態未知')
		: builtin.uninstalling ? ui('Removing', '卸载中', '移除中')
			: builtin.downloading ? ui('Installing', '安装中', '安裝中')
				: installed === undefined ? ui('Reading status…', '读取状态中…', '讀取狀態中…')
					: !installed ? ui('Not installed', '未安装', '未安裝')
						: !local || builtin.progress?.phase === 'failed' ? ui('Unavailable', '暂不可用', '暫時無法使用')
							: builtin.progress?.phase === 'loading' ? ui('Loading', '加载中', '載入中')
								: ui('Installed', '已安装', '已安裝');
	const available = local && !failed && !builtin?.uninstalling && !builtin?.downloading && builtin?.progress?.phase !== 'failed';
	return { state, available };
}

export function IndexSection({ panel }: { panel: SettingsPanel }) {
	const { host, service, context, locked, busy, plugin, view, apply } = panel;
	const [revision, refresh] = useState(0);
	const [navigationError, setNavigationError] = useState(false);
	const { job, failed } = useIndexJob(panel, revision);
	const { state, available } = useLocalModel(panel, revision);
	const { localSemantic: enabled, masterEnabled } = view.library;
	const paused = plugin.background?.paused;
	const working = job?.status === 'running' || job?.status === 'queued';
	const reason = paused ? ui('The background queue is paused. Index work will wait.', '后台队列已暂停，索引维护将延后。', '背景佇列已暫停，索引維護將延後。')
		: !masterEnabled ? ui('Memory is off. No semantic retrieval is running.', '记忆已关闭，不执行语义检索。', '記憶已關閉，不執行語意檢索。')
			: !enabled || !available ? ui('Text, entities, time and relations remain available.', '仍可按文本、对象、时间和关系检索。', '仍可依文字、物件、時間和關係檢索。')
				: undefined;
	const navigate = async () => {
		if (locked || busy || !host?.openOriginalSearchSettings) return;
		setNavigationError(false);
		try { await host.openOriginalSearchSettings(); }
		catch { setNavigationError(true); }
	};
	function request() {
		apply(async () => {
			const count = await service.backgroundRebuildIndex(context);
			refresh(value=>value+1);
			return count > 0 ? ui('Local index task queued. Check the latest result below.',
				'本地索引任务已排队，请查看下方最近结果。','本機索引工作已排入佇列，請檢視下方最近結果。')
				: ui('A rebuild for this scope is already pending.','已有同一范围的重建任务。','已有相同範圍的重建工作。');
		});
	}
	return <Section title={ui('Local semantic search', '本地语义检索', '本機語意檢索')}
		summary={(enabled ? ui('Auto', '自动', '自動') : ui('Off', '已关闭', '已關閉')) + ' · ' + state}>
		<SettingSwitch title={ui('Use the built-in model when installed', '已安装时使用内置模型', '安裝後使用內建模型')}
			note={ui(
				'Vectors are computed locally, with no automatic download or cloud fallback. The chat model can receive selected summaries. The memory organization model may rephrase a new preference for search and compare eligible personal phrases across workspaces.',
				'向量匹配只在本机执行，不自动下载，也不回退到云端。入选的记忆短文可按授权发给对话模型。记忆整理模型可能改写新偏好用于检索，并比较不同工作区中符合条件的个人偏好短语。',
				'向量比對僅在本機執行，不自動下載，也不改用雲端。入選的記憶短文可依授權傳送給對話模型。記憶整理模型可能改寫新偏好以供檢索，並比對不同工作區中符合條件的個人偏好短語。',
			)} checked={enabled} disabled={locked || busy}
			onChange={localSemantic => apply(async ({ library }) => { await library({ localSemantic }); })} />
		<p>{ui('Built-in model', '内置模型', '內建模型')} · {state}</p>
		{reason && <p role="note">{reason}</p>}
		{!locked && <>
			<div className="smv2-job" role="status">
				{failed ? ui('Queue unavailable.', '队列状态不可用。', '佇列狀態無法使用。')
					: job ? [ui('Latest index task', '最近的索引任务', '最近的索引工作'), jobState(job.status), new Date(job.updatedAt).toLocaleString()].join(' · ')
						: job === null ? ui('No visible index task.', '当前范围暂无索引任务。', '目前範圍尚無索引工作。') : ui('Reading queue…', '正在读取队列…', '正在讀取佇列…')}
			</div>
			{job?.indexStatus === 'no-embedder' && <p role="status">{ui('The local model was unavailable. No new vectors were built.',
				'本地模型暂不可用，未生成新向量。','本機模型暫時無法使用，未產生新向量。')}</p>}
			{job?.indexStatus === 'degraded' && <p role="status">{ui('The index update was incomplete. Text search is still available.',
				'索引更新未完整完成，仍可使用文本检索。','索引更新未完成，仍可使用文字檢索。')}</p>}
			{job?.coverage && <p>{ui('Indexed / eligible at the end of the job','任务完成时已索引 / 符合条件','工作完成時已建立索引 / 符合條件')} · {job.coverage.indexed} / {job.coverage.eligible}</p>}
			<div className="smv2-actions">
				<ConfirmAction disabled={busy || working || Boolean(paused) || (enabled && (!masterEnabled || !available))}
					label={enabled ? ui('Request rebuild', '请求重建索引', '要求重建索引') : ui('Clean local vectors', '清理本地向量', '清理本機向量')}
					question={enabled ? ui('Schedule local index rebuilding for this scope? Records will be kept.',
						'为当前范围安排本地索引重建？保留记忆记录。', '為目前範圍安排本機索引重建？保留記憶記錄。')
						: ui('Remove the local vector cache for this vault? Source records are kept.', '清理整个库已停用的本地向量缓存？保留来源记录。', '清理整個儲存庫停用的本機向量快取？保留來源記錄。')}
					onAccept={request} />
				{job?.status === 'failed' && <Button disabled={busy || Boolean(paused) || (enabled && (!masterEnabled || !available))}
					onClick={() => apply(async () => {
						const visible = await service.backgroundListJobs(context);
						if (!visible.some(item => item.kind === 'index' && item.id === job.id && item.status === 'failed') ||
							!await service.backgroundRetry(job.id, context)) throw new SettingsError('stale');
						return ui('Retry requested.', '已请求重试。', '已要求重試。');
					})}>{ui('Retry failed task', '重试失败任务', '重試失敗工作')}</Button>}
				<Button disabled={busy} onClick={() => refresh(value => value + 1)}>{ui('Refresh status', '刷新状态', '重新整理狀態')}</Button>
				{host?.openOriginalSearchSettings && <Button disabled={busy} onClick={() => { void navigate(); }}>
					{ui('Manage local model', '管理本地模型', '管理本機模型')}</Button>}
			</div>
			{navigationError && <p role="alert">{ui('Could not open model settings.', '无法打开模型设置。', '無法開啟模型設定。')}</p>}
		</>}
	</Section>;
}
