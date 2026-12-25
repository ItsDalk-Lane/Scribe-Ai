import { disclosureGesture, disclosureStart, restoreDisclosureScroll } from '../../ui/host/disclosurePosition';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Notice } from 'obsidian';
import type { App } from 'obsidian';
import type { LocalState } from '../../orchestration/storage/localState';
import type { KnowledgeHost } from '../../orchestration/knowledgeHost';
import type { SavedRun, SkillRegistry, SubagentSnapshot, TaskRequest } from '../../types';
import { chatTurnPreview } from '../chatTurnContent';
import { toggleTimelineExpansion } from '../chatTimeline';
import type { SteerRow } from '../chatTimeline';
import { restoreExecution } from '../context';
import type { ChatExecution, DisplayedRun } from '../context';
import { uiText } from '../uiText';
import ChatTurn from './ChatTurn';
import { IconButton } from '../../ui/IconButton';
import type { InspectSubagent } from './SubagentsPanel';
import HeadingNavigator, { topWithin } from './HeadingNavigator';
import TranscriptSelection from './TranscriptSelection';
import TurnNavigator from './TurnNavigator';
import type { MemoryChatActions, MemoryFeedbackEntry } from './MemoryFeedbackRow';

function turnAtScroll(column: HTMLDivElement | null, top: number) {
	const rows = column?.children;
	if (!rows?.length) return undefined;
	let lo = 0;
	let hi = rows.length;
	while (hi && !rows.item(hi - 1)?.hasAttribute('data-task-id')) hi--;
	if (!hi) return undefined;
	while (lo + 1 < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if ((rows.item(mid) as HTMLElement).offsetTop <= top) lo = mid;
		else hi = mid;
	}
	return rows.item(lo)?.getAttribute('data-task-id') ?? undefined;
}

export default function ExecutionView({
	app, localState, skills, execution, history, reports, loading, conversationId, liveRequest, liveModel, editingId, onEdit, onFork,
	onQuoteSelection, onSideChatSelection, temporary = false, automaticReview = false, renderActivity,
	submissions, inspectSubagent, subagentNames, trailingActivity, questionVisible = false, editingSteerId, onSteerEdit, knowledgeHost, memoryActions, memoryFeedback, legacyMemoryReadOnly = false,
}: {
	app: App; skills: SkillRegistry; execution: ChatExecution; history: DisplayedRun[]; loading: boolean; conversationId: string | null;
	localState?: LocalState; knowledgeHost?: KnowledgeHost; memoryActions?: MemoryChatActions; memoryFeedback?: ReadonlyMap<string, readonly MemoryFeedbackEntry[]>; legacyMemoryReadOnly?: boolean;
	liveRequest?: TaskRequest; liveModel?: SavedRun['model']; editingId?: string;
	reports?: SubagentSnapshot['reports'];
	onEdit?: (taskId: string) => void; onFork?: (taskId: string) => void;
	editingSteerId?: string; onSteerEdit?: (taskId: string, row: SteerRow) => void;
	onQuoteSelection?: (quote: string) => void; onSideChatSelection?: (quote: string) => void; temporary?: boolean;
	automaticReview?: boolean; renderActivity?: (taskId: string) => ReactNode;
	submissions?: SubagentSnapshot['submissions']; inspectSubagent?: InspectSubagent; subagentNames?: ReadonlyMap<string, string>;
	trailingActivity?: ReactNode;
	questionVisible?: boolean;
}) {
	const text = uiText();
	const scroll = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const follow = useRef(true);
	const question = useRef(false);
	const keepPosition = useRef(false);
	const jumpedTop = useRef<number | undefined>(undefined);
	const disclosureTop = useRef<number | undefined>(undefined);
	const [away, setAway] = useState(false);
	const [current, setCurrent] = useState<string>();
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => localState?.timelineExpanded() ?? new Set());
	const toggleExpanded = useCallback((id: string) => {
		if (!localState) {
			setExpanded((previous) => toggleTimelineExpansion(previous, id));
			return;
		}
		const next = toggleTimelineExpansion(localState.timelineExpanded(), id);
		setExpanded(next);
		void localState.saveTimelineExpanded(next).catch(() => new Notice(text.saveFailed));
	}, [localState, text.saveFailed]);
	const restored = useMemo(() => history.map((run) => ({
		id: run.state.taskId, execution: restoreExecution(run), request: run.request, step: run.step, model: run.model,
		subagentReport: run.subagentReport,
	})), [history]);
	const savedEntries = useMemo(() => restored.map((run) => ({
		id: run.id, ...chatTurnPreview(run.execution, run.request.instruction, reports?.[run.id] ?? run.subagentReport),
	})), [reports, restored]);
	const liveId = execution.state?.taskId;
	const liveReport = liveId ? reports?.[liveId] : undefined;
	const last = liveId ?? restored.at(-1)?.id;
	const showTurns = !loading && savedEntries.length > (liveId ? 0 : 1);
	const liveEntry = showTurns && liveId
		? { id: liveId, ...chatTurnPreview(execution, liveRequest?.instruction, liveReport) } : undefined;

	useLayoutEffect(() => {
		follow.current = true;
		disclosureTop.current = undefined;
		jumpedTop.current = undefined;
		setAway(false);
	}, [conversationId]);
	useLayoutEffect(() => {
		const changed = question.current !== questionVisible;
		question.current = questionVisible;
		if (changed) keepPosition.current = true;
		if (changed || questionVisible || !follow.current || !scroll.current?.clientHeight) return;
		scroll.current.scrollTop = scroll.current.scrollHeight;
		setCurrent(last);
	}, [execution, restored, reports, loading, conversationId, last, questionVisible]);
	useLayoutEffect(() => {
		const element = scroll.current;
		const inner = content.current;
		if (!element || !inner) return;
		const ownerWindow = element.ownerDocument.defaultView;
		if (!ownerWindow) return;
		// 右缘的标题轨道要让出常显滚动条的宽度；悬浮滚动条不占位时为 0。
		const measureScrollbar = () => element.parentElement?.style.setProperty('--scribe-chat-scrollbar',
			`${element.offsetWidth - element.clientWidth}px`);
		measureScrollbar();
		const resize = new ownerWindow.ResizeObserver(() => {
			measureScrollbar();
			const hold = question.current || keepPosition.current;
			keepPosition.current = false;
			if (!hold && follow.current && element.clientHeight) element.scrollTop = element.scrollHeight;
		});
		resize.observe(element);
		resize.observe(inner);
		const onDisclosure = () => {
			disclosureTop.current = element.scrollTop;
			if (!follow.current) return;
			keepPosition.current = true;
			follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
			setAway(!follow.current);
		};
		element.addEventListener(disclosureGesture, onDisclosure);
		const appSurface = element.closest('.scribe-app');
		let beforeComposerToggle: number | undefined;
		const saveComposerPosition = (event: Event) => {
			const target = event.target as HTMLElement | null;
			if (target && !element.contains(target)
				&& target.closest('.scribe-goal-status, .scribe-task-card, .scribe-context-chips, .scribe-side-chat .scribe-slash-file-diff')) {
				beforeComposerToggle = element.scrollTop;
				keepPosition.current = true;
				// Anchoring the composer in a shared ancestor would scroll the transcript too.
				if ((event as CustomEvent<HTMLElement | undefined>).detail?.contains(element)) event.preventDefault();
			}
		};
		const restoreComposerPosition = () => {
			if (beforeComposerToggle === undefined) return;
			restoreDisclosureScroll(element, beforeComposerToggle);
			beforeComposerToggle = undefined;
			onDisclosure();
		};
		appSurface?.addEventListener(disclosureStart, saveComposerPosition);
		appSurface?.addEventListener(disclosureGesture, restoreComposerPosition);
		return () => {
			resize.disconnect();
			element.removeEventListener(disclosureGesture, onDisclosure);
			appSurface?.removeEventListener(disclosureStart, saveComposerPosition);
			appSurface?.removeEventListener(disclosureGesture, restoreComposerPosition);
		};
	}, []);

	const savedTurns = useMemo(() => restored.map(({ id, subagentReport, ...run }) =>
		<ChatTurn key={id} app={app} skills={skills} expanded={expanded} toggleExpanded={toggleExpanded} editing={editingId === id}
			completedActivity={renderActivity?.(id)}
			subagentReport={reports?.[id] ?? subagentReport}
			submissions={submissions} inspectSubagent={inspectSubagent} subagentNames={subagentNames}
			onEdit={onEdit && (() => onEdit(id))} onFork={onFork && (() => onFork(id))} readOnly={temporary}
			editingSteerId={editingSteerId} onSteerEdit={onSteerEdit && ((row) => onSteerEdit(id, row))} knowledgeHost={knowledgeHost}
			memoryActions={memoryActions} memoryFeedback={memoryFeedback} legacyMemoryReadOnly={legacyMemoryReadOnly} {...run} />),
		[restored, app, skills, expanded, toggleExpanded, editingId, renderActivity, reports, submissions, inspectSubagent,
			subagentNames, onEdit, onFork, temporary, editingSteerId, onSteerEdit, knowledgeHost, memoryActions, memoryFeedback, legacyMemoryReadOnly]);
	const turns = liveId ? [...savedTurns, <ChatTurn key={liveId} app={app} skills={skills} execution={execution}
		completedActivity={renderActivity?.(liveId)} subagentReport={liveReport}
		submissions={submissions} inspectSubagent={inspectSubagent} subagentNames={subagentNames}
		request={liveRequest} model={liveModel} expanded={expanded} toggleExpanded={toggleExpanded} readOnly={temporary} automaticReview={automaticReview} knowledgeHost={knowledgeHost} memoryActions={memoryActions} memoryFeedback={memoryFeedback} legacyMemoryReadOnly={legacyMemoryReadOnly} live />] : savedTurns;

	const jumpTo = useCallback((id: string, target = Array.from(content.current?.querySelectorAll<HTMLElement>(':scope > .scribe-chat-run') ?? [])
		.find((row) => row.dataset.taskId === id)) => {
		const element = scroll.current;
		const column = content.current;
		if (!element || !column || !target?.isConnected) return;
		if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
		target.focus({ preventScroll: true });
		element.scrollTop = topWithin(target, column);
		jumpedTop.current = element.scrollTop;
		follow.current = id === last && element.scrollHeight - element.scrollTop - element.clientHeight < 32;
		setAway(!follow.current);
		setCurrent(id);
	}, [last]);

	return (
		<div className="scribe-execution-view">
			<div
				className="scribe-chat-scroll"
				role="region"
				aria-label={text.chatTranscript}
				tabIndex={0}
				ref={scroll}
				onScroll={({ currentTarget }) => {
					if (!currentTarget.clientHeight || currentTarget.scrollTop === jumpedTop.current || currentTarget.scrollTop === disclosureTop.current) return;
					jumpedTop.current = undefined;
					disclosureTop.current = undefined;
					follow.current = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 32;
					setAway(!follow.current);
					setCurrent(follow.current ? last : turnAtScroll(content.current, currentTarget.scrollTop + 16));
				}}
			>
				<div className="scribe-chat-column" ref={content}>
					{loading ? <p className="scribe-chat-loading" role="status">{text.chatLoadingHistory}</p> : turns}
					{!loading && trailingActivity}
				</div>
			</div>
			{!loading && (onQuoteSelection || onSideChatSelection) && <TranscriptSelection key={conversationId} scroll={scroll}
				content={content} onQuote={onQuoteSelection} onSideChat={onSideChatSelection} />}
			{showTurns && <TurnNavigator key={`${conversationId}:turns`} entries={savedEntries} liveEntry={liveEntry} current={current} onJump={jumpTo} />}
			{!loading && current && <HeadingNavigator key={`${conversationId}:headings`} content={content} scroll={scroll}
				current={current} onJump={jumpTo} />}
			{!loading && away && (
				<IconButton icon="arrow-down" className="scribe-chat-jump" aria-label={text.chatLatest} title={text.chatLatest} onClick={() => {
					const element = scroll.current;
					if (!element) return;
					element.focus({ preventScroll: true });
					follow.current = true;
					disclosureTop.current = undefined;
					jumpedTop.current = undefined;
					element.scrollTop = element.scrollHeight;
					setAway(false);
					setCurrent(last);
				}} />
			)}
		</div>
	);
}
