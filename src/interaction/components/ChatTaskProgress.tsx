import { tr } from '../locales/translate';
import { useEffect, useState } from 'react';
import type { ChatTask, ChatTaskBatch, ChatTaskStore } from '../../orchestration/storage/chatTasks';
import { taskProgress, watchChatTaskBatch } from '../chatTaskProgress';
import { Icon } from '../../ui/Icon';
import { ListItem } from '../../ui/ListItem';
import { Spinner } from '../../ui/Spinner';
import MetricPopover from './MetricPopover';

function statusLabel(status: ChatTask['status']) {
	switch (status) {
		case 'pending': return tr('pending');
		case 'in_progress': return tr('in-progress');
		case 'stopped': return tr('stopped');
		case 'completed': return tr('completed');
	}
}

function TaskMark({ status }: { status: ChatTask['status'] }) {
	const icons = { pending: 'circle', stopped: 'square', completed: 'circle-check' };
	return <span className="scribe-chat-task-mark" data-status={status} aria-hidden="true">
		{status === 'in_progress' ? <Spinner><Icon name="loader-circle" /></Spinner> : <Icon name={icons[status]} />}
	</span>;
}

export default function ChatTaskProgress({ conversationId, store }: { conversationId: string; store: ChatTaskStore }) {
	const [batch, setBatch] = useState<ChatTaskBatch>();
	const [failed, setFailed] = useState(false);
	useEffect(() => watchChatTaskBatch(store, conversationId, (latest) => {
		setBatch(latest);
		setFailed(false);
	}, () => setFailed(true)), [conversationId, store]);
	if (failed) return <span role="status">{tr('could-not-load-the-task-list')}</span>;
	if (!batch?.tasks.length) return null;
	const { status, completed } = taskProgress(batch.tasks);
	const heading = tr('task-list');
	const label = <span aria-live="polite"><span className="scribe-working-announcement">{heading} · </span>
		{statusLabel(status)} <span className="scribe-chat-task-count">{completed}/{batch.tasks.length}</span></span>;
	return <MetricPopover label={label} icon={<TaskMark status={status} />} heading={heading} showHeading={false} hover>
		<ul className="scribe-chat-task-list">
			{batch.tasks.map((task) => <ListItem key={task.id} data-status={task.status}>
				<TaskMark status={task.status} />
				<span><span className="scribe-working-announcement">{statusLabel(task.status)} · </span>
					{task.status === 'in_progress' && task.activeForm ? task.activeForm : task.subject}</span>
			</ListItem>)}
		</ul>
	</MetricPopover>;
}
