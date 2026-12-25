import {
	cardBranch, cardValue, checkedIndexes, type AdoptionPreview, type CardEdits, type HistoryFilter, type NovelCard, type Receipt,
} from '../../../orchestration/novel/cards';
import { novelFingerprint } from '../../../orchestration/novel/format/schema';
import type { NovelBook, NovelStep } from '../../../orchestration/novel/model';

export interface ReviewProps {
	book: NovelBook;
	step: NovelStep;
	noteId?: string;
	cards: NovelCard[];
	card?: NovelCard;
	receipts: Receipt[];
	filter: HistoryFilter;
	preview?: AdoptionPreview;
	busy?: boolean;
	onFilter: (filter: HistoryFilter) => void;
	onSelect: (id?: string) => void;
	onUpdate: (id: string, edits: CardEdits) => void;
	onAccept: (card: NovelCard, digest: string) => void;
	onRetry: (card: NovelCard) => void;
	onDiscuss: (card: NovelCard, text: string) => void;
	onRevise: (card: NovelCard, text: string) => void;
	onDelete: (id: string) => void;
	onStop: () => void;
	onOpen: (id: string) => void;
	onUndo: (commit: string) => void;
}

export type ActiveReview = ReviewProps & { card: NovelCard };

export function visibleCards({ cards, book, filter }: Pick<ReviewProps, 'cards' | 'book' | 'filter'>, pinned: boolean) {
	const matches = (id?: string, key?: string) =>
		(!filter.noteId || filter.noteId === id) && (!filter.field || filter.field === key);
	return cards.filter(card => card.bookId === book.id && (!pinned || card.pinned)
		&& (!filter.step || card.request.step === filter.step)
		&& (matches(card.request.noteId, card.request.field)
			|| card.alts.some(alt => alt.rows.some(row => matches(row.noteId, row.field)))))
		.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.started - a.started);
}

export function receiptState(book: NovelBook, accepted: Receipt['rows'][number]) {
	const note = book.notes.find(item => item.id === accepted.id);
	if (!note) return 'missing';
	return novelFingerprint(note.fields[accepted.field] ?? '') === accepted.hash ? 'adopted' : 'modified';
}

export function selectionText(card: NovelCard, receipts: Receipt[]) {
	const selected = new Set(checkedIndexes(card, receipts));
	return cardBranch(card)?.rows.flatMap((row, index) => !selected.size || selected.has(index)
		? [row.label + '\n' + cardValue(card, index)] : []).join('\n\n') || card.text;
}

export function lockedBranch(card: NovelCard, receipts: Receipt[]) {
	return receipts.some(receipt => receipt.card === card.id && receipt.branch !== card.branch);
}

/** The final file plan, including the version of any changed source, is what the author approves. */
export function canAccept({ book, busy, card, preview, receipts }: ActiveReview, reviewedDigest?: string) {
	if (book.readOnly || busy || card.bookId !== book.id || !preview?.digest || preview.error || !preview.files.length) return false;
	if (card.status !== 'complete' || card.rejected || lockedBranch(card, receipts)) return false;
	if (!['full', 'assist', 'memory'].includes(card.request.mode)) return false;
	const indexes = checkedIndexes(card, receipts);
	if (!indexes.length || indexes.some(index => !cardValue(card, index).trim())) return false;
	return !preview.changed.length || preview.digest === reviewedDigest;
}
