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
import { memoryErrorText } from '../memory/memoryCommon';
import { tr } from '../locales/translate';

const EMPTY_MEMORY_FEEDBACK: ReadonlyMap<string, readonly MemoryFeedbackEntry[]> = new Map();

interface ChatConversationBodyProps {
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
}

export default function ChatConversationBody({
	landing, text, services, conversationId, shownExecution, liveRequest, liveModel, shownHistory, agentSnapshot, loading, editing,
	automaticReview, openAgent, subagentNames, receivedSubmissions, managingHistory, addQuote, askSideChatQuote, busy, hasActiveAgents,
	editTurn, forkTurn, selected, open, subagents, executionMode, metrics, questionVisible, readOnly, openLinkedConversation,
}: ChatConversationBodyProps) {
	const [memoryFeedbackState, setMemoryFeedbackState] = useState<{ conversationId: string; map: ReadonlyMap<string, readonly MemoryFeedbackEntry[]> }>({ conversationId, map: new Map() });
	const memoryFeedback = memoryFeedbackState.conversationId === conversationId ? memoryFeedbackState.map : EMPTY_MEMORY_FEEDBACK;
	const memoryEnabled = services.settings?.memory?.enabled === true;
	const renderActivity = useCallback((taskId: string) => renderSubagentsActivity({
		taskId, agents: agentSnapshot.agents, onSelect: openAgent, received: receivedSubmissions,
	}), [agentSnapshot.agents, openAgent, receivedSubmissions]);
	useEffect(() => {
		let live = true;
		const controller = new AbortController();
		// 切换会话立即清空旧状态，避免沿用上一个会话的反馈。
		setMemoryFeedbackState({ conversationId, map: new Map() });
		const load = async () => {
			try {
				const merged = await loadConversationMemoryFeedback(services, conversationId, controller.signal);
				if (live && !controller.signal.aborted) setMemoryFeedbackState({ conversationId, map: merged });
			} catch { /* 反馈读取失败不影响聊天。 */ }
		};
		void load();
		// 复盘事件只刷新对应会话；其他会话或状态变化不触发重读。
		const unsubscribeRetro = services.memoryRetrospective?.subscribe?.((change) => {
			if (change?.kind === 'status') return;
			if (change?.conversationId !== undefined && change.conversationId !== conversationId) return;
			void load();
		});
		// 召回索引在请求实际派发后通知一次，只传递本次采用的编号与版本。
		const unsubscribeRecall = services.longTermMemory?.subscribeFeedback?.((changed) => {
			if (!changed || changed === conversationId) void load();
		});
		return () => { live = false; controller.abort(); unsubscribeRetro?.(); unsubscribeRecall?.(); };
	}, [services, conversationId, memoryEnabled]);
	const memoryActions = useMemo<MemoryChatActions>(() => ({
		open: (entryId, workspacePath) => {
			try { openMemoryCenter({ app: services.app, services, ...(openLinkedConversation ? { openLinkedConversation } : {}) }, { entryId, workspacePath }); }
			catch { /* 弹窗打开失败不影响聊天。 */ }
		},
		undo: async (binding, workspacePath) => {
			if (!services.longTermMemory) return { ok: false, message: tr('memory-unavailable') };
			if (!binding.operationId || !binding.versions) return { ok: false, message: tr('chat-memory-undo-missing') };
			try {
				const store = await services.longTermMemory.storeFor(workspacePath);
				await store.undo({ operationId: binding.operationId, versions: binding.versions });
				void services.memoryConsolidation?.run({ workspacePath }).catch(() => undefined);
				return { ok: true };
			} catch (cause) {
				return { ok: false, message: memoryErrorText(cause) };
			}
		},
	}), [services, openLinkedConversation]);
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
			memoryActions={memoryActions} memoryFeedback={memoryFeedback}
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
