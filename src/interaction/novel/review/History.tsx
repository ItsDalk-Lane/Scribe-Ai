import { useEffect, useState } from 'react';
import { cardBranch, cardValue, type NovelCard } from '../../../orchestration/novel/cards';
import { focusKey } from '../../../orchestration/novel/model';
import { Badge } from '../../../ui/Badge';
import { Button } from '../../../ui/Button';
import { EmptyState } from '../../../ui/EmptyState';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { fieldName, stepName } from '../text';
import { dateOf, text, titleOf } from './copy';
import { selectionText, visibleCards, type ActiveReview, type ReviewProps } from './state';

function excerpt(card: NovelCard) {
	const row = cardBranch(card)?.rows.findIndex(item => item.field === (card.request.field ?? focusKey[card.request.step]));
	const value = cardValue(card, Math.max(0, row ?? 0)) || card.text || card.error || card.request.hint || text(card.status);
	const line = value.trim().replace(/\s+/gu, ' ');
	return line.length > 96 ? line.slice(0, 96) + '…' : line;
}

export function Pin({ card, onUpdate }: Pick<ActiveReview, 'card' | 'onUpdate'>) {
	return <IconButton size="sm" variant="ghost" aria-label={text(card.pinned ? 'unpin' : 'pin')}
		icon={card.pinned ? 'pin-off' : 'pin'} aria-pressed={!!card.pinned} disabled={card.status === 'running'}
		onClick={() => onUpdate(card.id, { pinned: !card.pinned })}/>;
}

function Ticket({ card, receipts, onSelect, onUpdate, onDiscuss, book, selected }: ActiveReview & { selected: boolean }) {
	const { request } = card;
	const note = request.noteId && book.notes.find(item => item.id === request.noteId);
	const count = receipts.filter(item => item.card === card.id).reduce((sum, item) => sum + item.rows.length, 0);
	const state = card.rejected ? text('rejected') : card.status !== 'complete' ? text(card.status) :
		count ? text('accepted', { n: count }) : card.alts.length ? text('drafts', { n: card.alts.length }) : titleOf(card);
	return <article className="scribe-novel-ticket" data-current={selected} data-rejected={!!card.rejected}>
		<div className="scribe-novel-ticket-row">
			<Icon name={request.mode === 'review' ? 'scan-text' : 'sparkles'}/>
			<strong>{titleOf(card)}</strong>
			<small>{dateOf(card.started)}</small>
			<Pin card={card} onUpdate={onUpdate}/>
		</div>
		<Button variant="ghost" className="scribe-novel-ticket-body" onClick={() => onSelect(card.id)}>
			<small>{[stepName(request.step), note && note.fields.name, request.field && fieldName(request.field)].filter(Boolean).join(' · ')}</small>
			<span>{excerpt(card)}</span>
		</Button>
		<div className="scribe-novel-ticket-row">
			<small>{state}</small>
			{(card.text || card.alts.length > 0) && <IconButton variant="ghost" size="sm" icon="message-square-plus"
				aria-label={text('discuss')} onClick={() => onDiscuss(card, selectionText(card, receipts))}/>}
			<Button size="sm" variant="ghost" onClick={() => onSelect(card.id)}>{text('view')}<Icon name="chevron-right"/></Button>
		</div>
	</article>;
}

export function NovelHistory(props: ReviewProps) {
	const { filter, onFilter, step, book } = props;
	const [pinnedOnly, setPinnedOnly] = useState(false);
	useEffect(() => {
		if (filter.step && !filter.noteId && !filter.field && filter.step !== step) onFilter({ step });
	}, [filter, step, onFilter]);
	const pinned = pinnedOnly && !filter.step && !filter.noteId && !filter.field;
	const current = pinned ? 'pinned' : filter.step ? 'step' : 'all';
	const cards = visibleCards(props, pinned);
	const target = filter.noteId && book.notes.find(note => note.id === filter.noteId);
	return <aside className="scribe-novel-history" aria-label={text('history')}>
		<header className="scribe-novel-ticket-row">
			<Icon name="history"/><strong>{text('history')}</strong><Badge>{cards.length}</Badge>
		</header>
		<div className="scribe-novel-filters">
			{(['all', 'step', 'pinned'] as const).map(option =>
				<Button key={option} size="sm" variant={option === current ? 'default' : 'ghost'}
					aria-pressed={option === current} onClick={() => {
						setPinnedOnly(option === 'pinned');
						onFilter(option === 'step' ? { step } : {});
					}}>{text(option)}</Button>)}
		</div>
		{(filter.noteId || filter.field || filter.step && filter.step !== step) &&
			<div className="scribe-novel-ticket-row">
				<small>{[filter.step && stepName(filter.step), target && (target.fields.name || target.path),
					filter.field && fieldName(filter.field)].filter(Boolean).join(' · ')}</small>
				<IconButton size="sm" variant="ghost" icon="x" aria-label={text('clear')}
					onClick={() => { setPinnedOnly(false); onFilter({}); }}/>
			</div>}
		<div className="scribe-novel-results">
			{cards.length === 0 && <EmptyState as="div" className="scribe-novel-history-empty">
				<Icon name={pinned ? 'pin' : 'files'} size="md"/>
				<strong>{text(pinned ? 'emptyPinned' : 'empty')}</strong>
				<small>{text('beforeAccept')}</small>
			</EmptyState>}
			{cards.map(card => <Ticket key={card.id} {...props} card={card} selected={card.id === props.card?.id}/>)}
		</div>
	</aside>;
}
