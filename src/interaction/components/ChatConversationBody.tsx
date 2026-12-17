import { useCallback, useMemo } from 'react';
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
}

export default function ChatConversationBody({
	landing, text, services, conversationId, shownExecution, liveRequest, liveModel, shownHistory, agentSnapshot, loading, editing,
	automaticReview, openAgent, subagentNames, receivedSubmissions, managingHistory, addQuote, askSideChatQuote, busy, hasActiveAgents,
	editTurn, forkTurn, selected, open, subagents, executionMode, metrics, questionVisible, readOnly,
}: ChatConversationBodyProps) {
	const renderActivity = useCallback((taskId: string) => renderSubagentsActivity({
		taskId, agents: agentSnapshot.agents, onSelect: openAgent, received: receivedSubmissions,
	}), [agentSnapshot.agents, openAgent, receivedSubmissions]);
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
