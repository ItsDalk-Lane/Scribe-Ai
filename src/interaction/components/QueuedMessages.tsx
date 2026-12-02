import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import { Menu, Notice, TFile } from 'obsidian';
import type { App } from 'obsidian';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent, MouseEventHandler, RefObject } from 'react';
import { SIDE_CHAT_ICON } from '../../constants';
import type { NoteRef, SkillRegistry, TaskRequest } from '../../types';
import { composerShortcut } from '../composerKeyboard';
import { tr } from '../skills/dialog';
import { updateOverflowTitle } from '../overflowTitle';
import { uiText } from '../uiText';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ListItem } from '../../ui/ListItem';
import { setTooltip } from '../../ui/host/tooltip';
import SkillTextArea from './SkillTextArea';
import type { SkillDraft } from './skillMentionText';

interface QueuedMessagesProps {
	app: App;
	skills: SkillRegistry;
	rows: readonly { id: string; request: TaskRequest; pending?: boolean; failed?: boolean }[];
	canSteer: boolean;
	onEdit: (id: string, draft: SkillDraft) => Promise<void>;
	onDelete: (id: string) => Promise<void>;
	onReorder: (ids: string[]) => Promise<void>;
	onSteer: (id: string) => Promise<void>;
	onSideChat: (id: string, beforeRemove: () => void) => Promise<void>;
	inputRef: RefObject<HTMLTextAreaElement | null>;
}

const imageTypes: Readonly<Record<string, string>> = {
	'.avif': 'image/avif', '.bmp': 'image/bmp', '.gif': 'image/gif', '.ico': 'image/x-icon',
	'.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp',
};

function fileSize(bytes: number): string {
	const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
	const index = Math.min(Math.floor(Math.log10(Math.max(1, bytes)) / 3), units.length - 1);
	return new Intl.NumberFormat(undefined, {
		style: 'unit', unit: units[index], maximumFractionDigits: 1,
	}).format(bytes / 1000 ** index);
}

function setAttachmentTooltip(element: HTMLElement, value: string) {
	setTooltip(element, value);
	if (value) element.setAttribute('aria-description', value);
	else element.removeAttribute('aria-description');
}

function QueueAttachment({ app, attachment: { kind, path } }: { app: App; attachment: NoteRef }) {
	const text = uiText();
	const labelId = useId();
	const fileLabel = useRef<HTMLSpanElement>(null);
	const external = isAbsolute(path);
	const extension = extname(path).toLowerCase();
	const imageType = kind === 'folder' ? undefined : imageTypes[extension];
	const entry = external ? null : app.vault.getAbstractFileByPath(path);
	const file = entry instanceof TFile ? entry : null;
	const [externalSize, setExternalSize] = useState<number>();
	const [externalImage, setExternalImage] = useState<string>();
	const [failedImage, setFailedImage] = useState<string>();

	useEffect(() => {
		if (!external || kind === 'folder') return;
		const controller = new AbortController();
		const { signal } = controller;
		let url: string | undefined;
		void (async () => {
			const info = await stat(path);
			if (signal.aborted || !info.isFile()) return;
			setExternalSize(info.size);
			if (!imageType) return;
			const bytes = await readFile(path, { signal });
			if (signal.aborted) return;
			url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: imageType }));
			setExternalImage(url);
		})().catch(() => undefined);
		return () => {
			controller.abort();
			if (url) URL.revokeObjectURL(url);
		};
	}, [external, imageType, kind, path]);

	const name = entry?.name ?? (basename(path) || path);
	const source = imageType && file ? app.vault.getResourcePath(file) : externalImage;
	const label = text.queueFile.replace('{name}', () => name);
	useLayoutEffect(() => {
		if (fileLabel.current) updateOverflowTitle(fileLabel.current, null, setAttachmentTooltip);
	}, [label, source, failedImage]);

	if (source && source !== failedImage) return <>
		<img className="scribe-queue-image" src={source} alt={text.queueImage} aria-labelledby={labelId}
			ref={node => { if (node) setAttachmentTooltip(node, name); }} loading="lazy" onError={() => setFailedImage(source)} />
		<span id={labelId} hidden children={text.queueImage} />
	</>;

	const size = file?.stat.size ?? externalSize;
	return <span ref={fileLabel} className="scribe-queue-file" role="img" aria-label={label} aria-labelledby={labelId}
		onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget,
			currentTarget.querySelector('.scribe-queue-file-name'), setAttachmentTooltip)}>
		<Icon name={kind === 'folder' ? 'folder' : imageType ? 'image' : 'file-text'} />
		<span className="scribe-queue-file-name">{name}</span>
		{size !== undefined && <span className="scribe-queue-file-size">{fileSize(size)}</span>}
		<span id={labelId} hidden children={label} />
	</span>;
}

function Action({ icon, label, reason, disabled, onClick, edit, sideChat }: {
	icon: string; label: string; reason?: string; disabled?: boolean; onClick: MouseEventHandler<HTMLButtonElement>;
	edit?: boolean; sideChat?: boolean;
}) {
	const unavailable = disabled || Boolean(reason);
	return <IconButton icon={icon} variant="ghost" size="sm" className="scribe-queue-action" aria-label={label}
		aria-disabled={unavailable} aria-description={reason} title={reason ?? label} data-queue-edit={edit || undefined}
		data-queue-side-chat={sideChat || undefined}
		onClick={(event) => { if (!unavailable) onClick(event); }} />;
}

export default function QueuedMessages({
	app, skills, rows, canSteer, onEdit, onDelete, onReorder, onSteer, onSideChat, inputRef,
}: QueuedMessagesProps) {
	const text = uiText();
	const listId = useId();
	const [work, setWork] = useState<ReadonlySet<string>>(new Set());
	const working = useRef(new Set<string>());
	const [editing, setEditing] = useState<{ id: string; draft: SkillDraft }>();
	const [suggesting, setSuggesting] = useState(false);
	const [dropTarget, setDropTarget] = useState<string>();
	const editor = useRef<HTMLTextAreaElement>(null);
	const editorSuggestions = useRef<HTMLDivElement>(null);
	const editRow = useRef<HTMLElement | null>(null);
	const dragged = useRef<string | undefined>(undefined);
	const reordering = useRef(false);
	const activeMenu = useRef<Menu | undefined>(undefined);
	const currentEdit = editing && rows.some(({ id }) => id === editing.id) ? editing : undefined;
	const reorderable = rows.length > 1 && !currentEdit
		&& !rows.some(({ id, pending, failed }) => pending || failed || work.has(id));
	const capturePanel = useCallback((panel: HTMLDivElement | null) => {
		if (!panel) return;
		return () => {
			activeMenu.current?.hide();
			const focused = panel.ownerDocument.activeElement;
			if (panel.contains(focused) || editorSuggestions.current?.contains(focused)) {
				inputRef.current?.focus({ preventScroll: true });
			}
		};
	}, [inputRef]);

	useLayoutEffect(() => {
		if (editing && !currentEdit) setEditing(undefined);
	}, [editing, currentEdit]);
	useLayoutEffect(() => {
		if (currentEdit?.id) editor.current?.focus({ preventScroll: true });
		else {
			const row = editRow.current;
			editRow.current = null;
			const focused = row?.ownerDocument.activeElement;
			if (row?.isConnected && (row.contains(focused ?? null) || focused === row.ownerDocument.body)) {
				row.querySelector<HTMLButtonElement>('[data-queue-edit]')?.focus({ preventScroll: true });
			}
		}
	}, [currentEdit?.id]);

	async function perform(id: string, failure: string | ((error: unknown) => string), operation: () => Promise<void>) {
		if (working.current.has(id)) return;
		working.current.add(id);
		setWork(new Set(working.current));
		try {
			await operation();
		} catch (error) {
			new Notice(typeof failure === 'string' ? failure : failure(error));
		} finally {
			working.current.delete(id);
			setWork(new Set(working.current));
		}
	}

	function moveSideChatFocus(trigger: HTMLButtonElement) {
		const row = trigger.closest('li');
		const document = trigger.ownerDocument;
		if (!row || !document.hasFocus() || !row.contains(document.activeElement)) return;
		const next = row.nextElementSibling?.querySelector<HTMLButtonElement>('[data-queue-side-chat]')
			?? row.previousElementSibling?.querySelector<HTMLButtonElement>('[data-queue-side-chat]');
		if (next) next.focus({ preventScroll: true });
		else inputRef.current?.focus({ preventScroll: true });
	}

	async function reorder(messageIds: string[]) {
		if (reordering.current) return;
		reordering.current = true;
		try {
			await onReorder(messageIds);
		} catch {
			new Notice(text.queueReorderFailed);
		} finally {
			reordering.current = false;
		}
	}

	function move(fromId: string, toId: string) {
		const from = rows.findIndex(({ id }) => id === fromId);
		const to = rows.findIndex(({ id }) => id === toId);
		if (from < 0 || to < 0 || from === to) return;
		const ids = rows.map(({ id }) => id);
		const [moved] = ids.splice(from, 1);
		if (!moved) return;
		ids.splice(to, 0, moved);
		void reorder(ids);
	}

	function openReorderMenu(anchor: HTMLButtonElement, id: string) {
		if (!reorderable) return;
		const index = rows.findIndex((row) => row.id === id);
		const menu = new Menu();
		for (const [step, label, icon] of [[-1, text.queueMoveUp, 'arrow-up'], [1, text.queueMoveDown, 'arrow-down']] as const) {
			const target = rows[index + step]?.id;
			menu.addItem((item) => item.setTitle(label).setIcon(icon).setDisabled(!target)
				.onClick(() => { if (target) move(id, target); }));
		}
		activeMenu.current?.hide();
		activeMenu.current = menu;
		menu.onHide(() => { if (activeMenu.current === menu) activeMenu.current = undefined; });
		const bounds = anchor.getBoundingClientRect();
		menu.showAtPosition({ x: bounds.right, y: bounds.bottom }, anchor.ownerDocument);
	}

	function dragStart(event: DragEvent<HTMLButtonElement>, id: string) {
		if (!reorderable) {
			event.preventDefault();
			return;
		}
		dragged.current = id;
		if (event.dataTransfer) {
			event.dataTransfer.effectAllowed = 'move';
			event.dataTransfer.setData('text/plain', id);
		}
	}

	function dragOver(event: DragEvent<HTMLElement>, id: string) {
		if (!dragged.current || dragged.current === id) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
		setDropTarget(id);
	}

	function dragLeave(event: DragEvent<HTMLElement>, id: string) {
		if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
		setDropTarget((current) => current === id ? undefined : current);
	}

	function dragEnd() {
		dragged.current = undefined;
		setDropTarget(undefined);
	}

	if (!rows.length) return null;
	const count = text.queueCount.replace('{n}', String(rows.length));
	return <div ref={capturePanel} className="scribe-queued-messages">
		<ul className="scribe-queue-list" id={listId} aria-label={count} data-suggesting={suggesting || undefined}>
			{rows.map(({ id, request, pending, failed }) => {
				const edit = currentEdit?.id === id ? currentEdit : undefined;
				const locked = work.has(id);
				const status = failed ? text.queueSendFailed : pending ? text.queueSending : undefined;
				const selectionUnavailable = request.selection ? text.queueSelectionUnavailable : undefined;
				const targetUnavailable = request.target ? tr('请在主聊天中单独发送这条任务。', 'Send this as a separate task in the main chat.') : undefined;
				const preview = request.instruction.replace(/\s+/gu, ' ').trim();
				const attachments = request.selection ? [{ path: request.selection.path }] : request.refs;
				return <ListItem className="scribe-queue-row" key={id} data-drop-target={dropTarget === id || undefined}
					onDragOver={(event) => dragOver(event, id)}
					onDragLeave={(event) => dragLeave(event, id)}
					onDrop={(event) => {
						const source = dragged.current;
						dragEnd();
						if (!source) return;
						event.preventDefault();
						move(source, id);
					}}
					onKeyDown={(event) => {
						if (!edit || composerShortcut(event.nativeEvent) !== 'escape') return;
						event.preventDefault();
						event.stopPropagation();
						if (!working.current.has(id)) {
							editRow.current = event.currentTarget;
							setEditing(undefined);
						}
					}}>
					<IconButton icon="grip-vertical" variant="ghost" size="sm" className="scribe-queue-handle"
						aria-label={text.queueReorder} title={text.queueReorder} aria-disabled={!reorderable}
						draggable={reorderable} onClick={(event) => openReorderMenu(event.currentTarget, id)}
						onDragStart={(event) => dragStart(event, id)} onDragEnd={dragEnd} />
					{attachments.length > 0 && <div className="scribe-queue-files">
						{attachments.map((ref) => <QueueAttachment key={ref.path} app={app} attachment={ref} />)}
					</div>}
					{edit ? <SkillTextArea inputRef={editor} suggestionsRef={editorSuggestions} className="scribe-queue-editor" rows={2} aria-label={text.queueEdit}
						registry={skills} refs={request.refs} scope={request.skillScope}
						draft={edit.draft} readOnly={locked} onSuggestionsChange={setSuggesting} onDraftChange={(draft) => setEditing({ id, draft })} />
						: <span className="scribe-queue-preview">{request.target && <strong>{request.target.label} · </strong>}{preview}</span>}
					{(status || selectionUnavailable) && <span className="scribe-queue-status" role="status">{status ?? selectionUnavailable}</span>}
					<div className="scribe-queue-actions">
						{edit ? <>
							<Action icon="check" label={text.queueSave} disabled={locked || !edit.draft.instruction.trim()}
								onClick={() => void perform(id, (cause) => cause instanceof Error ? cause.message : text.queueEditFailed, async () => {
									const row = editor.current?.closest('li');
									await onEdit(id, edit.draft);
									if (row?.isConnected) editRow.current = row;
									setEditing((current) => current?.id === id ? undefined : current);
								})} />
							<Action icon="x" label={text.queueCancel} disabled={locked} onClick={() => {
								editRow.current = editor.current?.closest('li') ?? null;
								setEditing(undefined);
							}} />
						</> : <>
							<Action icon="pencil" label={text.queueEdit} edit disabled={locked || Boolean(currentEdit)}
								reason={status ?? selectionUnavailable ?? (attachments.length ? text.queueEditAttachment : undefined)}
							onClick={() => setEditing({ id, draft: { instruction: request.instruction, skillMentions: request.skillMentions } })} />
							<Action icon="trash-2" label={text.queueDelete} disabled={locked} reason={status}
								onClick={() => void perform(id, text.queueDeleteFailed, () => onDelete(id))} />
							<Action icon="send" label={text.queueSteer} disabled={locked}
								reason={status ?? selectionUnavailable ?? targetUnavailable ?? (!canSteer ? text.queueSteerUnavailable : undefined)}
								onClick={() => void perform(id, (cause) => cause instanceof Error && cause.message !== text.queueSteerFailed
									? cause.message : text.queueSteerFailed, () => onSteer(id))} />
						</>}
						{(!edit || locked) && <Action icon={SIDE_CHAT_ICON} label={text.queueSideChat} sideChat
							reason={status ?? selectionUnavailable ?? targetUnavailable ?? (locked ? text.queueActionPending : undefined)}
							onClick={(event) => {
								const trigger = event.currentTarget;
								void perform(id, (error) => error instanceof Error ? error.message : text.sideChatOpenFailed,
									() => onSideChat(id, () => moveSideChatFocus(trigger)));
							}} />}
					</div>
				</ListItem>;
			})}
		</ul>
	</div>;
}
