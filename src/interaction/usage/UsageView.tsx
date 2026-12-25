import { useEffect, useState } from 'react';
import { ItemView, Modal, type WorkspaceLeaf } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { resolveUsageRange, usageSelectionWindow, type UsageRangeState } from '../../orchestration/usageRange';
import { summarizeUsage, usageChartKind, usageProviders } from '../../orchestration/usageStats';
import type { UsageLedger, UsageRecord } from '../../orchestration/storage/usageLedger';
import type { ModelTraces } from '../../orchestration/storage/modelTrace';
import { EmptyState } from '../../ui/EmptyState';
import { Spinner } from '../../ui/Spinner';
import { createHostContentRoot } from '../../ui/host/createHostContentRoot';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import type { UsageMetric } from './usageChart';
import { UsageBarChart, UsageHeatmap } from './UsageCharts';
import { UsageDateFilter } from './UsageDateFilter';
import { UsageHoverProvider } from './UsageHoverCard';
import { UsageLocaleProvider, useUsageLocale } from './usageLocale';
import { MemoryUsage } from './MemoryUsage';
import { UsageMetrics } from './UsageMetrics';
import { UsageTrace } from './UsageTrace';
import { UsageModelFilter, type UsageChoice } from './UsageModelFilter';
import { usageSettingsText } from './usageSettingsText';

export const USAGE_VIEW = 'scribe-usage-view';
export const USAGE_VIEW_ICON = 'chart-column-decreasing';
export const usageViewTitle = () => usageSettingsText().title;

function UsagePage({ ledger, traces, app, providerLabel, currentBootId }: {
	ledger: UsageLedger; traces?: ModelTraces; app: ScribeAiPlugin['app']; providerLabel: (id: string) => string; currentBootId?: string;
}) {
	const { text } = useUsageLocale();
	const [records, setRecords] = useState<readonly UsageRecord[]>();
	const [failed, setFailed] = useState(false);
	const [range, setRange] = useState<UsageRangeState>({ preset: 'all', start: 0, end: 0, followNow: false });
	const [choice, setChoice] = useState<UsageChoice>({});
	const [metric, setMetric] = useState<UsageMetric>('tokens');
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
	const selectedWindow = heat && selection && usageSelectionWindow(window, selection);
	const shown = records && (selectedWindow ? summarizeUsage(records, { ...scope, ...selectedWindow }, 'day') : full);
	const drill = (start: string, end: string) => {
		setRange({ preset: 'custom', ...usageSelectionWindow(window, { start, end }), followNow: false });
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
			<UsageMetrics summary={shown} metric={metric} onMetric={setMetric} />
			{heat
				? <UsageHeatmap full={full} shown={shown} metric={metric} start={window.start} end={window.end}
					selection={selection} onSelection={setSelection} onDrill={drill} />
				: <UsageBarChart buckets={full.buckets} granularity={window.granularity} metric={metric} />}
		</section>}
		<MemoryUsage records={records} filter={{...scope,...selectedWindow}} />
		{traces && <UsageTrace app={app} traces={traces} revision={records} providerLabel={providerLabel} ledgerTokens={shown.tokens}
			currentBootId={currentBootId}
			filter={{ ...scope, ...(range.preset === 'all' && !selectedWindow && { start: 0 }), ...selectedWindow }} />}
	</div>;
}

function UsageContent({ plugin }: { plugin: ScribeAiPlugin }) {
	const { settings, communication, usageLedger, orchestration } = plugin.services;
	const label = (id: string) => settings.communication.providerNames[id] ?? settings.customProviders[id]?.label
		?? communication.models.providers().find((provider) => provider.id === id)?.label ?? id;
	return <UsageLocaleProvider><UsageHoverProvider>
		<UsagePage ledger={usageLedger} traces={orchestration?.conversations.modelTraces} app={plugin.app} providerLabel={label}
			currentBootId={communication.models.runtimeInstanceId} />
	</UsageHoverProvider></UsageLocaleProvider>;
}

export function openUsageModal(plugin: ScribeAiPlugin, onClose: () => void): Modal {
	const modal = new Modal(plugin.app);
	modal.modalEl.addClass('scribe-usage-modal');
	const titleId = 'scribe-usage-' + crypto.randomUUID();
	modal.modalEl.setAttrs({ role: 'dialog', 'aria-labelledby': titleId });
	const root = createModalContentRoot(modal, plugin.app.keymap);
	modal.onClose = () => { root.unmount(); onClose(); };
	modal.open();
	root.render(<><span id={titleId} hidden>{usageViewTitle()}</span><UsageContent plugin={plugin} /></>);
	return modal;
}

export class UsageView extends ItemView {
	private root?: ReturnType<typeof createHostContentRoot>;

	constructor(leaf: WorkspaceLeaf, private readonly plugin: ScribeAiPlugin) { super(leaf); }

	override getViewType() { return USAGE_VIEW; }
	override getDisplayText() { return usageViewTitle(); }
	override getIcon() { return USAGE_VIEW_ICON; }

	override async onOpen() {
		this.contentEl.addClass('scribe-usage-view');
		this.root = createHostContentRoot(this.contentEl, {
			root: this.contentEl,
			keyboard: { keymap: this.plugin.app.keymap, parentScope: this.scope ?? this.plugin.app.scope },
		});
		this.root.render(<UsageContent plugin={this.plugin} />);
	}

	override async onClose() { this.root?.unmount(); this.root = undefined; }
}
