import { useEffect, useState } from 'react';
import type { App, Modal } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { resolveUsageRange, type UsageRangeState } from '../../orchestration/usageRange';
import { summarizeUsage, usageChartKind, usageDayTime, usageProviders } from '../../orchestration/usageStats';
import type { UsageLedger, UsageRecord } from '../../orchestration/storage/usageLedger';
import { EmptyState } from '../../ui/EmptyState';
import { IconButton } from '../../ui/IconButton';
import { Spinner } from '../../ui/Spinner';
import { createHostContentRoot } from '../../ui/host/createHostContentRoot';
import type { UsageMetric } from './usageChart';
import { UsageBarChart, UsageHeatmap } from './UsageCharts';
import { UsageDateFilter } from './UsageDateFilter';
import { UsageHoverProvider } from './UsageHoverCard';
import { UsageLocaleProvider, useUsageLocale } from './usageLocale';
import { UsageMetrics } from './UsageMetrics';
import { UsageModelFilter, type UsageChoice } from './UsageModelFilter';

function nextDayStart(at: number): number {
	const date = new Date(at);
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

function UsagePage({ ledger, providerLabel }: { ledger: UsageLedger; providerLabel: (id: string) => string }) {
	const { text } = useUsageLocale();
	const [records, setRecords] = useState<readonly UsageRecord[]>();
	const [failed, setFailed] = useState(false);
	const [range, setRange] = useState<UsageRangeState>({ preset: 'all', start: 0, end: 0, followNow: false });
	const [choice, setChoice] = useState<UsageChoice>({});
	const [metric, setMetric] = useState<UsageMetric>('tokens');
	const [expanded, setExpanded] = useState(true);
	const [selection, setSelection] = useState<{ start: string; end: string } | null>(null);
	useEffect(() => {
		let active = true;
		const refresh = async () => {
			try {
				const all = await ledger.load();
				if (active) setRecords([...all]);
			} catch {
				if (active) setFailed(true);
			}
		};
		void refresh();
		// 请求收尾后账本会通知，页面随之更新。
		const unsubscribe = ledger.subscribe(() => { void refresh(); });
		return () => { active = false; unsubscribe(); };
	}, [ledger]);

	const now = Date.now();
	const window = resolveUsageRange(range, now, records?.[0]?.at);
	const heat = usageChartKind(window) === 'heatmap';
	const scope = { start: window.start, end: window.end, ...choice };
	const full = records && summarizeUsage(records, scope, window.granularity);
	const counts = records && usageProviders(records, window);
	// 热力图有选区时，指标与摘要按选区统计；格子仍显示整个时间范围。
	const ordered = heat && selection && (selection.start <= selection.end ? selection : { start: selection.end, end: selection.start });
	const from = ordered ? usageDayTime(ordered.start) : window.start;
	const to = ordered ? nextDayStart(usageDayTime(ordered.end)) - 1 : window.end;
	const shown = records && (ordered ? summarizeUsage(records, { ...scope, start: from, end: to }, 'day') : full);
	const drill = (start: string, end: string) => {
		setRange({ preset: 'custom', start: usageDayTime(start), end: nextDayStart(usageDayTime(end)) - 1, followNow: false });
		setSelection(null);
	};

	if (failed) return <EmptyState as="div" role="alert">{text.loadFailed}</EmptyState>;
	if (!records || !full || !shown) return <div className="scribe-usage-loading" role="status"><Spinner /></div>;
	return <div className="scribe-usage">
		<div className="scribe-usage-filters" role="group" aria-label={text.filters}>
			<UsageDateFilter range={range} firstAt={records[0]?.at} now={now}
				onChange={(next) => { setRange(next); setSelection(null); }} />
			<UsageModelFilter value={choice} providers={counts?.providers ?? []} total={counts?.requests ?? 0}
				label={providerLabel} onChange={setChoice} />
		</div>
		{records.length === 0 ? <EmptyState as="div">{text.empty}</EmptyState> : <section className="scribe-usage-card" aria-label={text.overview}>
			<UsageMetrics summary={shown} metric={metric} onMetric={(next) => { setMetric(next); setExpanded(true); }} />
			<div className="scribe-usage-divider">
				<IconButton icon="chevron-down" size="sm" className="scribe-usage-collapse" aria-expanded={expanded}
					aria-label={expanded ? text.collapseChart : text.expandChart} onClick={() => setExpanded(!expanded)} />
			</div>
			{expanded && (heat
				? <UsageHeatmap full={full} shown={shown} metric={metric} start={window.start} end={window.end}
					selection={selection} onSelection={setSelection} onDrill={drill} />
				: <UsageBarChart buckets={full.buckets} granularity={window.granularity} metric={metric} />)}
		</section>}
	</div>;
}

/** 设置里的「用量」页：独立账本的汇总、筛选和图表。返回卸载函数。 */
export function renderUsageSettings(panel: HTMLElement, plugin: ScribeAiPlugin): () => void {
	const { app, services } = plugin;
	const setting = (app as App & { setting?: Pick<Modal, 'contentEl'> & { scope?: Modal['scope'] } }).setting;
	// 弹层以整个设置弹窗为边界：用量页收起图表或没有记录时很矮，以它为边界会把日期弹层压扁。
	const root = createHostContentRoot(panel, { root: setting?.contentEl ?? panel,
		keyboard: setting?.scope ? { keymap: app.keymap, parentScope: setting.scope } : undefined });
	const { settings, communication } = services;
	const label = (id: string) => settings.communication.providerNames[id] ?? settings.customProviders[id]?.label
		?? communication.models.providers().find((provider) => provider.id === id)?.label ?? id;
	root.render(<UsageLocaleProvider><UsageHoverProvider>
		<UsagePage ledger={services.usageLedger} providerLabel={label} />
	</UsageHoverProvider></UsageLocaleProvider>);
	return () => root.unmount();
}
