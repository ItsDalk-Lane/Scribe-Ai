import { useMemo } from 'react';
import type { NovelCard, Receipt } from '../../../orchestration/novel/cards';
import { novelFingerprint } from '../../../orchestration/novel/format/schema';
import type { NovelBook, NovelNote } from '../../../orchestration/novel/model';
import { memoryKeys, recordIsCurrent } from '../../../orchestration/novel/records';
import { Button } from '../../../ui/Button';
import { DisclosureSummary } from '../../../ui/Disclosure';
import { Icon } from '../../../ui/Icon';
import { t } from '../copy';
import { fieldName } from '../text';
import type { FormProps } from './actions';

interface Target {
	note?: NovelNote;
	path: string;
	fields: Map<string, { at: number; modified: boolean }>;
}

interface Origin {
	id: string;
	note?: NovelNote;
	chapter?: NovelNote;
	reason: 'absentSource' | 'orphanRecord' | 'outdated' | 'sourceChanged';
	label: string;
	targets: Map<string, Target>;
}

/** Only retained receipts prove a write. Do not treat every candidate as a downstream edit. */
export function impactRows(book: NovelBook, cards: readonly NovelCard[], receipts: readonly Receipt[]) {
	const notes = new Map(book.notes.map(note => [note.id, note]));
	const origins = new Map<string, Origin>();
	const byId = new Map(cards.filter(card => card.bookId === book.id).map(card => [card.id, card]));
	const missingRecords = new Set<string>();
	const stale = new Set<string>();
	const hashes = new Map<string, string>();
	for (const note of notes.values()) {
		if (note.kind !== 'memory') continue;
		const chapter = notes.get(note.links.chapters?.[0] ?? '');
		if (!chapter || chapter.kind !== 'chapter') {
			missingRecords.add(note.id);
			origins.set(note.id, { id: note.id, note, label: note.path, reason: 'orphanRecord', targets: new Map() });
		}
		if (!recordIsCurrent(book, note)) stale.add(note.id);
	}
	for (const receipt of receipts) {
		const card = byId.get(receipt.card);
		if (!card) continue;
		const seen = new Set(receipt.rows.map(row => row.id));
		for (const source of card.sources) {
			const id = source.noteId;
			// A note used as its own rewrite target necessarily has a new version after adoption.
			if (!id || seen.has(id)) continue;
			const note = notes.get(id);
			if (note && note.version === source.version && !stale.has(id)) continue;
			seen.add(id);
			if (!note && (source.source === 'memory' || memoryKeys.some(field => field === source.field))) missingRecords.add(id);
			const origin: Origin = origins.get(id) ?? {
				id, note, label: note?.path ?? source.label, targets: new Map(),
				chapter: note?.kind === 'memory' ? notes.get(note.links.chapters?.[0] ?? '') : undefined,
				reason: !note ? 'absentSource' : stale.has(id) ? 'outdated' : 'sourceChanged',
			};
			origins.set(id, origin);
			for (const row of receipt.rows) {
				const current = notes.get(row.id);
				const target: Target = origin.targets.get(row.id) ?? {
					note: current, path: current?.path ?? row.path, fields: new Map(),
				};
				const previous = target.fields.get(row.field);
				if (previous && previous.at >= receipt.at) continue;
				const key = JSON.stringify([row.id, row.field]);
				if (current && !hashes.has(key)) hashes.set(key, novelFingerprint(current.fields[row.field] ?? ''));
				const modified = !!current && hashes.get(key) !== row.hash;
				target.fields.set(row.field, { at: receipt.at, modified });
				origin.targets.set(row.id, target);
			}
		}
	}
	return { origins: Array.from(origins.values()), missingRecords };
}

type Props = Pick<FormProps, 'desk' | 'busy' | 'onOpen' | 'panel'> & { source?: NovelNote };

export function Impact({ desk, busy, onOpen, panel, source }: Props) {
	const { book, state: { cards }, journal: { data: { accepted } } } = desk;
	const { origins, missingRecords } = useMemo(() => impactRows(book, cards, accepted), [book, cards, accepted]);
	const rows = origins.filter(item => panel === 'files' || item.id === source?.id || panel === 'records' && missingRecords.has(item.id));
	if (!rows.length) return null;
	const path = (note: NovelNote | undefined, fallback: string) => note ?
		<Button size="sm" variant="ghost" disabled={busy} onClick={() => onOpen(note.id)}>
			{note.path}<Icon name="arrow-up-right"/>
		</Button> : <span>{fallback}</span>;
	return <details className="scribe-novel-impact">
		<DisclosureSummary>{t('impact')} · {rows.length}
			{panel !== 'author' && missingRecords.size > 0 &&
				<small>{t('missingOrigins')} · {missingRecords.size}</small>}
		</DisclosureSummary>
		<small>{t('impactHelp')}</small>
		{rows.map(item => <section key={item.id} className="scribe-novel-management-entry">
			<div className="scribe-novel-manage-row">
				<strong>{t(item.reason)}</strong>{path(item.note, item.label)}
			</div>
			{item.chapter && <div className="scribe-novel-manage-row">
				<small>{t('originChapter')}</small>{path(item.chapter, '')}
			</div>}
			{!item.note && <small>{item.id}</small>}
			{Array.from(item.targets, ([id, target]) => <div key={id} className="scribe-novel-manage-row scribe-novel-file">
				<Icon name="corner-down-right"/>{path(target.note, target.path)}
				{!target.note ? <small>{t('absentTarget')}</small> :
					Array.from(target.fields, ([field, state]) => <small key={field}>
						{fieldName(field)} · {t(state.modified ? 'changedAfter' : 'unchangedAfter')}
					</small>)}
			</div>)}
		</section>)}
	</details>;
}
