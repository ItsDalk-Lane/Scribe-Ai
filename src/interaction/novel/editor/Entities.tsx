import { useId, useLayoutEffect, useState } from 'react';
import { linkedScenes, stepFields, type NovelNote, type NovelStep } from '../../../orchestration/novel/model';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { Input } from '../../../ui/Input';
import { Select, SelectOption } from '../../../ui/Select';
import { isImeComposing } from '../../composerKeyboard';
import { fieldName, stepName } from '../text';
import { copy } from './copy';
import { optionName, worldKinds } from './Field';
import { noteName } from './References';
import { noteSummary, splitPosition, toggleLink, type Cursor, type NovelEditorProps } from './state';

export type View = 'edit' | 'board' | 'stream' | 'create';
interface EntitiesProps {
	editor: NovelEditorProps;
	note?: NovelNote;
	list: NovelNote[];
	view: View;
	onView: (view: View) => void;
	cursor?: Cursor;
}

function newLabel(step: NovelStep) {
	if (step === 3 || step === 5 || step === 7) return copy('newPerson');
	if (step === 8 || step === 9) return copy('newScene');
	if (step === 10) return copy('newChapter');
	if (step === 11) return copy('newWorld');
	return copy('newNote');
}

function addNumber(index: number) {
	return String(index + 1).padStart(2, '0');
}

function Move({ editor, index, list }: Pick<EntitiesProps, 'editor' | 'list'> & { index: number }) {
	const note = list[index];
	if (!note || list.length < 2) return null;
	const disabled = Boolean(editor.busy || editor.book.readOnly || note.readOnly);
	return <>
		<IconButton icon="arrow-left" size="sm" variant="ghost" aria-label={copy('earlier')}
			disabled={disabled || !index || Boolean(list[index - 1]?.readOnly)} onClick={() => editor.onMove(note.id, -1)}/>
		<IconButton icon="arrow-right" size="sm" variant="ghost" aria-label={copy('later')}
			disabled={disabled || index === list.length - 1 || Boolean(list[index + 1]?.readOnly)} onClick={() => editor.onMove(note.id, 1)}/>
	</>;
}

function NewItem({ editor, onView }: Pick<EntitiesProps, 'editor' | 'onView'>) {
	const [name, setName] = useState('');
	const [kind, setKind] = useState<string>(worldKinds[0]);
	const id = useId();
	const disabled = Boolean(editor.book.readOnly || editor.busy);
	const create = () => {
		if (!disabled && name.trim()) editor.onCreate(editor.step, name.trim(), editor.step === 11 ? kind : undefined);
	};
	return <section className="scribe-novel-inset" aria-label={newLabel(editor.step)}>
		<label htmlFor={id}>{newLabel(editor.step)}</label>
		<div className="scribe-novel-row">
			<Input id={id} autoFocus value={name} disabled={disabled} placeholder={fieldName('name')}
				onChange={e => setName(e.target.value)} onKeyDown={e => {
					if (isImeComposing(e.nativeEvent)) return;
					if (e.key === 'Enter') { e.preventDefault(); create(); }
					if (e.key === 'Escape') { e.stopPropagation(); onView('edit'); }
				}}/>
			{editor.step === 11 && <Select aria-label={fieldName('kind')} value={kind} disabled={disabled}
				onValueChange={value => { if (value) setKind(value); }}>
				{worldKinds.map(item => <SelectOption key={item} value={item}>{optionName(item)}</SelectOption>)}
			</Select>}
			<Button variant="ghost" onClick={() => onView('edit')}>{copy('cancel')}</Button>
			<Button variant="primary" disabled={disabled || !name.trim()} onClick={create}>{copy('create')}</Button>
		</div>
	</section>;
}

interface ChapterProps {
	editor: NovelEditorProps;
	note: NovelNote;
	next?: NovelNote;
	cursor?: Cursor;
}

function sameChapter(before: NovelNote, now?: NovelNote) {
	return now?.id === before.id && now.order === before.order && now.path === before.path &&
		now.version === before.version && now.fields.body === before.fields.body && now.fields.name === before.fields.name;
}

function ChapterActions({ editor, note, next, cursor }: ChapterProps) {
	const scenes = linkedScenes(editor.book, note.id);
	const offset = splitPosition(cursor);
	const [draft, setDraft] = useState<{
		source: NovelNote; next?: NovelNote; offset?: number;
		name: string; ids: string[]; links: string; stale?: boolean;
	}>();
	const links = (other?: NovelNote) => JSON.stringify(
		[...scenes, ...(other ? linkedScenes(editor.book, other.id) : [])]
			.map(scene => [scene.id, scene.path, scene.order, scene.version, scene.links.chapters]),
	);
	const changed = draft && (draft.stale || !sameChapter(draft.source, note) || draft.links !== links(draft.next)
		|| (draft.next ? !sameChapter(draft.next, next) : draft.offset !== offset));
	useLayoutEffect(() => {
		if (changed && draft && !draft.stale) setDraft({ ...draft, stale: true });
	}, [changed, draft]);
	const disabled = Boolean(editor.busy || editor.book.readOnly || note.readOnly || changed);
	const close = () => setDraft(undefined);
	const initial = { source: note, ids: [], name: '' };
	return <section className="scribe-novel-inset" aria-label={copy('chapterActions')}>
		{!draft ? <>
			<div className="scribe-novel-row">
				<Button size="sm" disabled={disabled || !offset} onClick={() => setDraft({ ...initial, offset, links: links() })}>
					<Icon name="scissors"/>{copy('split')}
				</Button>
				<Button size="sm" disabled={disabled || !next || Boolean(next.readOnly)}
					onClick={() => next && setDraft({ ...initial, next, links: links(next) })}>
					<Icon name="combine"/>{copy('merge')}
				</Button>
			</div>
			{!offset && <small>{copy('splitTip')}</small>}
		</> : <>
			{draft.next ? <p>{copy('mergeHint', { name: noteName(draft.next) })}</p> : <>
				<label>{copy('newChapter')}
					<Input autoFocus value={draft.name} placeholder={fieldName('name')} disabled={disabled}
						onChange={e => setDraft({ ...draft, name: e.target.value })}/>
				</label>
				<div><small>{copy('starts')}</small> «{draft.source.fields.body?.slice(draft.offset).slice(0, 90)}»</div>
				{scenes.length > 0 && <div>
					<small>{copy('copyLinks')}</small>
					<div className="scribe-novel-row">
						{scenes.map(scene => <label className="scribe-novel-check" key={scene.id}>
							<Checkbox checked={draft.ids.includes(scene.id)} disabled={disabled || Boolean(scene.readOnly)}
								onChange={() => setDraft({ ...draft, ids: toggleLink(draft.ids, scene.id, true) })}/>
							{noteName(scene)}
						</label>)}
					</div>
				</div>}
			</>}
			{changed && <span role="alert">{copy('changed')}</span>}
			<div className="scribe-novel-row">
				<Button variant="ghost" onClick={close}>{copy('cancel')}</Button>
				<Button variant="primary" disabled={disabled || (draft.next ? Boolean(next?.readOnly) : !draft.name.trim())}
					onClick={() => {
						if (draft.next) editor.onMerge(note.id, draft.next.id);
						else if (draft.offset) editor.onSplit(note.id, draft.offset, draft.name.trim(), draft.ids);
						close();
					}}>{copy(draft.next ? 'confirmMerge' : 'split')}</Button>
			</div>
		</>}
	</section>;
}

function Board({ list, editor, note, onView }: EntitiesProps) {
	const [query, setQuery] = useState('');
	const { step, onGo, onQuote } = editor;
	const search = query.trim().toLocaleLowerCase();
	const rows = list.map((item, index) => ({ item, index })).filter(({ item }) =>
		!search || [noteName(item), ...stepFields[step].map(key => item.fields[key])].some(value => value?.toLocaleLowerCase().includes(search)));
	return <section className="scribe-novel-board" aria-label={stepName(step)}>
		<Input value={query} type="search" placeholder={copy('search')} aria-label={copy('search')}
			onChange={event => setQuery(event.target.value)}/>
		{rows.length === 0 && <small>{copy('noMatches')}</small>}
		<div className="scribe-novel-cards">
			{rows.map(({ item, index }) => {
				const detail = [item.fields.pov, item.fields.place, item.fields.role, item.fields.kind]
					.filter((value): value is string => !!value).map(optionName).join(' · ');
				return <article key={item.id} data-current={item.id === note?.id}>
					<Button className="scribe-novel-card" variant="ghost" title={item.path}
						onClick={() => { onView('edit'); onGo(step, item.id); }}>
						<strong><small>{addNumber(index)}</small> {noteName(item)}</strong>
						{detail && <small>{detail}</small>}
						<span>{noteSummary(item, step) || copy('missing')}</span>
					</Button>
					<div className="scribe-novel-row">
						<Move editor={editor} index={index} list={list}/>
						<Button size="sm" variant="ghost" onClick={() => onQuote({ step, noteId: item.id })}>
							<Icon name="message-square-plus"/>{copy('quote')}
						</Button>
					</div>
				</article>;
			})}
		</div>
	</section>;
}

export function Entities(props: EntitiesProps) {
	const { editor, note, list, cursor, view, onView } = props;
	const { book, step, onGo, busy } = editor;
	const [chapterOptions, setChapterOptions] = useState(false);
	const index = list.findIndex(item => item.id === note?.id);
	const show = (mode: View) => { setChapterOptions(false); onView(mode); };
	if (view === 'create') return <NewItem editor={editor} onView={onView}/>;
	return <>
		<div className="scribe-novel-row scribe-novel-entities">
			{view === 'edit' && <div className="scribe-novel-tabs">
				{list.map((item, i) => <Button key={item.id} size="sm" title={item.path}
					variant={item.id === note?.id ? 'primary' : 'ghost'} aria-current={item.id === note?.id}
					onClick={() => onGo(step, item.id)}>
					<span>{step >= 8 && step <= 10 && addNumber(i) + ' '}{noteName(item)}</span>
				</Button>)}
			</div>}
			{view !== 'edit' && <Button variant="ghost" size="sm" onClick={() => show('edit')}>
				<Icon name="arrow-left"/>{copy('back')}
			</Button>}
			<Button size="sm" disabled={Boolean(book.readOnly || busy)} onClick={() => show('create')}>
				<Icon name="plus"/>{newLabel(step)}
			</Button>
			{list.length > 0 && view === 'edit' && <>
				<Button variant="ghost" size="sm" onClick={() => show('board')}><Icon name="layout-grid"/>{copy('board')}</Button>
				{step === 10 && <Button variant="ghost" size="sm" onClick={() => show('stream')}><Icon name="library"/>{copy('stream')}</Button>}
				<Move editor={editor} index={index} list={list}/>
				{step === 10 && <IconButton icon="more-horizontal" size="sm" variant="ghost" aria-label={copy('chapterActions')}
					aria-expanded={chapterOptions} onClick={() => setChapterOptions(!chapterOptions)}/>}
			</>}
		</div>
		{chapterOptions && note && <ChapterActions editor={editor} note={note} cursor={cursor} next={list[index + 1]}/>}
		{view === 'board' && <Board {...props}/>}
	</>;
}
