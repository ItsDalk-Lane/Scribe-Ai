import { useEffect, useState } from 'react';
import type { Checkpoint, Change } from '../../../orchestration/novel/journal';
import type { Snapshot } from '../../../orchestration/novel/library';
import { Badge } from '../../../ui/Badge';
import { Button } from '../../../ui/Button';
import { DisclosureSummary } from '../../../ui/Disclosure';
import { EmptyState } from '../../../ui/EmptyState';
import { Icon } from '../../../ui/Icon';
import { t } from '../copy';
import { fieldName } from '../text';
import type { FormProps } from './actions';

function ChangeList({ changes, stages }: { changes: Change[]; stages?: Checkpoint[] }) {
	return <div className="scribe-novel-change-list">
		{changes.map((item, index) => {
			const stage = stages?.[index];
			return <div key={item.path}>
				{stage && <Badge tone={stage === 'conflict' ? 'error' : stage === 'after' ? 'done' : 'neutral'}>
					{t(stage === 'conflict' ? 'changed' : stage)}
				</Badge>}
				<span>{item.path}{item.to && ' → ' + item.to}</span>
			</div>;
		})}
	</div>;
}

export function Journal({ desk, busy, run, onClose }: FormProps) {
	const { recent } = desk.journal.data;
	const [undo, setUndo] = useState<string>();
	const [clear, setClear] = useState(false);
	const running = desk.state.cards.some(card => card.status === 'running');
	return <>
		<small>{t('undoHelp')}</small>
		{recent.length === 0 && <EmptyState>{t('noChanges')}</EmptyState>}
		{recent.map(batch => <section className="scribe-novel-management-entry" key={batch.id}>
			<div className="scribe-novel-manage-row">
				<strong>{batch.label}</strong>
				<small>{new Date(batch.at).toLocaleString()}</small>
				{!batch.undoOf && undo !== batch.id && <Button size="sm" disabled={busy || !!desk.book.readOnly || clear}
					onClick={() => setUndo(batch.id)}><Icon name="undo-2"/>{t('undo')}</Button>}
			</div>
			<ChangeList changes={batch.changes}/>
			{undo === batch.id && <div className="scribe-novel-manage-row">
				<Button size="sm" variant="ghost" disabled={busy} onClick={() => setUndo(undefined)}>{t('cancel')}</Button>
				<Button size="sm" variant="primary" disabled={busy} onClick={() => run(() => desk.undo(batch.id), () => setUndo(undefined))}>
					{t('confirm')} · {t('undo')}
				</Button>
			</div>}
		</section>)}
		{clear ? <>
			<div role="alert" className="scribe-novel-manage-warning">{t('clearHelp')}</div>
			<div className="scribe-novel-manage-row">
				<Button variant="ghost" disabled={busy} onClick={() => setClear(false)}>{t('cancel')}</Button>
				<Button variant="danger" disabled={busy || running} onClick={() => run(() => desk.clearHistory(), onClose)}>
					{t('confirm')} · {t('clear')}
				</Button>
			</div>
		</> : <Button variant="danger" disabled={busy || running} onClick={() => { setUndo(undefined); setClear(true); }}>
			<Icon name="trash-2"/>{t('clear')}
		</Button>}
	</>;
}

export function Recovery({ desk, busy, run, onClose }: FormProps) {
	const { pending } = desk.journal.data;
	const [stages, setStages] = useState<Checkpoint[]>();
	const [attempt, setAttempt] = useState(0);
	const [keep, setKeep] = useState(false);
	useEffect(() => {
		let mounted = true;
		void desk.journal.checkpoints().then(result => {
			if (mounted) setStages(result);
		}, error => { if (mounted) desk.report(error); });
		return () => { mounted = false; };
	}, [attempt, pending, desk]);
	if (!pending) return <EmptyState>{t('noChanges')}</EmptyState>;
	return <>
		<strong>{pending.label}</strong>
		<small>{t('keepHelp')}</small>
		<ChangeList changes={pending.changes} stages={stages}/>
		<div className="scribe-novel-manage-row">
			{keep ? <>
				<Button variant="ghost" disabled={busy} onClick={() => setKeep(false)}>{t('cancel')}</Button>
				<Button variant="danger" disabled={busy} onClick={() => run(() => desk.resolvePending('keep'), onClose)}>
					{t('confirm')} · {t('keep')}
				</Button>
			</> : <>
				<Button variant="ghost" disabled={busy} onClick={() => { setStages(undefined); setAttempt(attempt + 1); }}>
					<Icon name="refresh-cw"/>{t('refresh')}
				</Button>
				<Button disabled={busy || !stages} onClick={() => setKeep(true)}>{t('keep')}</Button>
				<Button variant="primary" disabled={busy || !stages || stages.includes('conflict')}
					onClick={() => run(() => desk.resolvePending('resume'), onClose)}>{t('resume')}</Button>
			</>}
		</div>
	</>;
}

export function Conflict({ desk, busy, run, onClose }: FormProps) {
	const [confirm, setConfirm] = useState<{ action: 'discard' | 'replace'; seen: Snapshot; drafts: typeof desk.pendingDrafts }>();
	const review = desk.base;
	const drafts = desk.pendingDrafts;
	const canWrite = !review.book.readOnly && drafts.every(draft => review.book.notes.some(note => note.id === draft.id && !note.readOnly));
	if (!drafts.length) return <EmptyState>{t('noChanges')}</EmptyState>;
	return <>
		<small>{t('allDrafts')}</small>
		{drafts.map(draft => {
			const note = review.book.notes.find(n => n.id === draft.id);
			const current = note?.fields[draft.field] ?? '';
			return <section className="scribe-novel-management-entry" key={JSON.stringify([draft.id, draft.field])}>
				<strong>{fieldName(draft.field)} · {note?.path ?? draft.id}</strong>
				{!note && <div role="alert">{t('noteGone')}</div>}
				{current !== draft.before && <details>
					<DisclosureSummary>{t('originalDraft')}</DisclosureSummary>
					<div className="scribe-novel-version">{draft.before}</div>
				</details>}
				<div className="scribe-novel-version-pair">
					<div><small>{t('original')}</small><div className="scribe-novel-version">{current}</div></div>
					<div><small>{t('local')}</small><div className="scribe-novel-version">{draft.value}</div></div>
				</div>
			</section>;
		})}
		<div className="scribe-novel-manage-row">
			{confirm && confirm.drafts === drafts && confirm.seen === review ? <>
				<Button variant="ghost" disabled={busy} onClick={() => setConfirm(undefined)}>{t('cancel')}</Button>
				<Button variant="danger" disabled={busy} onClick={() =>
					run(() => desk.resolveDraft(confirm.action, confirm.seen), onClose)}>
					{t('confirm')} · {t(confirm.action === 'discard' ? 'discard' : 'useDraft')}
				</Button>
			</> : <>
				<Button variant="ghost" disabled={busy} onClick={() => setConfirm({ action: 'discard', seen: review, drafts })}>
					{t('discard')}
				</Button>
				<Button disabled={busy || !canWrite} onClick={() => setConfirm({ action: 'replace', seen: review, drafts })}>
					{t('useDraft')}
				</Button>
				<Button variant="primary" disabled={busy || !canWrite} onClick={() => run(() => desk.resolveDraft('retry'), onClose)}>
					{t('retry')}
				</Button>
			</>}
		</div>
	</>;
}
