import { useState } from 'react';
import { notesOf, type NovelNote } from '../../../orchestration/novel/model';
import { guideKeys, isStoryFact, memoryKeys, recordIsCurrent, validFactRange } from '../../../orchestration/novel/records';
import { Badge } from '../../../ui/Badge';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { Textarea } from '../../../ui/Textarea';
import { t } from '../copy';
import { readSelection } from '../editor/state';
import { fieldName } from '../text';
import { chapterSequence, relatedRecord, sameSource, saveRecord, storyKeys, uniqueEvidence, type FormProps } from './actions';
import { factLabel, FactPicker, FactRange, factValue, WitnessPicker, type FactSelection } from './Facts';
import { Impact } from './Impact';

interface FormDraft {
	chapter?: NovelNote;
	note?: NovelNote;
	sequence?: string;
	edits: Record<string, string>;
}

function Passage({ chapter, disabled, useText }: { chapter: NovelNote; disabled: boolean; useText: (text: string) => void }) {
	const [excerpt, setExcerpt] = useState('');
	const body = chapter.fields.body ?? '';
	return <div className="scribe-novel-record-source">
		<label>{fieldName('body')}
			<Textarea value={body} rows={6} readOnly onSelect={event => {
				const { selectionStart, selectionEnd } = event.currentTarget;
				setExcerpt(readSelection(body, selectionStart, selectionEnd).text);
			}}/>
		</label>
		<Button size="sm" variant="ghost" disabled={disabled || !excerpt.trim()} onClick={() => useText(excerpt)}>
			<Icon name="quote"/>{t('usePassage')}
		</Button>
	</div>;
}

export function Records({ panel, desk, onOpen, onAI, chapterId, recordId, run, busy, onDirty, onClose }: FormProps) {
	const { book } = desk;
	const author = panel === 'author';
	const chapters = notesOf(book, 'chapter');
	const initial = !author && recordId ? book.notes.find(item => item.id === recordId && isStoryFact(item)) : undefined;
	const [id, setId] = useState(() => initial?.links.chapters?.[0] ?? chapters.find(item => item.id === chapterId)?.id ?? chapters[0]?.id);
	const [fact, setFact] = useState<FactSelection>(() => initial ? { id: initial.id } : undefined);
	const [draft, setDraft] = useState<FormDraft>();
	const [saved, setSaved] = useState<string>();
	const chapter = !author ? chapters.find(item => item.id === id) : undefined;
	const aggregate = relatedRecord(book, chapter ?? draft?.chapter);
	const summary = !aggregate.duplicate && !aggregate.note?.readOnly ? aggregate.note?.fields.summary : undefined;
	const { note, duplicate } = !fact ? aggregate : fact.id ?
		relatedRecord(book, chapter ?? draft?.chapter, fact.id) : { note: undefined, duplicate: false };
	const keys = author ? guideKeys : fact ? storyKeys : memoryKeys;
	const label = fact ? factLabel : fieldName;
	const sequence = fact ? chapterSequence(book) : undefined;
	// Keep only explicit edits when rebasing onto changes from another open window.
	const fields = { ...note?.fields, ...draft?.edits };
	const stale = !!draft && (!sameSource(draft.chapter, chapter) || !sameSource(draft.note, note) || draft.sequence !== sequence);
	const absent = !author && !chapter;
	const missingFact = !!fact?.id && !note;
	const blocked = Boolean(busy || duplicate || book.readOnly || note?.readOnly || chapter?.readOnly || absent || missingFact);
	const valid = !fact || !!chapter && validFactRange(book, chapter.id, fields);
	const ready = author ? !!draft && (!!note || guideKeys.some(key => fields[key]?.trim())) :
		!!chapter && !!fields.summary?.trim() && uniqueEvidence(chapter, fields.evidence);
	const change = (key: string, value: string) => {
		setSaved(undefined);
		const edits = { ...draft?.edits };
		const next = key === 'evidence' && chapter?.fields.body?.includes('\r\n') ?
			value.replace(/\r?\n/gu, '\r\n') : value;
		if (next === (note?.fields[key] ?? '')) delete edits[key];
		else edits[key] = next;
		const dirty = Object.keys(edits).length > 0;
		setDraft(dirty ? { ...draft ?? { chapter, note, sequence }, edits } : undefined);
		onDirty(dirty);
	};
	const select = (next: FactSelection) => {
		setSaved(undefined);
		setFact(next);
	};
	const pending = desk.pendingDrafts.some(item => item.id === chapter?.id);
	const confirmed = !!note && recordIsCurrent(book, note) && !pending && !draft;
	const extractBlocked = blocked || !!draft || !chapter?.fields.body?.trim();
	const save = () => run(async () => {
		const stored = await saveRecord(desk, note, chapter, fact ? { ...fields, fact: 'true' } : fields, sequence);
		if (fact) {
			setFact({ id: stored });
			setSaved(stored);
			setDraft(undefined);
			onDirty(false);
		}
	}, fact ? undefined : onClose);
	const field = (key: string) => <label key={key}>{label(key)}
		<Textarea rows={author ? 4 : 2} readOnly={blocked} value={fields[key] ?? ''}
			placeholder={key === 'evidence' ? t('evidence') : label(key)}
			onChange={event => change(key, event.target.value)}/>
	</label>;
	return <>
		<small>{t(author ? 'guidanceHint' : 'recordHelp')}</small>
		{!author && <div className="scribe-novel-manage-row scribe-novel-record-tabs">
			{chapters.map(item => <Button key={item.id} size="sm" title={item.path} aria-pressed={id === item.id}
				disabled={busy || !!draft} variant={id === item.id ? 'primary' : 'ghost'}
				onClick={() => { select(undefined); setId(item.id); }}>{item.fields.name || item.path}</Button>)}
		</div>}
		{chapter && <FactPicker book={book} chapter={chapter} selection={fact} onSelect={select}
			disabled={busy || !!draft} pending={pending}/>}
		{absent && <small role="alert">{id ? t('noteGone') : t('noChapters')}</small>}
		{missingFact && <small role="alert">{t('missingFact')}</small>}
		<Impact desk={desk} busy={busy} onOpen={onOpen} panel={panel} source={author || chapter ? note : undefined}/>
		{(author || chapter && !missingFact || draft) && <>
			<div className="scribe-novel-manage-row">
				{chapter && <>
					<Badge tone={confirmed ? 'done' : 'neutral'}>{t(note ? confirmed ? 'confirmed' : 'outdated' : 'missing')}</Badge>
					{!fact && <Button size="sm" disabled={extractBlocked}
						onClick={() => run(() => onAI(chapter.id))}><Icon name="sparkles"/>{t('extract')}</Button>}
					{!fact?.id && <Button size="sm" disabled={extractBlocked}
						onClick={() => run(() => onAI(chapter.id, true))}><Icon name="sparkles"/>{t('extractFact')}</Button>}
				</>}
				{note && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onOpen(note.id)}>
					<Icon name="file-text"/>{t('openNote')}
				</Button>}
			</div>
			{(note?.readOnly || duplicate) && <div role="alert">{note?.readOnly || t('readOnly')}</div>}
			{stale && <div className="scribe-novel-manage-warning" role="alert">
				<strong>{t('staleForm')}</strong>
				{keys.map(key => (note?.fields[key] ?? '') !== (draft.note?.fields[key] ?? '') &&
					<div key={key}><small>{label(key)} · {t('original')}</small>
						<div className="scribe-novel-version">{factValue(key, note?.fields[key], chapters)}</div>
					</div>)}
				<Button disabled={blocked} size="sm" onClick={() => setDraft({ ...draft, note, chapter, sequence })}>{t('recheck')}</Button>
			</div>}
			{fact && <>
				<div className="scribe-novel-manage-row">
					<small>{t('factHelp')}</small>
					{!fact.id && summary?.trim() &&
						<Button size="sm" disabled={blocked || !!fields.summary?.trim()}
							onClick={() => change('summary', summary)}>{t('factSeed')}</Button>}
				</div>
				{field('summary')}
			</>}
			{chapter && <Passage key={JSON.stringify([chapter.id, chapter.version, fact])} chapter={chapter} disabled={blocked}
				useText={value => change('evidence', value)}/>}
			{fact ? <>
				{field('evidence')}
				{field('knownBy')}
				<WitnessPicker book={book} fields={fields} change={change} disabled={blocked}/>
				{chapter && <FactRange chapter={chapter} chapters={chapters} fields={fields} change={change} disabled={blocked}/>}
				{!valid && <small role="alert">{t('invalidRange')}</small>}
				{field('state')}
				{field('hooks')}
			</> : keys.map(field)}
			{chapter && !ready && <small>{t(fact ? 'factHint' : 'recordHint')}</small>}
			<div className="scribe-novel-manage-row">
				{saved && saved === note?.id && confirmed && <small role="status">{t('saved')}</small>}
				{draft && <Button disabled={busy} variant="ghost" onClick={() => { setDraft(undefined); onDirty(false); }}>
					{t('cancel')}
				</Button>}
				<Button variant="primary" disabled={blocked || stale || !ready || !valid} onClick={save}>
					<Icon name="check"/>{t(author ? 'save' : fact ? 'confirmFact' : 'confirmRecord')}
				</Button>
			</div>
		</>}
	</>;
}
