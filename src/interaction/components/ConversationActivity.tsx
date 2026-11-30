import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ConversationActivity } from '../../orchestration/conversationActivity';
import type { ConversationSummary, SessionController } from '../../types';

export function useConversationActivity(activity: ConversationActivity) {
	return useSyncExternalStore(activity.subscribe, activity.revision, activity.revision);
}

export function useConversationIndex(sessions: SessionController) {
	const { activity } = sessions;
	const revision = useSyncExternalStore(activity.subscribe, activity.indexRevision, activity.indexRevision);
	const [conversations, setConversations] = useState<ConversationSummary[]>();
	useEffect(() => {
		let current = true;
		void sessions.listConversations().then((rows) => {
			if (current) setConversations(rows);
		}).catch(() => {});
		return () => { current = false; };
	}, [revision, sessions]);
	return conversations;
}
