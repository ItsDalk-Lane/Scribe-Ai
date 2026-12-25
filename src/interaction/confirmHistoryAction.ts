import { Notice, type App, type FileSystemAdapter } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { ConversationSummary } from '../types';
import { reviewConversationBackups } from '../orchestration/storage/conversationBackups';
import { conversationFileBackups } from './chatTurnContent';
import { confirmAction } from './ConfirmModal';
import { pickExternalReference } from './externalReferencePicker';
import { tr } from './locales/translate';
import { uiText } from './uiText';

export type BackupHistory = Pick<ScribeAiPlugin['services']['orchestration']['conversations'], 'load'>;

export async function reviewChatDeletion(app: App, targets: ConversationSummary[], conversations?: BackupHistory) {
	const review = await reviewConversationBackups((app.vault.adapter as FileSystemAdapter).getBasePath(), targets.map(row => row.id));
	const { count } = review;
	return {
		warning: count ? ' ' + tr('chat-backups-warning', { count }) : '',
		secondary: count ? {
			label: tr('chat-backups-export'),
			async onClick(document: Document) {
				try {
					const folder = await pickExternalReference(document, 'folder', tr('chat-backups-export'), tr);
					if (!folder) return;
					const sources = new Map<string, string>();
					if (conversations) for (const id of review.owners) {
						const history = await conversations.load(id).catch(() => undefined);
						if (history) for (const [path, original] of conversationFileBackups(history.runs)) {
							sources.set([id, ...path.replaceAll('\\', '/').split('/').slice(-2)].join('/'), original);
						}
					}
					const path = await review.exportTo(folder.path, sources);
					new Notice(tr('chat-backups-exported', { count, path }));
				} catch { new Notice(tr('chat-backups-export-error')); }
			},
		} : undefined,
		async current() {
			try { await review.verify(); return true; }
			catch { new Notice(tr('chat-backups-review-error')); return false; }
		},
	};
}

export function confirmHistoryAction(plugin: ScribeAiPlugin, conversation: ConversationSummary, operation: 'archive' | 'delete',
	execute: () => boolean | Promise<boolean>, onClose: () => void) {
	const { settings, app } = plugin.services;
	const key = operation === 'delete' ? 'confirmChatDeletion' : 'confirmChatRemoval';
	const text = uiText();
	const name = conversation.title || text.chatUntitled;
	const action = operation === 'delete' ? text.chatDeleteConversation
		: conversation.archived ? text.chatUnarchiveConversation : text.chatArchiveConversation;
	function show(review?: Awaited<ReturnType<typeof reviewChatDeletion>>) {
		if (settings[key] === false && !review?.warning) {
			void (async () => { if (!review || await review.current()) await execute(); })();
			return;
		}
		let neverAsk = false;
		confirmAction(app, {
			title: action, message: review ? text.chatDeleteConfirm.replace('{title}', () => name) + review.warning : name,
			confirmText: action, cancelText: text.cancel, onClose, secondary: review?.secondary,
			checkbox: review?.warning ? undefined : {
				label: text.chatRemovalNeverAsk, checked: false, onChange: (checked) => { neverAsk = checked; },
			},
			onConfirm: async () => {
				if (review && !await review.current()) return;
				if (await execute() && neverAsk) {
					settings[key] = false;
					try { await plugin.saveSettings(); }
					catch {
						settings[key] = true;
						new Notice(text.saveFailed);
					}
				}
			},
		});
	}
	if (operation === 'archive') show();
	else void reviewChatDeletion(app, [conversation], plugin.services.orchestration.conversations).then(show, () => {
		new Notice(tr('chat-backups-review-error'));
		onClose();
	});
}
