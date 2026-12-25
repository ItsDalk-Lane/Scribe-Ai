import { DisclosureSummary, updateDisclosure } from '../../ui/Disclosure';
import { savedSkillSourceLabel } from '../skills/skillLabels';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { ListItem } from '../../ui/ListItem';
import { setTooltip } from '../../ui/host/tooltip';
import { IconButton } from '../../ui/IconButton';
import { Notice } from 'obsidian';
import type { App, FileSystemAdapter } from 'obsidian';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ReactNode } from 'react';
import type { McpRestoreReason, RunStep, SavedRun, SkillRegistry, SubagentSnapshot, TaskRequest } from '../../types';
import { isToolNotApproved } from '../../tools/support/approvalDecision';
import type { SkillReadReceipt } from '../../skills/readReceipt';
import { abbreviatedNumber, completedMessages, messageTime, runUsage } from '../chatMetrics';
import { chatTurnContent } from '../chatTurnContent';
import { turnFileChanges } from '../turnFileChanges';
import { TurnFileSummary } from './FileActivity';
import { conversationReceipt, createConversationTool, isConversationSend } from '../conversationPresentation';
import { ConversationSourceLabel, CreatedConversationCard, SentConversationActivity } from './ConversationCards';
import type { NoticeRow, SteerRow, TimelineItem } from '../chatTimeline';
import type { ChatExecution } from '../context';
import { updateOverflowTitle } from '../overflowTitle';
import { processTimelineSegments } from '../processSegments';
import { collaborationRows } from '../subagentTimeline';
import type { ChatRow } from '../subagentTimeline';
import { subagentUiText } from '../subagentUiText';
import { actionTarget } from '../toolCardDetails';
import { uiLanguage } from '../uiLanguage';
import { uiText } from '../uiText';
import ActivityDisclosure from './ActivityDisclosure';
import AnswerContent from './AnswerContent';
import ChatMarkdown, { WorkspaceMarkdown } from './ChatMarkdown';
import { workspaceLabel } from './ConversationWorkspace';
import CollaborationActivity from './CollaborationActivity';
import GeneratedMedia from './GeneratedMedia';
import { GeneratedVideoJobCard } from './GeneratedVideoJobs';
import SubagentNoticeRow from './SubagentNoticeRow';
import { chatDuration, UsagePopover } from './ChatMetrics';
import type { InspectSubagent } from './SubagentsPanel';
import { SkillActivityRow } from './SkillActivityRow';
import { ToolActivityGroup, ToolActivityRow } from './ToolActivityRow';
import { KnowledgeActivityRow } from './KnowledgeActivityRow';
import { knowledgeLookupToolName } from '../../orchestration/knowledge/chatRun';
import type { KnowledgeHost } from '../../orchestration/knowledgeHost';
import WorkingRow from './WorkingRow';
import { MemoryFeedbackRow, memoryFeedbackFromTimeline, type MemoryChatActions, type MemoryFeedbackEntry } from './MemoryFeedbackRow';

type SubmittedPrompt = Pick<TaskRequest, 'instruction' | 'refs' | 'selection' | 'chatQuotes' | 'skillMentions' | 'skillScope' | 'conversationSource' | 'subagentNotice' | 'workspace' | 'conversationKind'>;

function Timestamp({ timestamp }: { timestamp?: number }) {
	const labelId = useId();
	if (!timestamp) return null;
	const date = new Date(timestamp);
	if (!Number.isFinite(date.getTime())) return null;
	const clock = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
	const today = date.toDateString() === new Date().toDateString();
	return <time dateTime={date.toISOString()} aria-labelledby={labelId} aria-description={date.toLocaleString()}
		ref={node => { if (node) setTooltip(node, date.toLocaleString()); }}>
		<span id={labelId}>{!today && <>{date.toLocaleDateString()} </>}{date.toLocaleTimeString(undefined, clock)}</span>
	</time>;
}

// 渲染历史时，每段 Markdown 都会写入页面。让同一轮的写入先完成，再一起测量，首帧仍呈现折叠结果。
let firstMeasurements: Set<() => void> | undefined;

function measureBeforePaint(measure: () => void) {
	if (!firstMeasurements) {
		const batch = new Set<() => void>();
		firstMeasurements = batch;
		queueMicrotask(() => {
			firstMeasurements = undefined;
			if (batch.size) flushSync(() => {
				for (const read of batch) read();
			});
		});
	}
	firstMeasurements.add(measure);
}

export function UserMessage({ app, content, request, source = request?.conversationSource, timestamp, editing, onEdit, readOnly }: {
	app: App; content: string; request?: SubmittedPrompt; source?: NonNullable<SubmittedPrompt['conversationSource']>; timestamp?: number; editing?: boolean; onEdit?: () => void; readOnly?: boolean;
}) {
	const text = uiText();
	const id = useId();
	const selectionTitleId = useId();
	const prompt = useRef<HTMLDivElement>(null);
	const [expanded, setExpanded] = useState(false);
	const [clampable, setClampable] = useState(false);
	const [copied, setCopied] = useState(false);
	const cancelCopyTimer = useRef<() => void>(undefined);
	const mounted = useRef(false);
	const selection = request?.selection;
	const refs = request?.refs ?? [];
	const quotes = request?.chatQuotes ?? [];
	const skills = [...new Map(request?.skillMentions?.map((item) => [item.id, item])).values()];
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			cancelCopyTimer.current?.();
		};
	}, []);

	async function copy() {
		const view = prompt.current?.ownerDocument.defaultView;
		if (!view?.navigator.clipboard) return;
		try {
			await view.navigator.clipboard.writeText(content);
		} catch {
			return;
		}
		if (!mounted.current) return;
		cancelCopyTimer.current?.();
		setCopied(true);
		const timer = view.setTimeout(() => setCopied(false), 1500);
		cancelCopyTimer.current = () => view.clearTimeout(timer);
	}

	useLayoutEffect(() => {
		const element = prompt.current;
		const inner = element?.firstElementChild;
		const win = element?.ownerDocument.defaultView;
		if (!element || !inner || !win) return;
		const measure = () => {
			const lineHeight = Number.parseFloat(win.getComputedStyle(element).lineHeight);
			setClampable(inner.getBoundingClientRect().height > lineHeight * 12 + 1);
		};
		measureBeforePaint(measure);
		const observer = new win.ResizeObserver(measure);
		observer.observe(inner);
		return () => {
			firstMeasurements?.delete(measure);
			observer.disconnect();
		};
	}, [content]);

	const copyLabel = copied ? text.chatMessageCopied : text.chatCopyMessage;
	const editLabel = editing ? text.chatCancelEdit : text.chatEditFromHere;
	return (
		<div className="scribe-chat-message is-user" role="group" aria-label={text.chatYou}>
			{source && <ConversationSourceLabel source={source} />}
			<div className="scribe-user-bubble">
				{(selection || refs.length > 0 || quotes.length > 0 || skills.length > 0) && (
					<ul className="scribe-message-context" aria-label={text.chatContextLabel}>
						{skills.map((skill) => <Badge as="li" className="scribe-message-chip" key={skill.id}
							ref={node => { if (node) setTooltip(node, skill.id); }}>
							<Icon name="book-open" /><span>${skill.name} · {skill.sourceLabel === undefined ? skill.id : savedSkillSourceLabel(skill.sourceLabel)}</span>
						</Badge>)}
						{quotes.length > 0 && <ListItem>
							<details className="scribe-message-selection">
								<DisclosureSummary className="scribe-message-chip" hideIndicator><Icon name="quote" />
									<span>{text.chatQuotedText.replace('{n}', String(quotes.length))}</span>
								</DisclosureSummary>
								<pre className="scribe-chat-pre" tabIndex={0} aria-label={text.chatSelectionPreview}>{quotes.join('\n\n')}</pre>
							</details>
						</ListItem>}
						{selection ? <ListItem>
							<details className="scribe-message-selection">
								<DisclosureSummary className="scribe-message-chip" hideIndicator aria-labelledby={selection.title ? selectionTitleId : undefined}
									aria-description={selection.title ? selection.path : undefined}
									ref={node => { if (node) setTooltip(node, selection.path); }}>
									<Icon name="text-select" />
									<span id={selectionTitleId}>{selection.title}</span>
								</DisclosureSummary>
								<pre className="scribe-chat-pre" tabIndex={0} aria-label={text.chatSelectionPreview}>{selection.text}</pre>
							</details>
						</ListItem> : refs.map((ref, index) => (
							<Badge as="li" key={`${ref.path}:${index}`} className="scribe-message-chip"
								ref={node => { if (node) setTooltip(node, ref.path); }}>
								<Icon name={ref.kind === 'folder' ? 'folder' : 'file-text'} />
								<span>{ref.path.split(/[\\/]/u).filter(Boolean).at(-1) ?? ref.path}</span>
							</Badge>
						))}
					</ul>
				)}
				<div id={id} ref={prompt} className="scribe-user-prompt" data-clamped={clampable && !expanded}
					onFocus={() => { if (clampable) setExpanded(true); }}>
					<AnswerContent app={app} content={content} media={false} />
				</div>
				{clampable && <Button variant="ghost" size="sm" className="scribe-expand-message" aria-controls={id} aria-expanded={expanded}
					onClick={event => updateDisclosure(expanded ? event.currentTarget : prompt.current ?? event.currentTarget, () => setExpanded(!expanded))}>{expanded ? text.chatCollapseMessage : text.chatExpandMessage}</Button>}
			</div>
			<div className="scribe-message-actions scribe-user-actions">
				<IconButton icon={copied ? 'check' : 'copy'} variant="ghost" size="sm" className="scribe-message-action"
					aria-label={copyLabel} title={copyLabel} aria-live="polite" onClick={() => void copy()} />
				{!readOnly && <IconButton icon={editing ? 'x' : 'pencil'} variant="ghost" size="sm" className="scribe-message-action"
					aria-label={editLabel} title={editLabel} disabled={!onEdit} onClick={onEdit} />}
				<Timestamp timestamp={timestamp} />
			</div>
		</div>
	);
}

function TurnProcess({ summary, initiallyOpen, render }: { summary: string; initiallyOpen: boolean; render: () => ReactNode }) {
	const [open, setOpen] = useState(initiallyOpen);
	const [opened, setOpened] = useState(initiallyOpen);
	const id = useId();
	const summaryId = useId();
	return <div className="scribe-turn-process">
		<Button variant="ghost" size="sm" className="scribe-process-summary" aria-labelledby={summaryId} aria-expanded={open} aria-controls={id}
			onClick={event => updateDisclosure(event.currentTarget, () => { setOpen(!open); setOpened(true); })}
			onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget.querySelector('.scribe-process-summary-text'), setTooltip)}>
			<span id={summaryId} className="scribe-process-summary-text">{summary}</span><Icon name={open ? 'chevron-down' : 'chevron-right'} />
		</Button>
		<div id={id} hidden={!open}>{opened && render()}</div>
	</div>;
}

function TimelineNotice({ item, live, lastStep }: { item: NoticeRow; live?: boolean; lastStep?: string }) {
	const text = uiText();
	const labelId = useId();
	const label = {
		reconnect: text.chatReconnecting,
		connection: text.chatWaitingForConnection,
		context: text.chatTimelineContextRetry,
		failed: text.chatFailed,
		cancelled: text.chatStopped,
		interrupted: text.chatInterrupted,
		limit: text.chatRunLimit,
		partial: text.chatDeliveryUnverified,
		collaboration: subagentUiText().error,
		'mcp-waiting': text.chatMcpWaiting,
		'mcp-timed-out': text.chatMcpTimedOut,
		'mcp-unavailable': text.chatMcpUnavailable,
		'mcp-recovered': text.chatMcpRecovered,
	}[item.code];
	const reasonLabel: Record<McpRestoreReason, string> = {
		disabled: text.chatMcpReasonDisabled,
		revoked: text.chatMcpReasonRevoked,
		auth: text.chatMcpReasonAuth,
		failed: text.chatMcpReasonFailed,
		'definition-changed': text.chatMcpReasonChanged,
		'timed-out': text.chatMcpReasonTimedOut,
		recovered: text.chatMcpReasonRecovered,
	};
	const reasonDetail = item.reasons && !(item.code === 'mcp-recovered' && item.reasons.length === 1)
		? item.reasons.map((reason) => reasonLabel[reason]).join(text.chatMcpReasonSeparator) : undefined;
	const detail = [item.detail, reasonDetail].filter(Boolean).join(' · ');
	const icon = item.resolved ? 'circle-check'
		: { error: 'circle-alert', warning: 'triangle-alert', info: 'info' }[item.tone];
	const alert = live && item.tone === 'error';
	const described = !alert && lastStep !== undefined;
	return (
		<div className="scribe-timeline-notice" data-tone={item.tone} aria-labelledby={described ? labelId : undefined}
			aria-description={described ? lastStep : undefined} ref={node => {
			if (!node) return;
			if (lastStep !== undefined) setTooltip(node, lastStep);
			else node.removeAttribute('aria-label');
		}}
			role={alert ? 'alert' : undefined}>
			<Icon name={icon} />
			<span id={described ? labelId : undefined}>{label}{detail && detail !== label && <> · {detail}</>}
				{item.resolved && <> · {text.chatResolved}</>}</span>
		</div>
	);
}

function lastStepLabel(step: RunStep, items: readonly TimelineItem[]): string {
	const text = uiText();
	const tool = [...items].reverse().find((item) => item.kind === 'tool' && item.call.id === step.call?.id
		&& item.call.name === step.call?.name);
	return [
		text.chatLastStep,
		{ starting: text.chatStepStarting, model: text.chatStepModel, tool: text.chatStepTool,
			approval: text.chatStepApproval, 'tool-result': text.chatStepResult, mailbox: text.chatMailboxWaiting }[step.phase],
		step.call?.name, tool?.kind === 'tool' && actionTarget(tool.call),
	].filter(Boolean).join(' · ');
}

export default memo(function ChatTurn({
	app, skills, execution, live, request, step, model, editing, onEdit, onFork, expanded, toggleExpanded, readOnly, automaticReview,
	completedActivity, subagentReport, submissions, inspectSubagent, subagentNames, childChat = false, parentAgentId = 'root',
	editingSteerId, onSteerEdit, knowledgeHost, memoryActions, memoryFeedback: externalMemoryFeedback, legacyMemoryReadOnly = false,
}: {
	app: App; skills: SkillRegistry; execution: ChatExecution; live?: boolean; request?: SubmittedPrompt; step?: RunStep;
	model?: SavedRun['model']; editing?: boolean; onEdit?: () => void; onFork?: () => void; readOnly?: boolean; automaticReview?: boolean;
	expanded: ReadonlySet<string>; toggleExpanded: (id: string) => void;
	completedActivity?: ReactNode; childChat?: boolean; parentAgentId?: string;
	subagentReport?: SavedRun['subagentReport'];
	submissions?: SubagentSnapshot['submissions']; inspectSubagent?: InspectSubagent;
	subagentNames?: ReadonlyMap<string, string>;
	editingSteerId?: string; onSteerEdit?: (row: SteerRow) => void;
	knowledgeHost?: KnowledgeHost;
	memoryActions?: MemoryChatActions;
	memoryFeedback?: ReadonlyMap<string, readonly MemoryFeedbackEntry[]>;
	legacyMemoryReadOnly?: boolean;
}) {
	const text = uiText();
	const { state, modelRetry } = execution;
	const skillContext = useRef({ request, messages: state?.messages });
	skillContext.current = { request, messages: state?.messages };
	const loadSkill = useCallback((receipt: SkillReadReceipt) => {
		const { request, messages } = skillContext.current;
		const scope = request?.skillScope ?? skills.scope(request?.refs, '');
		const folders = new Set([...scope, ...(messages ?? []).flatMap((message) =>
			message.role === 'user' ? message.skillScope ?? [] : [])]);
		return skills.readRecorded(receipt, [...folders]);
	}, [skills]);
	const content = useMemo(() => chatTurnContent(execution), [execution]);
	const { user, userSource, answer, copyText, answerMessage } = content;
	const source = request?.conversationSource ?? userSource;
	const rows = useMemo(() => collaborationRows(content.rows.filter((row) =>
		(row.kind !== 'tool' || row.call.name !== createConversationTool)
		&& (row.kind !== 'tool-group' || row.members[0].call.name !== createConversationTool)), submissions, childChat ? parentAgentId : undefined),
		[childChat, content.rows, submissions, parentAgentId]);
	const createdConversations = useMemo(() => [...new Set(execution.items.flatMap((item) => {
		if (item.kind !== 'tool' || item.call.name !== createConversationTool || item.skipped) return [];
		const receipt = conversationReceipt(item.call, item.result);
		return receipt ? [receipt.id] : [];
	}))], [execution.items]);
	const memoryFeedback = useMemo(() => {
		const persisted = state?.taskId ? externalMemoryFeedback?.get(state.taskId) ?? [] : [];
		// 旧格式可用于回看。V2 的变更只从核实过的本地操作读出，工具输出不再单独生成保存提示。
		const liveEntries = memoryFeedbackFromTimeline(execution.items).filter(entry => entry.legacy);
		const entries = [...persisted,...liveEntries];
		const seen = new Set<string>();
		return entries.filter(entry => { if (seen.has(entry.key)) return false; seen.add(entry.key); return true; });
	}, [execution.items, externalMemoryFeedback, state?.taskId]);
	const messages = useMemo(() => completedMessages(state?.messages ?? []), [state?.messages]);
	const generatedMedia = useMemo(() => [...new Map((state?.messages ?? [])
		.flatMap((message) => message.generatedMedia ?? []).map((media) => [media.path, media])).values()], [state?.messages]);
	const videoJobs = useMemo(() => [...new Set((state?.messages ?? [])
		.flatMap(({ generatedVideoJobId }) => generatedVideoJobId ? [generatedVideoJobId] : []))], [state?.messages]);
	const usage = useMemo(() => state ? runUsage(state) : undefined, [state]);
	const status = state?.status ?? 'idle';
	const running = status === 'running' || status === 'awaiting-approval';
	const lateActivity = !running && completedActivity;
	const hasProcess = rows.length > 0 || Boolean(lateActivity);
	const hasReply = Boolean(answer.trim());
	const language = uiLanguage();
	const timelineEntries = useMemo(() => processTimelineSegments(rows, {
		hasFinalReply: hasReply, running, language,
	}), [rows, hasReply, running, language]);
	// 对话间的用户消息、协作消息和用户插话应随回复直接显示。
	const hasConversationMessages = rows.some(({ kind }) => kind === 'conversation-delivery' || kind === 'subagent'
		|| kind === 'to-parent' || kind === 'steer');
	const foldProcess = !hasConversationMessages && (hasReply && !running || rows.some((row) => row.kind === 'collaboration') || Boolean(lateActivity));
	const showActivity = state && running && live;
	const statusLabel = status === 'awaiting-approval' ? (automaticReview ? text.chatTimelineAutoReview : text.chatTimelineApproval)
		: modelRetry === 'manual' ? text.chatTimelineWaitingConnection
		: modelRetry === 'automatic' ? text.chatReconnecting : text.chatResponding;
	const end = state?.finishedAt ?? messageTime(answerMessage);
	const duration = state?.createdAt && end ? chatDuration(end - state.createdAt) : undefined;
	// 失败计数与工具卡片的 error 状态一致：跳过、未批准、审核拦截、已停止和已解决的不算。
	const failedTools = useMemo(() => execution.items.filter((item) => {
		if (item.kind !== 'tool' || item.call.name === 'SearchLocal' || !item.result?.isError || item.skipped || item.resolved) return false;
		const { shellStatus, approvalReview, content } = item.result;
		return shellStatus !== 'stopped' && (Boolean(shellStatus)
			|| !isToolNotApproved(content) && approvalReview !== 'denied' && approvalReview !== 'incomplete');
	}).length, [execution.items]);
	// 成功的文件工具（含删除、恢复、库外）与命令观测到的改动都计入，按绝对位置去重。
	const turnRoot = request?.workspace?.path ?? (app.vault.adapter as FileSystemAdapter).getBasePath();
	const changes = useMemo(() => turnFileChanges(execution.items, turnRoot, execution.fileChanges),
		[execution.items, execution.fileChanges, turnRoot]);
	const changedFiles = changes.files.length;
	const showChanges = !running && status !== 'idle' && changedFiles > 0;
	const counts = [
		failedTools > 0 && text.chatProcessFailed.replace('{failed}', abbreviatedNumber(failedTools)),
		changedFiles > 0 && text.chatProcessFiles.replace('{files}', abbreviatedNumber(changedFiles)),
	];
	const summary = childChat && duration
		? [subagentUiText().workedFor.replace('{duration}', duration), ...counts].filter(Boolean).join(' · ')
		: [text.chatProcessSummary.replace('{messages}', abbreviatedNumber(messages.length))
			.replace('{tools}', abbreviatedNumber(messages.reduce((total, message) => total + (message.toolCalls?.length ?? 0), 0))),
		...counts, duration].filter(Boolean).join(' · ');

	async function copyReply(content: string) {
		try {
			await navigator.clipboard.writeText(content);
			new Notice(text.chatCopiedReply);
		} catch {
			new Notice(text.chatCopyFailed);
		}
	}

	const renderRow = (row: ChatRow) => {
		switch (row.kind) {
			case 'collaboration':
				return <CollaborationActivity key={row.id} action={row.action} agentId={row.agentId}
					name={subagentNames?.get(row.agentId) ?? row.agentName ?? row.agentId} inspect={inspectSubagent} />;
			case 'to-parent':
				return <AnswerContent key={row.id} app={app}
					content={row.question ? subagentUiText().questionPrefix + row.content : row.content} />;
			case 'text':
				return <AnswerContent key={row.id} app={app} content={row.content} />;
			case 'notice':
				return <TimelineNotice key={row.id} item={row} live={live}
					lastStep={step && state?.status === row.code && row === rows.at(-1)
						? lastStepLabel(step, execution.items) : undefined} />;
			case 'subagent':
				return <SubagentNoticeRow key={row.id} app={app} content={row.content}
					notice={{ id: row.activity.id, agentId: row.activity.agentId, name: row.activity.agentName,
						kind: row.activity.kind === 'instruction' ? 'message' : row.activity.kind,
						...(row.activity.review && { review: row.activity.review }) }}
					expanded={expanded.has(row.id)} onToggle={() => toggleExpanded(row.id)} />;
			case 'conversation-delivery':
				return <UserMessage key={row.id} app={app} content={row.content} source={row.source} readOnly />;
			case 'steer':
				return <UserMessage key={row.id} app={app} content={row.instruction} timestamp={row.timestamp}
					request={{ instruction: row.instruction, refs: row.refs, chatQuotes: row.quotes, skillMentions: row.skillMentions }}
					editing={editingSteerId === row.id} readOnly={row.live || !onSteerEdit}
					onEdit={onSteerEdit && (() => onSteerEdit(row))} />;
			case 'thinking': {
				const open = expanded.has(row.id);
				const seconds = row.durationMs === undefined ? undefined : Math.round(row.durationMs / 1000);
				const label = row.pending ? text.chatThinkingPending : seconds === undefined ? text.chatThinking
					: text.chatThinkingDuration.replace('{n}', seconds.toLocaleString());
				return (
					<ActivityDisclosure key={row.id} className="scribe-thinking-card" icon="brain" label={label}
						labelContent={row.pending && !open && row.content.trim() ? (
							<span className="scribe-thinking-live">
								<span>{label}</span>
								<span className="scribe-thinking-preview"><bdi>{row.content}</bdi></span>
							</span>
						) : undefined}
						expanded={open} onToggle={() => toggleExpanded(row.id)}>
						<div className="scribe-turn-thinking"><ChatMarkdown app={app} content={row.content} /></div>
					</ActivityDisclosure>
				);
			}
			case 'tool':
			case 'tool-group': {
				if (row.kind === 'tool' && isConversationSend(row.call.name)) return <SentConversationActivity key={row.id}
					row={row} expanded={expanded.has(row.id)} onToggle={() => toggleExpanded(row.id)} running={running} />;
				if (row.kind === 'tool' && row.call.name === 'read_skill') return <SkillActivityRow key={row.id}
					call={row.call} result={row.result} skipped={row.skipped} status={status}
					load={loadSkill} expanded={expanded.has(row.id)} onToggle={() => toggleExpanded(row.id)} />;
				const members = row.kind === 'tool' ? [row] as const : row.members;
				const first = members[0];
				const groupExpanded = expanded.has(row.id);
				const showRows = row.kind === 'tool' || groupExpanded;
				const showShellOutput = live && status === 'running';
				return (
					<ToolActivityGroup key={first.id} call={first.call} count={members.length}
						shellOutput={showShellOutput && !showRows ? members.at(-1)?.shellOutput : undefined}
						expanded={groupExpanded} onToggle={() => toggleExpanded(row.id)}>
						{members.map((item) => item.call.name === knowledgeLookupToolName
							? <KnowledgeActivityRow key={item.id} app={app} call={item.call} result={item.result} skipped={item.skipped} resolved={item.resolved}
								status={status} statusLabel={running ? statusLabel : text.chatInterrupted}
								expanded={expanded.has(item.id)} onToggle={() => toggleExpanded(item.id)}
								knowledgeHost={knowledgeHost} request={request} />
							: <ToolActivityRow key={item.id} app={app} changes={changes.byRow.get(item.id)} workspaceRoot={request?.workspace?.mode === 'directory' ? turnRoot : undefined}
								call={item.call} result={item.result} skipped={item.skipped} resolved={item.resolved}
									shellOutput={showShellOutput && showRows ? item.shellOutput : undefined}
								status={status} statusLabel={running ? statusLabel : text.chatInterrupted}
								expanded={expanded.has(item.id)} onToggle={() => toggleExpanded(item.id)} />)}
					</ToolActivityGroup>
				);
			}
		}
	};

	const renderTimeline = () => <div className="scribe-chat-timeline">
		{timelineEntries.map((entry) => entry.kind === 'segment' ? (
			<ActivityDisclosure key={entry.id} className="scribe-process-segment" icon={entry.icon} label={entry.summary}
				expanded={expanded.has(entry.id)} onToggle={() => toggleExpanded(entry.id)}>
				<div className="scribe-process-segment-rows">{entry.rows.map(renderRow)}</div>
			</ActivityDisclosure>
		) : renderRow(entry))}
		{lateActivity}
	</div>;

	const notice = request?.subagentNotice;
	return (
		<WorkspaceMarkdown.Provider value={request?.workspace?.mode === 'directory'}>
		<article className="scribe-chat-run" data-task-id={state?.taskId} tabIndex={-1}>
			{request?.workspace?.mode === 'directory' && <div className="scribe-conversation-workspace">
				<bdi title={request.workspace.path}>{workspaceLabel(request.workspace)} · {request.workspace.path}</bdi>
			</div>}
			{notice
				? <SubagentNoticeRow app={app} content={request?.instruction ?? ''} notice={notice}
					expanded={expanded.has(`notice:${notice.id}`)}
					onToggle={() => toggleExpanded(`notice:${notice.id}`)} />
				: (request?.instruction || user) && <UserMessage app={app} request={request} source={source} content={request?.instruction || user}
					timestamp={state?.createdAt} editing={editing} onEdit={onEdit} readOnly={readOnly || Boolean(request?.selection)} />}
			{!editing && (hasProcess || hasReply || showActivity || showChanges || usage || memoryFeedback.length > 0 || Boolean(generatedMedia.length || videoJobs.length || createdConversations.length)) && <div className="scribe-assistant-turn" role="group" aria-label={text.chatAssistant}>
				{hasProcess && (foldProcess
					? <TurnProcess key={running ? 'live' : 'finished'} summary={summary} initiallyOpen={running} render={renderTimeline} />
					: renderTimeline())}
				{hasReply && <AnswerContent app={app} content={answer} views={running ? 'pending' : 'ready'} />}
				{!editing && <MemoryFeedbackRow entries={memoryFeedback} workspacePath={turnRoot}
					actions={memoryActions} canUndo={!readOnly && !running} legacyReadOnly={legacyMemoryReadOnly} />}
				{Boolean(generatedMedia.length) && <GeneratedMedia app={app} media={generatedMedia} />}
				{videoJobs.map((id) => <GeneratedVideoJobCard key={id} app={app} id={id} />)}
				{showActivity && <WorkingRow key={state.taskId} state={state}
					modelIntent={execution.modelIntent}
					override={status === 'awaiting-approval' || modelRetry ? statusLabel : undefined} />}
				{createdConversations.map((id) => <CreatedConversationCard key={id} id={id} />)}
				{(usage || !running && copyText.trim()) && <div className="scribe-message-actions scribe-assistant-actions">
					{!running && <Timestamp timestamp={messageTime(answerMessage) ?? answerMessage?.rawAssistant?.timestamp} />}
					{!running && hasReply && !readOnly && <IconButton icon="git-branch" size="sm" variant="ghost" className="scribe-message-action"
						aria-label={text.chatForkReply} title={text.chatForkReply} disabled={!onFork} onClick={onFork} />}
					{usage && <UsagePopover usage={usage} model={model} turn />}
					{!running && Boolean(copyText.trim()) && <IconButton icon="copy" size="sm" variant="ghost" className="scribe-reply-copy"
						aria-label={text.chatCopyReply} title={text.chatCopyReply}
						onClick={() => void copyReply(copyText)} />}
				</div>}
				{showChanges && <TurnFileSummary files={changes.files} totals={changes.totals} />}
			</div>}
			{!editing && subagentReport && <div className="scribe-assistant-turn scribe-subagent-report" role="group"
				aria-label={text.chatSubagentReport}>
				<AnswerContent app={app} content={subagentReport.content} />
				<div className="scribe-message-actions scribe-assistant-actions">
					<Timestamp timestamp={subagentReport.sentAt} />
					<IconButton icon="copy" size="sm" variant="ghost" className="scribe-reply-copy" aria-label={text.chatCopyReply} title={text.chatCopyReply}
						onClick={() => void copyReply(subagentReport.content)} />
				</div>
			</div>}
		</article>
		</WorkspaceMarkdown.Provider>
	);
});
