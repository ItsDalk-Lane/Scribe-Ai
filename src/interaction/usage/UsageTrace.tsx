import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { updateDisclosure } from '../../ui/Disclosure';
import { Modal, type App } from 'obsidian';
import type { ModelTraces, TraceConversation, TraceDetail, TraceRequest, TraceStatus } from '../../orchestration/storage/modelTrace';
import { standaloneSessionSource } from '../../orchestration/storage/standaloneTraces';
import type { UsageFilter } from '../../orchestration/usageStats';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { SegmentedRadio, SegmentedRadioGroup } from '../../ui/SegmentedRadio';
import { Spinner } from '../../ui/Spinner';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { addedInput, filterTraceSessions, partText, requestInput, requestOutput, type TraceInput, type TracePart } from './traceContent';
import { traceText } from './traceText';
import { compactTokens, exactNumber } from './usageFormat';
import { UsageLocaleProvider, useUsageLocale } from './usageLocale';

interface TraceSelection { session: TraceConversation; request?: TraceRequest }
type ProviderLabel = (id: string) => string;
const pageSize = 50;
const number = (value: number | undefined) => value === undefined ? '—' : exactNumber(value);
const formatDuration = (ms: number) => `${(Math.max(0, ms) / 1_000).toFixed(1)}s`;
const elapsed = ({ at, endedAt }: TraceRequest) => endedAt === undefined ? '—' : formatDuration(endedAt - at);
const lastActivity = (requests: TraceRequest[]) => requests.reduce((last, request) => Math.max(last, request.endedAt ?? request.at), 0);
const total = (requests: TraceRequest[]) => requests.some(request => request.total !== undefined)
	? requests.reduce((sum, { total }) => sum + (total ?? 0), 0) : undefined;

function requestText(status: TraceStatus) {
	return status === 'ended' ? 'done' : status === 'failed' ? 'error' : status === 'cancelled' || status === 'limit' ? 'stopped'
		: status === 'tools' ? 'active' : 'neutral';
}

function RequestBadges({ request, showSource = true }: { request: TraceRequest; showSource?: boolean }) {
	const { f } = useUsageLocale();
	const { label, source, status } = traceText(f.language);
	return <span className="scribe-trace-badges">
		{showSource && <Badge>{source(request.source)}</Badge>}<Badge tone={requestText(request.status)}>{status(request.status)}</Badge>
		{request.attempt > 0 && <Badge>{label('attempt').replace('{count}', String(request.attempt + 1))}</Badge>}
		{request.send > 0 && <Badge>{label('send').replace('{count}', String(request.send + 1))}</Badge>}
	</span>;
}

function TraceTime({ at, seconds = false }: { at: number; seconds?: boolean }) {
	const { f } = useUsageLocale();
	const time = f.time(at) + (seconds ? ':' + String(new Date(at).getSeconds()).padStart(2, '0') : '');
	return <time dateTime={new Date(at).toISOString()}>
		<span>{time}</span><small>{f.axisDay(at)}</small>
	</time>;
}

function RowTitle({ children }: { children: ReactNode }) {
	return <Button variant="ghost" size="sm" className="scribe-trace-row-title">{children}</Button>;
}

function prefixTone(verdict: NonNullable<TraceRequest['prefix']>['verdict']) {
	return verdict.kind === 'append' || verdict.kind === 'identical' ? 'done'
		: verdict.kind === 'break' ? (verdict.category === 'transient-tail' ? 'neutral' : 'stopped') : 'neutral';
}

function warmingTone(warming: NonNullable<NonNullable<TraceRequest['prefix']>['warming']>) {
	return warming.state === 'warmed' ? 'done'
		: warming.state === 'stopped-on-unload' || warming.state === 'stopped-on-restart' ? 'stopped'
			: warming.state === 'failed' ? 'error' : 'neutral';
}

function RequestPrefixBadges({ request }: { request: TraceRequest }) {
	const { f } = useUsageLocale();
	const { prefixVerdict, warmingSummary } = traceText(f.language);
	const info = request.prefix;
	if (!info) return null;
	return <div className="scribe-trace-badges" data-testid="prefix-diagnostics">
		<Badge tone={prefixTone(info.verdict)}>{prefixVerdict(info.verdict)}</Badge>
		{info.warming && <Badge tone={warmingTone(info.warming)}>{warmingSummary(info.warming)}</Badge>}
	</div>;
}

function RequestPrefixDetails({ request }: { request: TraceRequest }) {
	const { f } = useUsageLocale();
	const { label, prefixOptions, diffCategory, cacheRetention, transportMode, toolChanges, systemEvidence, messageEvidence,
		messageReuse, outcome } = traceText(f.language);
	const info = request.prefix;
	if (!info) return null;
	const unknown = label('prefixUnknown');
	// 距上次派发/保温以本次诊断提交时刻为准；旧记录缺少该时刻时降级为请求快照时刻。
	const diagnosticAt = info.diagnosticAt ?? request.at;
	const since = (at: number | undefined) => at === undefined ? unknown : formatDuration(Math.max(0, diagnosticAt - at));
	const yesNo = (value: boolean | undefined) => value === undefined ? unknown : value ? label('prefixYes') : label('prefixNo');
	const breakpointLabel = (item: { segment: string; position: number }) =>
		item.segment === 'messages' ? `#${item.position}` : `${item.segment}#${item.position}`;
	const breakpoints = info.breakpoints;
	const currentBreakpoints = breakpoints?.current ?? [];
	const previousBreakpoints = breakpoints?.previous;
	const lookback = breakpoints ? label('prefixLookback').replace('{count}', String(breakpoints.lookbackPositions)) : '';
	const ranges = breakpoints ? currentBreakpoints.filter((item) => item.segment === 'messages').map((item) =>
		label('prefixLookbackRange').replace('{position}', String(item.position))
			.replace('{from}', String(Math.max(1, item.position - (breakpoints.lookbackPositions - 1))))) : [];
	const category = info.verdict.kind === 'break' && info.verdict.category ? diffCategory(info.verdict.category) : undefined;
	const toolText = toolChanges(info.tools);
	const build = [info.pluginBuild ?? unknown, info.recordVersion === undefined ? unknown : `v${info.recordVersion}`].join(' · ');
	return <div className="scribe-trace-prefix-details" data-testid="prefix-details">
		{info.options?.changed.length ? <p>{prefixOptions(info.options.changed)}</p> : null}
		<p>{label('prefixPreviousInput')}: {info.previousInput === undefined ? label('unknownNotReported') : number(info.previousInput)}</p>
		<p>{label('prefixProviderCacheRead')}: {request.cacheRead === undefined ? label('unknownNotReported') : number(request.cacheRead)}</p>
		<p>{label('prefixEstimatedStable')}: {info.estimatedStableTokens === undefined ? unknown : number(info.estimatedStableTokens)}</p>
		<p>{label('prefixReusableStable')}: {info.reusableStableTokens === undefined ? unknown : number(info.reusableStableTokens)}</p>
		<p>{label('prefixMessageReuse')}: {messageReuse(info.messageReuse)}</p>
		<p>{label('prefixOutcome')}: {outcome(info.outcome)}</p>
		<p>{label('prefixProviderCacheWrite')}: {info.providerCache?.write === undefined ? label('unknownNotReported') : number(info.providerCache.write)}</p>
		<p>{label('prefixSincePreviousDispatch')}: {since(info.previousAt)}</p>
		<p>{label('prefixPreviousSuccessfulAt')}: {since(info.previousSuccessfulAt)}</p>
		<p>{label('prefixSinceLastWarmed')}: {since(info.lastWarmedAt)}</p>
		<p>{label('prefixStableBoundary')}: {info.stablePrefix === undefined ? unknown
			: label('prefixStableBoundaryValue').replace('{messages}', String(info.stablePrefix.messages))
				.replace('{blocks}', info.stablePrefix.blocks === undefined ? unknown : String(info.stablePrefix.blocks))}</p>
		<p>{label('prefixCacheRetention')}: {cacheRetention(info.cacheRetention)}</p>
		<p>{label('prefixRestarted')}: {yesNo(info.restarted)}</p>
		<p>{label('prefixTransport')}: {transportMode(info.transport)}{info.threadRebuilt === true ? ` (${label('transportThreadRebuilt')})` : ''}</p>
		{info.transport === 'thread-continue' ? <p>{label('transportThreadNote')}</p> : null}
		{info.logicalMessageCount !== undefined || info.wireMessageCount !== undefined ? <p>
			{label('prefixMessageCounts')
				.replace('{logical}', info.logicalMessageCount === undefined ? unknown : String(info.logicalMessageCount))
				.replace('{wire}', info.wireMessageCount === undefined ? unknown : String(info.wireMessageCount))}
		</p> : null}
		{category ? <p>{label('prefixCategory')}: {category}</p> : null}
		<p>{label('prefixSystemEvidence')}: {systemEvidence(info.differences?.systemChanged)}</p>
		<p>{label('prefixMessageEvidence')}: {messageEvidence(info.differences?.messages)}</p>
		<p>{label('prefixPreviousBreakpoints')}: {!breakpoints ? unknown : previousBreakpoints === undefined ? unknown
			: previousBreakpoints.length ? previousBreakpoints.map(breakpointLabel).join(', ') : label('prefixNoBreakpoints')}</p>
		<p>{label('prefixCurrentBreakpoints')}: {!breakpoints ? unknown
			: currentBreakpoints.length ? currentBreakpoints.map(breakpointLabel).join(', ') : label('prefixNoBreakpoints')}</p>
		<p>{breakpoints ? `${lookback}${ranges.length ? ` · ${ranges.join(' · ')}` : ''}` : unknown}</p>
		<p>{label('prefixToolChanges')}: {toolText}</p>
		<p>{label('prefixBuild')}: {build}</p>
	</div>;
}

export function UsageTrace({ app, traces, filter, revision, providerLabel, ledgerTokens, currentBootId }: {
	app: App; traces: ModelTraces; filter: UsageFilter; revision: unknown; providerLabel: ProviderLabel; ledgerTokens?: number; currentBootId?: string;
}) {
	const { f } = useUsageLocale();
	const { label, source } = traceText(f.language);
	const sessionTitle = (session: TraceConversation) => {
		const standalone = standaloneSessionSource(session.id);
		if (standalone) return source(standalone);
		return session.title || label('untitled');
	};
	const [view, setView] = useState<'sessions' | 'requests'>('sessions');
	const [limit, setLimit] = useState(pageSize);
	const [data, setData] = useState<Awaited<ReturnType<ModelTraces['list']>>>();
	const [failed, setFailed] = useState(false);
	const refreshList = useRef<() => void>(undefined);
	const dialog = useRef<Modal | null>(null);
	const headingId = useId();
	const detailTitleId = useId();
	useEffect(() => {
		const controller = new AbortController();
		const receive = (result: Awaited<ReturnType<ModelTraces['list']>>) => {
			if (controller.signal.aborted) return;
			setData(result);
			setFailed(false);
		};
		let running = false;
		let requested = false;
		const refresh = async () => {
			requested = true;
			if (running) return;
			running = true;
			try {
				do {
					requested = false;
					receive(await traces.list(controller.signal, receive));
				} while (requested && !controller.signal.aborted);
			} catch { if (!controller.signal.aborted) setFailed(true); }
			finally { running = false; }
		};
		refreshList.current = () => { void refresh(); };
		return () => { controller.abort(); refreshList.current = undefined; };
	}, [traces]);
	useEffect(() => { refreshList.current?.(); }, [traces, revision]);
	useEffect(() => () => dialog.current?.close(), []);

	const sessions = useMemo(() => {
		const rows = filterTraceSessions(data?.sessions ?? [], filter);
		return rows.map(session => ({ session, recent: lastActivity(session.requests) })).sort((a, b) => b.recent - a.recent);
	}, [data, filter.start, filter.end, filter.providerId, filter.model]);
	const requests = useMemo(() => {
		// Forks can carry a copy of an earlier request. Prefer its earliest visible session in the per-request view.
		const unique = new Map<string, { session: TraceConversation; request: TraceRequest }>();
		for (const { session } of [...sessions].sort((a, b) => (a.session.createdAt ?? Infinity) - (b.session.createdAt ?? Infinity))) {
			for (const request of session.requests) if (!unique.has(request.identity)) unique.set(request.identity, { session, request });
		}
		return [...unique.values()].sort((a, b) => b.request.at - a.request.at);
	}, [sessions]);
	const tokenTotal = total(requests.map(({ request }) => request));
	const open = (selection: TraceSelection) => {
		if (dialog.current) return;
		const modal = new Modal(app);
		modal.modalEl.addClass('scribe-trace-modal');
		modal.modalEl.setAttrs({ role: 'dialog', 'aria-labelledby': detailTitleId });
		const root = createModalContentRoot(modal, app.keymap);
		modal.onClose = () => {
			root.unmount();
			dialog.current = null;
		};
		dialog.current = modal;
		modal.open();
		root.render(<UsageLocaleProvider><TraceDetails traces={traces} selection={selection} titleId={detailTitleId} currentBootId={currentBootId} /></UsageLocaleProvider>);
	};

	return <section className="scribe-usage-card scribe-trace" aria-labelledby={headingId}>
		<header className="scribe-trace-header">
			<h2 id={headingId}>{label('title')}</h2>
			<div className="scribe-trace-controls">
				<SegmentedRadioGroup aria-label={label('title')}>
					<SegmentedRadio checked={view === 'sessions'} onChange={() => { setView('sessions'); setLimit(pageSize); }}>{label('bySession')}</SegmentedRadio>
					<SegmentedRadio checked={view === 'requests'} onChange={() => { setView('requests'); setLimit(pageSize); }}>{label('byRequest')}</SegmentedRadio>
				</SegmentedRadioGroup>
				<IconButton icon="refresh-cw" variant="ghost" size="sm" aria-label={label('refresh')} onClick={() => refreshList.current?.()} />
			</div>
		</header>
		{failed && <EmptyState as="div" role="alert">{label('loadFailed')}</EmptyState>}
		{!data && !failed && <div className="scribe-usage-loading" role="status" aria-label={label('loading')}><Spinner /></div>}
		{data && (sessions.length === 0 ? <EmptyState as="div">{label('empty')}</EmptyState> : <>
			<p className="scribe-trace-summary">{label('sessions').replace('{count}', exactNumber(sessions.length))} · {label('requests').replace('{count}', exactNumber(requests.length))}
				{tokenTotal !== undefined && ` · ${compactTokens(tokenTotal, f.language)} ${label('tokens')}`}
				{ledgerTokens !== undefined && tokenTotal !== undefined && ledgerTokens !== tokenTotal && ` · ${label('ledgerDeltaNote')}`}</p>
			{view === 'sessions' ? <table className="scribe-trace-table scribe-trace-by-session">
				<thead><tr><th scope="col">{label('session')}</th><th scope="col">{label('lastActivity')}</th>
					<th scope="col">{label('requestCount')}</th><th scope="col">{label('tokens')}</th><th scope="col">{label('model')}</th></tr></thead>
				<tbody>{sessions.slice(0, limit).map(({ session, recent }) => {
					const models = [...new Set(session.requests.map(request => request.model))];
					const kinds = new Map<TraceRequest['source'], number>();
					for (const request of session.requests) kinds.set(request.source, (kinds.get(request.source) ?? 0) + 1);
					const first = session.requests[0]!;
					const title = sessionTitle(session);
					return <tr key={session.id} onClick={() => open({ session: { ...session, title } })}>
						<td><RowTitle><span className="scribe-trace-session-title">{title}</span></RowTitle>
							<small className="scribe-trace-session-meta">{f.time(first.at)} – {f.time(recent)}
								{[...kinds].map(([kind, count]) => <span className="scribe-trace-source" data-source={kind} key={kind}>{source(kind)} {count}</span>)}</small></td>
						<td><TraceTime at={recent} /></td><td>{number(session.requests.length)}</td><td>{number(total(session.requests))}</td>
						<td><span className="scribe-trace-model-end"><span className="scribe-trace-badges">
							<Badge>{models[0]}</Badge>{models.length > 1 && <Badge>+{models.length - 1}</Badge>}
						</span><Icon name="chevron-right" /></span></td>
					</tr>;
				})}</tbody>
			</table> : <table className="scribe-trace-table scribe-trace-by-request">
				<thead><tr><th scope="col">{label('time')}</th><th scope="col">{label('model')}</th><th scope="col">{label('sourceStatus')}</th>
					<th scope="col">{label('inputOutput')}</th><th scope="col">{label('duration')}</th><th scope="col">{label('session')}</th></tr></thead>
				<tbody>{requests.slice(0, limit).map(({ session, request }) => {
					const title = sessionTitle(session);
					return <tr key={request.identity} onClick={() => open({ session: { ...session, title }, request })}>
						<td><RowTitle><TraceTime at={request.at} seconds /></RowTitle></td>
						<td><span className="scribe-trace-model-name">{request.model}</span>
							<small>{providerLabel(request.providerId)}</small>
							<small className="scribe-trace-narrow-session">{title}</small></td>
						<td><RequestBadges request={request} /></td><td>{number(request.prompt)} {label('in')} · {number(request.output)} {label('out')}
							<small>{label('cache')} {request.cacheRead === undefined ? label('unknownNotReported') : number(request.cacheRead)}</small></td><td>{elapsed(request)}</td>
						<td><span className="scribe-trace-model-end"><span>{title}</span><Icon name="chevron-right" /></span></td>
					</tr>;
				})}</tbody>
			</table>}
			{(view === 'sessions' ? sessions.length : requests.length) > limit && <div className="scribe-trace-more">
				<Button variant="ghost" size="sm" onClick={() => setLimit(n => n + pageSize)}>{label('more')}</Button></div>}
		</>)}
		{Boolean(data?.unreadable) && <p className="scribe-trace-summary" role="status">{label('unreadable').replace('{count}', exactNumber(data!.unreadable))}</p>}
	</section>;
}

function PartBody({ content }: { content: string }) {
	const { f } = useUsageLocale();
	const { label } = traceText(f.language);
	const pre = useRef<HTMLPreElement>(null);
	const [all, setAll] = useState(false);
	const [clipped, setClipped] = useState(false);
	useLayoutEffect(() => {
		const element = pre.current;
		if (!element || all) return;
		const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1);
		measure();
		const observer = element.ownerDocument.defaultView?.ResizeObserver;
		if (!observer) return;
		const resize = new observer(measure);
		resize.observe(element);
		return () => resize.disconnect();
	}, [all, content]);
	return <div className="scribe-trace-body" data-clipped={!all && clipped || undefined}>
		<pre ref={pre} data-full={all || undefined}>{content}</pre>
		{(clipped || all) && <div className="scribe-trace-length-control"><Button size="sm" aria-expanded={all}
			onClick={event => updateDisclosure(all ? event.currentTarget : pre.current ?? event.currentTarget, () => setAll(!all))}><Icon name={all ? 'minimize-2' : 'maximize-2'} />{label(all ? 'collapse' : 'expand')}</Button></div>}
	</div>;
}

function DetailPart({ part, at, duration }: { part: TracePart; at: number; duration: string }) {
	const { f } = useUsageLocale();
	const { part: partLabel, label } = traceText(f.language);
	const [expanded, setExpanded] = useState(false);
	const [copyState, setCopyState] = useState<'copy' | 'copied' | 'copyFailed'>('copy');
	const copyId = useId();
	const bodyId = useId();
	const name = part.kind === 'toolDefinition' && part.name ? part.name : partLabel(part.kind);
	const preview = part.description || (typeof part.value === 'string' ? part.value.slice(0, 350) : partText(part.value).slice(0, 350));
	const content = expanded ? partText(part.value, true) : '';
	const stamp = part.at ?? at;
	const seconds = String(new Date(stamp).getSeconds()).padStart(2, '0');
	async function copy(clipboard?: Clipboard) {
		if (!clipboard) { setCopyState('copyFailed'); return; }
		try {
			await clipboard.writeText(content);
			setCopyState('copied');
		} catch { setCopyState('copyFailed'); }
	}
	return <div className="scribe-trace-part" data-kind={part.kind} data-open={expanded || undefined}>
		<div className="scribe-trace-part-head">
			<Button variant="ghost" className="scribe-trace-part-toggle" aria-expanded={expanded} aria-controls={bodyId}
				onClick={event => updateDisclosure(event.currentTarget, () => { setExpanded(!expanded); setCopyState('copy'); })}>
				<span className="scribe-trace-part-kind">{name}</span>
				{expanded ? <span className="scribe-trace-part-meta">
					{part.durationMs === undefined ? duration : formatDuration(part.durationMs)} · <time dateTime={new Date(stamp).toISOString()}>{f.date(stamp)} {f.time(stamp)}:{seconds}</time>
				</span> : <>
					<span className="scribe-trace-preview">{preview}</span>
					{part.kind !== 'toolDefinition' && part.name && <Badge>{part.name}</Badge>}
					{part.id && <Badge>{part.id}</Badge>}
				</>}
				<Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
			</Button>
			{expanded && <Button size="sm" variant="ghost" className="scribe-trace-copy" aria-labelledby={copyId}
				onClick={event => { void copy(event.currentTarget.ownerDocument.defaultView?.navigator.clipboard); }}>
				<span id={copyId} hidden>{label(copyState)}</span><Icon name={copyState === 'copied' ? 'check' : copyState === 'copyFailed' ? 'circle-alert' : 'copy'} />
			</Button>}
		</div>
		<div id={bodyId} hidden={!expanded}>{expanded && <PartBody content={content} />}</div>
	</div>;
}

function TraceGroup({ className, heading, action, children }: {
	className: string; heading: ReactNode; action?: ReactNode; children: ReactNode;
}) {
	const [open, setOpen] = useState(true);
	const id = useId();
	return <section className={className}>
		<header className="scribe-trace-group-header">
			<Button variant="ghost" className="scribe-trace-group-toggle" aria-controls={id} aria-expanded={open}
				onClick={event => updateDisclosure(event.currentTarget, () => setOpen(!open))}>{heading}<Icon name={open ? 'chevron-down' : 'chevron-right'} /></Button>
			{open && action}
		</header>
		<div id={id} hidden={!open}>{children}</div>
	</section>;
}

function RequestFacts({ request, single = false }: { request: TraceRequest; single?: boolean }) {
	const { f } = useUsageLocale();
	const { label } = traceText(f.language);
	return <>
		{single && <span className="scribe-trace-request-model">{request.model}</span>}
		<RequestBadges request={request} showSource={!single || request.source !== 'main'} />
		{!single && <span className="scribe-trace-request-model">{request.model}</span>}
		<span className="scribe-trace-request-metrics"><span>{number(request.prompt)} {label('in')} · {number(request.output)} {label('out')}</span>
			<span>{label('cache')} {request.cacheRead === undefined ? label('unknownNotReported') : number(request.cacheRead)}</span><span>{elapsed(request)}</span><TraceTime at={request.at} seconds /></span>
	</>;
}

function DetailRequest({ request, numberInSession, previous, input }: {
	request: TraceDetail; numberInSession?: number; input: TraceInput; previous?: TraceInput;
}) {
	const { f } = useUsageLocale();
	const { label } = traceText(f.language);
	const [full, setFull] = useState(false);
	const added = previous && addedInput(input, previous);
	const shown = full || !added ? input : added;
	const output = requestOutput(request);
	const canToggle = added && (input.system.length !== added.system.length || input.tools.length !== added.tools.length
		|| input.messages.length !== added.messages.length);
	const parts = (items: TracePart[], at: number) => items.map((part, index) =>
		<DetailPart key={index} part={part} at={at} duration={elapsed(request)} />);
	const content = <>
		<RequestPrefixBadges request={request} />
		<RequestPrefixDetails request={request} />
		<TraceGroup className="scribe-trace-io" heading={label('input')} action={canToggle && <Button variant="ghost" size="sm"
			onClick={event => updateDisclosure(event.currentTarget, () => setFull(!full))}>{label(full ? 'showAdded' : 'showFull')}</Button>}>
			{parts(shown.system, request.at)}
			{shown.tools.length > 0 && <TraceGroup className="scribe-trace-tools" heading={<><Icon name="wrench" />{label('toolDefinitions')} <Badge>{number(shown.tools.length)}</Badge></>}>
				{parts(shown.tools, request.at)}
			</TraceGroup>}
			{parts(shown.messages, request.at)}
			{!shown.system.length && !shown.tools.length && !shown.messages.length && <p>{label(canToggle ? 'unchanged' : 'noInput')}</p>}
		</TraceGroup>
		<TraceGroup className="scribe-trace-io" heading={label('output')}>
			{parts(output, request.endedAt ?? request.at)}
			{request.httpStatus !== undefined && request.httpStatus >= 400 && <p className="scribe-trace-error">HTTP {request.httpStatus}</p>}
			{request.error && <p className="scribe-trace-error">{request.error}</p>}
			{!output.length && !request.error && <p>{label('noOutput')}</p>}
		</TraceGroup>
	</>;
	return <article className="scribe-trace-request">{numberInSession === undefined ? content :
		<TraceGroup className="scribe-trace-request-group" heading={<>
			<span className="scribe-trace-sequence">{String(numberInSession).padStart(2, '0')}</span>
			<RequestFacts request={request} /></>}>{content}</TraceGroup>}
	</article>;
}

function TraceDetails({ traces, selection, titleId, currentBootId }: { traces: ModelTraces; selection: TraceSelection; titleId: string; currentBootId?: string }) {
	const { f } = useUsageLocale();
	const { label, sessionWarmingNote } = traceText(f.language);
	const [details, setDetails] = useState<TraceDetail[]>();
	const [failed, setFailed] = useState(false);
	const [limit, setLimit] = useState(pageSize);
	const { session, request } = selection;
	const [revision, setRevision] = useState(0);
	useEffect(() => traces.onContentChange?.(() => {
		setDetails(undefined);
		setFailed(false);
		setRevision(value => value + 1);
	}), [traces]);
	useEffect(() => {
		const controller = new AbortController();
		void traces.read(session.id, request?.key, controller.signal).then(result => {
			if (!controller.signal.aborted) setDetails(result);
		}, () => { if (!controller.signal.aborted) setFailed(true); });
		return () => controller.abort();
	}, [traces, session.id, request?.key, revision]);
	const shown = useMemo(() => {
		const previous = new Map<string, TraceInput>();
		return details?.slice(0, limit).map(item => {
			const key = JSON.stringify([item.thread, item.source, item.providerId, item.model, item.snapshot.api]);
			const input = requestInput(item.snapshot);
			const old = previous.get(key);
			previous.set(key, input);
			return { item, input, old };
		});
	}, [details, limit]);
	const rows = details ?? (request ? [request] : session.requests);
	const tokenTotal = total(rows);
	const warmingNote = !request && session.lastWarming ? sessionWarmingNote(session.lastWarming, currentBootId) : undefined;
	return <div className="scribe-trace-detail">
		<header className="scribe-trace-detail-header">
			<h2 id={titleId}>{session.title || label('untitled')}</h2>
			{request ? <div className="scribe-trace-single-meta"><RequestFacts request={details?.[0] ?? request} single /></div>
				: <p>{label('requests').replace('{count}', exactNumber(rows.length))}{tokenTotal !== undefined && ` · ${number(tokenTotal)} ${label('tokens')}`}</p>}
			{warmingNote && <p className="scribe-trace-summary" role="status">{warmingNote}</p>}
		</header>
		{failed && <EmptyState as="div" role="alert">{label('loadFailed')}</EmptyState>}
		{!details && !failed && <div className="scribe-usage-loading" role="status" aria-label={label('loading')}><Spinner /></div>}
		{details?.length === 0 && <EmptyState as="div">{label('missing')}</EmptyState>}
		{shown?.map(({ item, input, old }, index) => <DetailRequest key={item.key} request={item} numberInSession={request ? undefined : index + 1}
			input={input} previous={old} />)}
		{details && details.length > limit && <div className="scribe-trace-more"><Button variant="ghost" size="sm" onClick={() => setLimit(n => n + pageSize)}>{label('more')}</Button></div>}
	</div>;
}
