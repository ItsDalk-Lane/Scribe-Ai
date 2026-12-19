import { DisclosureSummary } from '../../ui/Disclosure';
import { uiLanguage } from '../uiLanguage';
import type { CSSProperties } from 'react';
import { Badge } from '../../ui/Badge';
import { Icon } from '../../ui/Icon';
import { ListItem } from '../../ui/ListItem';
import { contextWindowRows } from '../chatMetrics';
import type { ContextUsage } from '../chatMetrics';
import { uiText } from '../uiText';
import MetricPopover, { ContextRing } from './MetricPopover';

export function ContextMetric({ context }: { context: ContextUsage }) {
	const text = uiText();
	const locale = uiLanguage();
	const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
	const integer = new Intl.NumberFormat(locale);
	const percent = new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });
	const figure = (n: number) => n >= 10_000 ? compact.format(n) : integer.format(n);
	const used = context.percent.toLocaleString(locale, { maximumFractionDigits: 2 });
	const baseHeading = text.chatContextStats.replace('{n}', used);
	const heading = context.estimated ? `${baseHeading} (${text.contextWindowEstimated})` : baseHeading;
	const rows = contextWindowRows(context);
	const segments = rows.length ? rows : [
		{ kind: 'systemPrompt', tokens: context.prompt },
		{ kind: 'available', tokens: context.remaining },
	].filter(({ tokens }) => tokens > 0);
	return <MetricPopover icon={<ContextRing percent={context.percent} />} label={heading}
		heading={text.contextWindow} panelClassName="scribe-context-window" showHeading={false} iconOnly interactive hover>
		<details className="scribe-context-window-details" open>
			<DisclosureSummary className="scribe-context-window-summary" hideIndicator>
				<strong>{text.contextWindow}</strong>
				{context.estimated && <Badge>{text.contextWindowEstimated}</Badge>}
				<span>{figure(context.prompt)} / {figure(context.capacity)} ({used}%)</span>
				<Icon name="chevron-down" />
			</DisclosureSummary>
			<div className="scribe-context-segments" aria-hidden="true">
				{segments.map(({ kind, tokens }) => <span key={kind} data-kind={kind}
					style={{ '--scribe-context-share': tokens } as CSSProperties} />)}
			</div>
			{rows.length > 0 && <>
				<dl className="scribe-context-breakdown">
					{rows.map(({ kind, tokens }) => <div className="scribe-context-row" key={kind}>
						<dt><span className="scribe-context-swatch" data-kind={kind} aria-hidden="true" />{text.chatContextCategories[kind]}</dt>
						<dd>{figure(tokens)}</dd><dd>{percent.format(tokens / context.capacity)}</dd>
					</div>)}
				</dl>
				{rows.filter(({ items }) => items.length > 0).map(({ kind, tokens, items }) =>
					<details key={kind} className="scribe-context-source-details">
						<DisclosureSummary className="scribe-context-row" hideIndicator>
							<span><Icon name="chevron-down" />{text.chatContextCategories[kind]}</span>
							<span>{figure(tokens)}</span><span>{integer.format(items.length)}</span>
						</DisclosureSummary>
						<ul className="scribe-context-source-list">
							{items.map(({ name, tokens }) => <ListItem className="scribe-context-source" key={name}>
								<span>{name}</span><span>{figure(tokens)}</span>
							</ListItem>)}
						</ul>
					</details>)}
			</>}
		</details>
	</MetricPopover>;
}
