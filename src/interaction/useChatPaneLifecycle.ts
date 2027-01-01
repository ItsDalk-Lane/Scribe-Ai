import { useEffect, useLayoutEffect } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { RunState, ScribeServices, SessionController, SubagentSnapshot } from '../types';
import type { ChatTabActivity } from './ChatTabs';
import type { ChatPlan } from '../orchestration/chatPlan';
import type { ParentPrompt } from './components/SubagentRequests';
import { withSummaryUsage } from './context';
import type { DisplayedRun } from './context';
import type { UiText } from './uiText';

interface ChatPaneLifecycle {
	planToConfirm: RefObject<ChatPlan | undefined>;
	eligiblePlan?: ChatPlan;
	onActivity: (id: string, activity: ChatTabActivity) => void;
	conversationId: string;
	tabStatus?: ChatTabActivity['status'];
	tabTitle?: string;
	tabHasDraft: boolean;
	visible: RefObject<boolean>;
	selected: boolean;
	subagents: SessionController['subagents'];
	text: UiText;
	agentSnapshot: SubagentSnapshot;
	history: DisplayedRun[];
	services: ScribeServices;
	setHistory: Dispatch<SetStateAction<DisplayedRun[]>>;
	setError: Dispatch<SetStateAction<string>>;
	mounted: RefObject<boolean>;
	auxiliary: RefObject<AbortController | null>;
	active: RefObject<{ taskId?: string } | null>;
	sessions: SessionController;
	pending: RefObject<ParentPrompt | undefined>;
	open: boolean;
	question: RefObject<unknown>;
	stopQuestion: () => void;
	dialog?: boolean;
}

export function useChatPaneLifecycle({
	planToConfirm, eligiblePlan, onActivity, conversationId, tabStatus, tabTitle, tabHasDraft, visible, selected,
	subagents, text, agentSnapshot, history, services, setHistory, setError, mounted, auxiliary, active, sessions, pending, open, question, stopQuestion, dialog,
}: ChatPaneLifecycle): void {
	useLayoutEffect(() => {
		planToConfirm.current = eligiblePlan;
	}, [eligiblePlan]);
	useLayoutEffect(() => {
		onActivity(conversationId, { status: tabStatus, title: tabTitle, hasDraft: tabHasDraft });
	}, [conversationId, onActivity, tabStatus, tabTitle, tabHasDraft]);
	useLayoutEffect(() => {
		visible.current = selected;
	}, [selected]);

	useEffect(() => {
		let cancelled = false;
		void subagents?.load(conversationId).catch((cause: unknown) => {
			if (!cancelled) setError(cause instanceof Error ? cause.message : text.chatHistoryError);
		});
		return () => { cancelled = true; };
	}, [conversationId, subagents, text.chatHistoryError]);

	useEffect(() => {
		const reports = agentSnapshot.reports;
		if (!reports || !history.some((run) => reports[run.state.taskId] && !run.subagentReport)) return;
		let closed = false;
		void services.orchestration.conversations.load(conversationId).then(({ runs }) => {
			if (closed) return;
			const reported = new Map(runs.filter((run) => run.subagentReport).map((run) => [run.state.taskId, run]));
			if (!history.some((run) => !run.subagentReport && reported.has(run.state.taskId))) return;
			setHistory((current) => current.map((run) => {
				const saved = reported.get(run.state.taskId);
				if (!saved || run.subagentReport) return run;
				let state: RunState = { ...run.state, auxiliaryUsage: saved.state.auxiliaryUsage };
				// 加载子助手报告期间，手动摘要可能已有另一笔回执写入。
				for (const receipt of run.state.auxiliaryUsage ?? []) {
					if (receipt.id) state = withSummaryUsage(state, receipt);
				}
				return { ...run, subagentReport: saved.subagentReport, state };
			}));
		}).catch(() => { if (!closed) setError(text.chatHistoryError); });
		return () => { closed = true; };
	}, [agentSnapshot.reports, conversationId, history, services, text.chatHistoryError]);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			auxiliary.current?.abort();
			const submission = active.current;
			active.current = null;
			if (submission?.taskId && !dialog) {
				if (question.current) void sessions.cancel(submission.taskId).catch(() => {});
				else sessions.pause(submission.taskId);
			}
			pending.current?.respond({ allow: false });
		};
	}, [dialog, sessions]);
	useLayoutEffect(() => { if (!open && question.current) stopQuestion(); }, [open]);
	useEffect(() => { if (!open) auxiliary.current?.abort(); }, [open]);
}
