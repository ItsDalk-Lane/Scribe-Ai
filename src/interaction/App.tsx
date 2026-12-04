import { guardModelConnection, queuedModelDestination } from '../orchestration/settings/modelConnection';
import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { Notice } from 'obsidian';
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
import ChatNavigation, { ConversationList } from './components/ChatNavigation';
import type { HistoryTrigger } from './components/ChatNavigation';
import { MetricPopoverProvider } from './components/MetricPopover';
import type { ChatRequestContent, ParentPrompt } from './components/SubagentRequests';
import SubagentRequests from './components/SubagentRequests';
import { subagentIsActive } from './components/SubagentsPanel';
import type { InspectSubagent } from './components/SubagentsPanel';
import { QuestionCard } from './components/QuestionCard';
import { useQuestionRequest } from './useQuestionRequest';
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
import { isImageFile } from '../tools/support/imageData';
import { chooseSlashAgent, chooseSlashMcp, exportSlash, getSlashTargets, openSlashSettings, reviewChanges,
	showSlashDiff, showSlashSummary, showSlashWarnings, slashNoteChanges } from './slashActions';
import { parseSlashCommand, readSlashDraft, slashCommandAcceptsArgs, slashGoalActions } from './slashCommands';
import type { SlashCommand, SlashCommandName, SlashSubcommand } from './slashCommands';
import type { SlashUi } from './slashUi';
import { readPresets, showSlashPresets } from './slashPresets';
import { tr } from './skills/dialog';
import { useChatGoal } from './useChatGoal';
import type { ChatInitialDraft, ChatReferenceAddResult, ChatTabActivity } from './ChatTabs';
import type ScribeAiPlugin from '../main';
import { MissingConversationError } from '../types';
import type { ApprovalResult } from '../types';
import { approvalAllowed } from '../tools/support/approvalDecision';
import { useConversationActivity } from './components/ConversationActivity';
import { ConversationLinks } from './components/ConversationCards';
import { InteractiveViewContext } from './components/InteractiveViewCard';
import type { AutoReviewDenial, AuxiliaryUsage, ConversationSnapshot, ConversationSummary, ExecutionMode, NoteRef, QueuedMessage, RunObserver, SessionRunOptions,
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
	target?: TaskTarget;
	refs: NoteRef[];
	quotes: string[];
	skillScope?: string[];
	imageSourcePath?: string;
}

function draftRequest(draft: ComposerDraft, conversationId: string, intent?: TaskRequest['intent'], revisesPlanTaskId?: string): TaskRequest {
	return {
		conversationId,
		instruction: draft.instruction,
		...(draft.imageSourcePath && { imageSourcePath: draft.imageSourcePath }),
		...(intent && { intent }),
		...(intent === 'plan' && revisesPlanTaskId && { revisesPlanTaskId }),
		...(!intent && draft.target && { target: draft.target }),
		refs: draft.refs,
		skillScope: draft.skillScope,
		...(draft.skillMentions?.length ? { skillMentions: draft.skillMentions } : {}),
		...(draft.quotes.length ? { chatQuotes: draft.quotes } : {}),
	};
}

function vaultRefs(refs: NoteRef[]): NoteRef[] {
	return refs.filter((ref) => !isAbsolute(ref.path) && !pdfAttachmentPath(ref) && !fileAttachmentPath(ref) && (ref.kind === 'folder' || !isImageFile(ref.path)));
}

interface ChatPaneProps {
	plugin: ScribeAiPlugin;
	historyTrigger: HistoryTrigger;
	conversation: ConversationSnapshot;
	mode: ExecutionMode;
	onModeChange: (mode: ExecutionMode) => void;
	selected: boolean;
	open: boolean;
	conversations: ConversationSummary[];
	initialError: string;
	initialDraft?: ChatInitialDraft;
	registerReferenceAdder?: (id: string, add?: (refs: readonly NoteRef[]) => ChatReferenceAddResult) => void;
	onNew: (title?: string) => void;
	onArchive: (id: string, archived: boolean) => Promise<void>;
	onOpen: (id: string) => Promise<void>;
	onRename: (id: string, title: string) => Promise<boolean>;
	onDelete: (id: string) => Promise<void>;
	onRefresh: () => Promise<void>;
	onFork: (conversation: ConversationSnapshot) => void;
	onActivity: (id: string, activity: ChatTabActivity) => void;
}

export default function App({ plugin, historyTrigger, conversation, mode, onModeChange, selected, open, conversations, initialError, initialDraft,
	registerReferenceAdder, onNew, onArchive, onOpen, onRename, onDelete, onRefresh, onFork, onActivity }: ChatPaneProps) {
	const text = uiText();
	const services = plugin.services;
	const sessions = services.orchestration.sessions;
	const conversationId = conversation.id;
	const subagents = sessions.subagents;
	const activity = sessions.activity;
	useConversationActivity(activity);
	const background = activity.activeRun(conversationId);
	useEffect(() => open ? activity.present(conversationId) : undefined, [activity, conversationId, open]);
	const subscribeSlashTargets = useCallback((listener: () => void) => services.tools.mcp?.subscribe(listener), [services]);
	const chatModel = useChatModel(plugin, conversation.runs.at(-1)?.model, true);
	const [refs, setRefs] = useState<NoteRef[]>(() => initialDraft?.refs?.length
		? [...initialDraft.refs]
		: vaultRefs(conversation.runs.at(-1)?.request.refs ?? []));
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
	const [quotes, setQuotes] = useState<string[]>([]);
	const [history, setHistory] = useState<DisplayedRun[]>(conversation.runs);
	const [sideRecords, setSideRecords] = useState(conversation.sideRecords);
	const activityIndex = activity.indexRevision();
	useEffect(() => {
		if (!activityIndex) return;
		let live = true;
		void services.orchestration.conversations.load(conversationId).then((snapshot) => {
			if (live) setSideRecords(snapshot.sideRecords);
		}).catch(() => {});
		return () => { live = false; };
	}, [activityIndex, conversationId, services]);
	const [summaryPreview, setSummaryPreview] = useState<{ taskId: string; usage: AuxiliaryUsage }>();
	const [instruction, setInstruction] = useState(initialDraft?.instruction ?? '');
	const [skillMentions, setSkillMentions] = useState<SkillMention[]>(initialDraft?.skillMentions ?? []);
	const [skillScope, setSkillScope] = useState(initialDraft?.skillScope);
	const [target, setTarget] = useState<TaskTarget>();
	const [execution, setExecution] = useState(emptyExecution);
	const [liveRequest, setLiveRequest] = useState<TaskRequest>();
	const [liveModel, setLiveModel] = useState<SavedRun['model']>();
	const [editing, setEditing] = useState<EditDraft>();
	const [parentPrompt, setParentPrompt] = useState<ParentPrompt>();
	const [error, setError] = useState(initialError);
	const [localBusy, setBusy] = useState(false);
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
		if (initialDraft) input.current?.focus({ preventScroll: true });
	}, [initialDraft]);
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
	const metrics = useChatMetrics(metricHistory, background?.execution.state ?? shownExecution.state, [...agentRuns, ...sideMetrics]);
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
			id: `background-${run.id}`,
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
		if (navigating.current || loading || managingHistory) return 'busy';
		if (incoming.length) {
			setSkillScope(undefined);
			setRefs((previous) => {
				const merged = new Map(previous.map((ref) => [ref.path, ref]));
				for (const ref of incoming) merged.set(ref.path, ref);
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
	const landing = !loading && !history.length && !execution.state && !queue.rows.length;
	// 侧聊要求当前聊天已有消息气泡，空白聊天不提供入口。
	const sideChatReady = history.length > 0 || Boolean((background?.execution ?? execution).state);
	const sideChatEmpty = tr('先发送一条消息，再打开侧聊。', 'Send a message before opening a side chat.');
	const referenceShape = (refs: NoteRef[]) => JSON.stringify(refs.map(({ path, kind, lines }) => [path, kind, lines]));
	const expectedRefs = vaultRefs((liveTaskId ? liveRequest : lastRun?.request)?.refs ?? []);
	const dirty = Boolean(instruction.trim() || target || quotes.length || referenceShape(refs) !== referenceShape(expectedRefs));

	const tabStatus = question.pending || displayedPrompt || execution.modelRetry === 'manual' ? 'attention'
		: busy || hasActiveAgents ? 'running' : (execution.state ?? lastRun?.state)?.status === 'failed' ? 'error' : undefined;
	const tabHasDraft = dirty || Boolean(composerMode) || Boolean(editing) || Boolean(queue.rows.length);
	const goal = useChatGoal({
		app: services.app, store: services.orchestration.conversations, localState: services.localState, conversationId, isOpen: open,
		canContinue: open && !busy && !loading && !managingHistory && !editing && !instruction.trim() && !target
			&& !refs.some(({ path, kind }) => kind !== 'folder' && isImageFile(path))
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
	const eligiblePlan = composerMode !== 'goal' && selected && open && !busy && !loading && !managingHistory && !editing && !instruction.trim()
		&& !queue.rows.length && !hasActiveAgents && !chatModel.saving && !chatModel.selecting && Boolean(chatModel.choice) && goal.ready ? plan : undefined;
	const planToConfirm = useRef(eligiblePlan);
	useChatPaneLifecycle({
		planToConfirm, eligiblePlan, onActivity, conversationId, tabStatus, tabTitle, tabHasDraft, visible, selected,
		subagents, text, agentSnapshot, history, services, setHistory, setError, mounted, auxiliary, active, sessions, pending, open, question: question.current,
		stopQuestion: () => { if (active.current?.goal) void goal.pause('closed'); else stop(); },
	});

	async function switchConversation(id: string) {
		setError('');
		try {
			await onOpen(id);
		} catch (cause) {
			if (mounted.current && !(cause instanceof MissingConversationError)) setError(text.chatHistoryError);
		}
	}

	async function refreshConversations() {
		try {
			await onRefresh();
			if (mounted.current) setError((previous) => previous === text.chatHistoryError ? '' : previous);
		} catch {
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

	async function manageConversation(id: string, title?: string): Promise<boolean> {
		if (navigating.current) return false;
		navigating.current = true;
		setManagingHistory(true);
		setError('');
		try {
			if (title !== undefined) return await onRename(id, title);
			await onDelete(id);
			return true;
		} catch {
			if (mounted.current) setError(title === undefined ? text.chatDeleteError : text.chatRenameError);
			return false;
		} finally {
			navigating.current = false;
			if (mounted.current) setManagingHistory(false);
		}
	}

	function setConfirmChatRemoval(enabled: boolean) {
		services.settings.confirmChatRemoval = enabled;
		void plugin.saveSettings().catch(() => new Notice(text.saveFailed));
	}

	function removalPrompt(execute: () => void | Promise<void>) {
		// 勾选只在点确认时生效，取消不会改变设置。
		let neverAsk = false;
		return {
			checkbox: {
				label: text.chatRemovalNeverAsk,
				checked: false,
				onChange: (checked: boolean) => { neverAsk = checked; },
			},
			onConfirm: async () => {
				if (neverAsk) setConfirmChatRemoval(false);
				await execute();
			},
		};
	}

	function confirmDeleteConversation(conversation: ConversationSummary, trigger: HTMLButtonElement) {
		if (navigating.current) return;
		if (!services.settings.confirmChatRemoval) {
			void manageConversation(conversation.id);
			return;
		}
		confirmAction(services.app, {
			title: text.chatDeleteConversation,
			message: text.chatDeleteConfirm.replace('{title}', () => conversation.title || text.chatUntitled),
			confirmText: text.chatDeleteConversation,
			cancelText: text.cancel,
			...removalPrompt(async () => { if (mounted.current) await manageConversation(conversation.id); }),
			onClose: restoreHistoryFocus(trigger),
		});
	}

	function restoreHistoryFocus(trigger: HTMLButtonElement) {
		const historyPanel = trigger.closest<HTMLElement>('.scribe-history-panel');
		return () => trigger.ownerDocument.defaultView?.requestAnimationFrame(() => {
			if (!mounted.current || !visible.current) return;
			const target = trigger.isConnected && !trigger.disabled ? trigger
				: historyPanel ? (historyPanel.isConnected ? historyPanel : historyTrigger.button) : input.current;
			target?.focus({ preventScroll: true });
		});
	}

	async function applyArchive(conversation: ConversationSummary, archive: boolean) {
		if (!mounted.current || navigating.current) return;
		navigating.current = true;
		setManagingHistory(true);
		setError('');
		try {
			await onArchive(conversation.id, archive);
		} catch (cause) {
			if (mounted.current) setError(cause instanceof Error ? cause.message : text.chatArchiveError);
		} finally {
			navigating.current = false;
			if (mounted.current) setManagingHistory(false);
		}
	}

	function confirmArchiveConversation(conversation: ConversationSummary, trigger: HTMLButtonElement) {
		if (navigating.current) return;
		const archive = !conversation.archived;
		if (!services.settings.confirmChatRemoval) {
			void applyArchive(conversation, archive);
			return;
		}
		const action = archive ? text.chatArchiveConversation : text.chatUnarchiveConversation;
		confirmAction(services.app, {
			title: action,
			message: conversation.title || text.chatUntitled,
			confirmText: action,
			cancelText: text.cancel,
			...removalPrompt(() => applyArchive(conversation, archive)),
			onClose: restoreHistoryFocus(trigger),
		});
	}

	function editTurn(taskId: string, steer?: SteerRow) {
		if (active.current || navigating.current || getAgents().agents.some(subagentIsActive)) return;
		if (editing?.taskId === taskId && editing.steerId === steer?.id) {
			setInstruction(editing.original.instruction);
			setSkillMentions(editing.original.skillMentions ?? []);
			setSkillScope(editing.original.skillScope);
			setTarget(editing.original.target);
			setRefs(editing.original.refs);
			setQuotes(editing.original.quotes);
			setEditing(undefined);
		} else {
			const request = history.find(({ state }) => state.taskId === taskId)?.request;
			if (steer) {
				setEditing({ taskId, steerId: steer.id, original: editing?.original ?? { instruction, refs, quotes, skillMentions, skillScope, target } });
				setInstruction(steer.instruction);
				setSkillMentions(steer.skillMentions ?? []);
				setSkillScope(steer.skillScope ?? []);
				setTarget(undefined);
				setRefs(steer.refs.filter(({ path }) => !isAbsolute(path)));
				setQuotes(steer.quotes);
			} else {
				if (!request || request.selection || request.intent === 'review') return;
				setEditing({ taskId, original: editing?.original ?? { instruction, refs, quotes, skillMentions, skillScope, target } });
				setInstruction(request.instruction);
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
		if (active.current || auxiliary.current || navigating.current) return false;
		navigating.current = true;
		setLoading(true);
		setError('');
		let errorMessage = text.chatForkFailed;
		try {
			const branch = await sessions.forkConversation(conversationId, taskId, false);
			errorMessage = text.chatHistoryError;
			if (mounted.current) onFork(branch);
			await onRefresh();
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
			throw new SideChatHandoffError(tr('请在普通聊天中发送文档附件。', 'Send document attachments in a regular chat.'));
		}
		if (request.target) throw new SideChatHandoffError(tr('这条任务已指定服务或子 Agent，请在主聊天中发送。', 'Send this targeted task in the main chat.'));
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
			}, activeModel ?? chatModel.choice, active.current?.executionMode ?? mode);
		} catch (cause) {
			if (cause instanceof SideChatHandoffError) throw cause;
			throw new SideChatHandoffError(text.sideChatOpenFailed);
		} finally {
			openingSideChat.current = false;
		}
	}

	async function askSideChatQuote(quote: string) {
		try {
			await askSideChat({ conversationId, instruction: '', refs: [], chatQuotes: [quote] }, '');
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
		const decision = typeof result === 'boolean' ? { allow: result } : result;
		if (details.kind !== 'approval' || !decision.allow) return decision;
		const { approval } = details;
		if (decision.remember && (approval.kind === 'shell' || approval.kind === 'vault-shell') && approval.after) {
			try { await services.localState.approveCommand(approval.target, approval.after); }
			catch { /* 保存失败时仍保留这次允许，下次会再次询问。 */ }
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
		if (background || active.current || auxiliary.current || navigating.current || chatModel.isSaving()) return;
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
		let displayed = resume ? restoreExecution(resume) : emptyExecution;
		const onEvent = (event: RunEvent) => {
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
			};
			setExecution(displayed);
			const edited = replaceFrom ? history.find(({ state }) => state.taskId === replaceFrom)?.request : undefined;
			const request = resume?.request ?? queued?.request ?? command?.request ??
				(draft && draftRequest(draft, conversationId, planned ? 'plan' : edited?.intent,
					replaceFrom ? edited?.revisesPlanTaskId : planDraftRun.current));
			if (!request) return;
			if (draft) request.skillNotePaths ??= services.orchestration.skills.notePaths(draft.refs);
			const options: SessionRunOptions = { model: choice, rememberConversation: false, executionMode: submission.executionMode, goal: command?.goal };
			if (queued && confirmQueue) options.confirmQueuedDestination = (previous, current, signal) => new Promise((resolve) => {
				signal.throwIfAborted();
				let accepted = false;
				const old = previous ? `${previous.providerId} / ${previous.model}\n${previous.baseUrl}` : tr('旧记录没有接收方', 'No destination saved');
				const close = confirmAction(services.app, {
					title: tr('确认排队消息的接收方', 'Confirm queued message destination'),
					message: tr(`原接收方\n${old}\n\n将发送给\n${current.providerId} / ${current.model}\n${current.baseUrl}\n\n这条消息、相关聊天历史和附件将交给新接收方。`,
						`Previous destination\n${old}\n\nSend to\n${current.providerId} / ${current.model}\n${current.baseUrl}\n\nThis message, related chat history, and attachments will be shared with this destination.`),
					confirmText: tr('确认发送', 'Confirm send'), cancelText: text.cancel,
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
			if (request.intent === 'plan') planDraftRun.current = run.taskId;
			setLiveRequest(request);
			setLiveModel(resume?.model ?? choice);
			const result = await run.result;
			onEvent({ type: 'state', state: result });
			if (active.current !== submission) return;
			if (replaceFrom) {
				setHistory((previous) => previous.slice(0, editIndex));
				setEditing(undefined);
			}
			const [index, current] = await Promise.allSettled([onRefresh(), services.orchestration.conversations.load(conversationId)]);
			if (active.current !== submission) return;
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
			settle();
		}
	}

	function stop() {
		if (auxiliary.current) { auxiliary.current.abort(); return; }
		const submission = active.current;
		if (!submission) {
			const taskId = background?.execution.state?.taskId;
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

	function addRef(ref: NoteRef) {
		if (navigating.current) return;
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
		if (draft.target) throw new Error(tr('请先移除已选的服务或子 Agent。', 'Remove the selected service or subagent first.'));
		if (!draft.refs.every(validGoalRef)) throw new Error(tr('目标只支持添加库内资料，请移除库外文件。', 'Remove external files before starting the goal.'));
		const objective = draft.instruction.trim();
		const start = draft.instruction.length - draft.instruction.trimStart().length;
		const created = await goal.create(objective, {
			refs: draft.refs, chatQuotes: draft.quotes, skillScope: draft.skillScope,
			imageSourcePath: draft.imageSourcePath,
			skillNotePaths: services.orchestration.skills.notePaths(draft.refs),
			skillMentions: sliceSkillMentions(draft, start, start + objective.length),
		});
		if (created && mounted.current) setComposerMode(undefined);
		return created;
	}

	async function submitDraft(value: string, mentions: SkillMention[], scope: string[]) {
		if (navigating.current) return;
		const imageSourcePath = imageLinkSource(services.app, value,
			editing ? history.find(({ state }) => state.taskId === editing.taskId)?.request.imageSourcePath : undefined);
		const draft = { instruction: value, refs, quotes, skillMentions: mentions, skillScope: scope, target, imageSourcePath };
		if (value.trim()) {
			if (composerMode === 'goal') {
				if (await createGoal(draft) && mounted.current) clearDraft(draft, true);
				return;
			}
			const current = active.current;
			if (current) {
				const choice = chatModel.choice;
				if (enqueueing.current) return;
				const models = services.communication.models;
				const hasPdf = refs.some(pdfAttachmentPath);
				const hasFile = refs.some(fileAttachmentPath) || imageFallback;
				const pdfUsable = Boolean(pdfModel && isPdfAnalysisModelAvailable(services.settings, pdfModel, models));
				const fileUsable = fileKeyConfigured;
				const missingPdfModel = () => new Error(tr('请先在「服务 → 文档解析」中选择可用的 PDF 解析模型。',
					'Select an available PDF analysis model in Services → Document analysis first.'));
				const missingFileModel = () => new Error(tr('请先在「服务 → 文档解析」中关联文件解析的 DeepSeek API 密钥。',
					'Link a DeepSeek API key for file parsing in Services → Document analysis first.'));
				const missingAnyModel = () => new Error(tr('请先在「服务 → 文档解析」中选择可用的 PDF 解析模型或关联文件解析密钥。',
					'Select a PDF analysis model or link a file parsing key in Services → Document analysis first.'));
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
					return;
				} finally {
					enqueueing.current = false;
				}
				if (!mounted.current || !visible.current || navigating.current) return;
				if (!destinations?.destination) {
					setError(tr('请先为当前模型配置明确的接收地址，再添加排队消息。', 'Set an explicit endpoint for this model before queuing a message.'));
					return;
				}
				const request = draftRequest(draft, conversationId, planned ? 'plan' : undefined, planDraftRun.current);
				request.skillNotePaths = services.orchestration.skills.notePaths(refs);
				queue.add(request, Promise.resolve(conversationId), destinations.destination, destinations.pdfDestination, destinations.fileDestination);
				clearDraft(draft);
				setError('');
			} else {
				void perform(draft);
			}
		}
	}

	function slashUnavailable(name: SlashCommandName, args: string): string | undefined {
		if (!selected || navigating.current) return text.chatLoadingHistory;
		if (name === 'side' && !sideChatReady) return sideChatEmpty;
		if (name === 'plan' && args && (refs.some(pdfAttachmentPath) || refs.some(fileAttachmentPath) || imageFallback)) {
			return tr('请在普通聊天中发送文档附件。', 'Send document attachments in a regular chat.');
		}
		const goalAction = name === 'goal' && slashGoalActions.some((action) => action === args.toLowerCase());
		const switchingDuringWork = (name === 'plan' || (name === 'goal' && !goalAction)) && busy && !active.current?.goal;
		if (switchingDuringWork || (busy && ['clear', 'review', 'compact', 'recap', 'approve', 'presets', 'export'].includes(name))) {
			return tr('当前任务结束后可用。', 'Available after the current task finishes.');
		}
		if (editing && ['plan', 'review', 'compact', 'recap', 'goal'].includes(name)) {
			return tr('请先完成或退出消息编辑。', 'Finish or cancel editing this message first.');
		}
		if (['review', 'compact', 'recap'].includes(name) || (name === 'plan' && args)) {
			if (!chatModel.choice) return text.chatModelMissing;
			if (chatModel.isSaving()) return tr('正在保存模型选择。', 'The model selection is being saved.');
		}
		if (composerMode && (name === 'mcp' || name === 'agents')) return tr('请先关闭计划或目标标签。', 'Close the Plan or Goal label first.');
		if ((name === 'plan' || (name === 'goal' && !goalAction)) && target) {
			return tr('请先移除已选的服务或子 Agent。', 'Remove the selected service or subagent first.');
		}
		if (name === 'approve' && (mode !== 'auto-review' || planned || !denials.current.length)) {
			return tr('没有可重试的自动审核操作。', 'There is no denied auto-review action to retry.');
		}
		if (name === 'goal' && (args.toLowerCase() === 'resume' || args && !goalAction)) {
			if (!chatModel.choice) return text.chatModelMissing;
		}
		if (name === 'goal' && args.toLowerCase() === 'resume' && composerMode) {
			return tr('请先关闭计划或目标标签。', 'Close the Plan or Goal label first.');
		}
		if ((name === 'goal' || name === 'plan') && !goal.ready) return goal.error || text.chatLoadingHistory;
		return undefined;
	}

	function confirmPlan(mode: NonNullable<TaskRequest['approvedPlanMode']>) {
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
			instruction: args, refs, quotes, skillScope,
			imageSourcePath: imageLinkSource(services.app, args),
			skillMentions: fromInput ? sliceSkillMentions({ instruction, skillMentions }, argsStart, argsStart + args.length) : [],
		};
	}

	async function runAuxiliary<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
		if (auxiliary.current || active.current) throw new Error(tr('当前任务正在运行。', 'A task is already running.'));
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
			...(hasChanges ? [{ kind: 'changes' as const, id: 'changes', label: tr('本次聊天的改动', 'Changes in this chat'),
				searchLabel: tr('审查本次聊天的改动', 'Review changes in this chat'), keywords: ['review-changes', tr('改动', 'Changes')] }] : []),
			...(current?.extension === 'md' && reviewablePath(current.path) ? [{ kind: 'file' as const,
				id: `file:${current.path}`, label: current.path, file: current,
				searchLabel: tr('审查当前笔记', 'Review current note'), keywords: ['review-current-note', current.basename, current.path] }] : []),
			{ kind: 'pick' as const, id: 'pick', label: tr('选择笔记', 'Choose a note'),
				searchLabel: tr('审查其他笔记', 'Review another note'), keywords: ['review-note', tr('选择笔记', 'Choose a note')] },
		];
	}

	function approvalLabel({ approval }: AutoReviewDenial) {
		return [approval.title, approval.target].filter(Boolean).join(' · ');
	}

	function getSlashSubcommands(): SlashSubcommand[] {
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
					keywords: ['approve', tr('批准', 'Approve'), approval.title, approval.target ?? ''] });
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
				: await controls.ui.choose(tr('选择要检查的内容', 'Choose what to review'), targets, ({ label }) => label);
		if (!target) return false;
		const file = target.kind === 'file' ? target.file : target.kind === 'pick' ? await controls.ui.choose(target.label,
			(query) => vaultSuggestions(app, query, (item): item is TFile => 'extension' in item && item.extension === 'md'
				&& reviewablePath(item.path)), ({ path }) => path, true) : undefined;
		if (target.kind !== 'changes' && !file) return false;
		if (file) {
			const root = await realpath((app.vault.adapter as FileSystemAdapter).getBasePath());
			const expected = resolve(root, file.path);
			if (await realpath(expected) !== expected || file.stat.size > MAX_REVIEW_MATERIAL_BYTES) {
				throw new Error(tr('请选择库内的普通 Markdown 笔记。', 'Choose a regular Markdown note within the vault.'));
			}
		}
		const material = target.kind === 'changes' ? reviewChanges(changed) : `${file!.path}\n\n${await app.vault.cachedRead(file!)}`;
		if (new TextEncoder().encode(material).length > MAX_REVIEW_MATERIAL_BYTES) throw new Error(tr(
			'检查内容过长，请选择较短的笔记。', 'The review material is too long. Choose a shorter note.'));
		const title = file?.path ?? target.label;
		const send = await controls.ui.confirm(tr('检查笔记', 'Review notes'), tr(
			`检查对象：${title}。内容会发给模型：${chatModel.choice?.model ?? ''}。`,
			`Review ${title} with ${chatModel.choice?.model ?? ''}. Its content will be sent to the model.`), tr('开始检查', 'Start review'));
		if (!send || !mounted.current || !visible.current) return false;
		void perform(undefined, undefined, undefined, {
			request: { conversationId, instruction: inline || tr(`检查 ${title}`, `Review ${title}`), refs: [], intent: 'review', reviewMaterial: material },
		});
		return true;
	}

	type CommandUi = {
		openSkills: () => Promise<boolean>;
		ui: SlashUi;
	};
	async function runSlash(command: SlashCommand, controls: CommandUi, inputText = instruction): Promise<boolean> {
		const { name, args, subcommand } = command;
		if (args && !slashCommandAcceptsArgs(name)) throw new Error(tr('这条命令不接受额外文字。', 'This command does not accept arguments.'));
		const unavailable = slashUnavailable(name, args);
		if (unavailable) throw new Error(unavailable);
		if (name === 'clear' && args.length > 120) {
			throw new Error(tr('对话名称最多 120 个字符。', 'Chat names can be up to 120 characters.'));
		}
		switch (name) {
			case 'clear': onNew(args || undefined); return true;
			case 'skills': return controls.openSkills();
			case 'mcp':
			case 'agents': {
				const choice = await (name === 'mcp' ? chooseSlashMcp(plugin, controls.ui, runAuxiliary) : chooseSlashAgent(plugin, controls.ui));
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
				const mentions = await prepareSkillMentions(draft, services.orchestration.skills, draft.skillScope);
				return sendSideCommand({ ...draft, skillMentions: mentions }, args);
			}
			case 'export': return exportSlash(app, visibleHistory, args, currentTitle, controls.ui);
			case 'warnings': return showSlashWarnings(plugin, controls.ui);
			case 'config': return openSlashSettings(plugin);
			case 'approve': {
				const denial = subcommand ? denials.current.find(({ id }) => id === subcommand)
					: await controls.ui.choose(tr('选择要重试的操作', 'Choose an action to retry'), [...denials.current].reverse(), approvalLabel);
				if (!denial) return false;
				if (!await controls.ui.confirm(tr('仅批准这一次重试', 'Approve one retry'),
					[denial.approval.title, denial.approval.target, denial.approval.after].filter(Boolean).join('\n'), tr('批准并重试', 'Approve and retry'))) return false;
				if (!visible.current || !denials.current.includes(denial) || slashUnavailable('approve', '')) return false;
				denials.current = denials.current.filter(({ id }) => id !== denial.id);
				const result = await runAuxiliary((signal) => denial.retry(signal));
				if (result.isError) throw new Error(result.content);
				return controls.ui.show(tr('重试结果', 'Retry result'), [result.content]);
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
				if (readSlashDraft(result)) throw new Error(tr('预设中的命令无法识别。', 'The preset contains an unknown command.'));
				const scope = skillScope ?? services.orchestration.skills.scope(refs);
				const mentions = await prepareSkillMentions({ instruction: result }, services.orchestration.skills, scope);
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
					name === 'recap' ? tr('进展小结', 'Conversation recap') : tr('已整理聊天上下文', 'Chat context compacted'), summary);
			}
			case 'diff': return showSlashDiff(noteChanges(), controls.ui);
			case 'review': return reviewNotes(args, controls, subcommand);
		}
	}

	function continueQueue() {
		if (active.current || navigating.current || queue.isUpdating() || queue.rows.some(({ pending }) => pending)) return;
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
	useEffect(() => {
		if (busy || loading || managingHistory || chatModel.saving || chatModel.selecting || queue.paused || queue.updating
			|| !head || head.pending || head.failed || head.request.selection || (planned && !head.request.intent)) return;
		startNext(head);
	}, [busy, loading, managingHistory, chatModel.saving, chatModel.selecting, queue.paused, queue.updating, head, planned]);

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

	const historyNavigation = selected && <ChatNavigation app={plugin.app} trigger={historyTrigger} conversations={conversations} conversationId={conversationId}
		disabled={loading || managingHistory}
		onRename={manageConversation}
		onArchive={confirmArchiveConversation} onDelete={confirmDeleteConversation}
		onSelect={(id) => void switchConversation(id)} onRefresh={refreshConversations} />;

	const interactiveViewContext = useMemo(
		() => conversationId ? { host: services.interactiveViews, conversationId } : undefined,
		[services.interactiveViews, conversationId],
	);

	return <MetricPopoverProvider>
		<div ref={chatStatusBarSpace} className="scribe-app" data-layout={landing ? 'landing' : 'conversation'} onKeyDown={(event) => {
			if (!busy || event.defaultPrevented || composerShortcut(event.nativeEvent) !== 'escape'
				|| !(event.target instanceof Element) || !event.currentTarget.contains(event.target)
				|| event.target.closest('select, [role="dialog"], .scribe-subagents-panel')) return;
			event.preventDefault();
			event.stopPropagation();
			if (displayedQuestion && active.current?.goal) void goal.pause('manual');
			else stop();
		}}>
			<ConversationLinks.Provider value={{ activity, sourceId: conversationId, conversations,
				open: (link) => { void plugin.openLinkedConversation(link); } }}>
			<InteractiveViewContext.Provider value={interactiveViewContext}>
			<ChatConversationBody landing={landing} text={text} services={services} conversationId={conversationId}
				shownExecution={background?.execution ?? shownExecution} liveRequest={background?.request ?? liveRequest} liveModel={background?.model ?? liveModel}
				shownHistory={background?.execution.state ? shownHistory.filter(({ state }) => state.taskId !== background.execution.state?.taskId) : shownHistory}
				agentSnapshot={agentSnapshot} loading={loading} editing={editing}
				automaticReview={!landing && active.current?.executionMode === 'auto-review'}
				openAgent={openAgent} subagentNames={subagentNames} receivedSubmissions={receivedSubmissions}
				managingHistory={managingHistory} addQuote={addQuote} askSideChatQuote={askSideChatQuote}
				busy={busy} hasActiveAgents={hasActiveAgents} editTurn={editTurn} forkTurn={forkTurn}
				selected={selected} open={open} subagents={subagents} questionVisible={Boolean(displayedQuestion)}
				executionMode={selected ? active.current?.executionMode ?? mode : mode} metrics={metrics} />
			</InteractiveViewContext.Provider>
			</ConversationLinks.Provider>
			<ChatComposerStatus composerMode={composerMode} plan={plan} eligiblePlan={eligiblePlan} services={services}
				planDraftRun={planDraftRun} setComposerMode={setComposerMode} setInstruction={setInstruction} input={input}
				conversationId={conversationId} setHistory={setHistory} confirmPlan={confirmPlan} queue={queue} canSteer={canSteer}
				queuedMessage={queuedMessage} active={active} text={text} sessions={sessions}
				askSideChat={askSideChat} goal={goal} />
			{displayedPrompt && !displayedQuestion && <SubagentRequests app={services.app} prompt={displayedPrompt} selected={selected} onInspect={openAgent}
				executionMode={active.current?.executionMode ?? mode} />}
			{(!displayedPrompt || question.pending) && <TaskInput
				inputRef={input} suspended={Boolean(question.pending)} visible={selected && open}
				busy={busy}
				disabled={loading || managingHistory}
				conversationId={conversationId}
				skills={services.orchestration.skills} skillScope={skillScope} skillMentions={skillMentions}
				target={target} onRemoveTarget={() => setTarget(undefined)}
				context={{
					app: services.app, refs, quotes, onAdd: addRef, onAddQuote: addQuote, activeNote: plugin.activeNote.note,
					conversationStore: services.orchestration.conversations, conversationIndex: conversations,
					onRemove: (path) => { setSkillScope(undefined); setRefs((previous) => previous.filter((ref) => ref.path !== path)); },
					onRemoveQuotes: (removed) => setQuotes((previous) => previous.filter((quote) => !removed.includes(quote))),
				}}
				contextMetric={!loading && metrics.context && <ContextMetric context={metrics.context} />}
				executionMode={selected ? { value: active.current?.executionMode ?? mode, queuePending: Boolean(queue.rows.length) || hasActiveAgents,
					onChange: changeExecutionMode } : undefined}
				composerMode={composerMode ? { kind: composerMode, onClose: () => setComposerMode(undefined) } : undefined}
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
				error={error}
				instruction={instruction}
				slashCommands={{ surface: 'main', goalActions: Boolean(goal.value), getSubcommands: getSlashSubcommands,
					hiddenCommands: sideChatReady ? undefined : ['side'],
					getPresets: () => readPresets(services.settings.slashPresets),
					getTargets: () => getSlashTargets(plugin), subscribeTargets: subscribeSlashTargets, selectTarget: setTarget, unavailable: slashUnavailable, run: runSlash }}
				onChange={(value, mentions, scope) => {
					setInstruction(value); setSkillMentions(mentions);
					if (scope || !value) setSkillScope(scope);
				}}
				onSubmit={submitDraft}
				queueDuringRun
				onContinueQueue={queue.paused && head && !head.request.selection ? continueQueue : undefined}
				queueContinuingDisabled={queue.rows.some(({ pending }) => pending)}
				onResume={!busy && !loading && !editing && !quotes.length && resumable && !resumable.request.goalRound
					&& (composerMode === undefined || planned && resumable.request.intent === 'plan')
					? () => void perform(undefined, resumable) : undefined}
				onStop={() => { if (active.current?.goal) void goal.pause('manual'); else stop(); }}
			/>}
			{question.pending && <QuestionCard key={question.pending.id} questions={question.pending.questions}
				respond={question.pending.respond} selected={selected} hidden={!displayedQuestion} />}
			{landing && conversations.some(({ archived }) => !archived) && <section className="scribe-chat-recents" aria-label={text.chatRecentConversations}>
				<h2>{text.chatRecentConversations}</h2>
				<ConversationList app={plugin.app} conversations={conversations.filter(({ archived }) => !archived)} conversationId={conversationId} disabled={managingHistory}
					onSelect={(id) => void switchConversation(id)} onRename={manageConversation}
					onArchive={confirmArchiveConversation} onDelete={confirmDeleteConversation} />
			</section>}
			{historyNavigation}
		</div>
	</MetricPopoverProvider>;
}
