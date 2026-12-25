import { useId, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { focusKey, type NovelNote } from '../../../orchestration/novel/model';
import { novelTools, novelToolField } from '../../../orchestration/novel/ai/instructions';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { Input } from '../../../ui/Input';
import { Popover } from '../../../ui/Popover';
import { useOverlayHost } from '../../../ui/host/PortalProvider';
import { Select, SelectOption } from '../../../ui/Select';
import { Textarea } from '../../../ui/Textarea';
import { isImeComposing } from '../../composerKeyboard';
import { fieldName, toolName } from '../text';
import { copy, placeholder } from './copy';
import { currentCursor, cursorTarget, readSelection, type Cursor, type NovelEditorProps } from './state';

const lines: Record<string, number> = {
	genre: 1, reader: 2, pitch: 3, titles: 1, synopsis: 6, blurb: 3, brief: 4, plot: 12,
	outline: 11, long: 14, profile: 11, events: 5, plan: 12, body: 16, notes: 7,
	name: 1, pov: 1, time: 1, place: 1, cast: 1,
};
const narrow = new Set(['genre', 'reader', 'name', 'role', 'motive', 'goal', 'time', 'place', 'pov', 'kind']);
const single = ['主角', '配角', '次要角色'] as const;
export const worldKinds = ['地点', '时间', '物品'] as const;

export function optionName(value: string) {
	switch (value) {
		case '主角': return copy('lead');
		case '配角': return copy('support');
		case '次要角色': return copy('minor');
		case '地点': return copy('location');
		case '时间': return copy('time');
		case '物品': return copy('object');
		default: return value;
	}
}

/** Keep the toolbar near the pointer as the pane scrolls. Keyboard selection uses the visible field. */
function selectionAnchor(element: HTMLTextAreaElement, pointer?: { clientX: number; clientY: number }) {
	const box = element.getBoundingClientRect();
	const x = pointer?.clientX ? pointer.clientX - box.left : box.width / 2;
	const y = pointer?.clientY ? pointer.clientY - box.top + element.scrollTop : undefined;
	return {
		contextElement: element,
		getBoundingClientRect() {
			const rect = element.getBoundingClientRect();
			const win = element.ownerDocument.defaultView!;
			const visible = Math.min(win.innerHeight, rect.bottom) - Math.max(0, rect.top);
			const top = y === undefined ? Math.max(rect.top, 0) + Math.min(visible / 2, 72) : rect.top + y - element.scrollTop;
			return new win.DOMRect(rect.left + x, top, 1, 1);
		},
	};
}

interface FieldProps {
	editor: NovelEditorProps;
	note: NovelNote;
	field: string;
	cursor?: Cursor;
	onCursor: (cursor: Cursor) => void;
	inputRef?: Ref<HTMLTextAreaElement>;
	children?: ReactNode;
}

/** A chapter title is the actual file name. Only commit a rename after explicit confirmation. */
function ChapterName({ id, value, readOnly, commit }: {
	id: string; value: string; readOnly: boolean; commit: (name: string) => void;
}) {
	const [draft, setDraft] = useState<{ before: string; name: string }>();
	const stale = draft && draft.before !== value;
	const blocked = Boolean(!draft?.name.trim() || draft.name.trim() === value || stale || readOnly);
	const confirm = () => {
		if (!draft || blocked) return;
		commit(draft.name.trim());
		setDraft(undefined);
	};
	return <div className="scribe-novel-row">
		{draft ? <>
			<Input id={id} autoFocus value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}
				onKeyDown={event => {
					if (isImeComposing(event.nativeEvent)) return;
					if (event.key === 'Enter') { event.preventDefault(); confirm(); }
					if (event.key === 'Escape') { event.stopPropagation(); setDraft(undefined); }
				}}/>
			<Button size="sm" variant="ghost" onClick={() => setDraft(undefined)}>{copy('cancel')}</Button>
			<Button size="sm" variant="primary" disabled={blocked} onClick={confirm}>{copy('confirmRename')}</Button>
			{stale && <span role="alert">{copy('changed')}</span>}
		</> : <>
			<Input id={id} readOnly value={value}/>
			<Button size="sm" variant="ghost" disabled={readOnly} onClick={() => setDraft({ before: value, name: value })}>
				<Icon name="pencil"/>{copy('rename')}
			</Button>
		</>}
	</div>;
}

export function Field({ editor, note, field, cursor, onCursor, inputRef, children }: FieldProps) {
	const { step, book, busy, onAI, onQuote, onEdit, onSave } = editor;
	const id = useId();
	const composing = useRef(false);
	const [anchor, setAnchor] = useState<ReturnType<typeof selectionAnchor>>();
	const portal = useOverlayHost();
	const value = note.fields[field] ?? '';
	const readOnly = Boolean(book.readOnly || note.readOnly || busy);
	const focused = focusKey[step] === field;
	const count = useMemo(() => focused ? Array.from(value.replace(/\s/gu, '')).length : 0, [focused, value]);
	const caret = cursor?.key === field ? currentCursor(note, cursor) : undefined;
	const selected = Boolean(caret?.selection.text.trim());
	const action = selected ? 'rewrite' : novelTools[step].find(tool => novelToolField(step, tool) === field) ?? 'rewrite';
	const title = field === 'name' && step === 10;
	const label = title ? copy('chapterTitle') : fieldName(field);
	const isShort = narrow.has(field) && step !== 10;
	const target = (tool: string) => caret ? cursorTarget(step, caret, tool) : { step, noteId: note.id, key: field };
	const invoke = (tool: string) => {
		setAnchor(undefined);
		if (tool === 'quote') onQuote(target(tool));
		else onAI(target(tool), tool);
	};
	const record = (element: HTMLTextAreaElement, open: boolean, pointer?: { clientX: number; clientY: number }) => {
		if (composing.current) return;
		const text = element.value === value.replace(/\r\n?/gu, '\n') ? value : element.value;
		const selection = readSelection(text, element.selectionStart, element.selectionEnd);
		onCursor({ key: field, noteId: note.id, text, selection });
		setAnchor(open && selection.text.trim() ? selectionAnchor(element, pointer) : undefined);
	};
	const update = (input: HTMLTextAreaElement) => {
		setAnchor(undefined);
		const next = value.includes('\r\n') ? input.value.replaceAll('\n', '\r\n') : input.value;
		onEdit(note.id, field, next, composing.current);
		if (!composing.current) onCursor({ key: field, noteId: note.id, text: next,
			selection: readSelection(next, input.selectionStart, input.selectionEnd) });
	};
	const toolbar = anchor && selected && <div className="scribe-novel-selection" role="toolbar"
		aria-label={copy('selection')} onMouseDown={event => event.preventDefault()}>
		<Button variant="ghost" size="sm" onClick={() => invoke('quote')}><Icon name="message-square-plus"/>{copy('quote')}</Button>
		{['rewrite', 'shorten', 'describe', 'expand', 'review'].map(tool =>
			<Button key={tool} variant="ghost" size="sm" disabled={readOnly && tool !== 'review'}
				onClick={() => invoke(tool)}>{toolName(tool)}</Button>)}
		<IconButton size="sm" variant="ghost" icon="x" aria-label={copy('close')} onClick={() => setAnchor(undefined)}/>
	</div>;
	return <div className="scribe-novel-field" data-half={isShort} data-major={focused} data-field={field}>
		<div className="scribe-novel-field-bar">
			<label htmlFor={id}>{label}</label>
			{(field === 'titles' || field === 'blurb') && <small>{copy('optional')}</small>}
			<IconButton size="sm" variant="ghost" icon="message-square-plus" disabled={!value.trim() || busy}
				aria-label={copy('quoteField', { field: label })} onClick={() => invoke('quote')}/>
			{field !== 'kind' && (focused || field === 'titles' || field === 'motive' || field === 'blurb'
				? <Button variant="ghost" size="sm" className="scribe-novel-field-ai" disabled={readOnly}
					onClick={() => invoke(action)}><Icon name="sparkles"/>{toolName(action)}</Button>
				: <IconButton variant="ghost" size="sm" disabled={readOnly} icon="sparkles"
					aria-label={copy('ask', { field: label })} onClick={() => invoke(action)}/>)}
		</div>
		{title ? <ChapterName id={id} value={value} readOnly={readOnly} commit={name => onEdit(note.id, field, name)}/> :
			field === 'kind' ? <Textarea id={id} value={optionName(value)} rows={1} readOnly/> :
			field === 'role' ? <Select id={id} value={value} disabled={readOnly}
				onValueChange={next => { if (next !== null) onEdit(note.id, field, next); }}>
				<SelectOption value="">{copy('missing')}</SelectOption>
				{value && !single.some(role => role === value) && <SelectOption value={value}>{value}</SelectOption>}
				{single.map(role => <SelectOption key={role} value={role}>{optionName(role)}</SelectOption>)}
			</Select> :
				<Textarea id={id} ref={inputRef} value={value} placeholder={placeholder(field, label)}
					readOnly={readOnly} rows={lines[field] ?? 2} spellCheck dir="auto"
					onChange={event => update(event.currentTarget)}
					onCompositionStart={() => { composing.current = true; setAnchor(undefined); }}
					onCompositionEnd={event => { composing.current = false; update(event.currentTarget); }}
					onFocus={event => record(event.currentTarget, false)}
					onSelect={event => record(event.currentTarget, true)}
					onMouseUp={event => {
						const el = event.currentTarget;
						record(el, true, event);
						// Chromium sometimes collapses an existing selection just after mouseup.
						if (el.selectionStart === el.selectionEnd) return;
						const before = el.value;
						el.ownerDocument.defaultView?.requestAnimationFrame(() => {
							if (el.isConnected && el.ownerDocument.activeElement === el && el.value === before &&
								el.selectionStart === el.selectionEnd) record(el, false);
						});
					}}
					onKeyDown={event => {
						if (composing.current || isImeComposing(event.nativeEvent)) return;
						if (event.key === 'Escape' && anchor) { event.stopPropagation(); setAnchor(undefined); }
						if (!event.ctrlKey && !event.metaKey) return;
						if (event.key === 'Enter' && !readOnly) { event.preventDefault(); invoke(action); }
						if (event.key.toLowerCase() === 's' && onSave && !readOnly) { event.preventDefault(); onSave(); }
					}}/>}
		{focused && <div className="scribe-novel-field-help">
			<span>{copy(field === 'pitch' ? 'pitchTip' : 'fieldTip')}</span>
			<span>{copy('chars', { n: count })}</span>
		</div>}
		{children}
		{toolbar && (portal ? <Popover anchor={anchor} open manageFocus={false} side="top" sideOffset={12}
			onOpenChange={next => { if (!next) setAnchor(undefined); }} onAnchorHidden={() => setAnchor(undefined)}
			aria-label={copy('selection')} className="scribe-novel-selection-popup">{toolbar}</Popover> : toolbar)}
	</div>;
}
