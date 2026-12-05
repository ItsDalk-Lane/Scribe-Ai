import { Notice, type MarkdownView, type TFile } from 'obsidian';
import { useState } from 'react';
import type ScribeAiPlugin from '../main';
import type { ConversationSummary } from '../types';
import { createHostContentRoot } from '../ui/host/createHostContentRoot';
import ChatNavigation, { type HistoryTrigger } from './components/ChatNavigation';
import { confirmHistoryAction } from './confirmHistoryAction';
import { uiText } from './uiText';

export function openNoteHistory(plugin: ScribeAiPlugin, view: MarkdownView, button: HTMLElement, file: TFile,
	select: (id: string) => void) {
	const host = view.containerEl.createDiv();
	const root = createHostContentRoot(host, { root: host, keyboard: { keymap: plugin.app.keymap, parentScope: view.scope ?? plugin.app.scope } });
	let toggle: (() => void) | undefined;
	const trigger: HistoryTrigger = { button, registerToggle: (handler) => { toggle = handler; } };
	const sessions = plugin.services.orchestration.sessions;
	const text = uiText();
	function NoteHistory() {
		const [rows, setRows] = useState<ConversationSummary[]>([]);
		const [busy, setBusy] = useState(false);
		async function refresh() {
			try { setRows(await sessions.listConversations()); }
			catch { new Notice(text.chatHistoryError); }
		}
		async function change(action: () => Promise<void>, error: string) {
			setBusy(true);
			try { await action(); await refresh(); return true; }
			catch { new Notice(error); return false; }
			finally { setBusy(false); }
		}
		function confirm(row: ConversationSummary, element: HTMLButtonElement, operation: 'archive' | 'delete') {
			confirmHistoryAction(plugin, row, operation, async () => {
				if (!host.isConnected) return;
				if (operation === 'delete') await change(() => sessions.deleteConversation(row.id), text.chatDeleteError);
				else await change(() => sessions.setConversationArchived(row.id, !row.archived), text.chatArchiveError);
			}, () => (element.isConnected ? element : button).focus({ preventScroll: true }));
		}
		return <ChatNavigation app={plugin.app} trigger={trigger} initiallyOpen conversations={rows} conversationId="" disabled={busy}
			noteConversations={plugin.services.localState.noteDialogIds(file.path)} onSelect={select} onRefresh={refresh}
			onRename={(id, title) => change(() => sessions.renameConversation(id, title), text.chatRenameError)}
			onArchive={(row, element) => confirm(row, element, 'archive')} onDelete={(row, element) => confirm(row, element, 'delete')} />;
	}
	root.render(<NoteHistory />);
	return { file, toggle: () => toggle?.(), dispose() { root.unmount(); host.remove(); } };
}
