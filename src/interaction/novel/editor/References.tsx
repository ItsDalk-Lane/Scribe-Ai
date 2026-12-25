import { useState } from 'react';
import {
	notesOf, noteStep, stepFields, type NovelNote, type NovelStep, type Relation,
} from '../../../orchestration/novel/model';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { Input } from '../../../ui/Input';
import { fieldName, stepName } from '../text';
import { copy } from './copy';
import { references, referenceNotes, toggleLink, type NovelEditorProps } from './state';

type NoteProps = { editor: NovelEditorProps; note: NovelNote };

export function noteName(note: NovelNote) {
	return note.fields.name?.trim() || note.path.split('/').at(-1)?.replace(/\.md$/iu, '') || copy('unnamed');
}

export function References({ editor, note }: NoteProps) {
	const { book, step, onGo, onQuote, onOpen } = editor;
	const [open, setOpen] = useState<NovelStep>();
	const sources = references[step];
	const siblings: NovelStep[] = note.kind === 'person' ? [3, 5, 7] : note.kind === 'scene' ? [8, 9] : [];
	if (!sources.length && !siblings.length) return null;
	const items = open && referenceNotes(book, note, open);
	return <div className="scribe-novel-references">
		<div className="scribe-novel-row">
			<Icon name="book-open"/><small>{copy('reference')}</small>
			{sources.map(source => <Button key={source} size="sm" variant="ghost" aria-expanded={open === source}
				onClick={() => setOpen(open === source ? undefined : source)}>
				{stepName(source)}<Icon name={open === source ? 'chevron-up' : 'chevron-down'}/>
			</Button>)}
		</div>
		{open && items && <section className="scribe-novel-inset scribe-novel-excerpts" aria-label={stepName(open)}>
			{items.length === 0 && <div className="scribe-novel-row">
				<small>{note.kind === 'chapter' ? copy('noLinks') : copy('missing')}</small>
				<Button variant="ghost" size="sm" onClick={() => onGo(open)}>{copy('jump')}<Icon name="arrow-up-right"/></Button>
			</div>}
			{items.map(item => {
				const keys = stepFields[open].filter(key => item.fields[key]?.trim());
				return <article key={item.id}>
					<div className="scribe-novel-row">
						<Button variant="ghost" size="sm" title={item.path} onClick={() => onGo(open, item.id)}>
							{noteName(item)}<Icon name="arrow-up-right"/>
						</Button>
						<Button variant="ghost" size="sm" disabled={!keys.length || editor.busy}
							onClick={() => onQuote({ step: open, noteId: item.id })}>
							<Icon name="message-square-plus"/>{copy('quote')}
						</Button>
					</div>
					{keys.length === 0 && <small>{copy('missing')}</small>}
					{keys.filter(key => key !== 'name').map(key => <div className="scribe-novel-excerpt" key={key}>
						<strong>{fieldName(key)}</strong>
						<span>{item.fields[key]}</span>
						<IconButton icon="message-square-plus" variant="ghost" size="sm" disabled={editor.busy}
							aria-label={copy('quoteField', { field: fieldName(key) })}
							onClick={() => onQuote({ step: open, noteId: item.id, key })}/>
					</div>)}
				</article>;
			})}
		</section>}
		{siblings.length > 0 && <div className="scribe-novel-row scribe-novel-joint">
			<Button size="sm" variant="ghost" onClick={() => onOpen(note.id)} title={note.path}>
				<Icon name="file-text"/><span>{note.path.split('/').at(-1)}</span>
			</Button>
			{siblings.map(other => <Button key={other} variant="ghost" size="sm" disabled={step === other}
				onClick={() => onGo(other, note.id)}>{stepName(other)}</Button>)}
		</div>}
	</div>;
}

/** Chapter checkboxes and scene checkboxes both update the scene's single list of chapter IDs. */
export function LinkPicker({ editor, note, relation }: NoteProps & { relation: Relation }) {
	const { book, busy, onLink } = editor;
	const [query, setQuery] = useState('');
	const reverse = note.kind === 'chapter';
	const people = relation === 'pov' || relation === 'cast';
	const multiple = relation === 'chapters' || relation === 'cast' || relation === 'world';
	const list = reverse ? notesOf(book, 'scene') : relation === 'chapters' ? notesOf(book, 'chapter')
		: people ? notesOf(book, 'person') : notesOf(book, 'world').filter(item =>
			relation === 'world' || item.fields.kind === (relation === 'time' ? '时间' : '地点'));
	const title = reverse ? copy('linkScenes') : relation === 'chapters' ? copy('linkChapters') :
		relation === 'world' ? copy('linkWorld') : undefined;
	if (!list.length && !title) return null;
	const matches = list.length > 8 ? list.filter(item => noteName(item).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) : list;
	const names = new Set<string>();
	const duplicates = new Set<string>();
	for (const item of list) {
		const name = noteName(item);
		if (names.has(name)) duplicates.add(name);
		names.add(name);
	}
	return <div className={title ? 'scribe-novel-inset' : 'scribe-novel-picks'} role="group" aria-label={title ?? fieldName(relation)}>
		{!title && !!note.links[relation]?.length && <small>{copy('freeText')}</small>}
		{title && <div className="scribe-novel-row"><Icon name="link"/><strong>{title}</strong><small>{copy('multiple')}</small>
			{!list.length && <small>{copy('noOptions')}</small>}
		</div>}
		{list.length > 8 && <Input type="search" size="sm" placeholder={copy('search')} value={query}
			aria-label={title ?? fieldName(relation)} onChange={event => setQuery(event.target.value)}/>}
		<div className="scribe-novel-row scribe-novel-choices">
			{list.length > 0 && !matches.length && <small>{copy('noMatches')}</small>}
			{matches.map(item => {
				const owner = reverse ? item : note;
				const id = reverse ? note.id : item.id;
				const ids = owner.links[relation] ?? [];
				const linked = ids.includes(id);
				return <Button key={item.id} variant="ghost" size="sm" title={item.path} aria-pressed={linked}
					disabled={Boolean(busy || book.readOnly || note.readOnly || owner.readOnly)}
					onClick={() => onLink(owner.id, relation, toggleLink(ids, id, multiple))}>
					<Icon name={linked ? 'check' : 'plus'}/>{duplicates.has(noteName(item)) ? item.path : noteName(item)}
				</Button>;
			})}
		</div>
	</div>;
}

export function NoteFooter({ editor, note }: NoteProps) {
	const { book, onOpen, onGo, onHistory } = editor;
	const outgoing = new Set(Object.values(note.links).flat());
	const related = book.notes.filter(other => other.id !== note.id && other.kind !== 'memory' && noteStep(other)
		&& (outgoing.has(other.id) || Object.values(other.links).some(ids => ids.includes(note.id))));
	return <div className="scribe-novel-note-footer">
		{related.length > 0 && <div className="scribe-novel-row">
			<Icon name="link"/><small>{copy('related')}</small>
			{related.map(other => <Button variant="ghost" size="sm" key={other.id} title={other.path}
				onClick={() => onGo(noteStep(other)!, other.id)}>{noteName(other)}<Icon name="arrow-up-right"/></Button>)}
		</div>}
		<div className="scribe-novel-row">
			<Button variant="ghost" size="sm" title={copy('open')} onClick={() => onOpen(note.id)}>
				<Icon name="file-text"/><span>{note.path}</span><Icon name="arrow-up-right"/>
			</Button>
			{onHistory && <Button variant="ghost" size="sm" onClick={() => onHistory(note.id)}>
				<Icon name="history"/>{copy('history')}
			</Button>}
		</div>
	</div>;
}
