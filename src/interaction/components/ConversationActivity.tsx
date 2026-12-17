import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ConversationActivity } from '../../orchestration/conversationActivity';
import type { ConversationSummary, SessionController } from '../../types';

export function useConversationActivity(activity: ConversationActivity) {
	return useSyncExternalStore(activity.subscribe, activity.revision, activity.revision);
}

// 旧存储的会话共用一个目录。同一轮挂载只列目录一次，按卡片编号筛选后再读取正文。
// 发出请求时就移出集合，后续的改名、删除通知不会复用在途的旧结果。
const cardReads = new WeakMap<SessionController, {
	requests: Map<AbortSignal, string>;
	controller: AbortController;
	rows: Promise<ConversationSummary[]>;
}>();
async function readLinked(sessions: SessionController, id: string, signal: AbortSignal) {
	if (sessions.historyPage) return (await sessions.listConversations(id, { signal, archived: false }))[0];
	let batch = cardReads.get(sessions);
	if (!batch) {
		const requests = new Map<AbortSignal, string>();
		const controller = new AbortController();
		const rows = Promise.resolve().then(() => {
			cardReads.delete(sessions);
			if (!requests.size) return [];
			return sessions.listConversations(undefined, { signal: controller.signal, archived: false, onlyIds: new Set(requests.values()) });
		});
		batch = { requests, controller, rows };
		cardReads.set(sessions, batch);
	}
	const { requests, controller, rows } = batch;
	requests.set(signal, id);
	const cancel = () => {
		requests.delete(signal);
		if (!requests.size && cardReads.get(sessions) !== batch) controller.abort();
	};
	signal.addEventListener('abort', cancel, { once: true });
	try { return (await rows).find(row => row.id === id); }
	finally { signal.removeEventListener('abort', cancel); requests.delete(signal); }
}

// 正文里的关联卡片只关心指向的会话。已有整表时直接用父页面的记录。
export function useLinkedConversation(sessions: SessionController | undefined, id: string) {
	const [loaded, setLoaded] = useState<{ id: string; row?: ConversationSummary }>();
	useEffect(() => {
		setLoaded(undefined);
		if (!sessions) return;
		const { activity } = sessions;
		let version = 0;
		let active: AbortController | undefined;
		const load = () => {
			const request = ++version;
			active?.abort();
			active = new AbortController();
			void readLinked(sessions, id, active.signal).then(row => {
				if (version === request) setLoaded({ id, row });
			}).catch(() => { if (version === request) setLoaded(undefined); });
		};
		const unsubscribe = activity.subscribeIndex((changed, _sideRecords, deleted) => {
			if (changed !== id) return;
			if (deleted) { version++; active?.abort(); setLoaded({ id }); }
			else load();
		});
		load();
		return () => { version++; active?.abort(); unsubscribe(); };
	}, [id, sessions]);
	return loaded?.id === id ? loaded : undefined;
}
