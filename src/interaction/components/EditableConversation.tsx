import { useLayoutEffect, useRef, useState } from 'react';
import type { PropsWithChildren } from 'react';
import type { ConversationSummary } from '../../types';
import { uiText } from '../uiText';
import { Input } from '../../ui/Input';
import { IconButton } from '../../ui/IconButton';

export interface EditableConversationProps {
	conversation: ConversationSummary;
	disabled: boolean;
	onRename: (id: string, title: string) => Promise<boolean>;
	onArchive: (conversation: ConversationSummary, trigger: HTMLButtonElement) => void;
	onDelete: (conversation: ConversationSummary, trigger: HTMLButtonElement) => void;
}

export default function EditableConversation({ conversation, disabled, onRename, onArchive, onDelete, children }: PropsWithChildren<EditableConversationProps>) {
	const text = uiText();
	const { id, title, archived } = conversation;
	const label = title || text.chatUntitled;
	const archiveLabel = archived ? text.chatUnarchiveConversation : text.chatArchiveConversation;
	const [draft, setDraft] = useState<string | null>(null);
	const edit = useRef<HTMLButtonElement>(null);
	const field = useRef<HTMLInputElement>(null);
	const restoreFocus = useRef(false);
	const editing = draft !== null;

	useLayoutEffect(() => {
		if (editing) {
			field.current?.focus({ preventScroll: true });
			field.current?.select();
		} else if (restoreFocus.current) {
			restoreFocus.current = false;
			edit.current?.focus({ preventScroll: true });
		}
	}, [editing]);

	if (draft !== null) return <form className="scribe-conversation-editor" onSubmit={(event) => {
		event.preventDefault();
		const name = draft.trim();
		if (!disabled && name) void onRename(id, name).then((saved) => { if (saved) setDraft(null); });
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
		<div className="scribe-history-actions">
			<IconButton ref={edit} variant="ghost" icon="pencil" disabled={disabled}
				aria-label={`${text.chatRenameConversation} ${label}`} title={text.chatRenameConversation} onClick={() => {
					restoreFocus.current = true;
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
