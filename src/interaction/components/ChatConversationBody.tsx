import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ExecutionMode, SavedRun, ScribeServices, SessionController, SubagentSnapshot, TaskRequest } from '../../types';
import type { ChatExecution, DisplayedRun } from '../context';
import type { SteerRow } from '../chatTimeline';
import type { UiText } from '../uiText';
import BackgroundShellJobs from './BackgroundShellJobs';
import { ActivityMetric, UsagePopover } from './ChatMetrics';
import type { useChatMetrics } from './ChatMetrics';
import ChatTaskProgress from './ChatTaskProgress';
import ExecutionView from './ExecutionView';
import FileBackupsCapsule from './FileBackupsCapsule';
import { GeneratedVideoJobsProvider, UnlinkedGeneratedVideoJobs } from './GeneratedVideoJobs';
import SubagentsPanel, { renderSubagentsActivity } from './SubagentsPanel';
import type { InspectSubagent } from './SubagentsPanel';
import {
	loadConversationMemoryFeedback,
	type MemoryChatActions, type MemoryFeedbackEntry,
} from './MemoryFeedbackRow';
import { openMemoryCenter } from '../MemoryManager';
import { memoryV2ContextForApp } from '../memoryV2/MemoryV2Center';
import { DeepMemoryPanel } from '../memoryV2/DeepMemoryPanel';
import { memoryErrorText, type MemoryHost } from '../memoryV2/memoryCommon';
import { tr } from '../locales/translate';
import { selectedMemoryPipeline } from '../../orchestration/memoryV2/runtime';

const EMPTY_MEMORY_FEEDBACK: ReadonlyMap<string, readonly MemoryFeedbackEntry[]> = new Map();

interface ChatConversationBodyProps {
	memorySettings?: Pick<MemoryHost, 'saveMemoryV2Options' | 'saveMemoryV2Runtime' | 'openOriginalSearchSettings'>;
	landing: boolean;
	text: UiText;
	services: ScribeServices;
	conversationId: string;
	shownExecution: ChatExecution;
	liveRequest?: TaskRequest;
	liveModel?: SavedRun['model'];
	shownHistory: DisplayedRun[];
	agentSnapshot: SubagentSnapshot;
	loading: boolean;
	editing?: { taskId: string; steerId?: string };
	automaticReview: boolean;
	openAgent: InspectSubagent;
	subagentNames: Map<string, string>;
	receivedSubmissions: Set<string>;
	managingHistory: boolean;
	readOnly?: boolean;
	addQuote: (quote: string) => void;
	askSideChatQuote: (quote: string) => Promise<void>;
	busy: boolean;
	hasActiveAgents: boolean;
	editTurn: (taskId: string, steer?: SteerRow) => void;
	forkTurn: (taskId: string) => Promise<boolean>;
	selected: boolean;
	open: boolean;
	questionVisible: boolean;
	subagents: SessionController['subagents'];
	executionMode: ExecutionMode;
	metrics: ReturnType<typeof useChatMetrics>;
	openLinkedConversation?: (link: { conversationId: string }, taskId?: string, role?: 'user' | 'assistant') => unknown;
	dialog?: boolean;
	chatWorkspace?: import('../../orchestration/workspace').Workspace;
}

export default function ChatConversationBody({
	landing, text, services, conversationId, shownExecution, liveRequest, liveModel, shownHistory, agentSnapshot, loading, editing,
	automaticReview, openAgent, subagentNames, receivedSubmissions, managingHistory, addQuote, askSideChatQuote, busy, hasActiveAgents,
	editTurn, forkTurn, selected, open, subagents, executionMode, metrics, questionVisible, readOnly, openLinkedConversation,
	dialog, chatWorkspace, memorySettings,
}: ChatConversationBodyProps) {
	const [memoryFeedbackState, setMemoryFeedbackState] = useState<{ conversationId: string; map: ReadonlyMap<string, readonly MemoryFeedbackEntry[]> }>({ conversationId, map: new Map() });
	const memoryFeedback = memoryFeedbackState.conversationId === conversationId ? memoryFeedbackState.map : EMPTY_MEMORY_FEEDBACK;
	const memoryEnabled = Boolean(services.memoryV2) && selectedMemoryPipeline(services.settings) === 'v2';
	// 按已完成回复与发送边界刷新，不在每个流式增量上重新读取会话。
	const memoryRevision = memoryEnabled ? JSON.stringify([
		shownExecution.state?.taskId, shownExecution.state?.status, shownExecution.state?.turn,
		shownHistory.length, shownHistory.at(-1)?.state.taskId, shownHistory.at(-1)?.state.status,
	]) : '';
	const renderActivity = useCallback((taskId: string) => renderSubagentsActivity({
		taskId, agents: agentSnapshot.agents, onSelect: openAgent, received: receivedSubmissions,
	}), [agentSnapshot.agents, openAgent, receivedSubmissions]);
	useEffect(() => {
		let live = true;
		const controller = new AbortController();
		// 切换会话立即清空旧状态，避免沿用上一个会话的反馈。
		setMemoryFeedbackState({ conversationId, map: new Map() });
		let revision = 0;
		const load = async () => {
			const expected = ++revision;
			try {
				const merged = await loadConversationMemoryFeedback(services, conversationId, controller.signal);
				if (live && revision === expected && !controller.signal.aborted) setMemoryFeedbackState({ conversationId, map: merged });
			} catch { /* 反馈读取失败不影响聊天。 */ }
		};
		void load();
		// V2 写入、确认与撤销由本地操作记录驱动刷新；只刷新当前会话。
		const unsubscribeV2 = services.memoryV2?.subscribe?.((change) => {
			if (change.kind === 'deep') return;
			if (change.conversationId !== undefined && change.conversationId !== conversationId) return;
			void load();
		});
		return () => { live = false; controller.abort(); unsubscribeV2?.(); };
	}, [services, conversationId, memoryEnabled, memoryRevision]);
	const memoryActions = useMemo<MemoryChatActions>(() => ({
		openSent: ({taskId, requestId}, workspacePath) => {
			if (!services.memoryV2 || services.settings.memoryV2?.runtime !== 'v2') return;
			try {
				openMemoryCenter({ app: services.app, services, ...memorySettings, ...(openLinkedConversation ? {openLinkedConversation} : {}) }, {
					memoryTab:'sent', taskId, requestId, workspacePath, conversationId,
					...(dialog ? {conversationKind:'dialog' as const} : {}),
					...(chatWorkspace ? {workspace:chatWorkspace} : {}),
				});
			} catch { /* 不将不可验证的会话改指向库根。 */ }
		},
		open: (entryId, workspacePath) => {
			try {
				openMemoryCenter({ app: services.app, services, ...memorySettings, ...(openLinkedConversation ? { openLinkedConversation } : {}) }, {
					entryId, workspacePath, conversationId,
					...(dialog ? { conversationKind: 'dialog' as const } : {}),
					...(chatWorkspace ? { workspace: chatWorkspace } : {}),
				});
			} catch { /* 弹窗打开失败不影响聊天。 */ }
		},
		undo: async (binding, workspacePath) => {
			if (binding.undoToken && services.memoryV2 && selectedMemoryPipeline(services.settings) === 'v2') {
				try {
					const context = memoryV2ContextForApp(services.app, chatWorkspace?.path ?? workspacePath, conversationId,
						services.localState?.memoryScope ?? '', {
							...(dialog ? { conversationKind: 'dialog' as const } : {}),
							...(chatWorkspace ? { workspace: chatWorkspace } : {}),
						});
					const result = await services.memoryV2.undoWriteToken(context, binding.undoToken);
					if (result.status === 'applied') return { ok: true };
					return { ok: false, message: memoryErrorText(new Error(result.reason || '撤销未生效')) };
				} catch (cause) {
					return { ok: false, message: memoryErrorText(cause) };
				}
			}
			return { ok: false, message: tr('memory-unavailable') };
		},
	}), [services, openLinkedConversation, conversationId, dialog, chatWorkspace, memorySettings]);
	const messages = shownExecution.state?.messages;
	const linkedJobIds = useMemo(() => {
		const ids = new Set<string>();
		for (const { state } of shownHistory) {
			for (const row of state.messages) if (row.generatedVideoJobId) ids.add(row.generatedVideoJobId);
		}
		for (const row of messages ?? []) if (row.generatedVideoJobId) ids.add(row.generatedVideoJobId);
		return ids;
	}, [shownHistory, messages]);
	return <>
		{landing ? <h1 className="scribe-chat-hero">
			<svg className="scribe-chat-icon" viewBox="0 0 100 100" aria-hidden="true">
				<path fill="currentColor" d="M72 10a8 8 0 0 1 11.3 0l6.7 6.7a8 8 0 0 1 0 11.3L39 79 17 84l5-22L72 10zm-3 14L29 64l-2 10 10-2 40-40-8-8zM13 90h74v6H13z" />
			</svg>
			{text.chatEmptyHeading}
		</h1> : <GeneratedVideoJobsProvider service={services.mediaVideos} conversationId={conversationId}>
			<ExecutionView key={conversationId} app={services.app} localState={services.localState} skills={services.orchestration.skills}
			knowledgeHost={services.knowledge}
			memoryActions={memoryActions} memoryFeedback={memoryFeedback} legacyMemoryReadOnly
			execution={shownExecution} liveRequest={liveRequest} liveModel={liveModel}
			history={shownHistory} reports={agentSnapshot.reports} loading={loading} conversationId={conversationId} editingId={editing?.steerId ? undefined : editing?.taskId}
			editingSteerId={editing?.steerId}
			automaticReview={automaticReview} questionVisible={questionVisible}
				submissions={agentSnapshot.submissions} inspectSubagent={openAgent} subagentNames={subagentNames}
			renderActivity={renderActivity}
			onQuoteSelection={readOnly || loading || managingHistory ? undefined : addQuote}
			onSideChatSelection={readOnly || loading || managingHistory ? undefined : (quote) => void askSideChatQuote(quote)}
			trailingActivity={<UnlinkedGeneratedVideoJobs app={services.app} linkedJobIds={linkedJobIds} />}
			onEdit={readOnly || busy || loading || hasActiveAgents ? undefined : editTurn}
			onFork={readOnly || busy || loading ? undefined : (id) => void forkTurn(id)}
			onSteerEdit={readOnly || busy || loading || hasActiveAgents ? undefined : editTurn} />
		</GeneratedVideoJobsProvider>}
		<div className="scribe-composer-capsules" key={`${conversationId}:capsules`}>
			{selected && open && <ChatTaskProgress store={services.orchestration.conversations.chatTasks} conversationId={conversationId} />}
			{!landing && <BackgroundShellJobs jobs={services.tools.shellJobs} conversationId={conversationId} />}
			{!landing && services.memoryV2 && shownExecution.state?.taskId && <DeepMemoryPanel services={services}
				conversationId={conversationId} taskId={shownExecution.state.taskId}
				{...({ workspacePath: chatWorkspace?.path, dialog, chatWorkspace })} />}
			{selected && <SubagentsPanel controller={readOnly ? undefined : subagents} conversationId={conversationId} snapshot={agentSnapshot}
				executionMode={executionMode} onSelect={openAgent} />}
			{!landing && !loading && <>
				<ActivityMetric metrics={metrics} busy={busy || hasActiveAgents} />
				{metrics.usage && <UsagePopover usage={metrics.usage} />}
				<FileBackupsCapsule app={services.app} history={shownHistory} current={shownExecution.state} agents={agentSnapshot.agents} />
			</>}
		</div>
	</>;
}
