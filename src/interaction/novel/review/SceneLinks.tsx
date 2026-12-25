import { useState } from 'react';
import {
	cardBranch, cardValue, sceneReference, sceneRelations, sceneTarget, type SceneChoice, type SceneRelation,
} from '../../../orchestration/novel/cards';
import type { NovelNote } from '../../../orchestration/novel/model';
import { Button } from '../../../ui/Button';
import { DisclosureSummary } from '../../../ui/Disclosure';
import { Icon } from '../../../ui/Icon';
import { Input } from '../../../ui/Input';
import { fieldName } from '../text';
import { text } from './copy';
import type { ActiveReview } from './state';

type PickProps = Pick<ActiveReview, 'book'> & {
	relation: SceneRelation;
	scene?: NovelNote;
	choice?: SceneChoice;
	partial: boolean;
	unbinding: boolean;
	onChange: (targets?: SceneChoice['targets']) => void;
};

function Pick({book, relation, scene, choice, partial, unbinding, onChange}: PickProps) {
	const [query, setQuery] = useState('');
	const targets = choice?.targets ?? [];
	const options = book.notes.filter(n => sceneTarget(relation, n)).sort((a, b) => a.order - b.order);
	const stale = choice && (scene?.version !== choice.version || scene?.path !== choice.path || targets.some(t =>
		!options.some(n => n.id === t.id && n.version === t.version && n.path === t.path && !n.readOnly)));
	const current = scene?.links[relation] ?? [];
	const chapters = relation === 'chapters';
	const multi = chapters || relation === 'cast';
	const label = text('bindField', {field: fieldName(relation)});
	const names = new Set<string>(), duplicates = new Set<string>();
	for (const item of options) {
		const name = item.fields.name ?? '';
		if (names.has(name)) duplicates.add(name);
		names.add(name);
	}
	const term = options.length > 8 ? query.trim().toLocaleLowerCase() : '';
	const matches = options.filter(n => (n.fields.name + ' ' + n.path).toLocaleLowerCase().includes(term));
	return <section className="scribe-novel-review-item" role="group" aria-label={label}>
		<div className="scribe-novel-review-row">
			<strong>{fieldName(relation)}</strong>
			{choice && <Button variant="ghost" size="sm" onClick={() => onChange()}>{text('bindClear')}</Button>}
		</div>
		{!!current.length && <small>{text('bindExisting')} · {current.map(id => options.find(n => n.id === id)?.path ?? id).join('、')}</small>}
		{stale ? <div className="scribe-novel-review-error">{text('bindStale')}</div> : <>
			{unbinding && <div className="scribe-novel-review-row">
				{!choice && <span>{text('bindWarning')}</span>}
				<Button size="sm" variant="ghost" aria-pressed={!!choice && !targets.length}
					onClick={() => onChange([])}>{text('bindPlain')}</Button>
			</div>}
			{partial ? <small>{text('bindPartial')}</small> : <>
				{options.length > 8 && <Input size="sm" type="search" value={query} placeholder={text('bindSearch')}
					aria-label={label} onChange={event => setQuery(event.target.value)}/>}
				<div className="scribe-novel-review-row">
					{!matches.length && <small>{text('bindNone')}</small>}
					{matches.map(note => {
						const linked = chapters && current.includes(note.id);
						const active = targets.some(target => target.id === note.id);
						const name = note.fields.name || note.path;
						return <Button variant="ghost" size="sm" key={note.id} title={note.path}
							aria-pressed={active || linked} disabled={linked || !!note.readOnly}
							onClick={() => {
								const next = active ? targets.filter(t => t.id !== note.id) : [...(multi ? targets : []), sceneReference(note)];
								onChange(next.length ? next : undefined);
							}}>
							<Icon name={active || linked ? 'check' : 'plus'}/>{duplicates.has(name) ? note.path : name}
						</Button>;
					})}
				</div>
			</>}
		</>}
	</section>;
}

type Props = Pick<ActiveReview, 'book' | 'card' | 'onUpdate'> & {
	sceneId: string; selected: number[]; approved: Set<number>; readOnly: boolean;
};

export function SceneLinks({book, card, onUpdate, sceneId, selected, approved, readOnly}: Props) {
	const [open, setOpen] = useState(false);
	const {branch} = card;
	const rows = cardBranch(card)!.rows;
	const scene = book.notes.find(n => n.id === sceneId);
	const indexes = selected.filter(i => rows[i]?.noteId === sceneId);
	const choices = card.sceneLinks?.[branch] ?? [];
	const relevant = choices.filter(c => c.sceneId === sceneId && (indexes.includes(c.index) || approved.has(c.index)));
	if (!indexes.length && !relevant.length) return null;
	const name = rows.findIndex(row => row.noteId === sceneId && row.field === 'name');
	const title = indexes.includes(name) ? cardValue(card, name) : scene?.fields.name;
	const missing = !scene && !indexes.includes(name);
	return <>
		{!readOnly && !!indexes.length && <details onToggle={event => setOpen(event.currentTarget.open)}>
			<DisclosureSummary><Icon name="link"/>{text('bindScene')}{title ? ' · ' + title : ''}</DisclosureSummary>
			{missing ? <small>{text('bindName')}</small> : open && <>
				<p>{text('bindHelp')}</p>
				{sceneRelations.map(key => {
					const index = key === 'chapters' ? indexes[0] : indexes.find(i => rows[i]?.field === key);
					if (index === undefined) return null;
					const row = rows[index]!;
					const choice = relevant.find(c => c.key === key && indexes.includes(c.index));
					const partial = key !== 'chapters' && row.op !== 'set';
					const unbinding = key !== 'chapters' && !!scene?.links[key]?.length && (partial || cardValue(card, index) !== row.before);
					return <Pick key={key} book={book} scene={scene} relation={key} choice={choice}
						partial={partial} unbinding={unbinding} onChange={targets => {
							const next = choices.filter(c => c !== choice);
							if (targets) next.push({sceneId, index, key, path: scene?.path, version: scene?.version, targets});
							onUpdate(card.id, {sceneLinks: {...card.sceneLinks, [branch]: next}});
						}}/>;
				})}
			</>}
		</details>}
		{!!relevant.length && <div className="scribe-novel-passage">
			{relevant.map(({key, index, targets}) => <div key={key + index}>
				<small>{text(approved.has(index) ? 'adopted' : 'bindPreview')} · {fieldName(key)}</small>
				<div>{key === 'chapters' && '+ '}{targets.length ? targets.map(t => t.name).join('、') : text('bindPlain')}</div>
				{targets.map(target => <div key={target.id}><small>{target.path}</small></div>)}
			</div>)}
		</div>}
	</>;
}
