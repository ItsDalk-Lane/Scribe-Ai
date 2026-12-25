import { useMemo, useState } from 'react';
import { Button } from '../../ui/Button';
import { Select, SelectOption } from '../../ui/Select';
import { tr } from '../locales/translate';
import { MemoryV2Error } from '../../orchestration/memoryV2/types';
import type { BackgroundJobInfo, BackgroundJobKind, BackgroundJobStatus } from '../../orchestration/memoryV2/backgroundOps';
import type { UsageRecord } from '../../orchestration/storage/usageLedger';
import { Action, dateText, reasonText, t, useRead, type CenterData } from './CenterShared';

function stages():Record<BackgroundJobKind,string> {
	return {
		extract:t('Extraction','提炼','提煉'),reconcile:t('Reconciliation','更新裁决','更新裁決'),
		dream:t('Consolidation','整理','整理'),wiki:t('Topic rebuild','主题重建','主題重建'),index:t('Indexing','本地索引','本機索引'),
	};
}
function states():Record<BackgroundJobStatus,string> {
	return {
		queued:t('Queued','排队中','排隊中'),running:t('Running','执行中','執行中'),
		'waiting-auth':t('Awaiting authorization','等待授权','等待授權'),
		'waiting-quota':t('Awaiting quota','等待额度','等待額度'),success:t('Completed','已完成','已完成'),
		failed:t('Failed','失败','失敗'),cancelled:t('Cancelled','已取消','已取消'),stale:t('Expired','已失效','已失效'),
	};
}

function aggregate(records:UsageRecord[],key:'total'|'cost') {
	const values=records.map(r=>r[key]);
	if (values.some(n=>n==null))return t('Unknown','未知','未知');
	return values.reduce<number>((sum,n)=>sum+(n??0),0).toLocaleString(undefined,{maximumSignificantDigits:7});
}

function Usage({data}:{data:CenterData}) {
	const ledger=data.host?.services.usageLedger;
	const config=data.host?.services.settings.memoryV2?.background;
	const load=useMemo(()=>ledger && !data.readOnly?async()=>{
		const now=new Date();
		const month=new Date(now.getFullYear(),now.getMonth(),1).getTime();
		const today=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
		const records=(await ledger.load()).filter(row=>row.at>=month && row.at<=now.getTime() &&
			['memory-extract','memory-reconcile','memory-consolidate','memory-wiki'].includes(row.kind));
		return {records,today:records.filter(row=>row.at>=today).length};
	}:undefined,[data.readOnly,ledger,data.revision]);
	const response=useRead(load,150);
	const info=response?.value;
	if (data.readOnly)return null;
	const labels=stages();
	const groups=[['memory-extract',labels.extract],['memory-reconcile',labels.reconcile],['memory-consolidate',labels.dream],['memory-wiki',labels.wiki]];
	return <section className="mvc-preview mvc-stack">
		<h3>{t('Background model usage · library','后台模型用量 · 全库','背景模型用量 · 全庫')}</h3>
		{!info ? <small role="status">{!load?reasonText('unavailable'):response?.error??tr('memory-v2-loading')}</small> :
			<>
				<div className="mvc-between">
					<span>{t('Today','今日','今日')} {info.today}{config?.dailyLimit!=null && ' / '+config.dailyLimit}</span>
					<span>{t('This month','本月','本月')} {info.records.length}{config?.monthlyLimit!=null && ' / '+config.monthlyLimit}</span>
				</div>
				<small>{t('Recorded model calls in local time. Missing usage or cost is shown as unknown.',
					'按本地时间统计已有账本记录。缺失的用量或费用显示为未知。','依本機時間統計已有帳本記錄。缺失的用量或費用顯示為未知。')}</small>
				{groups.map(([kind,label])=>{
					const rows=info.records.filter(row=>row.kind===kind);
					return rows.length>0 && <details key={kind}>
						<summary>{label} · {rows.length} · {aggregate(rows,'total')} Token · {t('Cost','费用','費用')} {aggregate(rows,'cost')}</summary>
						{rows.slice().reverse().map((row,i)=><p key={i}>{dateText(row.at)} · {row.providerId} · {row.model} · {row.total??'—'} Token · {row.cost??'—'}</p>)}
					</details>;
				})}
			</>}
	</section>;
}

function Job({data,job}:{data:CenterData;job:BackgroundJobInfo}) {
	const {service,context,busy}=data;
	const retry=['waiting-auth','waiting-quota','failed'].includes(job.status) &&
		!['unknown-dispatch','candidate-unrecoverable'].includes(job.error??'');
	const cancel=['queued','running','waiting-auth','waiting-quota'].includes(job.status);
	const act=(retrying:boolean)=>void data.run(async()=>{
		const current=(await service.backgroundListJobs(context)).find(other=>other.id===job.id);
		if (!current || current.status!==job.status || current.updatedAt!==job.updatedAt) throw new MemoryV2Error('conflict','');
		const changed=retrying?await service.backgroundRetry(job.id, context):await service.backgroundCancel(job.id, context);
		if (!changed) throw new MemoryV2Error('denied','',{reason:current.error});
		data.refresh();
	});
	return <div className="mvc-source">
		<div className="mvc-between">
			<strong>{stages()[job.kind]} · {states()[job.status]}</strong><small>{dateText(job.updatedAt)}</small>
		</div>
		<small>{job.id} · {t('Retries','重试次数','重試次數')} {job.retryCount}</small>
		{job.error && <p className="mvc-caption">{reasonText(job.error)}</p>}
		{!data.readOnly && <div className="mvc-actions">
			{retry && <Action icon="rotate-cw" disabled={busy || !data.enabled} onClick={()=>act(true)}>{t('Retry','重试','重試')}</Action>}
			{cancel && <Action icon="x" disabled={busy} onClick={()=>act(false)}>{t('Cancel task','取消任务','取消任務')}</Action>}
		</div>}
	</div>;
}

export function CenterQueue({data}:{data:CenterData}) {
	const {service,context,busy,host,workspace}=data;
	const [filter,setFilter]=useState('');
	
	const load=useMemo(()=>workspace?()=>service.backgroundListJobs(context):undefined,[service,workspace?.key,context,data.revision]);
	const result=useRead(load,80);
	const jobs=result?.value;
	const currentPaused=service.backgroundPaused();
	const pause=(value:boolean)=>void data.run(async()=>{
		const options=host?.services.settings.memoryV2;
		if (host?.saveMemoryV2Options && options) {
			await host.saveMemoryV2Options({...options,background:{extractModel:null,consolidateModel:null,...options.background,paused:value}}, 'pause');
		}
		if (value)service.backgroundPause();else service.backgroundResume();
		data.refresh();
		data.message(value?t('Background tasks paused','后台任务已暂停','背景任務已暫停'):t('Resumption requested','已请求恢复后台任务','已請求恢復背景任務'));
	});
	if (!workspace) return <p>{reasonText('workspace-unavailable')}</p>;
	const visible=jobs?.filter(job=>!filter || job.status===filter);
	return <section className="mvc-stack">
		<div className="mvc-between">
			<h2>{t('Background jobs','后台任务','背景任務')}</h2>
			<Action icon="refresh-cw" onClick={data.refresh}>{t('Refresh','刷新','重新整理')}</Action>
		</div>
		{!data.readOnly && <>
			<p className="mvc-caption">{t('Pause and resume apply to all background jobs in this library. Already dispatched requests may still incur charges.',
				'暂停和恢复对全库后台任务生效。已发出的请求仍可能计费。','暫停和恢復對全庫背景任務生效。已送出的請求仍可能計費。')}</p>
			<div className="mvc-actions">
				<Button disabled={busy || currentPaused===true} onClick={()=>pause(true)}>{t('Pause all','全部暂停','全部暫停')}</Button>
				<Button disabled={busy || !data.enabled || currentPaused===false} onClick={()=>pause(false)}>{t('Resume all','全部恢复','全部恢復')}</Button>
				{currentPaused && <span className="mvc-badge">{t('Paused','已暂停','已暫停')}</span>}
			</div>
		</>}
		<Usage data={data}/>
		<div className="mvc-between">
			<Select aria-label={t('Filter jobs','筛选任务','篩選任務')} value={filter} onValueChange={v=>setFilter(v??'')}>
				<SelectOption value="">{t('All states','全部状态','全部狀態')}</SelectOption>
				{Object.entries(states()).map(([key,label])=><SelectOption key={key} value={key}>{label}</SelectOption>)}
			</Select>
			{visible && <small>{visible.length} / {jobs?.length}</small>}
		</div>
		{!result ? <small role="status">{tr('memory-v2-loading')}</small> : result.error ?
			<p role="alert">{result.error}</p> : !visible?.length ? <p>{t('No matching tasks','没有符合条件的任务','沒有符合條件的任務')}</p> :
				visible.map(job=><Job key={job.id} data={data} job={job}/>)}
	</section>;
}
