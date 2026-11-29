import { useCallback, useMemo } from 'react';
import type { SavedRun } from '../types';
import type { ChatExecution, DisplayedRun } from './context';

interface VisibleChatHistory {
	editIndex: number;
	liveTaskId?: string;
	history: DisplayedRun[];
	historyWithUsage: DisplayedRun[];
	agentRuns: SavedRun[];
	execution: ChatExecution;
}

export function useVisibleChatHistory({ editIndex, liveTaskId, history, historyWithUsage, agentRuns, execution }: VisibleChatHistory) {
	const selectVisibleHistory = useCallback((runs: DisplayedRun[]) => {
		const visible = editIndex < 0 ? runs : liveTaskId ? runs.slice(0, editIndex) : runs.slice(0, editIndex + 1);
		return visible.filter((run) => run.state.taskId !== liveTaskId);
	}, [liveTaskId, editIndex]);
	const visibleHistory = useMemo(() => selectVisibleHistory(history), [selectVisibleHistory, history]);
	const shownHistory = useMemo(() => historyWithUsage === history ? visibleHistory : selectVisibleHistory(historyWithUsage),
		[historyWithUsage, history, visibleHistory, selectVisibleHistory]);
	const receivedSubmissions = useMemo(() => new Set([
		...visibleHistory.map(({ state }) => state.messages), ...agentRuns.map(({ state }) => state.messages), execution.state?.messages ?? [],
	].flatMap((messages) => messages.flatMap(({ subagentActivity }) => subagentActivity?.kind === 'result' ? [subagentActivity.id] : []))),
	[visibleHistory, agentRuns, execution.state?.messages]);
	return { visibleHistory, shownHistory, receivedSubmissions };
}
