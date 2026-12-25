import { useLayoutEffect, useRef, useState } from 'react';
import {
	focusKey, notesOf, stepFields, stepKind, unmetSteps,
	type NovelNote, type NovelStep, type StepState,
} from '../../../orchestration/novel/model';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { EmptyState } from '../../../ui/EmptyState';
import { stateName, stepName, toolName } from '../text';
import { copy, stepHint } from './copy';
import { Entities, type View } from './Entities';
import { Field } from './Field';
import { LinkPicker, NoteFooter, References, noteName } from './References';
import { currentCursor, cursorTarget, type Cursor, type NovelEditorProps } from './state';

export type { EditorTarget, NovelEditorProps } from './state';

function Status({ editor }: { editor: NovelEditorProps }) {
	const { step, book, onStatus, busy } = editor;
	const [expanded, setExpanded] = useState(false);
	const status = book.status[step] ?? 'todo';
	const states: StepState[] = step === 10 ? ['todo', 'done'] : ['todo', 'editing', 'review', 'done'];
	if (step === 9) states.push('skip');
	const missing = unmetSteps(book, step);
	return <div className="scribe-novel-status" data-status={status}>
		<Button variant="ghost" size="sm" aria-expanded={expanded} disabled={Boolean(busy || book.readOnly)}
			onClick={() => setExpanded(!expanded)}>
			<Icon name={status === 'done' ? 'check-circle' : status === 'review' ? 'refresh-cw' : 'circle'}/>
			{stateName(status, step)}<Icon name="chevron-down"/>
		</Button>
		{expanded && <div className="scribe-novel-row" role="group" aria-label={copy('status')}>
			{states.map(next => <Button key={next} size="sm" disabled={Boolean(busy || book.readOnly ||
				next === status || next === 'done' && missing.length > 0)} onClick={() => {
				setExpanded(false);
				onStatus(step, next, false);
			}}>{stateName(next, step)}</Button>)}
			{missing.length > 0 && <small>{copy('blocked')} · {missing.map(stepName).join(' · ')}</small>}
		</div>}
	</div>;
}

function StepFooter({ editor, list }: { editor: NovelEditorProps; list: NovelNote[] }) {
	const { book, step, noteId, onGo, onStatus, busy, save, onSave } = editor;
	const [check, setCheck] = useState(false);
	const missing = unmetSteps(book, step);
	const hasText = list.some(note => stepFields[step].some(key => (step !== 10 || key === 'body') && note.fields[key]?.trim()));
	const disabled = Boolean(book.readOnly || busy);
	const finish = () => {
		if (!hasText || missing.length) setCheck(true);
		else { setCheck(false); onStatus(step, 'done', true); }
	};
	return <footer className="scribe-novel-footer">
		{check && (missing.length > 0 || !hasText) && <div className="scribe-novel-row scribe-novel-prerequisites" role="alert">
			<small>{copy(missing.length ? 'blocked' : 'needText')}</small>
			{missing.map(source => <Button key={source} size="sm" variant="ghost"
				onClick={() => onGo(source, stepKind[source] === stepKind[step] ? noteId : undefined)}>
				{stepName(source)}<Icon name="arrow-up-right"/>
			</Button>)}
			<IconButton size="sm" variant="ghost" icon="x" aria-label={copy('close')} onClick={() => setCheck(false)}/>
		</div>}
		<div className="scribe-novel-row">
			{step !== 11 && <Button variant="ghost" disabled={step === 1 || busy}
				onClick={() => onGo((step - 1) as NovelStep, step === 9 ? noteId : undefined)}>
				<Icon name="chevron-left"/>{copy('previous')}
			</Button>}
			{save && save !== 'saved' && <div className="scribe-novel-save" data-save={save} role="status">
				<small>{copy(save)}</small>
				{onSave && (save === 'error' || save === 'dirty') &&
					<IconButton variant="ghost" size="sm" icon="save" aria-label={copy(save === 'error' ? 'retry' : 'save')}
						disabled={disabled} onClick={onSave}/>}
			</div>}
			<div className="scribe-novel-spacer"/>
			{step === 9 && <Button variant="ghost" disabled={disabled} onClick={() => onStatus(9, 'skip', true)}>{copy('skip')}</Button>}
			{step < 10 && <Button variant="ghost" disabled={busy} onClick={() => onGo((step + 1) as NovelStep, step === 8 ? noteId : undefined)}>
				{copy('next')}
			</Button>}
			{step === 11 ? <Button variant="primary" disabled={busy} onClick={() => onGo(8)}>{copy('linkScenes')}<Icon name="arrow-right"/></Button>
				: <Button variant="primary" disabled={disabled} onClick={finish}>
					{copy(step === 10 ? 'finish' : 'advance')}<Icon name={step === 10 ? 'check' : 'arrow-right'}/>
				</Button>}
		</div>
	</footer>;
}

function ChapterTools({ editor, note }: { editor: NovelEditorProps; note: NovelNote }) {
	const memory = editor.book.notes.find(item => item.kind === 'memory' && item.links.chapters?.includes(note.id));
	const disabled = Boolean(editor.busy || !note.fields.body?.trim());
	return <div className="scribe-novel-row">
		<Button size="sm" variant="ghost" disabled={disabled}
			onClick={() => editor.onAI({ step: 10, noteId: note.id, key: 'body' }, 'review')}>
			<Icon name="scan-text"/>{toolName('review')}
		</Button>
		{editor.onMemory && <Button size="sm" variant="ghost" disabled={disabled || Boolean(editor.book.readOnly || note.readOnly)}
			onClick={() => editor.onMemory?.(note.id)}>
			<Icon name="refresh-cw"/>{copy(memory ? 'outdated' : 'extract')}
		</Button>}
	</div>;
}

function Page({ editor, note, list }: { editor: NovelEditorProps; note?: NovelNote; list: NovelNote[] }) {
	const { step, book, busy, onGo, onAI } = editor;
	const [view, setView] = useState<View>('edit');
	const [cursor, setCursor] = useState<Cursor>();
	const primary = useRef<HTMLTextAreaElement>(null);
	const kind = stepKind[step];
	const many = kind === 'person' || kind === 'world' || kind === 'chapter' || kind === 'scene';
	const active = view === 'stream' ? list.find(item => item.id === cursor?.noteId) ?? note : note;
	const caret = currentCursor(active, cursor);
	// A restored source must not resurrect a stale selection or a split position.
	const focus = editor.onFocus;
	useLayoutEffect(() => {
		if (!cursor || caret) return;
		setCursor(undefined);
		focus?.({ step, noteId: note?.id });
	}, [caret, cursor, focus, note?.id, step]);
	const readOnly = book.readOnly || active?.readOnly;
	const onCursor = (next: Cursor) => {
		setCursor(next);
		editor.onFocus?.(cursorTarget(step, next));
	};
	const fields = (item: NovelNote, keys: readonly string[]) => <div className="scribe-novel-fields">
		{keys.map(key => <Field key={key} field={key} note={item} editor={editor} cursor={caret} onCursor={onCursor}
			inputRef={item.id === active?.id && key === focusKey[step] ? primary : undefined}>
			{step === 8 && (key === 'cast' || key === 'pov' || key === 'place' || key === 'time') &&
				<LinkPicker relation={key} editor={editor} note={item}/>}
		</Field>)}
	</div>;
	const blocked = Boolean(busy || readOnly || !many && !note);
	return <section className="scribe-novel-editor" aria-label={stepName(step)} data-step={step}>
		<div className="scribe-novel-scroll">
			<article className="scribe-novel-paper">
				<header className="scribe-novel-heading">
					<div className="scribe-novel-row">
						<span className="scribe-novel-eyebrow">{step === 11 ? copy('world') : copy('method', { n: String(step).padStart(2, '0') })}</span>
						{step !== 11 && <Status editor={editor}/>}
					</div>
					<h2>{stepName(step)}</h2>
					<p>{stepHint(step)}</p>
				</header>
				{book.status[step] === 'review' && <small className="scribe-novel-warning">{copy('reviewHint')}</small>}
				{readOnly && <div className="scribe-novel-warning" role="alert">{readOnly}</div>}
				{(view === 'edit' || view === 'stream') && <div className="scribe-novel-modes">
					<Button variant="default" disabled={blocked} onClick={() => {
						if (!active) setView('create');
						else primary.current?.focus();
					}}><Icon name="pencil"/>{copy('manual')}</Button>
					<Button variant="ghost" disabled={blocked || !active} onClick={() => onAI(
						caret ? cursorTarget(step, caret, 'assist') : { step, noteId: active?.id, key: focusKey[step] }, 'assist')}>
						<Icon name="sparkles"/>{copy('assist')}
					</Button>
					<Button variant="ghost" disabled={blocked} onClick={() => onAI({ step, noteId: active?.id }, 'generate')}>
						<Icon name="wand-2"/>{copy('generate')}
					</Button>
				</div>}
				{many && <Entities editor={editor} note={note} list={list} cursor={caret} view={view} onView={setView}/>}
				{view === 'stream' && <div className="scribe-novel-stream">
					<small>{copy('streamHint')}</small>
					{list.map(item => <section key={item.id}>
						<Button variant="ghost" onClick={() => { setView('edit'); onGo(10, item.id); }}>
							{noteName(item)}<Icon name="arrow-up-right"/>
						</Button>
						{item.readOnly && <small role="alert">{item.readOnly}</small>}
						{fields(item, ['body'])}
					</section>)}
				</div>}
				{view === 'edit' && (note ? <>
					<References editor={editor} note={note}/>
					{step === 10 && <LinkPicker relation="chapters" editor={editor} note={note}/>}
					{fields(note, stepFields[step])}
					{step === 10 && <ChapterTools editor={editor} note={note}/>}
					{kind === 'scene' && <>
						<LinkPicker relation="chapters" editor={editor} note={note}/>
						{step === 8 && <LinkPicker relation="world" editor={editor} note={note}/>}
					</>}
					<NoteFooter editor={editor} note={note}/>
				</> : <EmptyState>{copy(many ? 'empty' : 'missingFile')}</EmptyState>)}
			</article>
		</div>
		<StepFooter editor={editor} list={list}/>
	</section>;
}

export function NovelEditor(props: NovelEditorProps) {
	const list = notesOf(props.book, stepKind[props.step]);
	const note = props.noteId ? list.find(item => item.id === props.noteId) : list[0];
	// A range, rename or split preview must never carry over to a different book, step or note.
	return <Page key={JSON.stringify([props.book.id, props.step, note?.id])}
		editor={props} note={note} list={list}/>;
}
