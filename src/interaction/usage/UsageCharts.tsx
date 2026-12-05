import { useLayoutEffect, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { UsageBucket, UsageGranularity, UsageSummary } from '../../orchestration/usageStats';
import { usageDaySpan, usageDayTime } from '../../orchestration/usageStats';
import { Button } from '../../ui/Button';
import { axisLabelStep, barAxis, bucketValue, heatLayout, showsAxisLabel, type HeatCell, type UsageMetric } from './usageChart';
import { axisNumber, compactTokens, exactNumber, percent } from './usageFormat';
import { fill } from './usageSettingsText';
import { useUsageLocale } from './usageLocale';
import { isMouse, useUsageHover, type UsageTip } from './UsageHoverCard';

/** 图表宽度跟随容器；窄窗口下横向滚动，不缩小图内文字。 */
function useElementWidth() {
	const [element, setElement] = useState<HTMLDivElement | null>(null);
	const [width, setWidth] = useState(680);
	useLayoutEffect(() => {
		if (!element) return;
		const measure = () => setWidth(Math.max(300, Math.floor(element.getBoundingClientRect().width) || 680));
		measure();
		if (typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [element]);
	return [element, setElement, width] as const;
}

/** 第三行：30 天以内按小时或按天画柱状图。 */
export function UsageBarChart({ buckets, granularity, metric }: { buckets: readonly UsageBucket[]; granularity: UsageGranularity; metric: UsageMetric }) {
	const { text, f } = useUsageLocale();
	const hover = useUsageHover();
	const [canvas, setCanvas, width] = useElementWidth();
	const [hovered, setHovered] = useState<number | null>(null);
	const values = buckets.map((bucket) => bucketValue(bucket, metric));
	const axis = barAxis(metric, values);
	const height = 212;
	const left = metric === 'cacheRate' ? 46 : 56;
	const right = 14;
	const top = 16;
	const bottom = 30;
	const plotW = Math.max(120, width - left - right);
	const plotH = height - top - bottom;
	const y = (value: number) => top + plotH - (Math.max(axis.min, Math.min(axis.max, value)) - axis.min) / (axis.max - axis.min) * plotH;
	const count = buckets.length;
	const slotW = plotW / Math.max(1, count);
	const barW = Math.max(6, Math.min(44, slotW * 0.44));
	const step = axisLabelStep(count, width);
	let peakIndex = -1;
	let peakValue = -1;
	values.forEach((value, index) => {
		if (value !== null && value > peakValue) {
			peakValue = value;
			peakIndex = index;
		}
	});
	const hourly = granularity === 'hour';
	const titles = { tokens: text.tokensChart, requests: text.requestsChart, peak: hourly ? text.peakHourlyChart : text.peakDailyChart, cacheRate: text.cacheChart };
	const title = `${titles[metric]} · ${hourly ? text.byHour : text.byDay}`;
	const full = (bucket: UsageBucket) => hourly ? `${f.date(bucket.start)} ${f.hour(bucket.start)}`
		: `${f.date(bucket.start)} ${text.weekdays[new Date(bucket.start).getDay()]}`;
	const tipOf = (index: number): UsageTip => {
		const bucket = buckets[index]!;
		const peak = metric === 'peak' && index === peakIndex;
		const row = metric === 'requests' ? { label: text.requests, value: exactNumber(bucket.requests) }
			: metric === 'cacheRate' ? { label: text.cacheChart, value: percent(bucket.prompt > 0 ? bucket.cacheRead / bucket.prompt : undefined) }
				: { label: peak ? text.peakTokens : text.tokens, value: exactNumber(bucket.tokens) };
		return { title: full(bucket), rows: [{ ...row, dot: peak ? 'peak' as const : 'chart' as const }] };
	};
	const enter = (index: number, event: ReactPointerEvent<SVGGElement>) => {
		if (!canvas || !isMouse(event)) return;
		setHovered(index);
		hover.follow(tipOf(index), canvas, event.clientX, event.clientY);
	};
	const move = (index: number, event: ReactPointerEvent<SVGGElement>) => {
		if (canvas && isMouse(event)) hover.follow(tipOf(index), canvas, event.clientX, event.clientY);
	};
	const leave = () => { setHovered(null); hover.hide(); };
	const meta = metric === 'peak' && peakIndex >= 0 && peakValue > 0
		? fill(text.barPeak, { value: compactTokens(peakValue, f.language), label: full(buckets[peakIndex]!) }) : '';

	return <div className="scribe-usage-bars">
		<div className="scribe-usage-bars-top">
			<div className="scribe-usage-bars-title">{title}</div>
			{meta && <div className="scribe-usage-bars-meta">{meta}</div>}
		</div>
		<div className="scribe-usage-canvas" ref={setCanvas} role="img" aria-label={text.chartAria}>
			<svg className="scribe-usage-svg" data-metric={metric} viewBox={`0 0 ${width} ${height}`} width={width} height={height}>
				{axis.ticks.map((tick) => <g key={tick}>
					<line className="scribe-usage-grid" x1={left} x2={width - right} y1={Math.round(y(tick)) + 0.5} y2={Math.round(y(tick)) + 0.5} />
					<text className="scribe-usage-axis" x={left - 10} y={y(tick) + 4} textAnchor="end">
						{metric === 'cacheRate' ? `${tick}%` : metric === 'requests' ? exactNumber(tick) : axisNumber(tick, f.language)}</text>
				</g>)}
				{metric === 'peak' && peakIndex >= 0 && peakValue > 0 && <line className="scribe-usage-peak-line" x1={left} x2={width - right}
					y1={Math.round(y(peakValue)) + 0.5} y2={Math.round(y(peakValue)) + 0.5} strokeDasharray="4 4" />}
				{buckets.map((bucket, index) => {
					const value = values[index]!;
					const slotX = left + index * slotW;
					const barHeight = value !== null && value > 0 ? Math.max(3, top + plotH - y(value)) : 0;
					const radius = Math.min(4, barW / 2, barHeight / 2);
					const x = slotX + (slotW - barW) / 2;
					const barTop = top + plotH - barHeight;
					return <g key={bucket.start} className="scribe-usage-slot" data-hovered={hovered === index ? '' : undefined}
						data-peak={metric === 'peak' && index === peakIndex ? '' : undefined}
						onPointerEnter={(event) => enter(index, event)} onPointerMove={(event) => move(index, event)} onPointerLeave={leave}>
						<rect className="scribe-usage-slot-bg" x={slotX} y={top} width={slotW} height={plotH} />
						{barHeight > 0 && <path className="scribe-usage-bar" d={`M${x},${barTop + barHeight} L${x},${barTop + radius} Q${x},${barTop} ${x + radius},${barTop} `
							+ `L${x + barW - radius},${barTop} Q${x + barW},${barTop} ${x + barW},${barTop + radius} L${x + barW},${barTop + barHeight} Z`} />}
						{showsAxisLabel(index, count, step) && <text className="scribe-usage-axis" x={slotX + slotW / 2} y={top + plotH + 20} textAnchor="middle">
							{hourly ? f.hour(bucket.start) : f.axisDay(bucket.start)}</text>}
					</g>;
				})}
			</svg>
		</div>
	</div>;
}

/** 第三行：超过 30 天画每日热力图。可点选一到多天，指标与摘要随之按选区统计。 */
export function UsageHeatmap({ full, shown, metric, start, end, selection, onSelection, onDrill }: {
	full: UsageSummary; shown: UsageSummary; metric: UsageMetric; start: number; end: number;
	selection: { start: string; end: string } | null; onSelection: (next: { start: string; end: string } | null) => void;
	onDrill: (start: string, end: string) => void;
}) {
	const { text, f } = useUsageLocale();
	const hover = useUsageHover();
	const [wrap, setWrap, width] = useElementWidth();
	const ordered = selection && (selection.start <= selection.end ? selection : { start: selection.end, end: selection.start });
	const layout = heatLayout(full, metric, start, end, width, f.monthLabel);
	const days = ordered ? usageDaySpan(usageDayTime(ordered.start), usageDayTime(ordered.end)) : 0;
	const subtitles = { tokens: text.heatmapTokens, requests: text.heatmapRequests, peak: text.heatmapPeak, cacheRate: text.heatmapCache };
	const stat = (value: string, exact: string) => <span className="scribe-usage-stat"
		onPointerEnter={(event) => { if (isMouse(event)) hover.show({ text: exact }, event.currentTarget); }} onPointerLeave={hover.hide}>{value}</span>;
	const tipOf = (cell: HeatCell): UsageTip => ({ title: f.weekday(cell.at) + (cell.peak ? ' · ' + text.peakMarker : ''), rows: [
		{ label: text.tokens, value: exactNumber(cell.bucket?.tokens ?? 0), dot: 'chart' },
		{ label: text.requests, value: exactNumber(cell.bucket?.requests ?? 0) },
		{ label: text.cacheChart, value: percent(cell.bucket && cell.bucket.prompt > 0 ? cell.bucket.cacheRead / cell.bucket.prompt : undefined) }] });
	const enter = (cell: HeatCell, event: ReactPointerEvent<SVGRectElement>) => {
		if (wrap && isMouse(event)) hover.follow(tipOf(cell), wrap, event.clientX, event.clientY);
	};
	const move = (cell: HeatCell, event: ReactPointerEvent<SVGRectElement>) => {
		if (wrap && isMouse(event)) hover.follow(tipOf(cell), wrap, event.clientX, event.clientY);
	};
	const click = (day: string, event: MouseEvent<SVGRectElement>) => onSelection(event.shiftKey && selection
		? { start: selection.start, end: day } : selection?.start === day && selection.end === day ? null : { start: day, end: day });

	return <div className="scribe-usage-heat">
		<div className="scribe-usage-heat-header">
			<div>
				<div className="scribe-usage-heat-title">{text.heatmap}</div>
				<div className="scribe-usage-heat-subtitle">{subtitles[metric]}</div>
			</div>
			{ordered ? <div className="scribe-usage-selection">
				<span className="scribe-usage-selection-badge">{fill(text.daysSelected, { count: days })}</span>
				{days <= 30 && <Button size="sm" className="scribe-usage-selection-button" data-primary=""
					onClick={() => onDrill(ordered.start, ordered.end)}>{text.showBars}</Button>}
				<Button size="sm" className="scribe-usage-selection-button" onClick={() => onSelection(null)}>{text.clearSelection}</Button>
			</div> : <span className="scribe-usage-hint">{text.heatmapHint}</span>}
		</div>
		<div className="scribe-usage-summary">
			<span className="scribe-usage-range">{f.long(ordered ? usageDayTime(ordered.start) : start)} – {f.long(ordered ? usageDayTime(ordered.end) : end)}</span>
			<span className="scribe-usage-stats">
				{stat(fill(text.summaryTokens, { value: compactTokens(shown.tokens, f.language) }), fill(text.exactTokens, { value: exactNumber(shown.tokens) }))}
				<span>·</span>
				{stat(fill(text.summaryRequests, { value: exactNumber(shown.requests) }), fill(text.exactRequests, { value: exactNumber(shown.requests) }))}
				<span>·</span>
				{stat(fill(text.summaryPeak, { value: compactTokens(shown.peakTokens, f.language) }),
					fill(text.exactPeak, { value: exactNumber(shown.peakTokens), date: f.date(shown.peakDay ? usageDayTime(shown.peakDay) : 0) }))}
				<span>·</span>
				<span>{fill(text.summaryCache, { value: percent(shown.cacheRate) })}</span>
			</span>
		</div>
		<div className="scribe-usage-canvas" ref={setWrap} role="img" aria-label={text.heatmapAria}>
			<svg className="scribe-usage-svg" viewBox={`0 0 ${layout.width} ${layout.height}`} width={layout.width} height={layout.height}>
				{([[0, 1], [2, 3], [4, 5], [6, 0]] as const).map(([row, weekday]) => <text key={row} className="scribe-usage-axis" x="0"
					y={layout.top + row * layout.step + layout.cell - 1}>{text.weekdays[weekday]}</text>)}
				{layout.months.map((month) => <text key={month.x} className="scribe-usage-axis" x={month.x} y="12">{month.label}</text>)}
				{layout.cells.map((cell) => {
					const inside = ordered !== null && cell.day >= ordered.start && cell.day <= ordered.end;
					return <rect key={cell.day} className="scribe-usage-heat-cell" data-level={cell.level}
						data-selected={ordered && inside ? '' : undefined} data-dimmed={ordered && !inside ? '' : undefined}
						data-peak={metric === 'peak' && cell.peak ? '' : undefined}
						x={layout.left + cell.week * layout.step} y={layout.top + cell.row * layout.step} width={layout.cell} height={layout.cell}
						rx={Math.max(2, Math.round(layout.cell * 0.24))}
						onPointerEnter={(event) => enter(cell, event)} onPointerMove={(event) => move(cell, event)} onPointerLeave={hover.hide}
						onClick={(event) => click(cell.day, event)} />;
				})}
			</svg>
		</div>
		<div className="scribe-usage-legend">
			<span>{text.less}</span>
			{[0, 1, 2, 3, 4].map((level) => <span key={level} className="scribe-usage-swatch" data-level={level} />)}
			<span>{text.more}</span>
		</div>
	</div>;
}
