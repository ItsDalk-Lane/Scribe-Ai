import { useState } from 'react';
import { novelAfter } from '../../../orchestration/novel/ai/targets';
import type { NovelRow } from '../../../orchestration/novel/ai/types';
import { approvedIndexes, cardBranch, cardValue, checkedIndexes } from '../../../orchestration/novel/cards';
import { Badge } from '../../../ui/Badge';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { DisclosureSummary } from '../../../ui/Disclosure';
import { Icon } from '../../../ui/Icon';
import { Textarea } from '../../../ui/Textarea';
import { fieldName } from '../text';
import { text } from './copy';
import { SceneLinks } from './SceneLinks';
import { lockedBranch, receiptState, type ActiveReview } from './state';

function merged(row: NovelRow, value: string) {
	try { return novelAfter(row, value); }
	catch { return text('invalid'); }
}

function branchName(label: string, index: number) {
	return !label || /^方案 \d+$/u.test(label) ? text('branch', { n: index + 1 }) : label;
}

function Comparison({ card, onUpdate }: ActiveReview) {
	return <div className="scribe-novel-compare">
		{card.alts.map((alt, branch) => <article key={branch}>
			<Button size="sm" aria-pressed={branch === card.branch} onClick={() => onUpdate(card.id, { branch })}>
				{branchName(alt.label, branch)}
			</Button>
			{alt.rows.map((row, index) => <div key={index}>
				<small>{fieldName(row.field)}</small>
				<div className="scribe-novel-passage">{card.edits?.[branch]?.[index] ?? row.value}</div>
			</div>)}
		</article>)}
	</div>;
}

export function Drafts(props: ActiveReview) {
	const { book, card, receipts, onUpdate, onOpen, busy } = props;
	const [compare, setCompare] = useState(false);
	const { branch } = card;
	const alt = cardBranch(card);
	if (!alt) return null;
	const locked = lockedBranch(card, receipts);
	const readOnly = Boolean(locked || busy || card.rejected || book.readOnly || card.status !== 'complete');
	const memory = card.request.mode === 'memory';
	const approved = approvedIndexes(card, receipts);
	const selected = checkedIndexes(card, receipts);
	const taken = receipts.filter(item => item.card === card.id && item.branch === branch).flatMap(item => item.rows);
	const available = alt.rows.map((_, index) => index).filter(index => !approved.has(index));
	const all = selected.length === available.length;
	const change = (indexes: number[]) => {
		const selected = { ...card.selected, [branch]: indexes };
		const choices = card.sceneLinks?.[branch];
		if (!choices?.length) return onUpdate(card.id, { selected });
		const keep = choices.flatMap(choice => {
			if (approved.has(choice.index) || indexes.includes(choice.index)) return [choice];
			if (choice.key !== 'chapters') return [];
			const index = indexes.find(i => alt.rows[i]?.noteId === choice.sceneId);
			return index === undefined ? [] : [{ ...choice, index }];
		});
		onUpdate(card.id, { selected, sceneLinks: { ...card.sceneLinks, [branch]: keep } });
	};
	const edit = (index: number, value: string) => onUpdate(card.id, {
		edits: { ...card.edits, [branch]: { ...card.edits?.[branch], [index]: value } },
	});
	return <>
		{card.alts.length > 1 && <div className="scribe-novel-review-row">
			{card.alts.map((choice, index) => <Button key={index} size="sm" disabled={busy} aria-pressed={branch === index}
				variant={branch === index ? 'primary' : 'ghost'}
				onClick={() => { setCompare(false); onUpdate(card.id, { branch: index }); }}>
				{branchName(choice.label, index)}
			</Button>)}
			<Button size="sm" variant="ghost" onClick={() => setCompare(!compare)}>
				<Icon name="columns-2"/>{text(compare ? 'closeCompare' : 'compare')}
			</Button>
		</div>}
		{compare && <Comparison {...props}/>}
		{locked && <div className="scribe-novel-review-warning">{text('locked')}</div>}
		{memory && <small>{text('memoryHint')}</small>}
		{!memory && !locked && available.length > 1 && <div className="scribe-novel-review-row">
			<strong>{text('selected', { n: selected.length, total: available.length })}</strong>
			<Button size="sm" variant="ghost" disabled={readOnly} onClick={() => change(all ? [] : available)}>
				{text(all ? 'selectNone' : 'selectAll')}
			</Button>
		</div>}
		<div key={branch} className="scribe-novel-drafts">
			{alt.rows.map((row, index) => {
				const current = book.notes.find(item => item.id === row.noteId);
				const receipt = taken.find(item => item.index === index);
				const status = receipt && receiptState(book, receipt);
				const checked = selected.includes(index);
				const value = cardValue(card, index);
				const edited = value !== row.value;
				const original = row.selection?.text || row.before;
				const newItem = !current && row.create;
				const label = card.request.newFact && row.field === 'summary' ? text('fact') : fieldName(row.field);
				const display = current?.path ?? receipt?.path ?? (newItem ? text('newItem') : text('missing'));
				return <article key={index} data-checked={checked} className="scribe-novel-review-item">
					{row.noteId !== alt.rows[index - 1]?.noteId && <div className="scribe-novel-review-row">
						{current ? <Button size="sm" variant="ghost" onClick={() => onOpen(current.id)}>
							<Icon name="file-text"/>{display}<Icon name="arrow-up-right"/>
						</Button> : <small>{display}</small>}
					</div>}
					{card.request.step === 8 && row.kind === 'scene' && row.noteId !== alt.rows[index - 1]?.noteId &&
						<SceneLinks book={book} card={card} sceneId={row.noteId} onUpdate={onUpdate}
							selected={selected} approved={approved} readOnly={readOnly}/>}
					<div className="scribe-novel-review-row">
						<label>
							<Checkbox checked={checked} disabled={readOnly || !!receipt || memory}
								onChange={() => change(checked ? selected.filter(i => i !== index) : [...selected, index].sort((a, b) => a - b))}/>
							<strong>{label}</strong>
						</label>
						{status ? <Badge tone={status === 'adopted' ? 'done' : 'neutral'}>{text(status)}</Badge> :
							<small>{text(newItem ? 'create' : row.op)}</small>}
					</div>
					{original && <details open={alt.rows.length === 1}>
						<DisclosureSummary>{text(row.selection?.text ? 'originalSelection' : 'original')}</DisclosureSummary>
						<div className="scribe-novel-passage">{original}</div>
					</details>}
					{current && current.fields[row.field] !== undefined && (status === 'modified' || !status && current.fields[row.field] !== row.before) &&
						<details><DisclosureSummary>{text('current')}</DisclosureSummary>
							<div className="scribe-novel-passage">{current.fields[row.field]}</div>
						</details>}
					<Textarea aria-label={text('candidate', { field: label })} value={value} readOnly={readOnly || !!receipt}
						rows={2} onChange={event => edit(index, event.target.value)}/>
					{edited && !receipt && <Button size="sm" variant="ghost" disabled={readOnly} onClick={() => edit(index, row.value)}>
						<Icon name="rotate-ccw"/>{text('reset')}
					</Button>}
					{row.op !== 'set' && <details>
						<DisclosureSummary>{text('combined')}</DisclosureSummary>
						<div className="scribe-novel-passage">{merged(row, value)}</div>
					</details>}
				</article>;
			})}
		</div>
	</>;
}
