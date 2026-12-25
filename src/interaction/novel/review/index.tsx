import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { cardBranch, checkedIndexes } from '../../../orchestration/novel/cards';
import { Badge } from '../../../ui/Badge';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { DialogActions, DialogBody, DialogHeading, DialogLayout } from '../../../ui/DialogLayout';
import { DisclosureSummary } from '../../../ui/Disclosure';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { Spinner } from '../../../ui/Spinner';
import { isImeComposing } from '../../composerKeyboard';
import { stepName } from '../text';
import { dateOf, text, titleOf } from './copy';
import { Drafts } from './Drafts';
import { Pin } from './History';
import { canAccept, lockedBranch, receiptState, selectionText, type ActiveReview, type ReviewProps } from './state';
import { Trace } from './Trace';

export { NovelHistory } from './History';
export type { ReviewProps } from './state';

function WritePreview({ preview, busy, checked, onCheck }: Pick<ReviewProps, 'preview' | 'busy'> & {
	checked?: string; onCheck: (digest?: string) => void;
}) {
	if (!preview) return null;
	if (preview.error) return <div role="alert" className="scribe-novel-review-error">{preview.error}</div>;
	return <>
		<details className="scribe-novel-files" open={preview.files.length > 1}>
			<DisclosureSummary>{text('files', { n: preview.files.length })}</DisclosureSummary>
			{preview.files.map((file, index) => <div key={index}>
				<small>{text(file.create ? 'create' : 'update')}</small> {file.path}{file.to && ' → ' + file.to}
			</div>)}
		</details>
		{preview.changed.length > 0 && <div className="scribe-novel-review-warning" role="alert">
			<div>{text('changed')} · {preview.changed.join(' · ')}</div>
			<label>
				<Checkbox checked={checked === preview.digest} disabled={busy}
					onChange={event => onCheck(event.target.checked ? preview.digest : undefined)}/>
				{text('checked')}
			</label>
		</div>}
	</>;
}

function Modal(props: ActiveReview) {
	const { card, book, receipts, busy, onSelect, onStop, onRetry, onAccept, onDiscuss,
		onRevise, onDelete, onUndo, onUpdate, preview } = props;
	const heading = useId();
	const dialog = useRef<HTMLDivElement>(null);
	const [checked, setChecked] = useState<string>();
	const [confirm, setConfirm] = useState<{ type: 'delete' } | { type: 'undo'; commit: string }>();
	const running = card.status === 'running';
	const mode = card.request.mode;
	const bookReview = mode === 'review' && card.request.all;
	const drafts = card.status === 'complete' && !!cardBranch(card)?.rows.length && ['full', 'assist', 'memory'].includes(mode);
	const selected = checkedIndexes(card, receipts);
	const item = selected.length === 1 ? cardBranch(card)?.rows[selected[0]!] : undefined;
	const records = receipts.filter(receipt => receipt.card === card.id);
	const label = mode === 'memory' ? text('confirmMemory') : item && item.op !== 'set'
		? text(item.op) : text('adopt', { n: selected.length });
	const editable = drafts && !lockedBranch(card, receipts) && !card.rejected;
	const title = running ? text('running') : mode === 'review' ? text('readOnly') : text('review');
	const close = () => onSelect(undefined);
	useLayoutEffect(() => {
		const root = dialog.current;
		if (!root) return;
		const previous = root.ownerDocument.activeElement as HTMLElement | null;
		root.focus({ preventScroll: true });
		return () => {
			if (previous?.isConnected) previous.focus?.({ preventScroll: true });
		};
	}, []);
	const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
		if (isImeComposing(event.nativeEvent)) return;
		if (event.key === 'Escape') {
			event.stopPropagation();
			event.preventDefault();
			if (confirm) setConfirm(undefined);
			else close();
		}
		if (event.key === 'Tab') {
			const elements = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
				'button:not(:disabled), textarea:not(:disabled), input:not(:disabled), summary',
			)).filter(element => element.getClientRects().length);
			const end = event.shiftKey ? elements.at(-1) : elements[0];
			const edge = event.shiftKey ? elements[0] : elements.at(-1);
			if (end && (event.target === edge || event.target === event.currentTarget)) {
				event.preventDefault();
				end.focus();
			}
		}
	};
	return <div className="scribe-novel-review" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
		<DialogLayout ref={dialog} className="scribe-novel-dialog" role="dialog" tabIndex={-1}
			aria-modal="true" aria-labelledby={heading} onKeyDown={handleKey}>
			<header className="scribe-novel-review-row">
				{running ? <Spinner/> : <Icon name="sparkles"/>}
				<DialogHeading id={heading}>{title}</DialogHeading>
				<div className="scribe-novel-spacer"/>
				<Pin {...props}/>
				{!running && <IconButton size="sm" variant="ghost" icon="trash-2" disabled={busy}
					aria-label={text('delete')} onClick={() => setConfirm({ type: 'delete' })}/>}
				<IconButton size="sm" variant="ghost" icon="x" aria-label={text('close')} onClick={close}/>
			</header>
			<DialogBody className="scribe-novel-review-scroll">
				<div className="scribe-novel-review-row">
					<strong>{stepName(card.request.step)} / {titleOf(card)}</strong>
					<small>{dateOf(card.started)}</small>
					{card.rejected && <Badge>{text('rejected')}</Badge>}
				</div>
				{card.request.hint && <div className="scribe-novel-passage">{card.request.hint}</div>}
				<Trace {...props}/>
				{!running && card.status !== 'complete' && <div role="alert" className="scribe-novel-review-error">
					{text(card.status)}{card.error && ' · ' + card.error}
				</div>}
				{drafts ? <Drafts {...props}/> : <div className="scribe-novel-answer">{card.text || (running && text('running'))}</div>}
				{bookReview && !running && <p className="scribe-novel-omitted">{text('bookReviewHint')}</p>}
				{editable && selected.length > 0 && <WritePreview preview={preview} busy={busy} checked={checked} onCheck={setChecked}/>}
				{records.map(record => <div key={record.commit} className="scribe-novel-review-row">
					<small>{dateOf(record.at)} · {text('accepted', { n: record.rows.length })}</small>
					<Button size="sm" variant="ghost"
						disabled={Boolean(busy || book.readOnly || record.rows.some(row => receiptState(book, row) !== 'adopted'))}
						onClick={() => setConfirm({ type: 'undo', commit: record.commit })}>
						<Icon name="undo-2"/>{text('undo')}
					</Button>
				</div>)}
				{!running && <div className="scribe-novel-review-row">
					<Button variant="ghost" size="sm" disabled={busy} onClick={() => onRetry(card)}>
						<Icon name="refresh-cw"/>{text('retry')}
					</Button>
					{!bookReview && (drafts || !!card.text) && <Button variant="ghost" size="sm" disabled={busy}
						onClick={() => onDiscuss(card, selectionText(card, receipts))}>
						<Icon name="message-square-plus"/>{text('discuss')}
					</Button>}
					{drafts && <Button variant="ghost" size="sm" disabled={busy}
						onClick={() => onUpdate(card.id, { rejected: !card.rejected })}>
						<Icon name={card.rejected ? 'rotate-ccw' : 'x'}/>{text(card.rejected ? 'restore' : 'reject')}
					</Button>}
				</div>}
			</DialogBody>
			<DialogActions className="scribe-novel-review-actions">
				{confirm ? <>
					<span>{text(confirm.type === 'delete' ? 'deleteHint' : 'undoHint')}</span>
					<Button variant="ghost" onClick={() => setConfirm(undefined)}>{text('cancel')}</Button>
					<Button variant="danger" disabled={busy} onClick={() => {
						if (confirm.type === 'delete') onDelete(card.id);
						else onUndo(confirm.commit);
						setConfirm(undefined);
					}}>{text(confirm.type === 'delete' ? 'delete' : 'undoConfirm')}</Button>
				</> : <>
					<Button variant="ghost" onClick={close}><Icon name="archive"/>{text('collapse')}</Button>
					<div className="scribe-novel-spacer"/>
					{running && <Button variant="danger" onClick={onStop}><Icon name="square"/>{text('stop')}</Button>}
					{!bookReview && !running && card.status === 'complete' && (mode === 'review' || mode === 'discuss') && card.text &&
						<Button variant="primary" disabled={busy || Boolean(book.readOnly)} onClick={() => onRevise(card, card.text)}>
							<Icon name="wand-2"/>{text('revise')}
						</Button>}
					{editable && selected.length > 0 && <Button variant="primary" disabled={!canAccept(props, checked)}
						onClick={() => { if (preview && canAccept(props, checked)) onAccept(card, preview.digest); }}>
						<Icon name="check"/>{label}
					</Button>}
				</>}
			</DialogActions>
		</DialogLayout>
	</div>;
}

export function NovelReview(props: ReviewProps) {
	const { card, book } = props;
	if (!card || card.bookId !== book.id) return null;
	return <Modal key={card.id} {...props} card={card}/>;
}
