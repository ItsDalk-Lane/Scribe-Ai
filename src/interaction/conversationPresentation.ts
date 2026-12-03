import type { ToolCall, ToolResult } from '../types';
import { unwrapToolCall } from '../tools/deferredTools';

export const createConversationTool = 'CreateConversation';

export function isConversationSend(name: string) {
	// 旧名保留，历史记录里的投递仍要显示成送达卡片。
	return name === 'SendConversationMessage' || name === 'SendToMainConversation';
}

export function isConversationTransfer(name: string) {
	return name === createConversationTool || isConversationSend(name);
}

export function conversationReceipt(raw: ToolCall, result?: ToolResult) {
	const call = unwrapToolCall(raw);
	if (!result || result.isError || !isConversationTransfer(call.name)) return;
	try {
		const value = JSON.parse(result.content) as { referenceOnly?: unknown; id?: unknown; status?: unknown; deliveryId?: unknown };
		if (value.referenceOnly !== true || typeof value.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,95}$/iu.test(value.id)
			|| (value.status !== 'started' && (call.name === createConversationTool || value.status !== 'accepted'))) return;
		return { id: value.id, deliveryId: typeof value.deliveryId === 'string' ? value.deliveryId : undefined };
	} catch { return; }
}
