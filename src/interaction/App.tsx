import { Button } from '../ui/Button';
import { Switch } from '../ui/Switch';
import { selectUiText } from './uiLanguage';
import { resolveMemoryRuntime } from '../orchestration/memoryV2/runtime';
import { tr } from './locales/translate';
import { guardModelConnection, queuedModelDestination } from '../orchestration/settings/modelConnection';
import { ConversationWorkspace, workspaceItem } from './components/ConversationWorkspace';
import { collectWorkspaceGroups, workspaceGroupPaths, type WorkspaceStatus } from '../orchestration/workspace';
import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { FileSystemAdapter, TFile } from 'obsidian';
import { MAX_REVIEW_MATERIAL_BYTES } from '../constants';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { canResumeRun, ResumeThinkingUnavailable } from '../orchestration/runResume';
import { composerShortcut } from './composerKeyboard';
import { vaultSuggestions } from './vaultSuggestions';
import { manualConversationSummary } from '../orchestration/context/manualConversationSummary';
import { pdfAttachmentPath } from '../orchestration/context/pdfAttachments';
import { fileAttachmentPath, fileAttachmentSources, imageAttachmentPath } from '../orchestration/context/fileAttachments';
import { isPdfAnalysisModelAvailable } from '../orchestration/settings/modelAvailability';
import { fileParsingDestination, isFileParsingConfigured } from '../orchestration/settings/fileParsing';
import { confirmHistoryAction } from './confirmHistoryAction';
import { sensitiveFilePath } from '../filePrivacy';
import { confirmAction } from './ConfirmModal';
import { logScope } from '../communication/diagnostics';
import { approvedPlanRequest, submittedPlan } from './chatPlan';
import { goalRoundInstruction, validGoalRef } from './chatGoal';
import type { ChatGoal } from './chatGoal';
import type { SteerRow } from './chatTimeline';
import ChatComposerStatus from './components/ChatComposerStatus';
import ChatConversationBody from './components/ChatConversationBody';
import { chatStatusBarSpace } from './components/chatStatusBarSpace';
import { useChatMetrics } from './components/ChatMetrics';
import { ContextMetric } from './components/ContextMetric';
import ChatNavigation, { ConversationList, WorkspaceConversationList } from './components/ChatNavigation';
import type { HistoryTrigger } from './components/ChatNavigation';
import { MetricPopoverProvider } from './components/MetricPopover';
import type { ChatRequestContent, ParentPrompt } from './components/SubagentRequests';
import SubagentRequests from './components/SubagentRequests';
import { subagentIsActive } from './components/SubagentsPanel';
import type { InspectSubagent } from './components/SubagentsPanel';
import { QuestionCard } from './components/QuestionCard';
import { useQuestionRequest } from './useQuestionRequest';
import { captureMemoryGrant, captureReading } from './retrievalUi';
import { openMemoryV2WritePreview } from './memory/MemoryV2WritePreview';
import TaskInput from './components/TaskInput';
import { prepareSkillMentions, sliceSkillMentions } from './components/skillMentionText';
import type { SkillDraft } from './components/skillMentionText';
import { openSideChat, SideChatHandoffError } from './SideChatView';
import { emptyExecution, restoreExecution, updateExecution, withSummaryUsage } from './context';
import type { DisplayedRun } from './context';
import { thinkingLabel, uiText } from './uiText';
import { useChatHistoryUsage } from './useChatHistoryUsage';
import { useChatModel } from './useChatModel';
import { useChatPaneLifecycle } from './useChatPaneLifecycle';
import { useMessageQueue } from './useMessageQueue';
import { useVisibleChatHistory } from './useVisibleChatHistory';
import { imageLinkSource } from './composerImages';
import { chooseSlashAgent, chooseSlashMcp, exportSlash, getSlashTargets, readOnlyMcpTargets, openScribeSettings, reviewChanges,
	showSlashDiff, showSlashSummary, showSlashWarnings, slashNoteChanges } from './slashActions';
import { parseSlashCommand, readSlashDraft, slashCommandAcceptsArgs, slashCommandAllowed, slashGoalActions } from './slashCommands';
import { parseKnowledgeQuery } from './knowledgeCommand';
import type { SlashCommand, SlashCommandName, SlashSubcommand } from './slashCommands';
import type { SlashUi } from './slashUi';
import { readPresets, showSlashPresets } from './slashPresets';
import { useChatGoal } from './useChatGoal';
import type { ChatInitialDraft, ChatReferenceAddResult, ChatTabActivity } from './ChatTabs';
import type ScribeAiPlugin from '../main';
import { MissingConversationError } from '../types';
import type { ApprovalResult } from '../types';
import { approvalLabel as approvalText } from './toolLanguage';
import { approvalAllowed } from '../tools/support/approvalDecision';
import { commandRule } from '../tools/support/commandApproval';
import { useConversationActivity } from './components/ConversationActivity';
import { ConversationLinks } from './components/ConversationCards';
import { InteractiveViewContext } from './components/InteractiveViewCard';
import type { AutoReviewDenial, AuxiliaryUsage, ConversationSnapshot, ConversationSummary, ExecutionMode, HistoryRead, NoteRef, QueuedMessage, RunObserver, SessionRunOptions, Workspace,
	RunEvent, RunState, SavedRun, SkillMention, SubagentSnapshot, TaskRequest, TaskTarget } from '../types';

interface ActiveSubmission {
	executionMode: ExecutionMode;
	taskId?: string;
	queuedId?: string;
	stopped?: boolean;
	goal?: ChatGoal;
	settled: Promise<void>;
}

interface EditDraft {
	taskId: string;
	/** 编辑的是本轮中间的插话时记录它的消息编号，所在轮次保留。 */
	steerId?: string;
	original: ComposerDraft;
}

interface ComposerDraft extends SkillDraft {
	memoryOptOut?: symbol;
	target?: TaskTarget;
	refs: NoteRef[];
	quotes: string[];
	skillScope?: string[];
	imageSourcePath?: string;
	knowledgeLookup?: TaskRequest['knowledgeLookup'];
}

function draftRequest(draft: ComposerDraft, conversationId: string, intent?: TaskRequest['intent'], revisesPlanTaskId?: string): TaskRequest {
	return {
		conversationId,
		instruction: draft.instruction,
		...(draft.memoryOptOut ? { memoryV2Disabled: true as const } : {}),
		...(draft.imageSourcePath && { imageSourcePath: draft.imageSourcePath }),
		...(intent && { intent }),
		...(intent === 'plan' && revisesPlanTaskId && { revisesPlanTaskId }),
		...(!intent && draft.target && { target: draft.target }),
		refs: draft.refs,
		skillScope: draft.skillScope,
		...(draft.skillMentions?.length ? { skillMentions: draft.skillMentions } : {}),
		...(draft.quotes.length ? { chatQuotes: draft.quotes } : {}),
		...(draft.knowledgeLookup ? { knowledgeLookup: draft.knowledgeLookup } : {}),
	};
}

function vaultRefs(refs: NoteRef[]): NoteRef[] {
	return refs.filter((ref) => !isAbsolute(ref.path) && !pdfAttachmentPath(ref) && !fileAttachmentPath(ref) && !imageAttachmentPath(ref));
}

interface ChatPaneProps {
	plugin: ScribeAiPlugin;
	historyTrigger?: HistoryTrigger;
	conversation: ConversationSnapshot;
	mode: ExecutionMode;
	onModeChange: (mode: ExecutionMode) => void;
	selected: boolean;
	open: boolean;
	conversations: ConversationSummary[];
	localConversations?: ConversationSummary[];
	ensureIndex?: () => Promise<void>;
	readingHistory?: boolean;
	historyFailed?: boolean;
	initialError: string;
	initialDraft?: ChatInitialDraft;
	noteDialog?: {
		path: string;
		attachNote: boolean;
		quote?: string;
		onSend(): Promise<void>;
		verify(refs: readonly NoteRef[], quotes: readonly string[]): Promise<void>;
	};
	registerReferenceAdder?: (id: string, add?: (refs: readonly NoteRef[]) => ChatReferenceAddResult) => void;
	onNew: (title?: string) => void;
	onNewInWorkspace?: (path: string, isVault: boolean) => void;
	onArchive: (id: string, archived: boolean, expected?: ConversationSummary) => Promise<void>;
	onOpen: (id: string, row?: ConversationSummary) => Promise<void>;
	onRename: (id: string, title: string, expected?: ConversationSummary) => Promise<boolean>;
	onDelete: (id: string, expected?: ConversationSummary) => Promise<void>;
	onRefresh: (changedId?: string, read?: HistoryRead, recovered?: Promise<ConversationSummary | undefined>) => Promise<void>;
	onFork: (conversation: ConversationSnapshot) => void;
	onActivity: (id: string, activity: ChatTabActivity) => void;
}

// A stable ref changes the host only when the transcript appears or disappears.
// Keep the original container for cleanup even if the host detaches the modal first.
function markNoteTranscript(element: HTMLDivElement | null) {
	const container = element?.closest('.scribe-note-dialog-container');
	if (!container) return;
	container.classList.add('has-transcript');
	return () => container.classList.remove('has-transcript');
}

export default function App({ plugin, historyTrigger, conversation, mode, onModeChange, selected, open, conversations, localConversations, ensureIndex, readingHistory, historyFailed, initialError, initialDraft, noteDialog,
	registerReferenceAdder, onNew, onNewInWorkspace, onArchive, onOpen, onRename, onDelete, onRefresh, onFork, onActivity }: ChatPaneProps) {
	const text = uiText();
	const services = plugin.services;
	const sessions = services.orchestration.sessions;
	const conversationId = conversation.id;
	const dialog = conversation.kind === 'dialog';
	const subagents = dialog ? undefined : sessions.subagents;
	const activity = sessions.activity;
	useConversationActivity(activity);
	const [location, setLocation] = useState<WorkspaceStatus | undefined>(conversation.workspaceStatus);
	const [workspaceSelecting, setWorkspaceSelecting] = useState(false);
	const changingWorkspace = useRef(false);
	const workspaceRevision = useRef(0);
	const genericWorkspace = location?.workspace.mode === 'directory';
	const workspaceReadOnly = Boolean(location?.error);
	const refreshWorkspace = useCallback(async () => {
		const revision = ++workspaceRevision.current;
		const status = await sessions.workspaceStatus?.(conversationId);
		if (revision === workspaceRevision.current) setLocation(previous => previous && status
			&& previous.error === status.error && previous.locked === status.locked
			&& previous.workspace.version === status.workspace.version && previous.workspace.path === status.workspace.path
			&& previous.workspace.mode === status.workspace.mode ? previous : status);
		return status;
	}, [sessions, conversationId]);
	useEffect(() => {
		if (dialog || !open || !sessions.workspaceStatus) return;
		void refreshWorkspace().catch(() => {});
		const win = activeWindow;
		const refresh = () => { void refreshWorkspace().catch(() => {}); };
		win.addEventListener('focus', refresh);
		return () => win.removeEventListener('focus', refresh);
	}, [dialog, open, sessions, refreshWorkspace]);
	useEffect(() => {
		if (!selected || !open || !genericWorkspace) return;
		let stopped = false;
		let timeout: ReturnType<Window['setTimeout']>;
		const poll = () => {
			if (!stopped) timeout = window.setTimeout(() => { void refreshWorkspace().catch(() => {}).finally(poll); }, 3000);
		};
		poll();
		return () => { stopped = true; window.clearTimeout(timeout); };
	}, [genericWorkspace, selected, open, refreshWorkspace]);
	const [localBusy, setBusy] = useState(false);
	const background = dialog && localBusy ? undefined : activity.activeRun(conversationId);
	useEffect(() => open ? activity.present(conversationId) : undefined, [activity, conversationId, open]);
	const [, refreshMcp] = useState(0);
	useEffect(() => dialog ? services.tools.mcp?.subscribe(() => refreshMcp((value) => value + 1)) : undefined, [dialog, services]);
	const subscribeSlashTargets = useCallback((listener: () => void) => services.tools.mcp?.subscribe(listener), [services]);
	const chatModel = useChatModel(plugin, conversation.runs.at(-1)?.model, true);
	const selectedModel = chatModel.choice;
	const modelTools = selectedModel && (services.settings.modelOverrides[selectedModel.providerId]?.[selectedModel.model]?.capabilities?.tools
		?? services.communication.models.modelCapabilities?.(selectedModel.providerId, selectedModel.model).tools);
	const availableMcp = dialog && selectedModel && modelTools !== false ? readOnlyMcpTargets(plugin) : [];
	const [refs, setRefs] = useState<NoteRef[]>(() => {
		const saved = vaultRefs(conversation.runs.at(-1)?.request.refs ?? [])
			.filter(ref => !noteDialog || !sensitiveFilePath(ref.path));
		if (noteDialog?.attachNote) return [
			{ path: noteDialog.path, kind: 'file', editorText: true },
			...saved.filter(({ path }) => path !== noteDialog.path && plugin.app.vault.getAbstractFileByPath(path)),
		];
		return initialDraft?.refs?.length ? [...initialDraft.refs] : saved;
	});
	const pdfModel = services.settings.pdfModel;
	const pdfAvailable = Boolean(pdfModel && isPdfAnalysisModelAvailable(services.settings, pdfModel, services.communication.models));
	const pdfAnalysisModelLabel = pdfModel && refs.some(pdfAttachmentPath) && pdfAvailable
		? `${chatModel.groups.find(({ id }) => id === pdfModel.providerId)?.label ?? pdfModel.providerId} / ${pdfModel.model}` : undefined;
	const fileKeyConfigured = isFileParsingConfigured(services.settings, plugin.app.secretStorage);
	// 主模型不支持图片输入时，本地图像附件改走文件解析，原生图片装载保持原样。
	const imageFallback = Boolean(refs.some(imageAttachmentPath)
		&& chatModel.choice
		&& services.communication.models.modelCapabilities?.(chatModel.choice.providerId, chatModel.choice.model).imageInput === false);
	const fileAnalysisModelLabel = fileKeyConfigured
		&& (refs.some(fileAttachmentPath) || imageFallback || (refs.some(pdfAttachmentPath) && !pdfAvailable))
		? 'DeepSeek' : undefined;
	const [quotes, setQuotes] = useState<string[]>(() => noteDialog?.quote ? [noteDialog.quote] : []);
	const [history, setHistory] = useState<DisplayedRun[]>(conversation.runs);
	const [sideRecords, setSideRecords] = useState(conversation.sideRecords);
	const sideRead = useRef(0);
	useLayoutEffect(() => activity.subscribeIndex((id, sideRecords) => {
		if (!sideRecords || id !== conversationId) return;
		const version = ++sideRead.current;
		void services.orchestration.conversations.load(conversationId).then((snapshot) => {
			if (mounted.current && version === sideRead.current) setSideRecords(snapshot.sideRecords);
		}).catch(() => {});
	}), [activity, conversationId, services]);
	const [summaryPreview, setSummaryPreview] = useState<{ taskId: string; usage: AuxiliaryUsage }>();
	const [instruction, setInstruction] = useState(initialDraft?.instruction ?? '');
	// 单次选择属于这份草稿。正在提交时再次勾选的选择必须保留给下一条输入。
	const [memoryOptOut, setMemoryOptOut] = useState<symbol>();
	const v2Selected = resolveMemoryRuntime(services.settings) === 'v2';
	const memorySwitchLabel = selectUiText(['Skip memory for this turn', '本轮不用记忆', '本輪不用記憶']);
	const [skillMentions, setSkillMentions] = useState<SkillMention[]>(initialDraft?.skillMentions ?? []);
	const [skillScope, setSkillScope] = useState(initialDraft?.skillScope);
	const [target, setTarget] = useState<TaskTarget>();
	const [execution, setExecution] = useState(emptyExecution);
	const [liveRequest, setLiveRequest] = useState<TaskRequest>();
	const [liveModel, setLiveModel] = useState<SavedRun['model']>();
	const [editing, setEditing] = useState<EditDraft>();
	const [parentPrompt, setParentPrompt] = useState<ParentPrompt>();
	const [error, setError] = useState(initialError);
	const busy = localBusy || Boolean(background);
	const [composerMode, setComposerMode] = useState<'plan' | 'goal'>();
	const planned = composerMode === 'plan';
	const planDraftRun = useRef<string>(undefined);
	const [loading, setLoading] = useState(false);
	const [managingHistory, setManagingHistory] = useState(false);
	const queue = useMessageQueue(services.orchestration.conversations, () => setError(text.queueSendFailed), conversation.queue);
	const active = useRef<ActiveSubmission | null>(null);
	const receiveApprovalMode = useEffectEvent((id: string, taskId: string, next: ExecutionMode) => {
		if (id !== conversationId) return;
		const submission = active.current;
		if (submission?.taskId === taskId) submission.executionMode = next;
		onModeChange(next);
	});
	useEffect(() => activity.subscribeModes(receiveApprovalMode), [activity]);
	const backgroundSeen = useRef(false);
	useEffect(() => {
		if (background) { backgroundSeen.current = true; return; }
		if (!backgroundSeen.current) return;
		backgroundSeen.current = false;
		let live = true;
		void services.orchestration.conversations.load(conversationId).then((snapshot) => {
			if (live && !active.current) setHistory(snapshot.runs);
		}).catch(() => {});
		return () => { live = false; };
	}, [Boolean(background), conversationId, services]);
	const pending = useRef<ParentPrompt>(undefined);
	const question = useQuestionRequest(open);
	const nextPrompt = useRef(0);
	const mounted = useRef(false);
	const navigating = useRef(false);
	const visible = useRef(selected);
	const enqueueing = useRef(false);
	const openingSideChat = useRef(false);
	const auxiliary = useRef<AbortController>(null);
	const denials = useRef<AutoReviewDenial[]>([]);
	const input = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		if (initialDraft || noteDialog) input.current?.focus({ preventScroll: true });
	}, [initialDraft, noteDialog]);
	const lastRun = history.at(-1);
	const resumable = canResumeRun(lastRun) ? lastRun : undefined;
	const liveTaskId = execution.state?.taskId;
	const editIndex = editing ? history.findIndex(({ state }) => state.taskId === editing.taskId) : -1;
	const { getAgents, agentSnapshot, historyWithUsage, metricHistory, shownExecution } = useChatHistoryUsage({
		subagents, conversationId, summaryPreview, history, editIndex, execution,
	});
	const hasActiveAgents = agentSnapshot.agents.some(subagentIsActive);
	const agentRuns = useMemo(() => agentSnapshot.agents.flatMap(({ runs }) => runs), [agentSnapshot.agents]);
	const subagentNames = useMemo(() => new Map(agentSnapshot.agents.map(({ id, name }) => [id, name])), [agentSnapshot.agents]);
	const sideMetrics = useMemo(() => (sideRecords ?? []).flatMap((record): DisplayedRun[] => record.type === 'side-usage' ? [{
		request: { conversationId, instruction: '', refs: [] },
		model: { providerId: '', model: '' },
		state: { taskId: record.recordId, messages: record.messages, auxiliaryUsage: record.auxiliaryUsage, turn: 0, pendingCalls: [], status: 'done' },
	}] : []), [conversationId, sideRecords]);
	const metrics = useChatMetrics(metricHistory, background?.execution.state ?? shownExecution.state, agentRuns, sideMetrics);
	const childPrompt = agentSnapshot.requests.reduce<SubagentSnapshot['requests'][number] | undefined>((first, item) =>
		!first || item.createdAt < first.createdAt ? item : first, undefined);
	const childPending = childPrompt && {
		...childPrompt,
		source: { id: childPrompt.agentId, name: agentSnapshot.agents.find(({ id }) => id === childPrompt.agentId)?.name ?? childPrompt.agentId },
		respond: (result: ApprovalResult) => {
			void settleApproval(childPrompt, result).then(
				(settled) => subagents?.respond(conversationId, childPrompt.id, settled),
				() => subagents?.respond(conversationId, childPrompt.id, { allow: false }),
			);
		},
	};
	const backgroundPrompts = activity.visible(conversationId).flatMap((run) => {
		const pending = run.approval;
		if (!pending) return [];
		return [{
			kind: 'approval' as const,
			approval: pending,
			id: `background-${run.id}-${pending.id}`,
			createdAt: pending.createdAt,
			label: <bdi>{run.title}</bdi>,
			respond: (result: ApprovalResult) => {
				void settleApproval({ kind: 'approval', approval: pending }, result).then(
					(settled) => pending.decide(settled),
					() => pending.decide({ allow: false }),
				);
			},
		}];
	});
	const displayedPrompt = [parentPrompt, childPending, ...backgroundPrompts]
		.flatMap((prompt) => prompt ? [prompt] : [])
		.sort((a, b) => a.createdAt - b.createdAt)[0];
	const displayedQuestion = question.pending && (!displayedPrompt || question.pending.createdAt < displayedPrompt.createdAt)
		? question.pending : undefined;
	const receiveIncomingRefs = useEffectEvent((incoming: readonly NoteRef[]): ChatReferenceAddResult => {
		if (workspaceReadOnly || changingWorkspace.current) return 'busy';
		if (navigating.current || loading || managingHistory) return 'busy';
		if (incoming.length) {
			setSkillScope(undefined);
			setRefs((previous) => {
				const merged = new Map(previous.map((ref) => [ref.path, ref]));
				for (const raw of incoming) {
					const ref = projectReference(raw);
					merged.set(ref.path, ref);
				}
				return [...merged.values()];
			});
		}
		if (displayedPrompt || question.pending) return 'deferred';
		input.current?.focus({ preventScroll: true });
		return 'focused';
	});
	useLayoutEffect(() => {
		registerReferenceAdder?.(conversationId, receiveIncomingRefs);
		return () => registerReferenceAdder?.(conversationId);
	}, [conversationId, registerReferenceAdder]);
	const { visibleHistory, shownHistory, receivedSubmissions } = useVisibleChatHistory({
		editIndex, liveTaskId, history, historyWithUsage, agentRuns, execution,
	});
	// 同一后台任务的片段只改变当前回答。历史列表仅在切换任务或历史更新时重新排除重复项。
	const backgroundTask = background?.execution.state?.taskId;
	const displayedHistory = useMemo(() => backgroundTask === undefined ? shownHistory
		: shownHistory.filter(({ state }) => state.taskId !== backgroundTask), [shownHistory, backgroundTask]);
	const liveDisplay = background?.execution ?? shownExecution;
	const noteRunError = noteDialog && (liveDisplay.state ?? lastRun?.state)?.status === 'failed'
		? (liveDisplay.state ?? lastRun?.state)?.error : undefined;
	const noteVisible = !noteDialog || !dialog || conversation.runs.length > 0 || shownHistory.some(({ state, partial }) => partial?.trim()
		|| state.messages.some(({ role, content, thinkingBlocks }) => role === 'assistant' && (content.trim() || thinkingBlocks?.length)))
		|| liveDisplay.items.some((item) => (item.kind === 'text' || item.kind === 'thinking') && item.content.trim())
		|| Boolean(liveDisplay.answerMessage?.content.trim());
	const landing = !noteDialog && !loading && !history.length && !execution.state && !queue.rows.length;
	// 侧聊要求当前聊天已有消息气泡，空白聊天不提供入口。
	const sideChatReady = !workspaceReadOnly && (history.length > 0 || Boolean((background?.execution ?? execution).state));
	const sideChatEmpty = tr('send-a-message-before-opening-a-side-chat');
	const referenceShape = (refs: NoteRef[]) => JSON.stringify(refs.map(({ path, kind, lines }) => [path, kind, lines]));
	const expectedRefs = vaultRefs((liveTaskId ? liveRequest : lastRun?.request)?.refs ?? []);
	const dirty = Boolean(instruction.trim() || target || quotes.length || referenceShape(refs) !== referenceShape(expectedRefs));

	const tabStatus = question.pending || displayedPrompt || execution.modelRetry === 'manual' ? 'attention'
		: busy || hasActiveAgents ? 'running' : (execution.state ?? lastRun?.state)?.status === 'failed' ? 'error' : undefined;
	const tabHasDraft = dirty || Boolean(composerMode) || Boolean(editing) || Boolean(queue.rows.length);
	const goal = useChatGoal({
		app: services.app, store: services.orchestration.conversations, localState: services.localState, conversationId, isOpen: open,
		canContinue: open && !location?.error && !busy && !loading && !managingHistory && !editing && !instruction.trim() && !target
			&& !refs.some(imageAttachmentPath)
			&& !queue.rows.length && !hasActiveAgents && !chatModel.saving && !chatModel.selecting && Boolean(chatModel.choice) && !composerMode,
		start: (value) => perform(undefined, undefined, undefined, {
			goal: value, request: { conversationId, instruction: value.objective, refs: value.refs ?? [], chatQuotes: value.chatQuotes,
				imageSourcePath: value.imageSourcePath,
				skillMentions: value.skillMentions, skillScope: value.skillScope, skillNotePaths: value.skillNotePaths,
				goalRound: true, goalContext: goalRoundInstruction(value) },
		}),
		stopRunning: () => { if (active.current?.goal) stop(); },
		onDefinitionChange: () => { void refreshConversations(); },
	});
	const tabTitle = (history[0]?.request.instruction ?? liveRequest?.instruction ?? goal.value?.objective)?.replace(/\s+/gu, ' ').trim().slice(0, 120);
	const plan = useMemo(() => submittedPlan(lastRun), [lastRun]);
	const queueBlocksPlan = queue.rows.some(row => !location?.workspace.version || row.request.workspace?.version === location.workspace.version);
	const eligiblePlan = !location?.error && composerMode !== 'goal' && selected && open && !busy && !loading && !managingHistory && !editing && !instruction.trim()
		&& !queueBlocksPlan && !hasActiveAgents && !chatModel.saving && !chatModel.selecting && Boolean(chatModel.choice) && goal.ready ? plan : undefined;
	const planToConfirm = useRef(eligiblePlan);
	useChatPaneLifecycle({
		dialog, planToConfirm, eligiblePlan, onActivity, conversationId, tabStatus, tabTitle, tabHasDraft, visible, selected,
		subagents, text, agentSnapshot, history, services, setHistory, setError, mounted, auxiliary, active, sessions, pending, open, question: question.current,
		stopQuestion: () => { if (active.current?.goal) void goal.pause('closed'); else stop(); },
	});

	async function switchConversation(id: string, row?: ConversationSummary) {
		setError('');
		try {
			if (row) await onOpen(id, row);
			else await onOpen(id);
		} catch (cause) {
			if (mounted.current && !(cause instanceof MissingConversationError)) setError(text.chatHistoryError);
		}
	}

	async function refreshConversations(read?: HistoryRead) {
		try {
			await onRefresh(read ? undefined : conversationId, read);
			if (mounted.current && !read?.signal.aborted) setError(previous => previous === text.chatHistoryError ? '' : previous);
		} catch (error) {
			if (read) throw error;
			if (mounted.current) setError(text.chatHistoryError);
		}
	}

	function changeExecutionMode(next: ExecutionMode, trigger: HTMLButtonElement) {
		const available = () => mounted.current && visible.current && trigger.isConnected && !trigger.disabled
			&& !active.current && !navigating.current && !queue.rows.length && !getAgents().agents.some(subagentIsActive);
		if (!available()) return;
		if (next !== 'full-access') {
			onModeChange(next);
			return;
		}
		confirmAction(services.app, {
			title: text.chatModeFullAccessWarning,
			message: text.chatModeFullAccessDisclosure,
			confirmText: text.chatModeFullAccessConfirm,
			cancelText: text.cancel,
			onConfirm: () => {
				if (available()) onModeChange(next);
			},
			onClose: () => trigger.ownerDocument.defaultView?.requestAnimationFrame(() => {
				if (available()) trigger.focus({ preventScroll: true });
			}),
		});
	}

	async function manageConversation(id: string, title?: string, expected?: ConversationSummary): Promise<boolean> {
		if (navigating.current) return false;
		navigating.current = true;
		setManagingHistory(true);
		setError('');
		try {
			if (title !== undefined) return await onRename(id, title, expected);
			await onDelete(id, expected);
			return true;
		} catch {
			if (mounted.current) setError(title === undefined ? text.chatDeleteError : text.chatRenameError);
			return false;
		} finally {
			navigating.current = false;
			if (mounted.current) setManagingHistory(false);
		}
	}

	function confirmDeleteConversation(conversation: ConversationSummary, trigger: HTMLButtonElement) {
		if (navigating.current) return;
		confirmHistoryAction(plugin, conversation, 'delete', async () => {
			return mounted.current && visible.current && manageConversation(conversation.id, undefined, conversation);
		}, restoreHistoryFocus(trigger));
	}

	function restoreHistoryFocus(trigger: HTMLButtonElement) {
		const historyPanel = trigger.closest<HTMLElement>('.scribe-history-panel');
		return () => trigger.ownerDocument.defaultView?.requestAnimationFrame(() => {
			if (!mounted.current || !visible.current) return;
			const target = trigger.isConnected && !trigger.disabled ? trigger
				: historyPanel ? (historyPanel.isConnected ? historyPanel : historyTrigger?.button) : input.current;
			target?.focus({ preventScroll: true });
		});
	}

	async function applyArchive(conversation: ConversationSummary, archive: boolean) {
		if (!mounted.current || !visible.current || navigating.current) return false;
		navigating.current = true;
		setManagingHistory(true);
		setError('');
		try {
			await onArchive(conversation.id, archive, conversation);
			return true;
		} catch (cause) {
			if (mounted.current) setError(cause instanceof Error ? cause.message : text.chatArchiveError);
			return false;
		} finally {
			navigating.current = false;
			if (mounted.current) setManagingHistory(false);
		}
	}

	function confirmArchiveConversation(conversation: ConversationSummary, trigger: HTMLButtonElement) {
		if (navigating.current) return;
		confirmHistoryAction(plugin, conversation, 'archive', () => applyArchive(conversation, !conversation.archived), restoreHistoryFocus(trigger));
	}

	function editTurn(taskId: string, steer?: SteerRow) {
		if (workspaceReadOnly || busy || active.current || navigating.current || getAgents().agents.some(subagentIsActive)) return;
		if (editing?.taskId === taskId && editing.steerId === steer?.id) {
			setInstruction(editing.original.instruction);
			setMemoryOptOut(editing.original.memoryOptOut);
			setSkillMentions(editing.original.skillMentions ?? []);
			setSkillScope(editing.original.skillScope);
			setTarget(editing.original.target);
			setRefs(editing.original.refs);
			setQuotes(editing.original.quotes);
			setEditing(undefined);
		} else {
			const request = history.find(({ state }) => state.taskId === taskId)?.request;
			if (steer) {
				setEditing({ taskId, steerId: steer.id, original: editing?.original ?? { instruction, refs, quotes, skillMentions, skillScope, target, memoryOptOut } });
				setInstruction(steer.instruction);
				setMemoryOptOut(request?.memoryV2Disabled ? Symbol() : memoryOptOut);
				setSkillMentions(steer.skillMentions ?? []);
				setSkillScope(steer.skillScope ?? []);
				setTarget(undefined);
				setRefs(steer.refs.filter(({ path }) => !isAbsolute(path)));
				setQuotes(steer.quotes);
			} else {
				if (!request || request.selection || request.intent === 'review') return;
				setEditing({ taskId, original: editing?.original ?? { instruction, refs, quotes, skillMentions, skillScope, target, memoryOptOut } });
				setInstruction(request.instruction);
				setMemoryOptOut(request?.memoryV2Disabled ? Symbol() : memoryOptOut);
				setSkillMentions(request.skillMentions ?? []);
				setSkillScope(request.skillScope);
				setTarget(request.target);
				setRefs(request.refs.filter(({ path }) => !isAbsolute(path)));
				setQuotes(request.chatQuotes ?? []);
			}
			setExecution(emptyExecution);
			setLiveRequest(undefined);
		}
		setError('');
		input.current?.focus({ preventScroll: true });
	}

	async function forkTurn(taskId: string) {
		if (workspaceReadOnly || active.current || auxiliary.current || navigating.current) return false;
		navigating.current = true;
		setLoading(true);
		setError('');
		let errorMessage = text.chatForkFailed;
		try {
			const branch = await sessions.forkConversation(conversationId, taskId, false);
			errorMessage = text.chatHistoryError;
			if (mounted.current) onFork(branch);
			await onRefresh(branch.id);
			return true;
		} catch {
			if (mounted.current) setError(errorMessage);
			return false;
		} finally {
			navigating.current = false;
			if (mounted.current) setLoading(false);
		}
	}

	function clearDraft(draft: ComposerDraft, keepVaultRefs = false) {
		setMemoryOptOut(current => current === draft.memoryOptOut ? undefined : current);
		setTarget((current) => current === draft.target ? undefined : current);
		setInstruction((previous) => previous === draft.instruction || (previous === instruction && !previous.trim()) ? '' : previous);
		setSkillMentions((previous) => previous === skillMentions || previous === draft.skillMentions ? [] : previous);
		setSkillScope(undefined);
		setRefs((previous) => previous === draft.refs ? keepVaultRefs ? vaultRefs(previous) : [] : previous);
		setQuotes((previous) => previous === draft.quotes ? [] : previous);
	}

	async function askSideChat(request: TaskRequest, prompt = request.instruction, queued?: Pick<QueuedMessage, 'destination'> & { id?: string }) {
		if (!sideChatReady) throw new SideChatHandoffError(sideChatEmpty);
		if (request.selection) throw new SideChatHandoffError(text.queueSelectionUnavailable);
		if (request.refs.some(pdfAttachmentPath) || fileAttachmentSources(request, false).length
			|| imageFallback && request.refs.some(imageAttachmentPath)) {
			throw new SideChatHandoffError(tr('send-document-attachments-in-a-regular-chat'));
		}
		if (request.target) throw new SideChatHandoffError(tr('send-this-targeted-task-in-the-main-chat'));
		if (navigating.current) throw new SideChatHandoffError(text.sideChatOpenFailed);
		if (openingSideChat.current) throw new SideChatHandoffError(text.sideChatBusy);
		if (request.refs.some(({ path, kind }) => isAbsolute(path) && kind !== 'file')) {
			throw new SideChatHandoffError(text.sideChatExternalFolder);
		}
		openingSideChat.current = true;
		const parentRuns: SavedRun[] = [...history];
		const displayed = background?.execution ?? execution;
		const state = displayed.state;
		const activeRequest = background?.request ?? liveRequest;
		const activeModel = background?.model ?? liveModel;
		if (state && activeRequest && activeModel) {
			const inProgress = state.status === 'idle' || state.status === 'running' || state.status === 'awaiting-approval';
			const partial = inProgress ? displayed.items.flatMap((item) =>
				item.kind === 'text' && item.draft && !item.abandoned ? [item.content] : []).join('') : undefined;
			const current = { request: activeRequest, model: activeModel, partial, state };
			const previous = parentRuns.findIndex((run) => run.state.taskId === state.taskId);
			if (previous < 0) parentRuns.push(current);
			else parentRuns[previous] = current;
		}
		try {
			if (noteDialog) await noteDialog.verify(request.refs, request.chatQuotes ?? []);
			const start = prompt === request.instruction ? 0 : Math.max(0, request.instruction.trimEnd().length - prompt.length);
			await openSideChat(plugin, conversationId, parentRuns, {
				prompt,
				queued,
				imageSourcePath: request.imageSourcePath,
				skillScope: request.skillScope,
				skillNotePaths: request.skillNotePaths,
				skillMentions: sliceSkillMentions(request, start, start + prompt.length),
				refs: request.refs,
				quotes: request.chatQuotes ?? [],
			}, activeModel ?? chatModel.choice, active.current?.executionMode ?? mode, conversation.kind, location?.workspace);
		} catch (cause) {
			if (cause instanceof SideChatHandoffError) throw cause;
			throw new SideChatHandoffError(text.sideChatOpenFailed);
		} finally {
			openingSideChat.current = false;
		}
	}

	async function askSideChatQuote(quote: string) {
		try {
			await askSideChat({ conversationId, instruction: '', refs: dialog ? vaultRefs(refs) : [], chatQuotes: [quote] }, '');
			if (mounted.current) setError('');
		} catch (cause) {
			if (mounted.current) setError(cause instanceof SideChatHandoffError ? cause.message : text.sideChatOpenFailed);
		}
	}

	async function changeModel(value: string, effort?: string): Promise<boolean> {
		if (active.current || navigating.current || chatModel.isSaving()) return false;
		setError('');
		try {
			await chatModel.selectModel(value, effort);
			return true;
		} catch {
			if (mounted.current) setError(text.saveFailed);
			return false;
		}
	}

	async function changeThinking(level: string) {
		if (active.current || navigating.current) return;
		setError('');
		try {
			await chatModel.selectThinking(level);
		} catch {
			if (mounted.current) setError(text.saveFailed);
		}
	}

	function requestParent(submission: ActiveSubmission, details: ChatRequestContent, signal: AbortSignal): Promise<ApprovalResult> {
		if (signal.aborted || active.current !== submission || pending.current) return Promise.resolve({ allow: false });
		return new Promise((resolve) => {
			const respond = (result: ApprovalResult) => {
				if (pending.current?.respond !== respond) return;
				signal.removeEventListener('abort', onAbort);
				pending.current = undefined;
				if (active.current === submission) setParentPrompt(undefined);
				void settleApproval(details, result).then(resolve);
			};
			const onAbort = () => respond({ allow: false });
			const request = { ...details, respond, id: `main-${++nextPrompt.current}`, createdAt: Date.now() };
			pending.current = request;
			signal.addEventListener('abort', onAbort, { once: true });
			setParentPrompt(request);
		});
	}

	/** 模式切换由发起审批的任务在决定入盘后处理。 */
	async function settleApproval(details: ChatRequestContent, result: ApprovalResult): Promise<ApprovalResult> {
		let decision = typeof result === 'boolean' ? { allow: result } : result;
		if (details.kind !== 'approval' || !decision.allow) return decision;
		const { approval } = details;
		const rule = decision.remember && commandRule(approval);
		if (rule) {
			try { await services.localState.approveCommand(rule.cwd, rule.command, rule.workspace, rule.scope); }
			catch { decision = { ...decision, remember: false }; }
		}
		if (decision.switchMode === 'full-access' && !await confirmFullAccessFromApproval()) return { allow: false };
		return decision;
	}

	function confirmFullAccessFromApproval(): Promise<boolean> {
		return new Promise((resolve) => confirmAction(services.app, {
			title: text.chatModeFullAccessWarning,
			message: text.chatModeFullAccessDisclosure,
			confirmText: text.chatModeFullAccessConfirm,
			cancelText: text.cancel,
			onConfirm: () => resolve(true),
			onClose: () => resolve(false),
		}));
	}

	const openAgent = useCallback<InspectSubagent>((id) => plugin.openSubagent(conversationId, id), [plugin, conversationId]);

	async function perform(draft?: ComposerDraft, resume?: DisplayedRun, queued?: QueuedMessage,
		command?: { request: TaskRequest; goal?: ChatGoal }, confirmQueue = false): Promise<RunState | undefined> {
		if (workspaceReadOnly || changingWorkspace.current || activity.activeRun(conversationId) || active.current || auxiliary.current || navigating.current || chatModel.isSaving()) return;
		if (!dialog && (resume || queued || command) && sessions.workspaceStatus) {
			const status = await refreshWorkspace();
			if (status?.error) { setError(status.error); if (queued) queue.pause(); return; }
		}
		if (planned && ((resume && !resume.request.intent) || (queued && !queued.request.intent) || command?.goal)) return;
		const choice = chatModel.choice;
		if (!choice) {
			setError(text.chatModelMissing);
			if (queued) queue.pause();
			return;
		}
		if (!chatModel.refreshSelection()) {
			setError(text.chatModelChanged);
			if (queued) queue.pause();
			return;
		}
		let settle = () => {};
		const settled = new Promise<void>((resolve) => { settle = resolve; });
		const submission: ActiveSubmission = { queuedId: queued?.id, executionMode: mode, goal: command?.goal, settled };
		active.current = submission;
		setBusy(true);
		setError('');
		if (!queued && !queue.rows.length && queue.paused) queue.resume(Promise.resolve(conversationId));
		const replaceFrom = draft ? editing?.taskId : undefined;
		let acceptedDraft = false;
		let shared: ReturnType<typeof activity.start> | undefined;
		let displayed = resume ? restoreExecution(resume) : emptyExecution;
		const onEvent = (event: RunEvent) => {
			shared?.observer.onEvent?.(event);
			if (active.current !== submission) return;
			displayed = updateExecution(displayed, event);
			setExecution(displayed);
			if (draft && !acceptedDraft && event.type === 'state' && event.state.messages.some(({ role }) => role === 'user')) {
				acceptedDraft = true;
				clearDraft(draft, true);
			}
		};
		try {
			const working = new Set<string>();
			const observer: RunObserver = {
				askUser: question.observer,
				onEvent,
				onWork: submission.goal ? (id, isWorking) => {
					if (active.current !== submission || submission.stopped) return;
					if (isWorking) working.add(id);
					else working.delete(id);
					goal.setWorkActive(working.size > 0);
				} : undefined,
				onAutoReviewDenied: (denial) => {
					if (active.current === submission) denials.current = [...denials.current.slice(-9), denial];
				},
				approve: (approval, signal) => requestParent(submission, { kind: 'approval', approval }, signal),
				retryConnection: async (signal) => {
					if (!approvalAllowed(await requestParent(submission, { kind: 'retry' }, signal))) throw new Error(text.chatStopped);
				},
				confirmResume: async (preview, signal) => approvalAllowed(await requestParent(submission, { kind: 'send', preview }, signal)),
				memoryWritePreview: (preview, actions) => {
					if (actions) openMemoryV2WritePreview(plugin, preview, actions);
				},
			};
			setExecution(displayed);
			const edited = replaceFrom ? history.find(({ state }) => state.taskId === replaceFrom)?.request : undefined;
			let request = resume?.request ?? queued?.request ?? command?.request ??
				(draft && draftRequest(draft, conversationId, planned ? 'plan' : edited?.intent,
					replaceFrom ? edited?.revisesPlanTaskId : planDraftRun.current));
			if (!request) return;
			if (!resume && genericWorkspace) request = { ...request, workspace: location?.workspace };
			if (dialog) request.conversationKind = 'dialog';
			else if (draft) request.skillNotePaths ??= services.orchestration.skills.notePaths(draft.refs);
			if (!resume && !queued && !command && draft) {
				await captureMemoryGrant(plugin, request, queuedModelDestination(choice, services.communication.models.modelConnection));
			}
			if (noteDialog) {
				await noteDialog.verify(request.refs, request.chatQuotes ?? []);
				if (mounted.current && active.current === submission && !submission.stopped) await noteDialog.onSend();
			}
			if (!mounted.current || active.current !== submission || submission.stopped) return;
			if (!resume && !queued && !command && !noteDialog && services.retrieval) {
				const models = services.communication.models;
				const destination = queuedModelDestination(choice, models.modelConnection);
				captureReading(plugin, request, destination);
			}
			const options: SessionRunOptions = { model: choice, rememberConversation: false, executionMode: submission.executionMode, goal: command?.goal,
				interactiveTitle: !dialog && !command && !resume ? currentTitle : undefined };
			if (queued && confirmQueue) options.confirmQueuedDestination = (previous, current, signal) => new Promise((resolve) => {
				signal.throwIfAborted();
				let accepted = false;
				const old = previous ? `${previous.providerId} / ${previous.model}\n${previous.baseUrl}` : tr('no-destination-saved');
				const close = confirmAction(services.app, {
					title: tr('confirm-queued-message-destination'),
					message: tr('previous-destination-old-send-to-providerid-model-baseurl-this', { old, providerId: current.providerId, model: current.model, baseUrl: current.baseUrl }),
					confirmText: tr('confirm-send'), cancelText: text.cancel,
					onConfirm: () => { accepted = mounted.current && active.current === submission && !submission.stopped; },
					onClose: () => {
						signal.removeEventListener('abort', close);
						resolve(accepted);
					},
				});
				signal.addEventListener('abort', close, { once: true });
			});
			const run = resume ? sessions.resume(conversationId, resume.state.taskId, observer, options)
				: queued ? sessions.submitQueued(queued, observer, () => {
					if (active.current !== submission) return;
					queue.remove(queued.id);
					if (confirmQueue) queue.resume(Promise.resolve(conversationId));
				}, options)
					: sessions.submit(request, observer, replaceFrom, options);
			submission.taskId = run.taskId;
			if (dialog) shared = activity.start(conversationId, conversationId, currentTitle, request, resume?.model ?? choice, run.taskId);
			if (request.intent === 'plan') planDraftRun.current = run.taskId;
			setLiveRequest(request);
			setLiveModel(resume?.model ?? choice);
			const result = await run.result;
			onEvent({ type: 'state', state: result });
			if (mounted.current && noteDialog && result.status === 'failed' && !displayed.items.some(({ kind }) => kind === 'text')) {
				setError(result.error ?? text.chatFailed);
			}
			if (active.current !== submission) return;
			if (replaceFrom) {
				setHistory((previous) => previous.slice(0, editIndex));
				setEditing(undefined);
			}
			const beforeRead = sideRead.current;
			let recovered: Promise<ConversationSummary | undefined> | undefined;
			const snapshot = services.orchestration.conversations.load(conversationId, row => { recovered = row; });
			const summary = snapshot.then(() => recovered, () => undefined);
			const [index, current] = await Promise.allSettled([onRefresh(conversationId, undefined, summary), snapshot]);
			if (active.current !== submission) return;
			if (current.status === 'fulfilled' && beforeRead === sideRead.current) {
				sideRead.current++;
				setSideRecords(current.value.sideRecords);
			}
			if (current.status === 'fulfilled' && current.value.runs.some(({ state }) => state.taskId === run.taskId)) {
				const runs = current.value.runs;
				const latestRun = runs.at(-1);
				if (latestRun?.state.taskId === run.taskId && latestRun.request.intent === 'plan') {
					planDraftRun.current = run.taskId;
					setComposerMode('plan');
				}
				const latest = displayed;
				setHistory((previous) => {
					const byId = new Map(previous.map((saved) => [saved.state.taskId, saved]));
					return runs.map((saved) => saved.state.taskId === run.taskId && latest.state
						? { ...saved, state: latest.state, displayed: latest } : byId.get(saved.state.taskId) ?? saved);
				});
				setExecution(emptyExecution);
				setLiveRequest(undefined);
				setLiveModel(undefined);
			} else if (request.approvedPlanTaskId && result.status === 'failed' && current.status === 'fulfilled') {
				setHistory(current.value.runs);
				setExecution(emptyExecution);
				setLiveRequest(undefined);
				setLiveModel(undefined);
				setError(result.error ?? text.chatFailed);
			}
			if (index.status === 'rejected' || current.status === 'rejected') setError(text.chatHistoryError);
			return result;
		} catch (cause) {
			if (active.current === submission) {
				if (genericWorkspace) void refreshWorkspace().catch(() => {});
				if (resume || replaceFrom || queued || draft && !acceptedDraft) {
					setExecution(emptyExecution);
					setLiveRequest(undefined);
					setLiveModel(undefined);
				}
				if (queued) queue.pause();
				if (!submission.stopped) {
					setError(queued ? [text.queueStartFailed, cause instanceof Error ? cause.message : ''].filter(Boolean).join(' ') : cause instanceof ResumeThinkingUnavailable
						? text.chatResumeThinkingUnavailable.replace('{level}', () => thinkingLabel(text, cause.level))
						: cause instanceof Error ? cause.message : text.chatFailed);
				}
			}
			return undefined;
		} finally {
			if (active.current === submission) {
				if (submission.goal) goal.setWorkActive(false);
				pending.current?.respond({ allow: false });
				active.current = null;
				setBusy(false);
			}
			shared?.finish();
			settle();
		}
	}

	function stop() {
		if (auxiliary.current) { auxiliary.current.abort(); return; }
		const submission = active.current;
		if (!submission) {
			const taskId = background?.taskId ?? background?.execution.state?.taskId;
			if (taskId) void sessions.cancel(taskId).catch(() => {});
			return;
		}
		queue.pause();
		submission.stopped = true;
		if (submission.goal) goal.setWorkActive(false);
		if (submission.taskId) {
			void sessions.cancel(submission.taskId).catch((cause: unknown) => {
				if (active.current === submission) setError(cause instanceof Error ? cause.message : text.chatFailed);
			});
		}
	}

	function projectReference(ref: NoteRef): NoteRef {
		if (!genericWorkspace || ref.pastedImage) return ref;
		const root = (services.app.vault.adapter as FileSystemAdapter).getBasePath();
		return { ...ref, path: resolve(root, ref.path), addedExternal: true };
	}

	function addRef(inputRef: NoteRef) {
		if (navigating.current) return;
		const ref = projectReference(inputRef);
		setSkillScope(undefined);
		setRefs((previous) => previous.some((existing) => existing.path === ref.path)
			? previous.map((existing) => existing.path === ref.path ? ref : existing)
			: [...previous, ref]);
	}

	function addQuote(quote: string) {
		if (navigating.current) return;
		setQuotes((previous) => previous.includes(quote) ? previous : [...previous, quote]);
		input.current?.focus({ preventScroll: true });
	}

	async function sendSideCommand(draft: ComposerDraft, prompt: string) {
		try {
			await askSideChat(draftRequest(draft, conversationId), prompt);
			if (mounted.current) {
				setRefs((previous) => previous === draft.refs ? [] : previous);
				setQuotes((previous) => previous === draft.quotes ? [] : previous);
				setError('');
			}
			return true;
		} catch (cause) {
			throw cause instanceof SideChatHandoffError ? cause : new Error(text.sideChatOpenFailed);
		}
	}

	async function createGoal(draft: ComposerDraft) {
		if (!chatModel.choice) throw new Error(text.chatModelMissing);
		if (draft.target) throw new Error(tr('remove-the-selected-service-or-subagent-first'));
		if (!draft.refs.every(ref => validGoalRef(ref, location?.workspace))) throw new Error(tr('remove-external-files-before-starting-the-goal'));
		const objective = draft.instruction.trim();
		const start = draft.instruction.length - draft.instruction.trimStart().length;
		const created = await goal.create(objective, {
			refs: draft.refs, chatQuotes: draft.quotes, skillScope: draft.skillScope, workspace: genericWorkspace ? location?.workspace : undefined,
			imageSourcePath: draft.imageSourcePath,
			skillNotePaths: services.orchestration.skills.notePaths(draft.refs),
			skillMentions: sliceSkillMentions(draft, start, start + objective.length),
		});
		if (created && mounted.current) setComposerMode(undefined);
		return created;
	}

	async function submitDraft(value: string, mentions: SkillMention[], scope: string[], knowledgeLookup?: TaskRequest['knowledgeLookup']): Promise<boolean> {
		if (location?.error || changingWorkspace.current || navigating.current) return false;
		const imageSourcePath = imageLinkSource(services.app, value,
			editing ? history.find(({ state }) => state.taskId === editing.taskId)?.request.imageSourcePath : undefined);
		const draft: ComposerDraft = { instruction: value, refs, quotes, memoryOptOut, skillMentions: mentions, skillScope: scope, target, imageSourcePath,
			...(knowledgeLookup ? { knowledgeLookup } : {}) };
		if (value.trim()) {
			if (composerMode === 'goal') {
				const created = await createGoal(draft);
				if (created && mounted.current) clearDraft(draft, true);
				return created;
			}
			const current = active.current;
			if (current) {
				const choice = chatModel.choice;
				if (enqueueing.current) return false;
				const models = services.communication.models;
				const hasPdf = refs.some(pdfAttachmentPath);
				const hasFile = refs.some(fileAttachmentPath) || imageFallback;
				const pdfUsable = Boolean(pdfModel && isPdfAnalysisModelAvailable(services.settings, pdfModel, models));
				const fileUsable = fileKeyConfigured;
				const missingPdfModel = () => new Error(tr('select-an-available-pdf-analysis-model-in-services-document'));
				const missingFileModel = () => new Error(tr('link-a-deepseek-api-key-for-file-parsing-in'));
				const missingAnyModel = () => new Error(tr('select-a-pdf-analysis-model-or-link-a-file'));
				const resolveDestination = async () => {
					if (!choice) return;
					await models.prepareModel?.(choice);
					const destination = queuedModelDestination(choice, models.modelConnection);
					if (!destination || (!hasPdf && !hasFile)) return { destination };
					if (hasPdf && !pdfUsable && !fileUsable) throw missingAnyModel();
					if (hasFile && !fileUsable) throw missingFileModel();
					let pdfDestination: ReturnType<typeof queuedModelDestination>;
					let fileDestination: ReturnType<typeof queuedModelDestination>;
					if (hasPdf && pdfUsable) {
						if (!pdfModel || services.settings.pdfModel !== pdfModel) throw missingPdfModel();
						if (choice.providerId !== pdfModel.providerId || choice.model !== pdfModel.model) await models.prepareModel?.(pdfModel);
						pdfDestination = queuedModelDestination(pdfModel, models.modelConnection);
						if (services.settings.pdfModel !== pdfModel || !isPdfAnalysisModelAvailable(services.settings, pdfModel, models) || !pdfDestination) {
							throw missingPdfModel();
						}
					}
					if (hasFile || (hasPdf && !pdfUsable)) {
						if (!isFileParsingConfigured(services.settings, plugin.app.secretStorage)) throw missingFileModel();
						fileDestination = fileParsingDestination(services.settings);
					}
					return { destination, pdfDestination, fileDestination };
				};
				enqueueing.current = true;
				let destinations: Awaited<ReturnType<typeof resolveDestination>>;
				try {
					destinations = await (models.withPreparedModels ? models.withPreparedModels(resolveDestination) : resolveDestination());
				} catch (cause) {
					if (mounted.current && visible.current) setError(cause instanceof Error ? cause.message : text.chatFailed);
					return false;
				} finally {
					enqueueing.current = false;
				}
				if (!mounted.current || !visible.current || navigating.current) return false;
				if (!destinations?.destination) {
					setError(tr('set-an-explicit-endpoint-for-this-model-before-queuing'));
					return false;
				}
				const request = draftRequest(draft, conversationId, planned ? 'plan' : undefined, planDraftRun.current);
				if (dialog) request.conversationKind = 'dialog';
				else if (genericWorkspace) request.workspace = location?.workspace;
				else request.skillNotePaths = services.orchestration.skills.notePaths(refs);
				await captureMemoryGrant(plugin, request, destinations.destination, true);
				if (noteDialog) {
					await noteDialog.verify(request.refs, request.chatQuotes ?? []);
					await noteDialog.onSend();
					if (!mounted.current || !visible.current) return false;
				}
				if (!noteDialog) captureReading(plugin, request, destinations.destination);
				if (!mounted.current || !visible.current || navigating.current || current !== active.current) return false;
				queue.add(request, Promise.resolve(conversationId), destinations.destination, destinations.pdfDestination, destinations.fileDestination);
				clearDraft(draft);
				setError('');
				return true;
			} else {
				void perform(draft);
				return true;
			}
		}
		return false;
	}

	function slashUnavailable(name: SlashCommandName, args: string): string | undefined {
		if (workspaceReadOnly) return tr('workspace-chat-read-only');
		if (genericWorkspace && (name === 'review' || name === 'diff')) return tr('workspace-note-unavailable');
		if (!selected || navigating.current) return text.chatLoadingHistory;
		if (dialog && !slashCommandAllowed(name, 'dialog')) return tr('dialog-command-unavailable');
		if (dialog && name === 'mcp' && (!availableMcp.length || !readOnlyMcpTargets(plugin).length)) return tr('dialog-no-readonly-mcp');
		if (name === 'side' && !sideChatReady) return sideChatEmpty;
		if (name === 'plan' && args && (refs.some(pdfAttachmentPath) || refs.some(fileAttachmentPath) || imageFallback)) {
			return tr('send-document-attachments-in-a-regular-chat');
		}
		const goalAction = name === 'goal' && slashGoalActions.some((action) => action === args.toLowerCase());
		const switchingDuringWork = (name === 'plan' || (name === 'goal' && !goalAction)) && busy && !active.current?.goal;
		if (switchingDuringWork || (busy && ['clear', 'review', 'compact', 'recap', 'approve', 'presets', 'export'].includes(name))) {
			return tr('available-after-the-current-task-finishes');
		}
		if (editing && ['plan', 'review', 'compact', 'recap', 'goal'].includes(name)) {
			return tr('finish-or-cancel-editing-this-message-first');
		}
		if (['review', 'compact', 'recap', 'knowledge'].includes(name) || (name === 'plan' && args)) {
			if (!chatModel.choice) return text.chatModelMissing;
			if (chatModel.isSaving()) return tr('the-model-selection-is-being-saved');
		}
		if (name === 'knowledge' && target) return tr('remove-the-selected-service-or-subagent-first');
		if (composerMode && (name === 'mcp' || name === 'agents' || name === 'knowledge')) return tr('close-the-plan-or-goal-label-first');
		if ((name === 'plan' || (name === 'goal' && !goalAction)) && target) {
			return tr('remove-the-selected-service-or-subagent-first');
		}
		if (name === 'approve' && (mode !== 'auto-review' || planned || !denials.current.length)) {
			return tr('there-is-no-denied-auto-review-action-to-retry');
		}
		if (name === 'goal' && (args.toLowerCase() === 'resume' || args && !goalAction)) {
			if (!chatModel.choice) return text.chatModelMissing;
		}
		if (name === 'goal' && args.toLowerCase() === 'resume' && composerMode) {
			return tr('close-the-plan-or-goal-label-first');
		}
		if ((name === 'goal' || name === 'plan') && !goal.ready) return goal.error || text.chatLoadingHistory;
		return undefined;
	}

	async function confirmPlan(mode: NonNullable<TaskRequest['approvedPlanMode']>) {
		if (!plan || !mounted.current || !visible.current || planToConfirm.current !== plan
			|| active.current || auxiliary.current || navigating.current) return;
		planToConfirm.current = undefined;
		setComposerMode(undefined);
		void perform(undefined, undefined, undefined, { request: approvedPlanRequest(plan, mode) });
	}

	function slashDraft(command: SlashCommand, inputText = instruction): ComposerDraft {
		const { args, argsStart } = command;
		const fromInput = inputText === instruction;
		return {
			instruction: args, refs, quotes, skillScope, memoryOptOut,
			imageSourcePath: imageLinkSource(services.app, args),
			skillMentions: fromInput ? sliceSkillMentions({ instruction, skillMentions }, argsStart, argsStart + args.length) : [],
		};
	}

	async function runAuxiliary<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
		if (auxiliary.current || active.current) throw new Error(tr('a-task-is-already-running'));
		const controller = new AbortController();
		auxiliary.current = controller;
		setBusy(true);
		try {
			// 界面发起的辅助请求也记入当前对话的日志。
			const execute = () => logScope.run(conversationId.toLowerCase(), () => work(controller.signal));
			const models = services.communication.models;
			return await (models.withPreparedModels ? models.withPreparedModels(execute) : execute());
		} finally {
			if (auxiliary.current === controller) {
				auxiliary.current = null;
				if (mounted.current) {
					setSummaryPreview(undefined);
					setBusy(false);
				}
			}
		}
	}

	const app = services.app;
	const currentTitle = conversations.find(({ id }) => id === conversationId)?.title || tabTitle || text.chatUntitled;
	const noteChanges = () => [
		...slashNoteChanges([...visibleHistory, ...agentRuns], background?.execution.state ?? execution.state),
		...(sideRecords ?? []).flatMap((record) => record.type === 'side-file'
			? [{ ...(record.receipt.change ?? { path: record.receipt.path, omitted: true as const }),
				sideOperation: record.receipt.operation, backup: record.receipt.backup }] : []),
	];
	const reviewablePath = (path: string) => !path.startsWith(`${app.vault.configDir}/`) && !isAbsolute(path);

	function reviewTargets(hasChanges: boolean) {
		const current = app.workspace.getActiveFile();
		return [
			...(hasChanges ? [{ kind: 'changes' as const, id: 'changes', label: tr('changes-in-this-chat'),
				searchLabel: tr('review-changes-in-this-chat'), keywords: ['review-changes', tr('changes')] }] : []),
			...(current?.extension === 'md' && reviewablePath(current.path) ? [{ kind: 'file' as const,
				id: `file:${current.path}`, label: current.path, file: current,
				searchLabel: tr('review-current-note'), keywords: ['review-current-note', current.basename, current.path] }] : []),
			{ kind: 'pick' as const, id: 'pick', label: tr('choose-a-note'),
				searchLabel: tr('review-another-note'), keywords: ['review-note', tr('choose-a-note')] },
		];
	}

	function approvalLabel({ approval }: AutoReviewDenial) {
		return [approvalText(approval.title), approval.target].filter(Boolean).join(' · ');
	}

	function getSlashSubcommands(): SlashSubcommand[] {
		if (dialog) return [];
		const hasChanges = execution.state?.messages.some(({ noteChange }) => noteChange)
			|| visibleHistory.some(({ state }) => state.messages.some(({ noteChange }) => noteChange))
			|| agentRuns.some(({ state }) => state.messages.some(({ noteChange }) => noteChange))
			|| (sideRecords ?? []).some(({ type }) => type === 'side-file');
		const rows: SlashSubcommand[] = reviewTargets(hasChanges).map(({ id, label, searchLabel, keywords }) => ({
			name: 'review', subcommand: id, label: searchLabel, keywords: [label, ...keywords],
		}));
		if (mode === 'auto-review' && !planned) {
			for (const denial of [...denials.current].reverse()) {
				const { id, approval } = denial;
				rows.push({ name: 'approve', subcommand: id, label: approvalLabel(denial),
					keywords: ['approve', tr('approve'), approval.title, approval.target ?? ''] });
			}
		}
		return rows;
	}

	async function reviewNotes(args: string, controls: CommandUi, subcommand?: string) {
		const changed = noteChanges();
		const inline = args.trim();
		const targets = reviewTargets(changed.length > 0);
		const target = subcommand ? targets.find(({ id }) => id === subcommand)
			: inline && changed.length ? targets[0]
				: await controls.ui.choose(tr('choose-what-to-review'), targets, ({ label }) => label);
		if (!target) return false;
		const file = target.kind === 'file' ? target.file : target.kind === 'pick' ? await controls.ui.choose(target.label,
			(query) => vaultSuggestions(app, query, (item): item is TFile => 'extension' in item && item.extension === 'md'
				&& reviewablePath(item.path)), ({ path }) => path, true) : undefined;
		if (target.kind !== 'changes' && !file) return false;
		if (file) {
			const root = await realpath((app.vault.adapter as FileSystemAdapter).getBasePath());
			const expected = resolve(root, file.path);
			if (await realpath(expected) !== expected || file.stat.size > MAX_REVIEW_MATERIAL_BYTES) {
				throw new Error(tr('choose-a-regular-markdown-note-within-the-vault'));
			}
		}
		const material = target.kind === 'changes' ? reviewChanges(changed) : `${file!.path}\n\n${await app.vault.cachedRead(file!)}`;
		if (new TextEncoder().encode(material).length > MAX_REVIEW_MATERIAL_BYTES) throw new Error(tr('the-review-material-is-too-long-choose-a-shorter'));
		const title = file?.path ?? target.label;
		const send = await controls.ui.confirm(tr('review-notes'), tr('review-title-with-value2-its-content-will-be-sent', { title, value2: chatModel.choice?.model ?? '' }), tr('start-review'));
		if (!send || !mounted.current || !visible.current) return false;
		void perform(undefined, undefined, undefined, {
			request: { conversationId, instruction: inline || tr('review-title', { title }), refs: [], intent: 'review', reviewMaterial: material },
		});
		return true;
	}

	type CommandUi = {
		openSkills: () => Promise<boolean>;
		ui: SlashUi;
	};
	async function runSlash(command: SlashCommand, controls: CommandUi, inputText = instruction): Promise<boolean> {
		const { name, args, subcommand } = command;
		if (args && !slashCommandAcceptsArgs(name)) throw new Error(tr('this-command-does-not-accept-arguments'));
		const unavailable = slashUnavailable(name, args);
		if (unavailable) throw new Error(unavailable);
		if (name === 'clear' && args.length > 120) {
			throw new Error(tr('chat-names-can-be-up-to-120-characters'));
		}
		switch (name) {
			case 'clear': onNew(args || undefined); return true;
			case 'skills': return controls.openSkills();
			case 'mcp':
			case 'agents': {
				const choice = dialog
					? (await controls.ui.choose(tr('dialog-mcp-services'), readOnlyMcpTargets(plugin), ({ target }) => target.label))?.target
					: await (name === 'mcp' ? chooseSlashMcp(plugin, controls.ui, runAuxiliary) : chooseSlashAgent(plugin, controls.ui));
				if (!choice || !mounted.current || !visible.current) return false;
				if ('prompt' in choice) {
					setInstruction((current) => !current.trim() || parseSlashCommand(current)?.name === 'mcp'
						? choice.prompt : `${current}\n\n${choice.prompt}`);
					return false;
				}
				setTarget(choice);
				return true;
			}
			case 'side': {
				if (openingSideChat.current) throw new Error(text.sideChatBusy);
				const draft = slashDraft(command, inputText);
				draft.skillScope ??= services.orchestration.skills.scope(refs);
				const mentions = dialog ? [] : await prepareSkillMentions(draft, services.orchestration.skills, draft.skillScope);
				return sendSideCommand({ ...draft, skillMentions: mentions }, args);
			}
			case 'export': return exportSlash(app, visibleHistory, args, currentTitle, controls.ui);
			case 'warnings': return showSlashWarnings(plugin, controls.ui);
			case 'config': return openScribeSettings(plugin);
			case 'approve': {
				const denial = subcommand ? denials.current.find(({ id }) => id === subcommand)
					: await controls.ui.choose(tr('choose-an-action-to-retry'), [...denials.current].reverse(), approvalLabel);
				if (!denial) return false;
				if (!await controls.ui.confirm(tr('approve-one-retry'),
					[approvalText(denial.approval.title), denial.approval.target, denial.approval.after].filter(Boolean).join('\n'), tr('approve-and-retry'))) return false;
				if (!visible.current || !denials.current.includes(denial) || slashUnavailable('approve', '')) return false;
				denials.current = denials.current.filter(({ id }) => id !== denial.id);
				const result = await runAuxiliary((signal) => denial.retry(signal));
				if (result.isError) throw new Error(result.content);
				return controls.ui.show(tr('retry-result'), [result.content]);
			}
			case 'presets': {
				const result = command.presetIndex === undefined ? await showSlashPresets({
					read: () => services.settings.slashPresets,
					save: (update) => plugin.saveSlashPresets(update),
				}, controls.ui, tr, subcommand === 'new') : services.settings.slashPresets?.[command.presetIndex]?.content ?? false;
				if (typeof result !== 'string') return result;
				if (!mounted.current || !visible.current) return false;
				const preset = parseSlashCommand(result);
				if (preset) {
					if (preset.name === 'presets') return false;
					return runSlash(preset, controls, result);
				}
				if (readSlashDraft(result)) throw new Error(tr('the-preset-contains-an-unknown-command'));
				const scope = dialog ? [] : skillScope ?? services.orchestration.skills.scope(refs);
				const mentions = dialog ? [] : await prepareSkillMentions({ instruction: result }, services.orchestration.skills, scope);
				await submitDraft(result, mentions, scope);
				return true;
			}
			case 'plan': {
				const previous = active.current;
				if (previous && !previous.goal) return false;
				if (!await goal.pause('plan') || !mounted.current || !visible.current || navigating.current) return false;
				planDraftRun.current = undefined;
				setComposerMode('plan');
				if (args) {
					await previous?.settled;
					const draft = slashDraft(command, inputText);
					draft.skillScope ??= services.orchestration.skills.scope(refs);
					draft.skillMentions = await prepareSkillMentions(draft, services.orchestration.skills, draft.skillScope);
					if (!mounted.current || !visible.current || navigating.current || active.current) return false;
					void perform(undefined, undefined, undefined, { request: draftRequest(draft, conversationId, 'plan') });
					setMemoryOptOut(current => current === draft.memoryOptOut ? undefined : current);
					setQuotes([]);
					setRefs(vaultRefs(refs));
				}
				return true;
			}
			case 'goal': {
				if (slashGoalActions.some((action) => action === args.toLowerCase())) return goal.command(args, controls.ui);
				if (!args) {
					setComposerMode('goal');
					return true;
				}
				const draft = slashDraft(command, inputText);
				draft.skillScope ??= services.orchestration.skills.scope(refs);
				draft.skillMentions = await prepareSkillMentions(draft, services.orchestration.skills, draft.skillScope);
				return mounted.current && visible.current && await createGoal(draft);
			}
			case 'recap':
			case 'compact': {
				const choice = chatModel.choice;
				if (!choice) throw new Error(text.chatModelMissing);
				const summary = await runAuxiliary(async (signal) => {
					const store = services.orchestration.conversations;
					const { modelConnection, modelType, prepareModel } = services.communication.models;
					await prepareModel?.(choice, signal);
					const checkModel = guardModelConnection(services.settings, choice, modelConnection, modelType);
					const snapshot = await store.load(conversationId);
					const output = await manualConversationSummary(snapshot, services.communication.models, choice, name, signal, async (taskId, usage) => {
						await store.append(conversationId, [{ type: 'auxiliary-usage', taskId, usage }]);
						if (!mounted.current) return;
						setHistory((runs) => runs.map((run) => run.state.taskId === taskId
							? { ...run, state: withSummaryUsage(run.state, usage) } : run));
						setExecution((live) => live.state?.taskId === taskId ? { ...live, state: withSummaryUsage(live.state, usage) } : live);
						setSummaryPreview((current) => current?.usage.id === usage.id ? undefined : current);
					}, checkModel, (taskId, usage) => {
						if (mounted.current && !signal.aborted) setSummaryPreview({ taskId, usage });
					}, (taskId, snapshot) => store.append(conversationId, [{ type: 'request', taskId, snapshot }]),
					(taskId, audit) => store.append(conversationId, [{ type: 'audit', taskId, audit }]),
					(compaction) => store.saveManualCompaction(conversationId, compaction));
					signal.throwIfAborted();
					return output;
				});
				return showSlashSummary(app, controls.ui,
					name === 'recap' ? tr('conversation-recap') : tr('chat-context-compacted'), summary);
			}
			case 'diff': return showSlashDiff(noteChanges(), controls.ui);
			case 'review': return reviewNotes(args, controls, subcommand);
			case 'knowledge': {
				let raw = args;
				if (!raw.trim()) {
					const entered = await controls.ui.prompt(tr('knowledge-command-prompt'), '', false);
					if (entered === undefined || !mounted.current || !visible.current) return false;
					raw = entered;
				}
				const parsed = parseKnowledgeQuery(raw);
				if (!parsed) throw new Error(tr('knowledge-command-ask-question'));
				const scope = dialog ? [] : skillScope ?? services.orchestration.skills.scope(refs);
				let mentions: SkillMention[] = [];
				if (inputText === instruction && raw === args) {
					const draft = slashDraft(command, inputText);
					const sliced = sliceSkillMentions({ instruction: command.args, skillMentions: draft.skillMentions ?? [] },
						parsed.start, parsed.start + parsed.query.length);
					mentions = await prepareSkillMentions({ instruction: parsed.query, skillMentions: sliced }, services.orchestration.skills, scope);
				} else {
					mentions = dialog ? [] : await prepareSkillMentions({ instruction: parsed.query }, services.orchestration.skills, scope);
				}
				if (!mounted.current || !visible.current || navigating.current) return false;
				return await submitDraft(parsed.query, mentions, scope, {
					query: parsed.query,
					...(parsed.mode ? { mode: parsed.mode } : {}),
				});
			}
		}
	}

	async function continueQueue() {
		if (location?.error || active.current || navigating.current || queue.isUpdating() || queue.rows.some(({ pending }) => pending)) return;
		setError('');
		const next = queue.rows[0];
		if (!next) return;
		if (next.failed) queue.resume(Promise.resolve(conversationId));
		else void perform(undefined, undefined, next, undefined, true);
	}

	const startNext = useEffectEvent((next: QueuedMessage) => {
		if (!queue.isUpdating() && !queue.sentToSide(next.id)) void perform(undefined, undefined, next);
	});
	const head = queue.rows[0];
	const workspaceLocked = Boolean(location?.locked || history.length || queue.rows.length || goal.value || hasActiveAgents);
	useEffect(() => {
		if (selected && ensureIndex && !readingHistory && !historyFailed && (landing || (!workspaceLocked && location))) {
			void ensureIndex().catch(() => { if (mounted.current) setError(text.chatHistoryError); });
		}
	}, [selected, ensureIndex, readingHistory, historyFailed, landing, workspaceLocked, location, text.chatHistoryError]);
	async function selectWorkspace(path: string, prepared?: Workspace) {
		if (!location || workspaceReadOnly || !sessions.changeWorkspace || path === currentWorkspace?.path || !visible.current
			|| changingWorkspace.current || workspaceLocked || active.current || navigating.current) return;
		changingWorkspace.current = true;
		setWorkspaceSelecting(true);
		try {
			const next = prepared ?? (await sessions.previewWorkspace?.(path))?.workspace;
			if (!next || !mounted.current || !visible.current) return;
			if (next.mode === 'directory' && next.path !== path) throw new Error(tr('workspace-new-chat-unavailable'));
			await sessions.changeWorkspace(conversationId, next, location.workspace.version);
			if (!mounted.current) return;
			workspaceRevision.current++;
			setLocation({ workspace: next, locked: false });
			setRefs([]);
			setQuotes([]);
			setSkillScope(undefined);
			setError('');
		} finally {
			changingWorkspace.current = false;
			if (mounted.current) setWorkspaceSelecting(false);
		}
	}
	useEffect(() => {
		if (!dialog && workspaceLocked && !location?.locked && sessions.workspaceStatus) {
			void refreshWorkspace().catch(() => {});
		}
	}, [dialog, workspaceLocked, location?.locked, sessions, refreshWorkspace]);
	const oldWorkspaceQueue = Boolean(head?.request.workspace?.version && location && head.request.workspace.version !== location.workspace.version);
	useEffect(() => {
		if (location?.error || oldWorkspaceQueue || busy || loading || managingHistory || chatModel.saving || chatModel.selecting || queue.paused || queue.updating
			|| !head || head.pending || head.failed || head.request.selection || (planned && !head.request.intent)) return;
		startNext(head);
	}, [busy, loading, managingHistory, chatModel.saving, chatModel.selecting, queue.paused, queue.updating, head, planned, location?.error, oldWorkspaceQueue]);

	function queuedMessage(id: string) {
		const message = queue.rows.find((row) => row.id === id && !row.pending && !row.failed);
		if (!message || active.current?.queuedId === id) throw new Error(text.queueMessageChanged);
		return message;
	}

	const activeTaskId = active.current?.taskId;
	const status = execution.state?.status;
	const canSteer = (!status || status === 'idle' || status === 'running' || status === 'awaiting-approval')
		&& !loading && !managingHistory && busy && Boolean(activeTaskId
		&& !liveRequest?.intent && sessions.canSteer(conversationId, activeTaskId));

	const rootPath = sessions.workspaceStatus
		? (services.app.vault.adapter as FileSystemAdapter).getBasePath()
		: undefined;
	const rootWorkspace = rootPath ? { ...workspaceItem(rootPath), name: services.app.vault.getName?.() ?? workspaceItem(rootPath).name } : undefined;
	const activeDirectory = location?.workspace ?? conversation.workspace;
	const currentWorkspace = activeDirectory?.mode === 'directory' ? workspaceItem(activeDirectory.path) : rootWorkspace;
	useEffect(() => {
		const activeWorkspace = selected && !dialog && location && !location.error ? location.workspace : undefined;
		if (selected) plugin.setActiveChatWorkspace?.(currentWorkspace?.path, activeWorkspace);
		plugin.setActiveChatConversation?.(selected ? conversationId : undefined, selected && dialog ? 'dialog' : undefined);
	}, [plugin, selected, currentWorkspace?.path, conversationId, dialog, location]);
	const groupRevision = activity.groupRevision();
	const directoryPath = activeDirectory?.mode === 'directory' ? activeDirectory.path : undefined;
	const { groups, workspaceItems, reservedPaths } = useMemo(() => {
		function* directories() {
			for (const row of conversations) if (row.workspacePath) yield row.workspacePath;
			if (directoryPath) yield directoryPath;
		}
		const groups = selected && rootPath ? collectWorkspaceGroups(rootPath, services.localState.workspaceGroups(), directories()) : [];
		return {
			groups, reservedPaths: groups.flatMap(workspaceGroupPaths),
			workspaceItems: groups.flatMap(group => group.folders.map(path => path === rootPath && rootWorkspace ? rootWorkspace : workspaceItem(path))),
		};
	}, [selected, rootPath, rootWorkspace?.name, services.localState, conversations, directoryPath, groupRevision]);
	const historyCatalog = useCallback((folders: string[]) => rootPath
		? collectWorkspaceGroups(rootPath, services.localState.workspaceGroups(), directoryPath ? [...folders, directoryPath] : folders)
		: [], [rootPath, services.localState, directoryPath, groupRevision]);
	const workspaceGroups = currentWorkspace && onNewInWorkspace ? {
		items: groups, rootName: rootWorkspace?.name, activePath: currentWorkspace.path, sessions, catalog: historyCatalog,
		backupHistory: services.orchestration.conversations,
		onNew: (path: string) => onNewInWorkspace(path, path === rootPath),
	} : undefined;
	const showRecents = selected && landing && !ensureIndex && !readingHistory;
	const recentRows = useMemo(() => showRecents ? conversations.filter(({ archived }) => !archived) : [], [showRecents, conversations]);
	const recentList = showRecents && {
		app: plugin.app, conversations: recentRows, conversationId, disabled: managingHistory,
		onSelect: (id: string) => void switchConversation(id), onRename: manageConversation,
		onArchive: confirmArchiveConversation, onDelete: confirmDeleteConversation,
	};

	const subscribeReferenceHistory = useCallback((listener: () => void) => activity.subscribeIndex(() => listener()), [activity]);
	const historyNavigation = selected && historyTrigger && <ChatNavigation app={plugin.app} trigger={historyTrigger} conversations={conversations} conversationId={conversationId} failed={historyFailed}
		sessions={sessions} localConversations={localConversations}
		disabled={loading || managingHistory}
		onRename={manageConversation}
		onArchive={confirmArchiveConversation} onDelete={confirmDeleteConversation}
		onSelect={(id, row) => void switchConversation(id, row)} onRefresh={refreshConversations} workspaceGroups={workspaceGroups} />;

	const interactiveViewContext = useMemo(
		() => conversationId ? { host: services.interactiveViews, conversationId } : undefined,
		[services.interactiveViews, conversationId],
	);

	return <MetricPopoverProvider>
		<div ref={noteDialog ? (noteVisible ? markNoteTranscript : undefined) : chatStatusBarSpace}
			className="scribe-app" data-layout={landing ? 'landing' : 'conversation'} onKeyDown={(event) => {
			if (!busy || event.defaultPrevented || composerShortcut(event.nativeEvent) !== 'escape'
				|| !(event.target instanceof Element) || !event.currentTarget.contains(event.target)
				|| event.target.closest('select, [role="dialog"], .scribe-subagents-panel')) return;
			event.preventDefault();
			event.stopPropagation();
			if (displayedQuestion && active.current?.goal) void goal.pause('manual');
			else stop();
		}}>
			<ConversationLinks.Provider value={{ activity, sourceId: conversationId, conversations: ensureIndex ? undefined : conversations, sessions,
				open: (link) => { void plugin.openLinkedConversation(link); } }}>
			<InteractiveViewContext.Provider value={interactiveViewContext}>
			{noteVisible && <ChatConversationBody landing={landing} text={text} services={services} conversationId={conversationId}
				shownExecution={background?.execution ?? shownExecution} liveRequest={background?.request ?? liveRequest} liveModel={background?.model ?? liveModel}
				shownHistory={displayedHistory}
				memorySettings={{
					saveMemoryV2Options: (next, scope) => plugin.saveMemoryV2Options(next, scope),
					openOriginalSearchSettings: () => plugin.openSettingsPage('chats'),
					saveMemoryV2Runtime: runtime => plugin.saveMemoryV2Runtime(runtime),
				}}
				agentSnapshot={agentSnapshot} loading={loading} editing={editing}
				automaticReview={!landing && active.current?.executionMode === 'auto-review'}
				openAgent={openAgent} subagentNames={subagentNames} receivedSubmissions={receivedSubmissions}
				managingHistory={managingHistory} addQuote={addQuote} askSideChatQuote={askSideChatQuote}
				busy={busy} hasActiveAgents={hasActiveAgents} editTurn={editTurn} forkTurn={forkTurn} readOnly={workspaceReadOnly}
				selected={selected} open={open} subagents={subagents} questionVisible={Boolean(displayedQuestion)}
				executionMode={selected ? active.current?.executionMode ?? mode : mode} metrics={metrics}
				openLinkedConversation={(link, taskId, role) => plugin.openLinkedConversation(link, taskId, role)}
				dialog={dialog} chatWorkspace={location && !location.error ? location.workspace : undefined} />}
			</InteractiveViewContext.Provider>
			</ConversationLinks.Provider>
			<ChatComposerStatus composerMode={composerMode} plan={plan} eligiblePlan={eligiblePlan} services={services}
				planDraftRun={planDraftRun} setComposerMode={setComposerMode} setInstruction={setInstruction} input={input}
				conversationId={conversationId} setHistory={setHistory} confirmPlan={mode => void confirmPlan(mode)} queue={queue} canSteer={canSteer}
				queuedMessage={queuedMessage} active={active} text={text} sessions={sessions}
				askSideChat={askSideChat} goal={goal} readOnly={workspaceReadOnly} />
			{displayedPrompt && !displayedQuestion && <SubagentRequests app={services.app} prompt={displayedPrompt} selected={selected} onInspect={openAgent}
				executionMode={active.current?.executionMode ?? mode} />}
			{v2Selected && !workspaceReadOnly && !displayedPrompt && !question.pending && composerMode !== 'goal'
				&& <label className="scribe-memory-chat-feedback-row">
					<Switch aria-label={memorySwitchLabel} checked={Boolean(memoryOptOut)}
						title={selectUiText(['Applies to this message when sent, queued, or used to interrupt. Already sent requests cannot be recalled.',
							'适用于这条消息的发送、排队和插话。已发出的请求无法撤回。',
							'適用於這則訊息的傳送、排隊及插話。已傳送的請求無法撤回。'])}
						disabled={loading || managingHistory || workspaceSelecting}
						onCheckedChange={checked => setMemoryOptOut(checked ? Symbol() : undefined)} />
					<small>{memorySwitchLabel}</small>
				</label>}
			{(!displayedPrompt || question.pending) && <TaskInput
				inputRef={input} suspended={Boolean(question.pending)} visible={selected && open}
				busy={busy}
				disabled={loading || managingHistory || workspaceSelecting || workspaceReadOnly}
				workspaceUnavailable={Boolean(location?.error)}
				workspacePicker={!dialog && currentWorkspace && <ConversationWorkspace app={services.app} sessions={sessions}
					current={currentWorkspace} paths={workspaceItems} reservedPaths={reservedPaths} locked={workspaceLocked || workspaceReadOnly || busy}
					disabled={!selected || !open || !location || loading || managingHistory || workspaceSelecting || !sessions.previewWorkspace}
					onSelect={selectWorkspace} onError={cause => setError(cause instanceof Error ? cause.message : String(cause))} />}
				conversationId={conversationId}
				dialog={dialog} skills={services.orchestration.skills} skillScope={skillScope} skillMentions={skillMentions}
				target={target} onRemoveTarget={() => setTarget(undefined)}
				context={{
					app: services.app, refs, quotes, onAdd: addRef, onAddQuote: addQuote, genericWorkspace,
					activeNote: genericWorkspace ? undefined : noteDialog ? () => noteDialog.path : plugin.activeNote.note,
					conversationStore: services.orchestration.conversations, conversationIndex: ensureIndex ? undefined : conversations,
					subscribeHistory: subscribeReferenceHistory,
					onRemove: (path) => { setSkillScope(undefined); setRefs((previous) => previous.filter((ref) => ref.path !== path)); },
					onRemoveQuotes: (removed) => setQuotes((previous) => previous.filter((quote) => !removed.includes(quote))),
				}}
				contextMetric={!loading && metrics.context && <ContextMetric context={metrics.context} />}
				executionMode={!dialog && selected ? { value: active.current?.executionMode ?? mode, queuePending: Boolean(queue.rows.length) || hasActiveAgents,
					onChange: changeExecutionMode } : undefined}
				composerMode={composerMode && !workspaceReadOnly ? { kind: composerMode, onClose: () => setComposerMode(undefined) } : undefined}
				modelGroups={chatModel.groups}
				modelValue={chatModel.value}
				modelSaving={chatModel.saving}
				modelSelecting={chatModel.selecting}
				documentAnalysisSupported={!planned && !history[editIndex]?.request.intent}
				pdfAnalysisModelLabel={pdfAnalysisModelLabel}
				fileAnalysisModelLabel={fileAnalysisModelLabel}
				imageAnalysisFallback={imageFallback}
				thinking={chatModel.thinking}
				onModelChange={changeModel}
				onThinkingChange={(level) => void changeThinking(level)}
				error={workspaceReadOnly ? tr('workspace-chat-read-only') : location?.error || error || (!noteVisible && noteRunError) || ''}
				instruction={instruction}
				slashCommands={{ surface: dialog ? 'dialog' : 'main', goalActions: Boolean(goal.value), getSubcommands: getSlashSubcommands,
					hiddenCommands: [...(!sideChatReady ? ['side' as const] : []), ...(genericWorkspace ? ['review' as const, 'diff' as const] : []), ...(dialog && !availableMcp.length ? ['mcp' as const] : [])],
					getPresets: () => readPresets(services.settings.slashPresets),
					getTargets: () => dialog ? availableMcp : getSlashTargets(plugin), subscribeTargets: subscribeSlashTargets, selectTarget: setTarget, unavailable: slashUnavailable, run: runSlash }}
				onChange={(value, mentions, scope) => {
					setInstruction(value); setSkillMentions(mentions);
					if (scope || !value) setSkillScope(scope);
				}}
				onSubmit={(value, mentions, scope) => submitDraft(value, mentions, scope).then(() => {})}
				queueDuringRun={!dialog || !background}
				onContinueQueue={!location?.error && !oldWorkspaceQueue && queue.paused && head && !head.request.selection ? () => void continueQueue() : undefined}
				queueContinuingDisabled={queue.rows.some(({ pending }) => pending)}
				onResume={!location?.error && !busy && !loading && !editing && !quotes.length && resumable && !resumable.request.goalRound
					&& (composerMode === undefined || planned && resumable.request.intent === 'plan')
					? () => void perform(undefined, resumable) : undefined}
				onStop={() => { if (active.current?.goal) void goal.pause('manual'); else stop(); }}
			/>}
			{question.pending && <QuestionCard key={question.pending.id} questions={question.pending.questions}
				respond={question.pending.respond} selected={selected} hidden={!displayedQuestion} />}
			{selected && landing && historyFailed && ensureIndex && <div role="alert">{text.chatHistoryError}
				<Button variant="ghost" onClick={() => void ensureIndex().catch(() => {})}>{tr('automation-retry')}</Button>
			</div>}
			{recentList && (workspaceGroups || recentList.conversations.length > 0) && <section className="scribe-chat-recents" aria-label={text.chatRecentConversations}>
				<h2>{text.chatRecentConversations}</h2>
				{workspaceGroups ? <WorkspaceConversationList {...recentList} groups={workspaceGroups} /> : <ConversationList {...recentList} />}
			</section>}
			{historyNavigation}
		</div>
	</MetricPopoverProvider>;
}
