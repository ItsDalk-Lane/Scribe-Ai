import { disclosureGesture } from '../../ui/host/disclosurePosition';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { Menu, type App } from 'obsidian';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ListItem } from '../../ui/ListItem';
import { Popover } from '../../ui/Popover';
import { Textarea } from '../../ui/Textarea';
import { useHostDocument } from '../../ui/host/PortalProvider';
import { canResumeRun } from '../../orchestration/runResume';
import type { ExecutionMode, SkillRegistry, SubagentController, SubagentSnapshot, SubagentView } from '../../types';
import { toggleTimelineExpansion } from '../chatTimeline';
import { questionBody, subagentChatTurns } from '../subagentTranscript';
import { subagentUiText } from '../subagentUiText';
import { thinkingLabel, uiText } from '../uiText';
import { composerShortcut, isImeComposing } from '../composerKeyboard';
import { chatDuration } from './ChatMetrics';
import ChatTurn, { UserMessage } from './ChatTurn';
import AnswerContent from './AnswerContent';
import CollaborationActivity from './CollaborationActivity';
import FileBackupsCapsule from './FileBackupsCapsule';
import { usePopoverHover } from './usePopoverHover';

const tabbableControls = 'button:not(:disabled), textarea:not(:disabled)';

export function subagentIsActive({ status, queued }: SubagentView) {
	return queued || status === 'running' || status === 'awaiting-approval';
}

export function statusLabel(agent: Pick<SubagentView, 'status' | 'closed'>) {
	const text = subagentUiText();
	const chat = uiText();
	if (agent.closed) return text.closed;
	switch (agent.status) {
		case 'idle': return text.starting;
		case 'running': return text.working;
		case 'awaiting-approval': return chat.chatTimelineApproval;
		case 'failed': return chat.chatFailed;
		case 'cancelled': return chat.chatStopped;
		case 'interrupted': return chat.chatInterrupted;
		case 'partial': return text.partial;
		case 'limit': return text.limit;
		default: return text.done;
	}
}

function SubagentLabel({ id, 'aria-label': label }: { id: string; 'aria-label': string }) {
	return <span id={id} hidden children={label} />;
}

function SubagentActivityGroup({ children, 'aria-label': label }: { children: ReactNode; 'aria-label': string }) {
	const id = useId();
	return <div className="scribe-subagent-activity" aria-labelledby={id} role="group" aria-live="polite">
		<SubagentLabel id={id} aria-label={label} />
		{children}
	</div>;
}

export type InspectSubagent = (id: string, trigger: HTMLButtonElement) => void;
export function renderSubagentsActivity({ agents, taskId, onSelect, received }: {
	agents: readonly SubagentView[]; taskId: string; onSelect: InspectSubagent; received: ReadonlySet<string>;
}) {
	const text = subagentUiText();
	const rows = agents.flatMap((agent) => agent.parentId ? [] : agent.runs.flatMap((run) =>
		run.finalized && (run.request.subagentCallerTaskId ?? agent.parentTaskId ?? agent.rootTaskId) === taskId
			&& !received.has(run.state.taskId) ? [{ agent, state: run.state }] : []));
	rows.sort((a, b) => (a.state.finishedAt ?? 0) - (b.state.finishedAt ?? 0));
	if (!rows.length) return null;
	return <SubagentActivityGroup aria-label={text.title}>
		{rows.map(({ agent, state }) => state.status === 'done' || state.status === 'file-changes-done'
			? <CollaborationActivity key={state.taskId} action="completed" agentId={agent.id} name={agent.name} inspect={onSelect} />
			: <div key={state.taskId} className="scribe-timeline-notice" data-tone="warning">
				<Icon name="triangle-alert" size="sm" /><span>{statusLabel(state)} · <bdi>{agent.name}</bdi></span>
			</div>)}
	</SubagentActivityGroup>;
}

export function SubagentDetail({ agent, app, skills, submissions, inspectSubagent, subagentNames, onCloseTab }: {
	agent: SubagentView; app: App; skills: SkillRegistry; submissions?: SubagentSnapshot['submissions'];
	inspectSubagent?: InspectSubagent; subagentNames?: ReadonlyMap<string, string>; onCloseTab: () => void;
}) {
	const text = subagentUiText();
	const chat = uiText();
	const id = useId();
	const log = useRef<HTMLDivElement>(null);
	const follow = useRef(!agent.runs.at(-1)?.finalized);
	const disclosureTop = useRef<number | undefined>(undefined);
	useLayoutEffect(() => {
		const element = log.current;
		if (!element) return;
		const onDisclosure = () => {
			disclosureTop.current = element.scrollTop;
			follow.current &&= element.scrollHeight - element.scrollTop - element.clientHeight < 32;
		};
		element.addEventListener(disclosureGesture, onDisclosure);
		return () => element.removeEventListener(disclosureGesture, onDisclosure);
	}, []);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const { turns, pending } = useMemo(() => subagentChatTurns(agent, text.questionPrefix), [agent, text.questionPrefix]);
	const model = agent.runs.at(-1)?.model ?? agent.model;
	const reasoning = model.reasoning ? thinkingLabel(chat, model.reasoning) : text.defaultReasoning;
	useLayoutEffect(() => {
		if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
	}, [turns, pending]);
	return <section className="scribe-subagent-detail" aria-labelledby={id}>
		<div className="scribe-subagent-header">
			<h3 id={id} className="scribe-subagent-name"><bdi>{agent.name}</bdi></h3>
			<span className="scribe-subagent-model"><bdi>{model.model} · {reasoning}</bdi></span>
			<IconButton icon="x" variant="ghost" className="scribe-subagent-close" title={chat.chatCloseTab}
				aria-label={`${chat.chatCloseTab} · ${agent.name}`} onClick={onCloseTab} />
		</div>
		<div className="scribe-chat-scroll scribe-subagent-log" ref={log} role="region" aria-labelledby={`${id}-trace`} tabIndex={0}
			onScroll={({ currentTarget: element }) => {
				if (element.scrollTop === disclosureTop.current) return;
				disclosureTop.current = undefined;
				follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
			}}>
			<SubagentLabel id={`${id}-trace`} aria-label={text.trace} />
			<div className="scribe-chat-column">
				{turns.map(({ key, request, execution, model: turnModel }, index) => <ChatTurn key={key} app={app} skills={skills}
					execution={execution} request={request} model={turnModel} readOnly childChat parentAgentId={agent.parentId ?? 'root'}
					live={subagentIsActive(agent) && index === turns.length - 1} expanded={expanded}
					toggleExpanded={(row) => setExpanded((previous) => toggleTimelineExpansion(previous, row))}
					submissions={submissions} inspectSubagent={inspectSubagent} subagentNames={subagentNames} />)}
				{pending.map((note) => note.to === agent.id
					? <UserMessage key={note.id} app={app} content={note.text} readOnly />
					: <AnswerContent key={note.id} app={app} content={note.kind === 'question'
						? questionBody('', note.text, text.questionPrefix) : note.text} />)}
			</div>
		</div>
		<div className="scribe-composer-capsules"><FileBackupsCapsule app={app} history={agent.runs} /></div>
	</section>;
}

function badgeTone(agent: SubagentView) {
	if (!agent.closed && agent.queued) return 'active';
	if (agent.status === 'done' || agent.status === 'file-changes-done') return 'done';
	if (agent.status === 'cancelled' || agent.status === 'interrupted') return 'stopped';
	if (agent.status === 'failed') return 'error';
	if (!agent.closed && (agent.status === 'idle' || subagentIsActive(agent))) return 'active';
	return 'neutral';
}

function AgentBadge({ tone }: { tone: ReturnType<typeof badgeTone> }) {
	return <Badge className="scribe-agent-badge" tone={tone} aria-hidden="true">
		{tone !== 'active' && tone !== 'neutral' && <span className="scribe-agent-mark">{tone === 'done' && <Icon name="check" size="sm" />}</span>}
	</Badge>;
}

function capsuleStatus(agents: readonly SubagentView[], activeCount: number): { label: string; count: string; tone: ReturnType<typeof badgeTone> } {
	const text = subagentUiText();
	const [first] = agents;
	if (activeCount) return { label: text.active, count: activeCount.toLocaleString(), tone: 'active' };
	if (!first) return { label: text.title, count: '', tone: 'neutral' };
	const label = statusLabel(first);
	const tone = badgeTone(first);
	if (agents.length === 1 && first.status === 'cancelled' && !first.closed) return { label: text.activity, count: label, tone };
	return {
		label: agents.every((agent) => statusLabel(agent) === label) ? label : text.finished,
		count: agents.length.toLocaleString(),
		tone: agents.every((agent) => badgeTone(agent) === tone) ? tone : 'neutral',
	};
}

function rowStatus(agent: SubagentView, active: boolean, now: number) {
	const run = agent.runs.at(-1);
	const start = run?.state.createdAt;
	const end = active ? now : run?.state.finishedAt;
	const label = statusLabel(agent);
	if (!agent.closed && agent.queued) return uiText().chatSubagentQueued;
	if (!agent.closed && agent.awaitingReport) return uiText().chatSubagentAwaitingReport;
	if (run?.state.waitingForMailbox) return uiText().chatMailboxWaiting;
	if (start === undefined || end === undefined || (active && run?.finalized)) return label;
	const duration = chatDuration(Math.max(0, end - start));
	if (!duration) return label;
	return agent.status === 'running' ? uiText().chatBackgroundDurationLive.replace('{duration}', duration) : `${label} ${duration}`;
}

export default function SubagentsPanel({ controller, conversationId, snapshot, onSelect, executionMode }: {
	controller?: SubagentController; conversationId: string; snapshot: SubagentSnapshot; executionMode?: ExecutionMode; onSelect: InspectSubagent;
}) {
	const text = subagentUiText();
	const id = useId();
	const panel = useRef<HTMLElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
	const [popover, setPopover] = useState<HTMLDivElement | null>(null);
	const startTabPosition = useRef<HTMLSpanElement>(null);
	const endTabPosition = useRef<HTMLSpanElement>(null);
	const openMenu = useRef<Menu | null>(null);
	const hostDocument = useHostDocument();
	const bindTrigger = useCallback((element: HTMLButtonElement | null) => {
		trigger.current = element;
		setAnchor(element);
	}, []);
	const [mode, setMode] = useState<'closed' | 'hover' | 'pinned'>('closed');
	const [now, setNow] = useState(Date.now);
	const [error, setError] = useState('');
	const [writing, setWriting] = useState<string>();
	const [instruction, setInstruction] = useState('');
	const [sending, setSending] = useState(false);
	const { agents } = snapshot;
	const activeCount = agents.filter((agent) => badgeTone(agent) === 'active').length;
	const available = Boolean(controller && (agents.length || snapshot.error));
	const expanded = available && mode !== 'closed';
	const host = anchor?.closest<HTMLElement>('.scribe-app');
	const collisionArea = useMemo(() => host ? { root: host } : undefined, [host]);
	const direction = expanded && anchor?.ownerDocument.defaultView?.getComputedStyle(anchor).direction === 'rtl' ? 'rtl' : 'ltr';
	const dismissPreview = useCallback(() => setMode((current) => current === 'hover' ? 'closed' : current), []);
	const preview = usePopoverHover(trigger, popover, available && mode === 'closed', expanded && mode === 'hover', () => {
		setNow(Date.now());
		setMode((current) => current === 'closed' ? 'hover' : current);
	}, dismissPreview);
	const cancelPreview = preview.cancel;
	useLayoutEffect(() => cancelPreview(), [hostDocument, cancelPreview]);
	useEffect(() => {
		if (!available) setMode('closed');
	}, [available]);
	useEffect(() => {
		if (!expanded || !activeCount) return;
		const win = panel.current?.ownerDocument.defaultView;
		const timer = win?.setInterval(() => setNow(Date.now()), 1000);
		return () => win?.clearInterval(timer);
	}, [expanded, activeCount, hostDocument]);
	useLayoutEffect(() => {
		if (!expanded) return undefined;
		return () => { openMenu.current?.hide(); };
	}, [expanded, hostDocument]);
	useLayoutEffect(() => {
		const element = panel.current;
		if (!expanded || !element) return;
		const doc = element.ownerDocument;
		const outside = (event: PointerEvent) => {
			const path = event.composedPath();
			if (!openMenu.current && element.ownerDocument === doc
				&& !path.includes(element) && (!popover || !path.includes(popover))) setMode('closed');
		};
		doc.addEventListener('pointerdown', outside, true);
		return () => doc.removeEventListener('pointerdown', outside, true);
	}, [expanded, popover, hostDocument]);

	function closeWithEscape() {
		const focused = anchor?.ownerDocument.activeElement;
		setMode('closed');
		if (mode === 'pinned' || focused === anchor || popover?.contains(focused ?? null)) {
			anchor?.focus({ preventScroll: true });
		}
	}

	function onKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
		if (!expanded || event.defaultPrevented) return;
		if (composerShortcut(event.nativeEvent) === 'escape') {
			if (openMenu.current) return;
			event.preventDefault();
			event.stopPropagation();
			closeWithEscape();
			return;
		}
		if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || isImeComposing(event.nativeEvent) || !popover || !anchor) return;
		const controls = Array.from(popover.querySelectorAll<HTMLElement>(tabbableControls));
		const previous = event.shiftKey ? controls[0] : (controls.at(-1) ?? anchor);
		const position = (event.shiftKey ? startTabPosition : endTabPosition).current;
		const doc = anchor.ownerDocument;
		if (!previous || event.target !== previous || position?.ownerDocument !== doc) return;
		// Continue native Tab before or after the inline location of the portaled panel.
		position.focus({ preventScroll: true });
		doc.defaultView?.requestAnimationFrame(() => {
			if (doc.activeElement === position && doc.hasFocus() && previous.isConnected && previous.ownerDocument === doc) {
				previous.focus({ preventScroll: true });
			}
		});
	}
	if (!controller || (!agents.length && !snapshot.error)) return null;
	const summary = capsuleStatus(agents, activeCount);
	const pinPreview = () => { if (mode === 'hover') setMode('pinned'); };

	async function act(action: () => Promise<void>) {
		setError('');
		try {
			await action();
			return true;
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : text.error);
			return false;
		}
	}
	function menu(agent: SubagentView, button: HTMLButtonElement) {
		if (!controller) return;
		openMenu.current?.hide();
		const actions = new Menu();
		openMenu.current = actions;
		actions.onHide(() => { if (openMenu.current === actions) openMenu.current = null; });
		if (!agent.closed) actions.addItem((item) => item.setTitle(text.instruction).onClick(() => {
			if (writing !== agent.id) setInstruction('');
			setWriting(agent.id);
		}));
		if (agent.closed) actions.addItem((item) => item.setTitle(text.reopen)
			.onClick(() => { void act(() => controller.reopen(conversationId, agent.id)); }));
		else {
			if (agent.status === 'interrupted' && canResumeRun(agent.runs.at(-1))) actions.addItem((item) => item.setTitle(uiText().chatResume)
				.onClick(() => { void act(() => controller.resume(conversationId, agent.id, executionMode)); }));
			actions.addItem((item) => item.setTitle(text.close)
				.onClick(() => { void act(() => controller.close(conversationId, agent.id)); }));
		}
		if (activeCount > 1) actions.addItem((item) => item.setTitle(text.stopAll)
			.onClick(() => { void act(() => controller.stop(conversationId)); }));
		const at = button.getBoundingClientRect();
		actions.showAtPosition({ x: at.left, y: at.bottom }, button.ownerDocument);
	}
	return <section className="scribe-subagents-panel" ref={panel} aria-labelledby={`${id}-label`} onKeyDown={onKeyDown}>
		<span id={`${id}-label`} hidden>{text.title}</span>
		<Button ref={bindTrigger} id={`${id}-toggle`} className="scribe-subagent-toggle" aria-expanded={expanded} aria-haspopup="dialog"
			aria-labelledby={`${id}-label ${id}-toggle`} aria-controls={expanded ? id : undefined}
			onPointerEnter={preview.enter} onPointerLeave={preview.cancel}
			onClick={() => { preview.cancel(); setNow(Date.now()); setMode(mode === 'pinned' ? 'closed' : 'pinned'); }}>
			<AgentBadge tone={summary.tone} /><span>{summary.label}</span>{summary.count && <span className="scribe-subagent-count">{summary.count}</span>}
		</Button>
		{expanded && popover && agents.length > 0 && <span className="scribe-subagent-tab-position" ref={startTabPosition} tabIndex={0} aria-hidden="true"
			onFocus={event => {
				if (event.relatedTarget === anchor) popover.querySelector<HTMLElement>(tabbableControls)?.focus();
			}} />}
		{expanded && anchor && <Popover raised ref={setPopover} anchor={anchor} open id={id} className="scribe-subagent-popover"
			surfaceKey={agents.length ? 'list' : 'error'}
			aria-labelledby={`${id}-popup-label`} initialFocus={false} finalFocus={false}
			dir={direction} side="top" align="center" sideOffset={5} collisionPadding={8} collisionArea={collisionArea}
			collisionAvoidance={{ side: 'none', align: 'shift' }} onAnchorHidden={() => setMode('closed')}
			passEscape={event => event.repeat || openMenu.current !== null}
			onOpenChange={(next, detail) => {
				if (!next && !openMenu.current && (detail.reason === 'imperative-action'
					|| (detail.reason === 'escape-key' && composerShortcut(detail.event) === 'escape'))) closeWithEscape();
				else detail.cancel();
			}}
			onPointerDownCapture={pinPreview} onFocusCapture={pinPreview}>
		<SubagentLabel id={`${id}-popup-label`} aria-label={text.title} />
		{(error || snapshot.error) && <p className="scribe-chat-error" role="alert">{error || snapshot.error}</p>}
		<ul className="scribe-subagent-list">{agents.map((agent) => {
			const tone = badgeTone(agent);
			const parent = agent.parentId && agents.find(({ id }) => id === agent.parentId);
			return <ListItem key={agent.id} className="scribe-subagent-entry" data-can-stop={tone === 'active' || undefined}>
				<Button variant="ghost" className="scribe-subagent-row" data-agent-id={agent.id}
					onClick={(event) => { onSelect(agent.id, event.currentTarget); setMode('closed'); }}
					onContextMenu={(event) => { event.preventDefault(); menu(agent, event.currentTarget); }}>
					<AgentBadge tone={tone} />
					<span className="scribe-subagent-copy"><bdi className="scribe-subagent-row-name">{agent.name}{parent && <small> · {parent.name}</small>}</bdi>
						{agent.status === 'cancelled' && <span className="scribe-subagent-note">{text.stoppedNote}</span>}
						<span className="scribe-subagent-status">{rowStatus(agent, tone === 'active', now)}</span>
					</span>
				</Button>
				{tone === 'active' && <Button variant="ghost" size="sm" className="scribe-subagent-stop" aria-label={`${text.stop} · ${agent.name}`}
					onClick={() => { void act(() => controller.stop(conversationId, agent.id)); }}><Icon name="circle-stop" size="sm" />{text.stop}</Button>}
				<IconButton icon="ellipsis" variant="ghost" size="sm" className="scribe-subagent-more" aria-haspopup="menu"
					aria-label={text.manage.replace('{agent}', () => agent.name)} onClick={(event) => menu(agent, event.currentTarget)} />
			</ListItem>;
		})}</ul>
		{writing && agents.some((agent) => agent.id === writing && !agent.closed) &&
			<form className="scribe-subagent-compose" onSubmit={(event) => {
				event.preventDefault();
				if (sending || !instruction.trim()) return;
				setSending(true);
				void act(() => controller.addInstruction(conversationId, writing, instruction.trim(), executionMode))
					.then((sent) => { if (sent) { setWriting(undefined); setInstruction(''); } })
					.finally(() => setSending(false));
			}}>
				<Textarea rows={2} value={instruction} onChange={(event) => setInstruction(event.currentTarget.value)}
					aria-label={text.instruction} placeholder={text.instruction} />
				<Button disabled={sending} onClick={() => setWriting(undefined)}>{uiText().cancel}</Button>
				<Button type="submit" variant="primary" disabled={sending || !instruction.trim()}>{text.send}</Button>
			</form>}
		</Popover>}
		{expanded && popover && <span className="scribe-subagent-tab-position" ref={endTabPosition} tabIndex={0} aria-hidden="true"
			onFocus={event => {
				if (popover.contains(event.relatedTarget) || event.relatedTarget === anchor) return;
				const last = Array.from(popover.querySelectorAll<HTMLElement>(tabbableControls)).at(-1);
				(last ?? anchor)?.focus();
			}} />}
	</section>;
}
