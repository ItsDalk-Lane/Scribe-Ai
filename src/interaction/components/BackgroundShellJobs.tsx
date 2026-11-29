import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { ListItem } from '../../ui/ListItem';
import { Popover } from '../../ui/Popover';
import { useHostDocument } from '../../ui/host/PortalProvider';
import { setTooltip } from '../../ui/host/tooltip';
import type { SavedShellJob, ShellJobs, ShellJobView } from '../../tools/external/shellJobs';
import { composerShortcut, isImeComposing } from '../composerKeyboard';
import { updateOverflowTitle } from '../overflowTitle';
import { uiText } from '../uiText';
import type { UiText } from '../uiText';

const KILL_ARM_MS = 3_000;
const KILL_FAILED_MS = 4_000;
const HOVER_OPEN_MS = 150;
const HOVER_CLOSE_MS = 120;
const OUTPUT_POLL_MS = 1_000;
const FOCUSABLE = 'button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

type JobRow = { job: ShellJobView; current: boolean };
type MenuMode = 'closed' | 'hover' | 'pinned';
type KillState = 'idle' | 'armed' | 'pending' | 'failed';
type KillPhase = { key: string; state: 'pending' } | { key: string; state: 'armed' | 'failed'; expires: number };
type DotState = 'running' | 'done' | 'warning' | 'error';

function isLive(job: ShellJobView): boolean {
	return job.status === 'running' || job.status === 'stopping';
}

function isObservable(job: ShellJobView): boolean {
	return isLive(job) || job.content !== undefined;
}

function jobLabel(job: ShellJobView): string {
	return job.command || `${job.name} ${job.id}`;
}

function dotState(job: ShellJobView): DotState {
	switch (job.status) {
		case 'running': return 'running';
		case 'stopping':
		case 'timed-out':
		case 'stopped': return 'warning';
		case 'success': return 'done';
		case 'failed': return job.exitCode === undefined || job.exitCode === null ? 'error' : 'warning';
		case 'start-failed': return 'error';
	}
}

function jobDetail(job: ShellJobView, text: UiText): string {
	if (job.status === 'running') return text.chatBackgroundRunning;
	if (job.status === 'stopping') return text.chatBackgroundStopping;
	if ((job.status === 'success' || job.status === 'failed')
		&& job.exitCode !== undefined && job.exitCode !== null) {
		return text.chatBackgroundExitCode.replace('{code}', String(job.exitCode));
	}
	return text.chatShellStatus[job.status];
}

function formatDuration(elapsedMs: number, text: UiText): string {
	const total = Math.max(0, Math.floor(elapsedMs / 1_000));
	const seconds = total % 60;
	const minutes = Math.floor(total / 60) % 60;
	const hours = Math.floor(total / 3_600);
	if (hours > 0) {
		return text.chatBackgroundDurationHours.replace('{hours}', String(hours)).replace('{minutes}', String(minutes));
	}
	if (minutes > 0) {
		return text.chatBackgroundDurationMinutes.replace('{minutes}', String(minutes)).replace('{seconds}', String(seconds));
	}
	return text.chatBackgroundDurationSeconds.replace('{seconds}', String(seconds));
}

function ordered(rows: JobRow[]): JobRow[] {
	return [...rows].sort((left, right) => {
		const liveLeft = isLive(left.job);
		if (liveLeft !== isLive(right.job)) return liveLeft ? -1 : 1;
		if (liveLeft) return (left.job.startedAt ?? 0) - (right.job.startedAt ?? 0);
		const finished = (right.job.finishedAt ?? right.job.startedAt ?? 0)
			- (left.job.finishedAt ?? left.job.startedAt ?? 0);
		return finished !== 0 ? finished : (left.job.startedAt ?? 0) - (right.job.startedAt ?? 0);
	});
}

function durationOf(job: ShellJobView, now: number, text: UiText): { value: string; title: string } | undefined {
	const elapsed = isLive(job)
		? job.startedAt === undefined ? undefined : now - job.startedAt
		: job.startedAt === undefined || job.finishedAt === undefined ? undefined : job.finishedAt - job.startedAt;
	if (elapsed === undefined) return;
	const value = formatDuration(elapsed, text);
	const title = (isLive(job) ? text.chatBackgroundDurationLive : text.chatBackgroundDurationDone)
		.replace('{duration}', () => value);
	return { value, title };
}

function JobItem({ row, expanded, output, now, kill, copied, onToggle, onCopy }: {
	row: JobRow;
	expanded: boolean;
	output: string;
	now: number;
	copied: boolean;
	onToggle: () => void;
	onCopy: () => void;
	kill?: { state: KillState; onPress: () => void };
}) {
	const text = uiText();
	const { job } = row;
	const live = isLive(job);
	const observable = isObservable(job);
	const label = jobLabel(job);
	const detail = jobDetail(job, text);
	const duration = durationOf(job, now, text);
	const dot = <Badge className="scribe-job-dot" data-state={dotState(job)} aria-hidden="true" />;
	const chevron = observable
		? (
			<span className="scribe-job-chevron-box" aria-hidden="true">
				<Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
			</span>
		)
		: null;
	const durationCell = duration
		? <span className="scribe-job-duration" ref={element => { if (element) setTooltip(element, duration.title); }}>{duration.value}</span>
		: null;
	const killTitle = kill === undefined
		? undefined
		: kill.state === 'armed' ? text.chatBackgroundConfirm
			: kill.state === 'failed' ? text.chatBackgroundStopFailed
				: text.chatBackgroundStop.replace('{label}', () => label);
	const stopButton = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		if (stopButton.current && killTitle) setTooltip(stopButton.current, killTitle);
	}, [killTitle]);
	const jobName = <span className="scribe-job-label" onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>{label}</span>;
	const jobStatus = <span className="scribe-job-status" onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>{detail}</span>;
	const body = live
		? (
			<>
				{dot}
				<span className="scribe-job-main">
					<span className="scribe-job-primary">
						{jobName}
					</span>
					<span className="scribe-job-secondary">
						<span className="scribe-job-kind">{job.name.toLowerCase()}</span>
						{jobStatus}
						{durationCell}
					</span>
				</span>
				{chevron}
			</>
		)
		: (
			<>
				{dot}
				<span className="scribe-job-kind">{job.name.toLowerCase()}</span>
				{jobName}
				{jobStatus}
				{durationCell}
				{chevron}
			</>
		);
	const rowContent = observable
		? (
			<Button
				variant="ghost" size="sm"
				className={`scribe-job-row${live ? ' is-live' : ' is-settled'}`}
				aria-expanded={expanded}
				aria-label={text[expanded ? 'chatBackgroundCollapse' : 'chatBackgroundExpand'].replace('{label}', () => label)}
				onClick={onToggle}
			>
				{body}
			</Button>
		)
		: <span className={`scribe-job-row is-settled is-static`}>{body}</span>;
	return (
		<ListItem className="scribe-job-item">
			<div className={`scribe-job-row-line${live ? ' is-live' : ''}`}>
				{rowContent}
				{kill !== undefined && (
					<Button
						ref={stopButton} size="sm"
						className={`scribe-job-stop${kill.state === 'armed' ? ' is-armed' : ''}${kill.state === 'failed' ? ' is-failed' : ''}`}
						disabled={kill.state === 'pending'}
						aria-label={killTitle}
						onClick={kill.onPress}
					>
						<Icon name="square" />
						{kill.state === 'armed' ? <span>{text.chatBackgroundConfirmAction}</span> : null}
						{kill.state === 'failed' ? <span>{text.chatBackgroundStopFailedLabel}</span> : null}
					</Button>
				)}
			</div>
			{job.saveFailed && <div className="scribe-job-notice" role="alert">{text.chatBackgroundSaveFailed}</div>}
			{expanded && observable && (
				<div className="scribe-job-panel">
					<div className="scribe-job-terminal">
						<div className="scribe-job-terminal-command">
							<span className="scribe-job-prompt" aria-hidden="true">$</span>
							<code>{label}</code>
							{job.command && (
								<Button variant="ghost" size="sm" className="scribe-job-copy" onClick={onCopy}>
									{copied ? text.chatMessageCopied : text.chatCopyMessage}
								</Button>
							)}
						</div>
						<pre className="scribe-job-output" tabIndex={0} aria-label={text.chatBackgroundOutput}>
							{output || text.chatBackgroundNoOutput}
						</pre>
					</div>
				</div>
			)}
		</ListItem>
	);
}

function JobLabel({ id, 'aria-label': label }: { id: string; 'aria-label': string }) {
	return <span id={id} hidden children={label} />;
}

export default function BackgroundShellJobs({ jobs, conversationId }: { jobs: ShellJobs; conversationId: string }) {
	const text = uiText();
	const [currentRows, setCurrentRows] = useState<ShellJobView[]>(() => jobs.list(conversationId));
	const [savedRows, setSavedRows] = useState<SavedShellJob[]>([]);
	const [loadFailed, setLoadFailed] = useState(false);
	const [cleared, setCleared] = useState<ReadonlySet<string>>(() => new Set());
	const [settledOpen, setSettledOpen] = useState<boolean | undefined>(undefined);
	const [expandedKey, setExpandedKey] = useState<string | undefined>(undefined);
	const [mode, setMode] = useState<MenuMode>('closed');
	const [now, setNow] = useState(() => Date.now());
	const [outputView, setOutputView] = useState<{ key: string; text: string }>({ key: '', text: '' });
	const [killPhase, setKillPhase] = useState<KillPhase>();
	const [copiedUntil, setCopiedUntil] = useState<number>();
	const [readSaveFailed, setReadSaveFailed] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
	const [menu, setMenu] = useState<HTMLDivElement | null>(null);
	const [placement, setPlacement] = useState<{ side: 'top' | 'bottom'; direction: 'ltr' | 'rtl' }>({ side: 'top', direction: 'ltr' });
	const hoverTimer = useRef<{ cancel: () => void; run: () => void; deadline: number } | undefined>(undefined);
	const focusFirstOnOpen = useRef(false);
	const tabPosition = useRef<HTMLSpanElement>(null);
	const hostDocument = useHostDocument();
	const menuId = useId();
	const activityId = useId();
	const countId = useId();
	const bindTrigger = useCallback((element: HTMLButtonElement | null) => {
		triggerRef.current = element;
		setAnchor(element);
	}, []);

	useEffect(() => {
		let alive = true;
		let revision = 0;
		const update = () => {
			if (!alive) return;
			setCurrentRows(jobs.list(conversationId));
			const request = ++revision;
			void jobs.listSaved(conversationId).then(
				(saved) => {
					if (!alive || request !== revision) return;
					setSavedRows(saved);
					setLoadFailed(false);
				},
				() => {
					if (alive) setLoadFailed(true);
				},
			);
		};
		const unsubscribe = jobs.subscribe(conversationId, update);
		update();
		return () => {
			alive = false;
			unsubscribe();
		};
	}, [jobs, conversationId]);

	const rows = useMemo(() => {
		const items = new Map<string, JobRow>();
		for (const job of savedRows) items.set(job.id, { job, current: false });
		for (const job of currentRows) items.set(job.id, { job, current: true });
		return ordered([...items.values()].filter(({ job }) => isLive(job) || !cleared.has(String(job.id))));
	}, [savedRows, currentRows, cleared]);
	const liveRows = useMemo(() => rows.filter(({ job }) => isLive(job)), [rows]);
	const settledRows = useMemo(() => rows.filter(({ job }) => !isLive(job)), [rows]);
	const visibleCount = liveRows.length + settledRows.length;
	const showTrigger = visibleCount > 0 || loadFailed;
	const open = showTrigger && mode !== 'closed';
	const settledExpanded = settledOpen ?? liveRows.length === 0;
	const count = liveRows.length > 0 ? liveRows.length : visibleCount;
	const countLabel = count === 0 ? text.chatBackgroundJobs : text[count === 1 ? 'chatBackgroundCountOne' : 'chatBackgroundCountOther']
		.replace('{count}', String(count));
	const expandedRow = open && expandedKey !== undefined
		? rows.find(({ job }) => String(job.id) === expandedKey)
		: undefined;
	const expandedId = expandedRow === undefined ? undefined : String(expandedRow.job.id);
	const expandedRunning = expandedRow !== undefined && isLive(expandedRow.job);
	const host = anchor?.closest<HTMLElement>('.scribe-app');
	const collisionArea = useMemo(() => host ? { root: host } : undefined, [host]);
	const copied = copiedUntil !== undefined;

	const cancelHover = useCallback((): void => {
		hoverTimer.current?.cancel();
		hoverTimer.current = undefined;
	}, []);

	const scheduleHover = useCallback((run: () => void, wait: number): void => {
		const view = triggerRef.current?.ownerDocument.defaultView;
		if (!view) return;
		const timer = view.setTimeout(() => {
			hoverTimer.current = undefined;
			run();
		}, wait);
		hoverTimer.current = { cancel: () => view.clearTimeout(timer), run, deadline: Date.now() + wait };
	}, []);

	const changeOpen = useCallback((next: boolean): void => {
		cancelHover();
		if (next) setNow(Date.now());
		else focusFirstOnOpen.current = false;
		setMode(next ? 'pinned' : 'closed');
	}, [cancelHover]);

	const allowsHoverOpen = () => (triggerRef.current?.closest('.scribe-app')?.clientWidth ?? 0) > 460;

	const hoverEnter = (event: ReactPointerEvent<HTMLElement>): void => {
		if (event.pointerType === 'touch') return;
		cancelHover();
		if (mode !== 'closed' || !allowsHoverOpen()) return;
		scheduleHover(() => {
			if (!allowsHoverOpen()) return;
			setNow(Date.now());
			setMode('hover');
		}, HOVER_OPEN_MS);
	};

	const hoverLeave = (event: ReactPointerEvent<HTMLElement>): void => {
		if (event.pointerType === 'touch') return;
		cancelHover();
		if (open && mode === 'hover') scheduleHover(() => setMode('closed'), HOVER_CLOSE_MS);
	};

	useEffect(() => cancelHover, [cancelHover]);
	useLayoutEffect(() => {
		const timer = hoverTimer.current;
		if (!timer) return;
		cancelHover();
		scheduleHover(timer.run, Math.max(0, timer.deadline - Date.now()));
	}, [hostDocument, cancelHover, scheduleHover]);

	useEffect(() => {
		if (!showTrigger) changeOpen(false);
	}, [showTrigger, changeOpen]);

	useEffect(() => {
		const doc = anchor?.ownerDocument;
		if (!open || !anchor || !doc) return;
		const outside = (event: PointerEvent): void => {
			const path = event.composedPath();
			if (anchor.ownerDocument === doc && !path.includes(anchor)
				&& (!rootRef.current || !path.includes(rootRef.current)) && (!menu || !path.includes(menu))) changeOpen(false);
		};
		doc.addEventListener('pointerdown', outside, true);
		return () => doc.removeEventListener('pointerdown', outside, true);
	}, [open, anchor, menu, changeOpen, hostDocument]);

	useEffect(() => {
		if (!open || liveRows.length === 0) return;
		setNow(Date.now());
		const view = triggerRef.current?.ownerDocument.defaultView;
		if (!view) return;
		const timer = view.setInterval(() => setNow(Date.now()), 1_000);
		return () => view.clearInterval(timer);
	}, [open, liveRows.length, hostDocument]);

	useEffect(() => {
		if (expandedId === undefined) {
			setOutputView({ key: '', text: '' });
			return;
		}
		const snapshot = (): void => {
			const next = jobs.outputSnapshot(conversationId, expandedId) ?? expandedRow?.job.content ?? '';
			setOutputView((previous) => previous.key === expandedId && previous.text === next
				? previous : { key: expandedId, text: next });
		};
		snapshot();
		if (!expandedRunning) return;
		const view = triggerRef.current?.ownerDocument.defaultView;
		if (!view) return;
		const timer = view.setInterval(snapshot, OUTPUT_POLL_MS);
		return () => view.clearInterval(timer);
	}, [jobs, conversationId, expandedId, expandedRunning, expandedRow?.current, expandedRow?.job.content, hostDocument]);

	useEffect(() => setCopiedUntil(undefined), [expandedKey]);

	useEffect(() => {
		const view = triggerRef.current?.ownerDocument.defaultView;
		if (!view || copiedUntil === undefined) return;
		const timer = view.setTimeout(() => setCopiedUntil(undefined), Math.max(0, copiedUntil - Date.now()));
		return () => view.clearTimeout(timer);
	}, [copiedUntil, hostDocument]);

	useEffect(() => {
		if (expandedKey !== undefined && !rows.some(({ job }) => String(job.id) === expandedKey)) {
			setExpandedKey(undefined);
		}
	}, [rows, expandedKey]);

	useEffect(() => {
		if (killPhase === undefined || killPhase.state === 'pending') return;
		const view = triggerRef.current?.ownerDocument.defaultView;
		if (!view) return;
		const timer = view.setTimeout(() => setKillPhase(current => current === killPhase ? undefined : current),
			Math.max(0, killPhase.expires - Date.now()));
		return () => view.clearTimeout(timer);
	}, [killPhase, hostDocument]);

	useEffect(() => {
		if (killPhase !== undefined && !rows.some(({ job }) => String(job.id) === killPhase.key && job.status === 'running')) {
			setKillPhase(undefined);
		}
	}, [rows, killPhase]);

	useLayoutEffect(() => {
		const doc = anchor?.ownerDocument;
		const win = doc?.defaultView;
		if (!open || !host || !anchor || !doc || !win) return;
		const position = () => {
			if (anchor.ownerDocument !== doc) return;
			const bounds = host.getBoundingClientRect();
			const button = anchor.getBoundingClientRect();
			const above = Math.max(0, button.top - bounds.top - 12);
			const below = Math.max(0, bounds.bottom - button.bottom - 12);
			const side = above >= 160 || below < 160 ? 'top' : 'bottom';
			const direction = win.getComputedStyle(anchor).direction === 'rtl' ? 'rtl' : 'ltr';
			setPlacement(previous => previous.side === side && previous.direction === direction ? previous : { side, direction });
		};
		position();
		const resize = new win.ResizeObserver(position);
		resize.observe(host);
		resize.observe(anchor);
		const attributes = new win.MutationObserver(position);
		for (let element: HTMLElement | null = anchor; element; element = element.parentElement) {
			attributes.observe(element, { attributes: true, attributeFilter: ['dir', 'style', 'class'] });
		}
		doc.addEventListener('scroll', position, true);
		win.addEventListener('resize', position);
		return () => {
			resize.disconnect();
			attributes.disconnect();
			doc.removeEventListener('scroll', position, true);
			win.removeEventListener('resize', position);
		};
	}, [open, host, anchor, hostDocument]);

	useLayoutEffect(() => {
		if (!open || !menu || !focusFirstOnOpen.current) return;
		focusFirstOnOpen.current = false;
		menu.querySelector<HTMLElement>(FOCUSABLE)?.focus();
	}, [open, menu]);

	const markRead = (id: string): void => {
		setReadSaveFailed(false);
		void jobs.markRead(conversationId, id).catch(() => setReadSaveFailed(true));
	};

	const clearSettled = (): void => {
		setCleared((previous) => {
			const next = new Set(previous);
			for (const { job } of settledRows) next.add(String(job.id));
			return next;
		});
		if (expandedKey !== undefined && settledRows.some(({ job }) => String(job.id) === expandedKey)) {
			setExpandedKey(undefined);
		}
	};

	const copyCommand = (): void => {
		const command = expandedRow?.job.command;
		if (command === undefined) return;
		const view = triggerRef.current?.ownerDocument.defaultView;
		if (!view?.navigator.clipboard) return;
		void view.navigator.clipboard.writeText(command).then(() => setCopiedUntil(Date.now() + 1_500), () => {});
	};

	const pressKill = (job: ShellJobView): void => {
		const key = String(job.id);
		if (killPhase?.key !== key || killPhase.state !== 'armed') {
			setKillPhase({ key, state: 'armed', expires: Date.now() + KILL_ARM_MS });
			return;
		}
		setKillPhase({ key, state: 'pending' });
		void jobs.stop(conversationId, key).catch(() => {
			setKillPhase((current) => current?.key === key ? { key, state: 'failed', expires: Date.now() + KILL_FAILED_MS } : current);
		});
	};

	const escape = (): void => {
		const trigger = triggerRef.current;
		const focused = trigger?.ownerDocument.activeElement;
		changeOpen(false);
		if (mode === 'pinned' || focused === trigger || (focused && menu?.contains(focused))) {
			trigger?.focus({ preventScroll: true });
		}
	};

	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
		const trigger = triggerRef.current;
		if (event.defaultPrevented) return;
		if (composerShortcut(event.nativeEvent) === 'escape') {
			event.preventDefault();
			event.stopPropagation();
			if (open) escape();
			return;
		}
		if (!open || event.key !== 'Tab' || event.ctrlKey || event.metaKey || isImeComposing(event.nativeEvent) || !menu || !trigger) return;
		const focusable = Array.from(menu.querySelectorAll<HTMLElement>(FOCUSABLE));
		if (event.shiftKey) {
			if (event.target === focusable[0]) {
				event.preventDefault();
				trigger.focus();
			}
			return;
		}
		if (event.target === trigger) {
			event.preventDefault();
			focusable[0]?.focus();
			return;
		}
		if (event.target !== focusable.at(-1)) return;
		const position = tabPosition.current;
		const doc = trigger.ownerDocument;
		if (position?.ownerDocument !== doc) return;
		// Continue native Tab past the portaled panel at its inline location.
		position.focus({ preventScroll: true });
		doc.defaultView?.requestAnimationFrame(() => {
			if (doc.activeElement === position && doc.hasFocus() && trigger.isConnected && trigger.ownerDocument === doc) {
				trigger.focus({ preventScroll: true });
			}
		});
	};

	if (!showTrigger) return null;

	const output = expandedRow !== undefined && outputView.key === String(expandedRow.job.id) ? outputView.text : '';
	return (
		<div
			ref={rootRef}
			className="scribe-job-control"
			onPointerEnter={hoverEnter}
			onPointerLeave={hoverLeave}
			onKeyDown={onKeyDown}
		>
			<Button
				ref={bindTrigger}
				variant="ghost"
				className="scribe-job-trigger"
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-controls={open ? menuId : undefined}
				aria-labelledby={countId}
				aria-describedby={liveRows.length > 0 ? activityId : undefined}
				data-live={liveRows.length > 0 ? true : undefined}
				onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget.querySelector('.scribe-job-count'), setTooltip)}
				onClick={() => {
					if (!open) changeOpen(true);
					else if (allowsHoverOpen() && mode !== 'pinned') changeOpen(true);
					else changeOpen(false);
				}}
				onKeyDown={(event) => {
					if (event.key !== 'ArrowDown' || event.defaultPrevented || isImeComposing(event.nativeEvent)) return;
					event.preventDefault();
					changeOpen(true);
					if (open && menu) menu.querySelector<HTMLElement>(FOCUSABLE)?.focus();
					else focusFirstOnOpen.current = true;
				}}
			>
				<span className="scribe-job-activity" aria-hidden="true">
					<Icon name="layers" />
					{liveRows.length > 0 && <span className="scribe-job-indicator" />}
				</span>
				<span className="scribe-job-count" id={countId}>{countLabel}</span>
			</Button>
			{liveRows.length > 0 && <span id={activityId} hidden>{text.chatBackgroundSectionLive}</span>}
			{open && anchor && <Popover raised anchor={anchor} open ref={setMenu} id={menuId} className="scribe-job-menu"
				aria-labelledby={`${menuId}-label`} initialFocus={false} finalFocus={false}
				dir={placement.direction} side={placement.side} align={placement.direction === 'rtl' ? 'end' : 'start'}
				sideOffset={5} collisionPadding={{ top: 7, bottom: 7, left: 8, right: 8 }} collisionArea={collisionArea}
				collisionAvoidance={{ side: 'none', align: 'shift' }} onAnchorHidden={() => changeOpen(false)}
				passEscape={event => event.repeat}
				onOpenChange={(next, detail) => {
					if (!next && (detail.reason === 'imperative-action'
						|| (detail.reason === 'escape-key' && composerShortcut(detail.event) === 'escape'))) escape();
					else detail.cancel();
				}}
				onPointerEnter={hoverEnter}
				onPointerLeave={hoverLeave}
				onPointerDownCapture={() => { if (open) changeOpen(true); }}
				onFocusCapture={() => { if (open) changeOpen(true); }}
			>
				{loadFailed && <div className="scribe-job-notice" role="alert">{text.chatBackgroundLoadFailed}</div>}
				<ul className="scribe-job-menu-body" aria-labelledby={`${menuId}-list-label`}>
					{liveRows.length > 0 && <ListItem className="scribe-job-section" aria-hidden="true">{text.chatBackgroundSectionLive}</ListItem>}
					{liveRows.map((row) => {
						const key = String(row.job.id);
						return (
							<JobItem
								key={key}
								row={row}
								expanded={expandedKey === key}
								output={expandedKey === key ? output : ''}
								now={now}
								copied={copied}
								onToggle={() => {
									if (expandedKey === key) setExpandedKey(undefined);
									else {
										setExpandedKey(key);
										markRead(key);
									}
								}}
								onCopy={copyCommand}
								{...row.job.status === 'running'
									? {
										kill: {
											state: killPhase?.key === key ? killPhase.state : 'idle' as const,
											onPress: () => pressKill(row.job),
										},
									}
									: {}}
							/>
						);
					})}
					{settledRows.length > 0 && (
						<ListItem className="scribe-job-section">
							<Button
								variant="ghost" size="sm"
								className="scribe-job-section-toggle"
								aria-expanded={settledExpanded}
								onClick={() => setSettledOpen(!settledExpanded)}
							>
								<span className={`scribe-job-section-chevron${settledExpanded ? ' is-open' : ''}`} aria-hidden="true">
									<Icon name="chevron-down" />
								</span>
								{text.chatBackgroundSettledCount.replace('{count}', String(settledRows.length))}
							</Button>
							<Button variant="ghost" size="sm" className="scribe-job-clear" onClick={clearSettled}>
								{text.chatBackgroundClear}
							</Button>
						</ListItem>
					)}
					{settledExpanded && settledRows.map((row) => {
						const key = String(row.job.id);
						return (
							<JobItem
								key={key}
								row={row}
								expanded={expandedKey === key}
								output={expandedKey === key ? output : ''}
								now={now}
								copied={copied}
								onToggle={() => {
									if (expandedKey === key) setExpandedKey(undefined);
									else {
										setExpandedKey(key);
										markRead(key);
									}
								}}
								onCopy={copyCommand}
							/>
						);
					})}
				</ul>
				{readSaveFailed && <div className="scribe-job-notice" role="alert">{text.chatBackgroundReadSaveFailed}</div>}
				<JobLabel id={`${menuId}-label`} aria-label={text.chatBackgroundJobs} />
				<JobLabel id={`${menuId}-list-label`} aria-label={text.chatBackgroundJobs} />
			</Popover>}
			{open && menu && <span ref={tabPosition} className="scribe-job-tab-position" tabIndex={0} aria-hidden="true"
				onFocus={event => {
					if (anchor?.ownerDocument === event.currentTarget.ownerDocument && !menu.contains(event.relatedTarget)
						&& event.relatedTarget !== anchor) anchor.focus({ preventScroll: true });
				}} />}
		</div>
	);
}
