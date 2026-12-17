import { createContext, useContext, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type ScribeAiPlugin from '../../main';
import type { ConversationActivity } from '../../orchestration/conversationActivity';
import type { ConversationMessageSource, ConversationSummary, SessionController } from '../../types';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import type { ToolRow } from '../chatTimeline';
import { conversationReceipt } from '../conversationPresentation';
import { toolTextField } from '../toolCardDetails';
import { uiText } from '../uiText';
import { useLinkedConversation } from './ConversationActivity';
import ActivityDisclosure from './ActivityDisclosure';

type ConversationLink = Pick<ConversationMessageSource, 'conversationId' | 'sideChatId'>;

export const ConversationLinks = createContext<{
	activity: ConversationActivity;
	conversations?: readonly ConversationSummary[];
	sessions?: SessionController;
	sourceId: string;
	open(link: ConversationLink): void;
} | null>(null);

const emptySubscription = () => () => {};
const noPreview = () => undefined;

export function ConversationLinksForPane({ plugin, sourceId, children }: {
	plugin: ScribeAiPlugin; sourceId: string; children: ReactNode;
}) {
	const sessions = plugin.services.orchestration.sessions;
	return <ConversationLinks.Provider value={{ activity: sessions.activity, sourceId, sessions,
		open: (link) => { void plugin.openLinkedConversation(link); } }}>{children}</ConversationLinks.Provider>;
}

export function CreatedConversationCard({ id }: { id: string }) {
	const text = uiText();
	const links = useContext(ConversationLinks);
	const loaded = useLinkedConversation(links?.conversations ? undefined : links?.sessions, id);
	const activity = links?.activity;
	const live = useSyncExternalStore(activity?.subscribeReplies ?? emptySubscription, () => activity?.reply(id), noPreview);
	const liveTitle = useSyncExternalStore(activity?.subscribe ?? emptySubscription, () => activity?.activeRun(id)?.title, noPreview);
	const summary = links?.conversations ? links.conversations.find(row => row.id === id) : loaded?.row;
	const name = summary?.title ?? liveTitle;
	const unavailable = summary?.archived ? text.chatLinkedArchived
		: !name && (links?.conversations || loaded) ? text.chatLinkedDeleted : undefined;

	return <Button className="scribe-conversation-created" disabled={Boolean(unavailable) || !name || !links}
		onClick={() => links?.open({ conversationId: id })}>
		<Icon name="message-circle" />
		<span className="scribe-conversation-lines">
			<span className="scribe-conversation-title">{unavailable ?? name ?? text.chatLoadingHistory}</span>
			{!unavailable && name && <span className="scribe-conversation-reply">{live ?? summary?.latestReply ?? text.chatLinkedWaiting}</span>}
		</span>
	</Button>;
}

export function ConversationSourceLabel({ source }: { source: ConversationMessageSource }) {
	const text = uiText();
	const links = useContext(ConversationLinks);
	return <Button variant="ghost" size="sm" className="scribe-conversation-source" disabled={!links}
		onClick={() => links?.open(source)}>
		<Icon name="bot-message-square" size="sm" />{text.chatConversationMessageFrom}
	</Button>;
}

export function SentConversationActivity({ row, expanded, onToggle, running }: {
	row: ToolRow; expanded: boolean; onToggle: () => void; running: boolean;
}) {
	const text = uiText();
	const links = useContext(ConversationLinks);
	const receipt = conversationReceipt(row.call, row.result);
	const activity = links?.activity;
	const failure = useSyncExternalStore(activity?.subscribe ?? emptySubscription, () => {
		if (!receipt?.deliveryId || !links) return;
		const found = activity?.receipts(links.sourceId).find(({ id }) => id === receipt.deliveryId);
		return found?.status === 'undelivered' ? found.reason ?? text.chatLinkedSendFailed : undefined;
	}, noPreview);
	const message = toolTextField(row.call.input, 'message');
	const error = failure ?? (row.result && !receipt ? row.result.content : undefined);
	const label = error ? text.chatLinkedSendFailed : receipt ? text.chatLinkedSent : running ? text.chatLinkedSending : text.chatLinkedSendFailed;
	return <ActivityDisclosure className="scribe-conversation-send" icon="message-circle" label={label}
		expanded={expanded} onToggle={onToggle} state={error ? 'error' : receipt ? 'success' : undefined}>
		{receipt && links ? <Button className="scribe-conversation-sent-message" onClick={() => links.open({ conversationId: receipt.id })}>
			<span>{message}</span>
		</Button> : message && <p className="scribe-conversation-sent-message">{message}</p>}
		{error && <p className="scribe-conversation-send-error">{error}</p>}
	</ActivityDisclosure>;
}
