import type { UsageSummary } from '../../orchestration/usageStats';
import { IconButton } from '../../ui/IconButton';
import { Tab, TabList, Tabs } from '../../ui/Tabs';
import type { UsageMetric } from './usageChart';
import { compactTokens, exactNumber, localTime, percent } from './usageFormat';
import { isMouse, useUsageHover, type UsageTip } from './UsageHoverCard';
import { useUsageLocale } from './usageLocale';
import { fill } from './usageSettingsText';

interface Card { metric: UsageMetric; title: string; value: string; sub?: string; help?: string; tip: UsageTip }

/** 第二行：四张指标卡同时是图表维度的标签页。数值悬停显示精确数字，问号悬停或聚焦显示口径。 */
export function UsageMetrics({ summary, metric, onMetric }: { summary: UsageSummary; metric: UsageMetric; onMetric: (metric: UsageMetric) => void }) {
	const { text, f } = useUsageLocale();
	const hover = useUsageHover();
	const peakAt = summary.peakDay ? localTime(summary.peakDay, '00:00') : undefined;
	const hasNonConversation = summary.bySource.completion > 0 || summary.bySource.quickAction > 0 || summary.bySource.knowledge > 0
		|| summary.bySource.memoryRetro > 0 || summary.bySource.memoryDeep > 0 || summary.bySource.memoryExtract > 0
		|| summary.bySource.memoryReconcile > 0 || summary.bySource.memoryConsolidate > 0 || summary.bySource.memoryWiki > 0 || (summary.bySource.cacheWarming ?? 0) > 0;
	const sourceRows = hasNonConversation ? [
		...(summary.bySource.conversation > 0 ? [{ label: text.sourceConversation, value: exactNumber(summary.bySource.conversation) }] : []),
		...(summary.bySource.knowledge > 0 ? [{ label: text.sourceKnowledge, value: exactNumber(summary.bySource.knowledge) }] : []),
		...(summary.bySource.memoryRetro > 0 ? [{ label: text.sourceMemoryRetro, value: exactNumber(summary.bySource.memoryRetro) }] : []),
		...(summary.bySource.memoryDeep > 0 ? [{ label: text.sourceMemoryDeep, value: exactNumber(summary.bySource.memoryDeep) }] : []),
		...(summary.bySource.memoryExtract > 0 ? [{ label: text.sourceMemoryExtract, value: exactNumber(summary.bySource.memoryExtract) }] : []),
		...(summary.bySource.memoryReconcile > 0 ? [{ label: text.sourceMemoryReconcile, value: exactNumber(summary.bySource.memoryReconcile) }] : []),
		...(summary.bySource.memoryConsolidate > 0 ? [{ label: text.sourceMemoryConsolidate, value: exactNumber(summary.bySource.memoryConsolidate) }] : []),
		...(summary.bySource.cacheWarming ? [{ label: text.sourceCacheWarming, value: exactNumber(summary.bySource.cacheWarming) }] : []),
		...(summary.bySource.memoryWiki > 0 ? [{ label: text.sourceMemoryWiki, value: exactNumber(summary.bySource.memoryWiki) }] : []),
		...(summary.bySource.quickAction > 0 ? [{ label: text.sourceQuickAction, value: exactNumber(summary.bySource.quickAction) }] : []),
		...(summary.bySource.completion > 0 ? [{ label: text.sourceCompletion, value: exactNumber(summary.bySource.completion) }] : []),
	] : [];
	const cards: Card[] = [
		{ metric: 'tokens', title: text.totalTokens, value: compactTokens(summary.tokens, f.language), help: text.totalTokensHelp,
			tip: { title: text.tokensTip, rows: [{ label: text.tokens, value: exactNumber(summary.tokens), dot: 'chart' },
				...sourceRows,
				...(summary.unreported ? [{ label: fill(text.unreported, { count: summary.unreported }) }] : [])] } },
		{ metric: 'requests', title: text.totalRequests, value: exactNumber(summary.requests),
			tip: { title: text.requestsTip, rows: [{ label: text.requests, value: fill(text.times, { count: exactNumber(summary.requests) }), dot: 'chart' }] } },
		{ metric: 'peak', title: text.peakDay, value: summary.peakTokens > 0 ? compactTokens(summary.peakTokens, f.language) : '0', help: text.peakDayHelp,
			...(peakAt !== undefined && { sub: f.date(peakAt) }), tip: { title: text.peakTip, rows: [
				{ label: text.peakTokens, value: exactNumber(summary.peakTokens), dot: 'chart' },
				...(peakAt !== undefined ? [{ label: text.peakDate, value: f.long(peakAt) }] : [])] } },
		{ metric: 'cacheRate', title: text.cacheRate, value: percent(summary.cacheRate), help: text.cacheRateHelp,
			tip: { title: text.cacheTip, rows: [
				{ label: text.hitRate, value: percent(summary.cacheRate), dot: 'chart' },
				{ label: text.cacheRead, value: exactNumber(summary.pairedCacheRead) },
				{ label: text.pairedPrompt, value: exactNumber(summary.pairedPrompt) }] } },
	];
	return <Tabs value={metric} onValueChange={(value: UsageMetric) => onMetric(value)}>
		<TabList className="scribe-usage-metrics" aria-label={text.metricTabs}>
			{cards.map((card) => <div key={card.metric} className="scribe-usage-metric" data-selected={metric === card.metric ? '' : undefined}>
				<Tab value={card.metric} className="scribe-usage-metric-tab">
					<span className="scribe-usage-metric-title">{card.title}</span>
					<span className="scribe-usage-metric-line">
						<span className="scribe-usage-metric-value" onPointerEnter={(event) => { if (isMouse(event)) hover.show(card.tip, event.currentTarget); }}
							onPointerLeave={hover.hide}>{card.value}</span>
						{card.sub && <span className="scribe-usage-metric-sub">{card.sub}</span>}
					</span>
				</Tab>
				{card.help && <IconButton icon="circle-help" variant="ghost" size="sm" className="scribe-usage-metric-help"
					aria-label={fill(text.helpLabel, { title: card.title })}
					onPointerEnter={(event) => { if (isMouse(event)) hover.show({ text: card.help }, event.currentTarget, 'end'); }} onPointerLeave={hover.hide}
					onFocus={(event) => hover.show({ text: card.help }, event.currentTarget, 'end')} onBlur={hover.hide} />}
			</div>)}
		</TabList>
	</Tabs>;
}
