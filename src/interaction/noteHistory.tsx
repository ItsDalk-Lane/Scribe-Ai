import { Notice, type MarkdownView, type TFile } from 'obsidian';
import { useState } from 'react';
import { mergeSummary } from '../orchestration/conversationVersion';
import type ScribeAiPlugin from '../main';
import type { ConversationSummary, HistoryRead } from '../types';
import { createHostContentRoot } from '../ui/host/createHostContentRoot';
import ChatNavigation, { type HistoryTrigger } from './components/ChatNavigation';
import { confirmHistoryAction } from './confirmHistoryAction';
import { uiText } from './uiText';

export function openNoteHistory(plugin: ScribeAiPlugin, view: MarkdownView, button: HTMLElement, file: TFile,
	select: (id: string) => void) {
	const host = view.containerEl.createDiv();
	const root = createHostContentRoot(host, { root: host, keyboard: { keymap: plugin.app.keymap, parentScope: view.scope ?? plugin.app.scope } });
	let toggle: (() => void) | undefined;
	let disposed = false;
	const trigger: HistoryTrigger = { button, registerToggle: (handler) => { toggle = handler; } };
	const sessions = plugin.services.orchestration.sessions;
	const text = uiText();
	function NoteHistory() {
		const [rows, setRows] = useState<ConversationSummary[]>([]);
		const [busy, setBusy] = useState(false);
		const { activity } = sessions;
		const [failed, setFailed] = useState(false);
		async function refresh(read: HistoryRead) {
			const { signal } = read;
			if (signal.aborted) return;
			setFailed(false);
			const dirty = new Set<string>();
			const removed = new Set<string>();
			let loading = true;
			let updating: string | undefined;
			const active = () => !signal.aborted && host.isConnected;
			async function update() {
				if (loading || updating) return;
				try {
					while (dirty.size && active()) {
						const id = dirty.values().next().value!;
						dirty.delete(id);
						updating = id;
						const [row] = await sessions.listConversations(id, { signal, archived: read.archived });
						if (!removed.delete(id) && active() && !dirty.has(id)) setRows(previous => mergeSummary(previous, id, row));
					}
				} catch {
					if (active()) setFailed(true);
				} finally { updating = undefined; }
			}
			const unsubscribe = activity.subscribeIndex((id, _sideRecords, deleted) => {
				if (deleted) {
					dirty.delete(id);
					if (loading || updating === id) removed.add(id);
					if (!loading) setRows(previous => mergeSummary(previous, id));
					return;
				}
				removed.delete(id);
				dirty.add(id);
				if (!loading) void update();
			});
			function release() {
				unsubscribe();
				// 笔记标题栏会一直挂载到切换文件，关闭弹层后不再持有一整份历史。
				if (!disposed) setRows(previous => previous.length ? [] : previous);
			}
			signal.addEventListener('abort', release, { once: true });
			try {
				let current = await sessions.listConversations(undefined, read);
				while (dirty.size && active()) {
					const id = dirty.values().next().value!;
					dirty.delete(id);
					const [row] = await sessions.listConversations(id, { signal, archived: read.archived });
					current = mergeSummary(current, id, row);
				}
				loading = false;
				if (active()) setRows(removed.size ? current.filter(row => !removed.has(row.id)) : current);
				removed.clear();
			} catch (error) {
				if (!signal.aborted) {
					signal.removeEventListener('abort', release);
					release();
				}
				throw error;
			}
		}
		async function change(action: () => Promise<void>, error: string) {
			setBusy(true);
			try { await action(); return true; }
			catch { if (host.isConnected) new Notice(error); return false; }
			finally { if (host.isConnected) setBusy(false); }
		}
		function confirm(row: ConversationSummary, element: HTMLButtonElement, operation: 'archive' | 'delete') {
			confirmHistoryAction(plugin, row, operation, async () => {
				if (!host.isConnected) return false;
				if (operation === 'delete') return change(() => sessions.deleteConversation(row.id, row), text.chatDeleteError);
				return change(() => sessions.setConversationArchived(row.id, !row.archived, row), text.chatArchiveError);
			}, () => { if (host.isConnected) (element.isConnected ? element : button).focus({ preventScroll: true }); });
		}
		return <ChatNavigation app={plugin.app} trigger={trigger} sessions={sessions} initiallyOpen failed={failed} conversations={rows} conversationId="" disabled={busy}
			noteConversations={plugin.services.localState.noteDialogIds(file.path)} onSelect={select} onRefresh={refresh}
			onRename={(id, title, row) => change(() => sessions.renameConversation(id, title, row), text.chatRenameError)}
			onArchive={(row, element) => confirm(row, element, 'archive')} onDelete={(row, element) => confirm(row, element, 'delete')} />;
	}
	root.render(<NoteHistory />);
	return { file, toggle: () => toggle?.(), dispose() { disposed = true; root.unmount(); host.remove(); } };
}
