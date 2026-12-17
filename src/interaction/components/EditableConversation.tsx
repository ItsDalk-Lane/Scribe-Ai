import { useLayoutEffect, useRef, useState } from 'react';
import type { PropsWithChildren } from 'react';
import type { ConversationSummary } from '../../types';
import { sameConversation } from '../../orchestration/conversationVersion';
import { uiText } from '../uiText';
import { Input } from '../../ui/Input';
import { IconButton } from '../../ui/IconButton';

export interface EditableConversationProps {
	conversation: ConversationSummary;
	disabled: boolean;
	onEditing?: (id: string, editing: boolean) => void;
	onRename: (id: string, title: string, expected?: ConversationSummary) => Promise<boolean>;
	onArchive: (conversation: ConversationSummary, trigger: HTMLButtonElement) => void;
	onDelete: (conversation: ConversationSummary, trigger: HTMLButtonElement) => void;
}

export default function EditableConversation({ conversation, disabled, onEditing, onRename, onArchive, onDelete, children }: PropsWithChildren<EditableConversationProps>) {
	const text = uiText();
	const { id, title, archived } = conversation;
	const label = title || text.chatUntitled;
	const archiveLabel = archived ? text.chatUnarchiveConversation : text.chatArchiveConversation;
	const [draft, setDraft] = useState<string | null>(null);
	const edit = useRef<HTMLButtonElement>(null);
	const field = useRef<HTMLInputElement>(null);
	const restoreFocus = useRef(false);
	const editing = draft !== null;
	const original = useRef<ConversationSummary>(undefined);
	const press = useRef<{ row: ConversationSummary; release(): void }>(undefined);
	useLayoutEffect(() => () => press.current?.release(), []);
	useLayoutEffect(() => {
		if (!editing || !onEditing) return;
		onEditing(id, true);
		return () => onEditing(id, false);
	}, [editing, id, onEditing]);

	// 鼠标按下和空格按下时保存看到的版本。释放到别处、窗口失焦或卸载均结束这次操作。
	function remember(element: HTMLElement, keyboard: boolean) {
		press.current?.release();
		const win = element.ownerDocument.defaultView;
		if (!win) return;
		let timer: number | undefined;
		const finish = (event: Event) => {
			if (keyboard && (event as KeyboardEvent).key !== ' ') return;
			if (!(event.target instanceof win.Node) || !element.contains(event.target)) { release(); return; }
			// 浏览器在松开之后才派发 click，保留到同一事件循环结束。
			win.clearTimeout(timer);
			timer = win.setTimeout(release, 0);
		};
		function release() {
			win?.clearTimeout(timer);
			win?.removeEventListener('mouseup', finish, true);
			win?.removeEventListener('pointerup', finish, true);
			win?.removeEventListener('keyup', finish, true);
			win?.removeEventListener('pointercancel', release, true);
			win?.removeEventListener('blur', release);
			win?.removeEventListener('pagehide', release);
			win?.removeEventListener('unload', release);
			if (press.current?.release === release) press.current = undefined;
		}
		press.current = { row: conversation, release };
		if (keyboard) win.addEventListener('keyup', finish, true);
		else {
			win.addEventListener('mouseup', finish, true);
			win.addEventListener('pointerup', finish, true);
			win.addEventListener('pointercancel', release, true);
		}
		win.addEventListener('blur', release);
		win.addEventListener('pagehide', release);
		win.addEventListener('unload', release);
	}

	useLayoutEffect(() => {
		if (editing) {
			field.current?.focus({ preventScroll: true });
			field.current?.select();
		} else if (restoreFocus.current) {
			original.current = undefined;
			restoreFocus.current = false;
			edit.current?.focus({ preventScroll: true });
		}
	}, [editing]);

	if (draft !== null) return <form className="scribe-conversation-editor" onSubmit={(event) => {
		event.preventDefault();
		const name = draft.trim();
		if (!disabled && name) void onRename(id, name, original.current).then((saved) => { if (saved) setDraft(null); });
	}} onKeyDown={(event) => {
		if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
		event.preventDefault();
		event.stopPropagation();
		if (!disabled) setDraft(null);
	}}>
		<Input ref={field} aria-label={text.chatConversationTitle} value={draft} maxLength={120} readOnly={disabled}
			onChange={(event) => setDraft(event.currentTarget.value)} />
		<IconButton type="submit" variant="ghost" icon="check" aria-label={text.save} title={text.save}
			disabled={disabled || !draft.trim()} />
		<IconButton variant="ghost" icon="x" aria-label={text.cancel} title={text.cancel}
			disabled={disabled} onClick={() => setDraft(null)} />
	</form>;

	return <>
		{children}
		<div className="scribe-history-actions"
			onPointerDownCapture={event => { if (!event.button) remember(event.currentTarget, false); }}
			onMouseDownCapture={event => { if (!event.button && !press.current) remember(event.currentTarget, false); }}
			onKeyDownCapture={event => {
				if (event.nativeEvent.isComposing) press.current?.release();
				else if (event.key === ' ' && !event.repeat) remember(event.currentTarget, true);
			}}
			onBlurCapture={event => {
				const win = event.currentTarget.ownerDocument.defaultView;
				if (!win || !(event.relatedTarget instanceof win.Node) || !event.currentTarget.contains(event.relatedTarget)) press.current?.release();
			}}
			onClickCapture={event => {
				const held = press.current;
				held?.release();
				if (held && !sameConversation(conversation, held.row)) {
					event.preventDefault();
					event.stopPropagation();
				}
			}}>
			<IconButton ref={edit} variant="ghost" icon="pencil" disabled={disabled}
				aria-label={`${text.chatRenameConversation} ${label}`} title={text.chatRenameConversation} onClick={() => {
					restoreFocus.current = true;
					original.current = conversation;
					setDraft(title);
				}} />
			<IconButton variant="ghost" icon={archived ? 'archive-restore' : 'archive'} disabled={disabled}
				aria-label={`${archiveLabel} ${label}`} title={archiveLabel}
				onClick={(event) => onArchive(conversation, event.currentTarget)} />
			<IconButton variant="ghost" icon="trash-2" className="scribe-conversation-delete" disabled={disabled}
				aria-label={`${text.chatDeleteConversation} ${label}`} title={text.chatDeleteConversation}
				onClick={(event) => onDelete(conversation, event.currentTarget)} />
		</div>
	</>;
}
