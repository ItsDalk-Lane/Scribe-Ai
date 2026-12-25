import { useId } from 'react';
import { notesOf, type NovelBook, type NovelNote } from '../../../orchestration/novel/model';
import { isStoryFact, recordIsCurrent } from '../../../orchestration/novel/records';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { Input } from '../../../ui/Input';
import { Select, SelectOption } from '../../../ui/Select';
import { t } from '../copy';
import { fieldName } from '../text';

/** No selection means the chapter record. An empty selection is a new, unsaved fact. */
export type FactSelection = { id?: string } | undefined;

interface FactPickerProps {
	book: NovelBook;
	chapter: NovelNote;
	selection: FactSelection;
	disabled: boolean;
	pending: boolean;
	onSelect: (value: FactSelection) => void;
}

export function FactPicker({ book, chapter, selection, disabled, pending, onSelect }: FactPickerProps) {
	const facts = notesOf(book, 'memory').filter(item => isStoryFact(item) && item.links.chapters?.includes(chapter.id));
	return <section className="scribe-novel-fact-list" aria-label={t('facts')}>
		<div className="scribe-novel-manage-row">
			<Button disabled={disabled} aria-pressed={!selection} variant={!selection ? 'primary' : 'default'} size="sm"
				onClick={() => onSelect(undefined)}>{t('chapterRecord')}</Button>
			<strong>{t('facts')} · {facts.length}</strong>
			<Button size="sm" disabled={Boolean(disabled || book.readOnly || chapter.readOnly)}
				aria-pressed={!!selection && !selection.id} onClick={() => onSelect({})}>
				<Icon name="plus"/>{t('addFact')}
			</Button>
		</div>
		{facts.length > 0 && <div className="scribe-novel-manage-row scribe-novel-record-tabs">
			{facts.map(item => {
				const active = item.id === selection?.id;
				const confirmed = !pending && recordIsCurrent(book, item);
				const summary = item.fields.summary?.trim() || item.path;
				return <Button key={item.id} size="sm" disabled={disabled} aria-pressed={active}
					variant={active ? 'primary' : 'ghost'} onClick={() => onSelect({ id: item.id })}
					title={[summary, item.fields.when, item.fields.knownBy, item.path].filter(Boolean).join('\n')}>
					<Icon name={confirmed ? 'check-circle' : 'refresh-cw'}/>
					<span>{summary}</span>
					{!confirmed && t('outdated')}
				</Button>;
			})}
		</div>}
	</section>;
}

type Boundary = 'starts' | 'learned' | 'ends';
const defaults = { starts: 'afterChapter', learned: 'atStart', ends: 'noEnd' } as const;

export function factLabel(field: string) {
	switch (field) {
		case 'summary': return t('factText');
		case 'starts': case 'learned': case 'ends': case 'when': return t(field);
		default: return fieldName(field);
	}
}

export function factValue(field: string, value: string | undefined, chapters: NovelNote[]) {
	if (field !== 'starts' && field !== 'learned' && field !== 'ends') return value || '—';
	if (!value) return t(defaults[field]);
	const chapter = chapters.find(note => note.id === value);
	return chapter?.fields.name || chapter?.path || t('missingBoundary');
}

interface FactFieldsProps {
	fields: Record<string, string>;
	change: (field: string, value: string) => void;
	disabled: boolean;
}

export function FactRange({ fields, change, disabled, chapter, chapters }: FactFieldsProps & {
	chapter: NovelNote; chapters: NovelNote[];
}) {
	const id = useId();
	const sourceIndex = chapters.findIndex(item => item.id === chapter.id);
	const start = Math.max(sourceIndex + 1, chapters.findIndex(item => item.id === fields.starts));
	const learned = Math.max(start, chapters.findIndex(item => item.id === fields.learned));
	const first = { starts: sourceIndex + 1, learned: start, ends: learned + 1 };
	return <>
		<label>{t('when')}
			<Input value={fields.when ?? ''} placeholder={t('whenHint')} disabled={disabled}
				onChange={event => change('when', event.target.value)}/>
		</label>
		<div className="scribe-novel-fact-range">
			{(['starts', 'learned', 'ends'] as Boundary[]).map(key => {
				const value = fields[key] ?? '';
				return <div key={key}>
					<label id={id + key}>{t(key)}</label>
					<Select aria-labelledby={id + key} value={value} disabled={disabled}
						onValueChange={next => { if (next !== null) change(key, next); }}>
						<SelectOption value="">{t(defaults[key])}</SelectOption>
						{value && !chapters.some(item => item.id === value) &&
							<SelectOption disabled value={value}>{t('missingBoundary')}</SelectOption>}
						{chapters.map((item, index) => <SelectOption key={item.id} value={item.id}
							description={item.path} disabled={index < first[key] || !!item.readOnly}>
							{String(index + 1) + ' · ' + (item.fields.name || item.path)}
						</SelectOption>)}
					</Select>
				</div>;
			})}
		</div>
		<small>{t('rangeHelp')}</small>
	</>;
}

export function WitnessPicker({ book, fields, disabled, change }: FactFieldsProps & { book: NovelBook }) {
	const people = notesOf(book, 'person');
	const counts = new Map<string, number>();
	for (const { fields: { name } } of people) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
	const selected = new Set((fields.knownBy ?? '').split(/[、，,；;\n]/u).map(name => name.trim()).filter(Boolean));
	return <>
		{people.length > 0 && <Select size="sm" value="" disabled={disabled} aria-label={t('addWitness')}
			onValueChange={next => {
				if (!next) return;
				selected.delete('未明确');
				selected.add(next);
				change('knownBy', Array.from(selected).join('、'));
			}}>
			<SelectOption value="" disabled>{t('addWitness')}</SelectOption>
			{people.map(item => {
				const name = item.fields.name;
				const value = name && counts.get(name) === 1 ? name : item.id;
				return <SelectOption key={item.id} value={value} description={item.path}
					disabled={!!item.readOnly || selected.has(value) || selected.has(item.id)}>
					{name || item.path}
				</SelectOption>;
			})}
		</Select>}
		<small>{t('witnessHelp')}</small>
	</>;
}
