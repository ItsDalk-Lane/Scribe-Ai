import { Notice } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { ConversationSummary } from '../types';
import { confirmAction } from './ConfirmModal';
import { uiText } from './uiText';

export function confirmHistoryAction(plugin: ScribeAiPlugin, conversation: ConversationSummary, operation: 'archive' | 'delete',
	execute: () => void | Promise<void>, onClose: () => void) {
	const { settings } = plugin.services;
	if (!settings.confirmChatRemoval) { void execute(); return; }
	const text = uiText();
	const name = conversation.title || text.chatUntitled;
	const action = operation === 'delete' ? text.chatDeleteConversation
		: conversation.archived ? text.chatUnarchiveConversation : text.chatArchiveConversation;
	let neverAsk = false;
	confirmAction(plugin.services.app, {
		title: action, message: operation === 'delete' ? text.chatDeleteConfirm.replace('{title}', () => name) : name,
		confirmText: action, cancelText: text.cancel, onClose,
		checkbox: { label: text.chatRemovalNeverAsk, checked: false, onChange: (checked) => { neverAsk = checked; } },
		onConfirm: async () => {
			if (neverAsk) {
				settings.confirmChatRemoval = false;
				void plugin.saveSettings().catch(() => new Notice(text.saveFailed));
			}
			await execute();
		},
	});
}
