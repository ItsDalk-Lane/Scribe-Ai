import type { Message } from '../types';

export const conversationPreviewLimit = 320;

export function conversationPreview(content: string) {
	const text = content.trim().slice(0, conversationPreviewLimit + 1);
	return text.slice(0, conversationPreviewLimit).replace(/[\uD800-\uDBFF]$/u, '').replace(/\s+/gu, ' ').trimEnd()
		+ (text.length > conversationPreviewLimit ? '…' : '');
}

export function latestConversationReply(messages: readonly Message[]) {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === 'assistant' && !message.local && message.content.trim()) return conversationPreview(message.content);
	}
	return undefined;
}
