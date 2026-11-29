import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { AuxiliaryUsage, RunState, SessionController, SubagentSnapshot } from '../types';
import { withSummaryUsage } from './context';
import type { ChatExecution, DisplayedRun } from './context';

const noSubagents: SubagentSnapshot = { agents: [], requests: [] };

interface ChatHistoryUsage {
	subagents: SessionController['subagents'];
	conversationId: string;
	summaryPreview?: { taskId: string; usage: AuxiliaryUsage };
	history: DisplayedRun[];
	editIndex: number;
	execution: ChatExecution;
}

export function useChatHistoryUsage({ subagents, conversationId, summaryPreview, history, editIndex, execution }: ChatHistoryUsage) {
	const subscribeAgents = useCallback((changed: () => void) =>
		subagents?.subscribe(conversationId, changed) ?? (() => {}), [conversationId, subagents]);
	const getAgents = useCallback(() => subagents?.snapshot(conversationId) ?? noSubagents, [conversationId, subagents]);
	const agentSnapshot = useSyncExternalStore(subscribeAgents, getAgents);
	const withPreviews = useCallback((state: RunState) => {
		const report = withSummaryUsage(state, agentSnapshot.reportUsage?.[state.taskId]);
		return summaryPreview?.taskId === state.taskId ? withSummaryUsage(report, summaryPreview.usage) : report;
	}, [agentSnapshot.reportUsage, summaryPreview]);
	const historyWithUsage = useMemo(() => !summaryPreview && !agentSnapshot.reportUsage ? history : history.map((run) => {
		const state = withPreviews(run.state);
		return state === run.state ? run : { ...run, state };
	}), [history, withPreviews, summaryPreview, agentSnapshot.reportUsage]);
	const metricHistory = useMemo(() => editIndex < 0 ? historyWithUsage : historyWithUsage.slice(0, editIndex), [historyWithUsage, editIndex]);
	const shownExecution = useMemo(() => {
		const state = execution.state && withPreviews(execution.state);
		return state === execution.state ? execution : { ...execution, state };
	}, [execution, withPreviews]);
	return { getAgents, agentSnapshot, historyWithUsage, metricHistory, shownExecution };
}
