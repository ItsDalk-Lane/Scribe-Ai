import { Buffer } from 'node:buffer';
import type { Message } from '../types';

export const conversationPreviewLimit = 320;

export function conversationPreview(content: string) {
	const text = content.trim().slice(0, conversationPreviewLimit + 1);
	const preview = text.slice(0, conversationPreviewLimit).replace(/[\uD800-\uDBFF]$/u, '').replace(/\s+/gu, ' ').trimEnd()
		+ (text.length > conversationPreviewLimit ? '…' : '');
	// V8 的短切片可能继续引用整段长回复。只复制要交给列表长期持有的少量码元。
	return content.length > 4096 ? Buffer.from(preview, 'utf16le').toString('utf16le') : preview;
}

export function latestConversationReply(messages: readonly Message[]) {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === 'assistant' && !message.local && message.content.trim()) return conversationPreview(message.content);
	}
	return undefined;
}
