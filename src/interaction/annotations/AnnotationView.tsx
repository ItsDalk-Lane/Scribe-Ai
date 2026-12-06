import { ItemView, Modal, Notice, type WorkspaceLeaf } from 'obsidian';
import { useState, type ReactNode } from 'react';
import type ScribeAiPlugin from '../../main';
import { annotationTime, type Annotation, type AnnotationKind } from '../../orchestration/annotations/model';
import { annotationDisplays, normalizeAnnotationDisplay, type AnnotationDisplay } from '../../orchestration/annotations/settings';
import { annotationIconName } from '../../ui/AnnotationCard';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Input } from '../../ui/Input';
import { createHostContentRoot } from '../../ui/host/createHostContentRoot';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { confirmAction } from '../ConfirmModal';
import { tr } from '../locales/translate';
import { uiText } from '../uiText';
import { annotationTarget, missingAnnotation, useAnnotationCatalog, type AnnotationEntry } from './catalog';
import { openAnnotation } from './navigation';
import { assignAnnotationNote } from './orphans';
import { annotationErrorText, annotationKindLabel } from './overlays';

export const ANNOTATION_VIEW = 'scribe-annotations';
export const ANNOTATION_VIEW_ICON = 'pencil';

const noteName = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/iu, '');
const quoteOf = (record: Annotation) => record.plain || record.original;
const formats = { gallery: 'layout-grid', list: 'list', table: 'table-2' } as const;

function byNote(entries: readonly AnnotationEntry[]) {
	const groups = new Map<string, AnnotationEntry[]>();
	for (const entry of entries) {
		const { path } = entry.record;
		const group = groups.get(path);
		if (group) group.push(entry);
		else groups.set(path, [entry]);
	}
	return [...groups].sort(([left], [right]) => noteName(left).localeCompare(noteName(right)) || left.localeCompare(right));
}

function AnnotationType({ kind }: { kind: AnnotationKind }) {
	return <span className="scribe-annotations-type" data-kind={kind}><Icon name={annotationIconName[kind]} size="sm" />{annotationKindLabel(kind)}</span>;
}

function AnnotationQuote({ entry, onOpen }: { entry: AnnotationEntry; onOpen: (record: Annotation) => void }) {
	const quote = quoteOf(entry.record);
	if (entry.status === 'located') return <Button variant="ghost" className="scribe-annotations-quote" onClick={() => onOpen(entry.record)}
		aria-label={tr('annotations-open-quote', { quote })}><span>{quote}</span><Icon name="arrow-up-right" size="sm" /></Button>;
	const label = entry.status === 'missing-note' ? 'annotations-note-missing'
		: entry.status === 'missing-text' ? 'annotation-original-lost' : 'annotations-source-unavailable';
	return <><blockquote className="scribe-annotations-static-quote">{quote}</blockquote><p className="scribe-annotations-lost">{tr(label)}</p></>;
}

function RemoveAnnotation({ record, onRemove }: { record: Annotation; onRemove: (record: Annotation) => void }) {
	const text = tr('annotations-delete-one', { kind: annotationKindLabel(record.kind) });
	return <IconButton icon="trash-2" variant="ghost" size="sm" aria-label={text} title={text} onClick={() => onRemove(record)} />;
}

function AnnotationRows({ rows, display, renderQuote, renderActions }: {
	rows: AnnotationEntry[];
	display: AnnotationDisplay;
	renderQuote: (entry: AnnotationEntry) => ReactNode;
	renderActions: (entry: AnnotationEntry) => ReactNode;
}) {
	rows.sort((left, right) => (left.status === 'located' ? left.from : left.record.from) - (right.status === 'located' ? right.from : right.record.from)
		|| left.record.createdAt - right.record.createdAt);
	if (display === 'table') return <div className="scribe-annotations-table-scroll" tabIndex={0} aria-label={tr('annotations-view-table')}>
		<table className="scribe-annotations-table">
			<thead><tr>
				<th scope="col">{tr('annotation-original')}</th><th scope="col">{tr('annotations-content')}</th>
				<th scope="col">{tr('annotations-type-filter')}</th><th scope="col">{tr('annotations-created')}</th><th scope="col">{tr('annotations-actions')}</th>
			</tr></thead>
			<tbody>{rows.map(entry => <tr key={entry.record.id}>
				<td>{renderQuote(entry)}</td><td className="scribe-annotation-card-body">{entry.record.body}</td>
				<td><AnnotationType kind={entry.record.kind} /></td><td><time>{annotationTime(entry.record.createdAt)}</time></td>
				<td><div className="scribe-annotations-row-actions">{renderActions(entry)}</div></td>
			</tr>)}</tbody>
		</table>
	</div>;
	return <ul className="scribe-annotations-cards" data-display={display}>{rows.map(entry => <li key={entry.record.id}>
		<div className="scribe-annotations-card-meta">
			<AnnotationType kind={entry.record.kind} />
			<time>{annotationTime(entry.record.createdAt)}</time>
			<div className="scribe-annotations-row-actions">{renderActions(entry)}</div>
		</div>
		{renderQuote(entry)}
		<div className="scribe-annotation-card-body">{entry.record.body}</div>
	</li>)}</ul>;
}

interface AnnotationIndexProps {
	entries: readonly AnnotationEntry[];
	display: AnnotationDisplay;
	onDisplay: (display: AnnotationDisplay) => void;
	onOpen: (record: Annotation) => void;
	onRemove: (record: Annotation) => void;
	onRemoveNote: (path: string) => void;
	onAssign: (path: string) => void;
}

export function AnnotationIndex({ entries, display, onDisplay, onOpen, onRemove, onRemoveNote, onAssign }: AnnotationIndexProps) {
	const [query, setQuery] = useState('');
	const [kind, setKind] = useState<AnnotationKind>();
	const [selection, setSelection] = useState<{ missing: boolean; path?: string }>({ missing: false });
	const [relatedKey, setRelatedKey] = useState<string>();
	const search = query.trim().toLocaleLowerCase();
	const filtered = entries.filter(({ record }) => (!kind || record.kind === kind) && (!search
		|| [record.path, record.body, record.original, record.quote].some(text => text.toLocaleLowerCase().includes(search))));
	const existing = filtered.filter(entry => !missingAnnotation(entry));
	const missing = filtered.filter(missingAnnotation);
	const existingGroups = byNote(existing);
	const missingGroups = byNote(missing);
	const groups = (selection.missing ? missingGroups : existingGroups).filter(([path]) => !selection.path || selection.path === path);
	const targets = new Map<string, AnnotationEntry[]>();
	for (const entry of entries) {
		const key = annotationTarget(entry);
		if (!key) continue;
		const group = targets.get(key);
		if (group) group.push(entry);
		else targets.set(key, [entry]);
	}
	const related = relatedKey ? targets.get(relatedKey) ?? [] : [];
	const relatedSource = related.length > 1 ? related[0] : undefined;
	const renderQuote = (entry: AnnotationEntry) => <AnnotationQuote entry={entry} onOpen={onOpen} />;

	function select(missing: boolean, path?: string) {
		setSelection({ missing, path });
		setRelatedKey(undefined);
	}

	const renderNotes = (groups: ReturnType<typeof byNote>, missing: boolean) => groups.map(([path, rows]) => {
		const remove = tr('annotations-delete-note', { note: noteName(path) });
		return <div className="scribe-annotations-note-row" key={path}>
			<Button variant="ghost" size="sm" title={path} aria-current={(selection.missing === missing && selection.path === path) || undefined}
				onClick={() => select(missing, path)}><Icon name="file-text" size="sm" /><bdi>{noteName(path)}</bdi><small>{rows.length}</small></Button>
			<IconButton icon="trash-2" variant="ghost" size="sm" aria-label={remove} title={remove} onClick={() => onRemoveNote(path)} />
		</div>;
	});

	function renderActions(entry: AnnotationEntry) {
		const key = annotationTarget(entry);
		const count = key ? targets.get(key)?.length ?? 0 : 0;
		return <>
			{count > 1 && <Button size="sm" variant="ghost" aria-pressed={key === relatedKey}
				onClick={() => setRelatedKey(key === relatedKey ? undefined : key)}>
				<Icon name="link-2" size="sm" />{tr('annotations-related-count', { count })}
			</Button>}
			<RemoveAnnotation record={entry.record} onRemove={onRemove} />
		</>;
	}

	return <>
		<div className="scribe-annotations-toolbar">
			<Input type="search" value={query} placeholder={tr('annotations-search')} aria-label={tr('annotations-search')}
				onChange={event => setQuery(event.target.value)} />
			<div className="scribe-annotations-filters" role="group" aria-label={tr('annotations-type-filter')}>
				{([undefined, 'comment', 'remark'] as const).map(type => <Button key={type ?? 'all'} size="sm"
					variant={kind === type ? 'default' : 'ghost'} aria-pressed={kind === type} onClick={() => setKind(type)}>
					{type && <Icon name={annotationIconName[type]} size="sm" />}
					{type ? annotationKindLabel(type) : tr('annotations-all')}
				</Button>)}
			</div>
		</div>
		<div className="scribe-annotations-layout">
			<nav className="scribe-annotations-notes" aria-label={tr('annotations-notes')}>
				<Button variant="ghost" size="sm" aria-current={(!selection.missing && !selection.path) || undefined} onClick={() => select(false)}>
					<Icon name="library" size="sm" /><span>{tr('annotations-all-notes')}</span><small>{existing.length}</small>
				</Button>
				{renderNotes(existingGroups, false)}
				<div className="scribe-annotations-missing-group">
					<Button variant="ghost" size="sm" aria-current={(selection.missing && !selection.path) || undefined} onClick={() => select(true)}>
						<Icon name="circle-alert" size="sm" /><span>{tr('annotations-missing-targets')}</span><small>{missing.length}</small>
					</Button>
					{renderNotes(missingGroups, true)}
				</div>
			</nav>
			<div className="scribe-annotations-records">
				<div className="scribe-annotations-results-header">
					<h3 title={selection.path}>{selection.path ? noteName(selection.path) : tr(selection.missing ? 'annotations-missing-targets' : 'annotations-all-notes')}</h3>
					<div className="scribe-annotations-filters" role="group" aria-label={tr('annotations-display')}>
						{annotationDisplays.map(mode => <Button key={mode} variant={display === mode ? 'default' : 'ghost'} size="sm"
							aria-pressed={display === mode} onClick={() => onDisplay(mode)}>
							<Icon name={formats[mode]} size="sm" />{tr(`annotations-view-${mode}`)}
						</Button>)}
					</div>
				</div>
				<div className="scribe-annotations-results" data-related={Boolean(relatedSource)}>
					{relatedSource && <section className="scribe-annotations-related" aria-label={tr('annotations-related-title')}>
						<div className="scribe-annotations-related-head">
							<h3>{tr('annotations-related-title')}</h3>
							<IconButton icon="x" variant="ghost" size="sm" aria-label={tr('close')} onClick={() => setRelatedKey(undefined)} />
						</div>
						{renderQuote(relatedSource)}
						<ol>{related.slice().sort((left, right) => left.record.createdAt - right.record.createdAt).map(({ record }) => <li key={record.id}>
							<div className="scribe-annotations-card-meta"><AnnotationType kind={record.kind} /><time>{annotationTime(record.createdAt)}</time>
								<RemoveAnnotation record={record} onRemove={onRemove} /></div>
							<div className="scribe-annotation-card-body">{record.body}</div>
						</li>)}</ol>
					</section>}
					<div className="scribe-annotations-results-list">
						{groups.length ? groups.map(([path, rows]) => <section key={path} className="scribe-annotations-note-group">
							<div className="scribe-annotations-note-heading">
								{!selection.path && <h3 title={path}>{noteName(path)}</h3>}
								{rows.every(entry => entry.status === 'missing-note') && <Button variant="ghost" size="sm" onClick={() => onAssign(path)}>
									{tr('annotations-assign-note')}
								</Button>}
							</div>
							<AnnotationRows rows={rows} display={display} renderQuote={renderQuote} renderActions={renderActions} />
						</section>) : <EmptyState role="status">{tr(entries.length
							? (selection.missing && !search && !kind ? 'annotations-missing-empty' : 'annotations-no-matches') : 'annotations-empty')}</EmptyState>}
					</div>
				</div>
			</div>
		</div>
	</>;
}

function AnnotationPanel({ plugin, onNavigate }: { plugin: ScribeAiPlugin; onNavigate?: () => void }) {
	const { annotations, settings } = plugin.services;
	const { state, entries } = useAnnotationCatalog(plugin);
	const [display, setDisplay] = useState(() => normalizeAnnotationDisplay(settings.annotationDisplay));

	function changeDisplay(next: AnnotationDisplay) {
		if (next === display) return;
		setDisplay(next);
		void plugin.savePanelSettings({ annotationDisplay: next }).catch(() => {
			setDisplay(previous => previous === next ? normalizeAnnotationDisplay(settings.annotationDisplay) : previous);
			new Notice(uiText().saveFailed);
		});
	}

	function remove(record: Annotation) {
		try { annotations.remove(record); }
		catch (cause) { new Notice(annotationErrorText(cause)); }
	}

	function removeNote(path: string) {
		const records = annotations.recordsOf(path);
		if (!records.length) return;
		const title = tr('annotations-delete-note', { note: noteName(path) });
		confirmAction(plugin.app, {
			title, message: tr('annotations-delete-note-confirm', { path, count: records.length }),
			confirmText: tr('delete'), cancelText: tr('cancel'),
			onConfirm: () => {
				try {
					if (!annotations.removeNote(path, records)) new Notice(tr('annotations-delete-note-changed'));
				} catch (cause) { new Notice(annotationErrorText(cause)); }
			},
		});
	}

	return <div className="scribe-annotations-panel">
		{!onNavigate && <header className="scribe-annotations-header"><h2>{tr('annotations-settings-tab')}</h2></header>}
		{state === 'ready' ? <AnnotationIndex entries={entries} display={display} onDisplay={changeDisplay} onRemove={remove} onRemoveNote={removeNote}
			onAssign={path => { void assignAnnotationNote(plugin, path); }} onOpen={record => {
				onNavigate?.();
				void openAnnotation(plugin, record).then(found => {
					if (!found) new Notice(tr('annotation-original-lost'));
				}, () => new Notice(tr('annotations-open-failed')));
			}} /> : <EmptyState role={state === 'error' ? 'alert' : 'status'}>{tr(state === 'error' ? 'annotations-unavailable' : 'loading')}</EmptyState>}
	</div>;
}

export function openAnnotationModal(plugin: ScribeAiPlugin, onClose: () => void): Modal {
	const modal = new Modal(plugin.app);
	modal.modalEl.addClass('scribe-annotations-modal');
	modal.setTitle(tr('annotations-settings-tab'));
	const root = createModalContentRoot(modal, plugin.app.keymap);
	modal.onClose = () => { root.unmount(); onClose(); };
	modal.open();
	root.render(<AnnotationPanel plugin={plugin} onNavigate={() => modal.close()} />);
	return modal;
}

export class AnnotationView extends ItemView {
	private root?: ReturnType<typeof createHostContentRoot>;

	constructor(leaf: WorkspaceLeaf, private plugin: ScribeAiPlugin) { super(leaf); }

	override getViewType() { return ANNOTATION_VIEW; }
	override getDisplayText() { return tr('annotations-settings-tab'); }
	override getIcon() { return ANNOTATION_VIEW_ICON; }

	override async onOpen() {
		this.root = createHostContentRoot(this.contentEl, { root: this.contentEl });
		this.root.render(<AnnotationPanel plugin={this.plugin} />);
	}

	override async onClose() { this.root?.unmount(); this.root = undefined; }
}
