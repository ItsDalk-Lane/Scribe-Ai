import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { QueuedMessage, ScribeServices, SessionController, TaskRequest } from '../../types';
import type { ChatPlan } from '../chatPlan';
import type { DisplayedRun } from '../context';
import { tr } from '../skills/dialog';
import type { UiText } from '../uiText';
import type { useChatGoal } from '../useChatGoal';
import type { useMessageQueue } from '../useMessageQueue';
import ChatGoalStatus from './ChatGoalStatus';
import ChatPlanCard from './ChatPlanCard';
import QueuedMessages from './QueuedMessages';
import { prepareSkillMentions } from './skillMentionText';

interface ChatComposerStatusProps {
	composerMode?: 'plan' | 'goal';
	plan?: ChatPlan;
	eligiblePlan?: ChatPlan;
	services: ScribeServices;
	planDraftRun: RefObject<string | undefined>;
	setComposerMode: Dispatch<SetStateAction<'plan' | 'goal' | undefined>>;
	setInstruction: Dispatch<SetStateAction<string>>;
	input: RefObject<HTMLTextAreaElement | null>;
	conversationId: string;
	setHistory: Dispatch<SetStateAction<DisplayedRun[]>>;
	confirmPlan: (mode: NonNullable<TaskRequest['approvedPlanMode']>) => void;
	queue: ReturnType<typeof useMessageQueue>;
	canSteer: boolean;
	queuedMessage: (id: string) => QueuedMessage;
	active: RefObject<{ taskId?: string } | null>;
	liveRequest?: TaskRequest;
	text: UiText;
	sessions: SessionController;
	askSideChat: (request: TaskRequest, prompt: string, queued: Pick<QueuedMessage, 'destination'>) => Promise<void>;
	goal: ReturnType<typeof useChatGoal>;
}

export default function ChatComposerStatus({
	composerMode, plan, eligiblePlan, services, planDraftRun, setComposerMode, setInstruction, input, conversationId, setHistory, confirmPlan,
	queue, canSteer, queuedMessage, active, liveRequest, text, sessions, askSideChat, goal,
}: ChatComposerStatusProps) {
	return <>
		{composerMode !== 'goal' && plan && <ChatPlanCard key={plan.taskId} app={services.app} plan={plan} disabled={!eligiblePlan}
			onRevise={() => {
				planDraftRun.current = plan.taskId;
				setComposerMode('plan');
				setInstruction(tr('请调整上面的计划：', 'Revise the plan above: '));
				input.current?.focus();
			}}
			onSave={async (markdown, revision) => {
				const draft = await services.orchestration.conversations.savePlanDraft(conversationId, plan.taskId, { markdown, submitted: true }, revision);
				setHistory((runs) => runs.map((run) => run.state.taskId === plan.taskId ? { ...run, planDraft: draft } : run));
			}}
			onExecute={confirmPlan} />}
		<QueuedMessages app={services.app} skills={services.orchestration.skills} rows={queue.rows} canSteer={canSteer} inputRef={input}
			onEdit={async (id, draft) => {
				const message = queuedMessage(id);
				const registry = services.orchestration.skills;
				const scope = message.request.skillScope ?? registry.scope(message.request.refs);
				const mentions = await prepareSkillMentions(draft, registry, scope);
				await queue.edit(queuedMessage(id), { instruction: draft.instruction, skillMentions: mentions });
			}}
			onDelete={async (id) => queue.delete(queuedMessage(id))}
			onReorder={async (ids) => queue.reorder(ids)}
			onSteer={async (id) => {
				const taskId = active.current?.taskId;
				const message = queuedMessage(id);
				if (!taskId || liveRequest?.intent || message.request.intent || message.request.target || queue.sentToSide(id)) throw new Error(text.queueSteerFailed);
				// 点击即隐藏；运行中的任务拒绝接收时再放回原位置。
				const index = queue.rows.findIndex(({ id: row }) => row === id);
				queue.remove(id);
				try {
					await sessions.steer(taskId, message);
				} catch (error) {
					queue.restore(message, index);
					throw error;
				}
			}}
			onSideChat={async (id, beforeRemove) => {
				const message = queuedMessage(id);
				await queue.delete(message, { ask: () => askSideChat(message.request, message.request.instruction, { destination: message.destination }), beforeRemove });
			}}
		/>
		<ChatGoalStatus goal={goal} hide={Boolean(composerMode)} />
	</>;
}
