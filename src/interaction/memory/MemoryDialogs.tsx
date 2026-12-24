import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Modal, Notice } from 'obsidian';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { DialogActions, DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { EmptyState } from '../../ui/EmptyState';
import { Input } from '../../ui/Input';
import { Select, SelectOption } from '../../ui/Select';
import { Spinner } from '../../ui/Spinner';
import { Textarea } from '../../ui/Textarea';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import type { MemoryCategory, MemoryEntry, MemorySourceRef } from '../../orchestration/memory/types';
import { MemoryError, type MemoryContentInput, type MemoryUpdatePatch } from '../../orchestration/memory/types';
import { importLegacyTopics, previewLegacyTopics, type LegacyTopicPreview } from '../../orchestration/memory/legacyImport';
import { confirmAction } from '../ConfirmModal';
import { tr } from '../locales/translate';
import {
	categoryLabel,
	loadMemorySourceOriginal,
	memoryErrorText,
	memoryWorkspaceRoot,
	messageOf,
	sourceKindLabel,
	type MemoryHost,
	type WorkspaceEntry,
} from './memoryCommon';

export function confirmMemoryAction(host: MemoryHost, title: string, message: string, confirmText: string, cancelText = tr('cancel')): Promise<boolean> {
	return new Promise((resolve) => {
		let accepted = false;
		confirmAction(host.app, {
			title, message, confirmText, cancelText,
			onConfirm: () => { accepted = true; },
			onClose: () => resolve(accepted),
		});
	});
}

export function openMemoryModal(host: MemoryHost, title: string, className: string, render: (close: () => void) => ReactNode) {
	const modal = new Modal(host.app).setTitle(title);
	for (const name of className.split(/\s+/u).filter(Boolean)) modal.modalEl.addClass(name);
	const root = createModalContentRoot(modal, host.app.keymap);
	modal.onOpen = () => root.render(render(() => modal.close()));
	modal.onClose = () => root.unmount();
	modal.open();
	return modal;
}

export function SourceOriginalContent({ host, source }: { host: MemoryHost; source: MemorySourceRef }) {
	const [state, setState] = useState<{ loading: boolean; status?: 'ok' | 'missing' | 'changed' | 'excluded'; items?: { role: string; text: string }[] }>({ loading: true });
	useEffect(() => {
		let live = true;
		void loadMemorySourceOriginal(host.services, source).then((result) => {
			if (live) setState({ loading: false, status: result.status, items: result.parts });
		}).catch(() => { if (live) setState({ loading: false, status: 'missing', items: [] }); });
		return () => { live = false; };
	}, [host, source]);
	if (state.loading) return <p role="status"><Spinner /> {tr('memory-source-loading')}</p>;
	if (state.status !== 'ok') {
		const key = state.status === 'changed' ? 'memory-source-changed'
			: state.status === 'excluded' ? 'memory-source-excluded' : 'memory-source-missing';
		return <EmptyState>{tr(key)}</EmptyState>;
	}
	return <div className="scribe-memory-content">
		<p className="scribe-source-help">
			{sourceKindLabel(source.kind)} · <bdi>{source.conversationId}</bdi>
			{source.taskId ? ' · ' + source.taskId : ''}{source.messageId ? ' · ' + source.messageId : ''}
		</p>
		<p className="scribe-source-help">{tr('memory-source-on-demand-note')}</p>
		{(state.items ?? []).map((item, index) => <article key={index} className="scribe-memory-row">
			<div className="scribe-source-controls"><Badge>{item.role}</Badge></div>
			<p className="scribe-memory-text">{item.text}</p>
		</article>)}
	</div>;
}

export function openSourceOriginal(host: MemoryHost, source: MemorySourceRef) {
	openMemoryModal(host, tr('memory-source-title'), 'scribe-memory-manager', (close) => <DialogLayout className="scribe-ui scribe-source-dialog">
		<DialogBody><SourceOriginalContent host={host} source={source} /></DialogBody>
		<DialogActions><Button onClick={close}>{tr('close')}</Button></DialogActions>
	</DialogLayout>);
}

export interface EntryFormValues {
	category: MemoryCategory;
	title: string;
	summary: string;
	tags: string;
	conditions: string;
	success: string;
	steps: string;
	failures: string;
	result: string;
	verification: string;
	notes: string;
}

function lines(value: string): string[] {
	return [...new Set(value.split(/\r?\n/gu).map(item => item.trim()).filter(Boolean))];
}

function initialForm(entry?: MemoryEntry): EntryFormValues {
	return {
		category: entry?.category ?? 'preference',
		title: entry?.title ?? '',
		summary: entry?.summary ?? '',
		tags: entry?.tags.join('\n') ?? '',
		conditions: entry?.conditions.join('\n') ?? '',
		success: entry?.experience.success ?? '',
		steps: entry?.experience.steps.join('\n') ?? '',
		failures: entry?.failures.join('\n') ?? '',
		result: entry?.result ?? '',
		verification: entry?.verification ?? '',
		notes: entry?.notes ?? '',
	};
}

export function EntryEditorContent({ host, workspacePath, entry, close, onSaved }: {
	host: MemoryHost; workspacePath: string; entry?: MemoryEntry; close: () => void;
	onSaved?: (entry: MemoryEntry) => void | Promise<void>;
}) {
	const [form, setForm] = useState<EntryFormValues>(() => initialForm(entry));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const editing = Boolean(entry);
	const update = <K extends keyof EntryFormValues>(key: K, value: EntryFormValues[K]) => setForm(current => ({ ...current, [key]: value }));
	const save = async () => {
		if (busy) return;
		const title = form.title.trim();
		if (!title) { setError(tr('memory-validation-title')); return; }
		setBusy(true);
		setError('');
		try {
			const store = await host.services.longTermMemory!.storeFor(workspacePath);
			const content: MemoryContentInput = {
				title,
				summary: form.summary.trim(),
				tags: lines(form.tags),
				conditions: lines(form.conditions),
				experience: { success: form.success.trim(), steps: lines(form.steps) },
				failures: lines(form.failures),
				result: form.result.trim(),
				verification: form.verification.trim(),
				notes: form.notes.trim(),
			};
			let saved: MemoryEntry;
			if (entry) {
				const patch: MemoryUpdatePatch = content;
				saved = await store.update(entry.id, patch, { expectedVersion: entry.version, expectedHash: entry.fileHash });
			} else {
				const category = form.category;
				const scope = category === 'preference' ? { kind: 'global' as const } : undefined;
				saved = await store.save({ ...content, category, ...(scope && { scope }) });
			}
			void host.services.memoryConsolidation?.run({ workspacePath }).catch(() => undefined);
			await onSaved?.(saved);
			close();
		} catch (cause) {
			setError(memoryErrorText(cause));
		} finally {
			setBusy(false);
		}
	};
	return <DialogLayout className="scribe-ui scribe-source-dialog scribe-memory-editor">
		<DialogBody>
			{error && <p className="scribe-source-help" role="alert">{error}</p>}
			<div className="scribe-memory-form">
				<label>{tr('memory-field-category')}
					<Select aria-label={tr('memory-field-category')} value={form.category} disabled={editing || busy}
						onValueChange={(value) => {
							if (value === 'preference' || value === 'decision' || value === 'experience') update('category', value);
						}}>
						<SelectOption value="preference">{tr('memory-category-preference')}</SelectOption>
						<SelectOption value="decision">{tr('memory-category-decision')}</SelectOption>
						<SelectOption value="experience">{tr('memory-category-experience')}</SelectOption>
					</Select>
				</label>
				<label>{tr('memory-field-title')}
					<Input value={form.title} maxLength={200} disabled={busy} aria-label={tr('memory-field-title')}
						onChange={event => update('title', event.currentTarget.value)} />
				</label>
				<label>{tr('memory-field-summary')}
					<Textarea rows={3} value={form.summary} disabled={busy} aria-label={tr('memory-field-summary')}
						onChange={event => update('summary', event.currentTarget.value)} />
				</label>
				<label>{tr('memory-field-tags')}
					<Textarea rows={2} value={form.tags} disabled={busy} aria-label={tr('memory-field-tags')}
						onChange={event => update('tags', event.currentTarget.value)} />
				</label>
				<label>{tr('memory-field-conditions')}
					<Textarea rows={2} value={form.conditions} disabled={busy} aria-label={tr('memory-field-conditions')}
						onChange={event => update('conditions', event.currentTarget.value)} />
				</label>
				<label>{tr('memory-field-success')}
					<Textarea rows={2} value={form.success} disabled={busy} aria-label={tr('memory-field-success')}
						onChange={event => update('success', event.currentTarget.value)} />
				</label>
				<label>{tr('memory-field-steps')}
					<Textarea rows={3} value={form.steps} disabled={busy} aria-label={tr('memory-field-steps')}
						onChange={event => update('steps', event.currentTarget.value)} />
				</label>
				<label>{tr('memory-field-failures')}
					<Textarea rows={2} value={form.failures} disabled={busy} aria-label={tr('memory-field-failures')}
						onChange={event => update('failures', event.currentTarget.value)} />
				</label>
				<label>{tr('memory-field-result')}
					<Textarea rows={2} value={form.result} disabled={busy} aria-label={tr('memory-field-result')}
						onChange={event => update('result', event.currentTarget.value)} />
				</label>
				<label>{tr('memory-field-verification')}
					<Textarea rows={2} value={form.verification} disabled={busy} aria-label={tr('memory-field-verification')}
						onChange={event => update('verification', event.currentTarget.value)} />
				</label>
				<label>{tr('memory-field-notes')}
					<Textarea rows={3} value={form.notes} disabled={busy} aria-label={tr('memory-field-notes')}
						onChange={event => update('notes', event.currentTarget.value)} />
				</label>
			</div>
		</DialogBody>
		<DialogActions>
			<Button onClick={close} disabled={busy}>{tr('cancel')}</Button>
			<Button variant="primary" disabled={busy || !form.title.trim()} onClick={() => void save()}>
				{editing ? tr('save') : tr('memory-create')}
			</Button>
		</DialogActions>
	</DialogLayout>;
}

export function openEntryEditor(host: MemoryHost, workspacePath: string, entry?: MemoryEntry, onSaved?: (entry: MemoryEntry) => void | Promise<void>) {
	openMemoryModal(host, entry ? tr('memory-edit-title') : tr('memory-create-title'), 'scribe-memory-manager', (close) =>
		<EntryEditorContent host={host} workspacePath={workspacePath} entry={entry} close={close} onSaved={onSaved} />);
}

export function CrossWorkspacePickerContent({ workspaces, selected, onApply, onCancel, readOnly = false }: {
	workspaces: readonly WorkspaceEntry[];
	selected: readonly string[];
	onApply: (paths: string[]) => void;
	onCancel: () => void;
	readOnly?: boolean;
}) {
	const [chosen, setChosen] = useState<Set<string>>(() => new Set(selected));
	const toggle = (path: string, checked: boolean) => setChosen(current => {
		const next = new Set(current);
		if (checked) next.add(path); else next.delete(path);
		return next;
	});
	return <DialogLayout className="scribe-ui scribe-source-dialog">
		<p className="scribe-source-help">{readOnly ? tr('memory-cross-readonly-note') : tr('memory-cross-pick-note')}</p>
		<DialogBody>
			{workspaces.map(workspace => <label key={workspace.path} className="scribe-source-path">
				<Checkbox checked={chosen.has(workspace.path)} aria-label={workspace.path}
					onChange={event => toggle(workspace.path, event.currentTarget.checked)} />
				<bdi>{workspace.path}</bdi>
				{workspace.root && <Badge>{tr('memory-workspace-current-badge')}</Badge>}
			</label>)}
			{!workspaces.length && <EmptyState>{tr('memory-workspace-none')}</EmptyState>}
		</DialogBody>
		<DialogActions>
			<Button onClick={onCancel}>{tr('cancel')}</Button>
			<Button variant="primary" onClick={() => onApply([...chosen])}>{tr('memory-cross-apply')}</Button>
		</DialogActions>
	</DialogLayout>;
}

export function openCrossWorkspacePicker(host: MemoryHost, workspaces: readonly WorkspaceEntry[], selected: readonly string[], readOnly = false): Promise<string[] | undefined> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (value: string[] | undefined) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		const modal = new Modal(host.app).setTitle(readOnly ? tr('memory-cross-title') : tr('memory-workspace-title'));
		modal.modalEl.addClass('scribe-memory-manager');
		const root = createModalContentRoot(modal, host.app.keymap);
		modal.onClose = () => { root.unmount(); finish(undefined); };
		modal.onOpen = () => root.render(<CrossWorkspacePickerContent workspaces={workspaces} selected={selected}
			readOnly={readOnly} onCancel={() => modal.close()} onApply={paths => { finish(paths); modal.close(); }} />);
		modal.open();
	});
}

export function LegacyImportContent({ host, close, onImported }: { host: MemoryHost; close: () => void; onImported?: () => void | Promise<void> }) {
	const [loading, setLoading] = useState(true);
	const [topics, setTopics] = useState<LegacyTopicPreview[]>([]);
	const [skipped, setSkipped] = useState(0);
	const [chosen, setChosen] = useState<Set<string>>(new Set());
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [result, setResult] = useState<{ imported: number; skipped: number }>();
	useEffect(() => {
		let live = true;
		const scope = host.services.localState?.memoryScope ?? '';
		void previewLegacyTopics(memoryWorkspaceRoot(host.app), scope).then((scan) => {
			if (!live) return;
			setTopics(scan.topics);
			setSkipped(scan.skipped);
			setChosen(new Set(scan.topics.map(item => item.entryId)));
		}).catch((cause) => { if (live) setError(memoryErrorText(cause)); })
			.finally(() => { if (live) setLoading(false); });
		return () => { live = false; };
	}, [host]);
	const selectedTopics = useMemo(() => topics.filter(item => chosen.has(item.entryId)), [topics, chosen]);
	const runImport = async () => {
		if (busy || !selectedTopics.length) return;
		setBusy(true);
		setError('');
		try {
			const outcome = await importLegacyTopics(
				(workspacePath) => host.services.longTermMemory!.storeFor(workspacePath),
				selectedTopics,
				host.workspacePath ?? memoryWorkspaceRoot(host.app),
			);
			setResult(outcome);
			if (outcome.imported) {
				void host.services.memoryConsolidation?.run({ workspacePath: host.workspacePath ?? memoryWorkspaceRoot(host.app) }).catch(() => undefined);
			}
			await onImported?.();
		} catch (cause) {
			setError(memoryErrorText(cause));
		} finally {
			setBusy(false);
		}
	};
	return <DialogLayout className="scribe-ui scribe-source-dialog">
		<p className="scribe-source-help">{tr('memory-legacy-note')}</p>
		<DialogBody aria-busy={loading}>
			{loading && <p role="status"><Spinner /> {tr('memory-legacy-loading')}</p>}
			{!loading && !topics.length && <EmptyState>{tr('memory-legacy-empty')}</EmptyState>}
			{!loading && topics.map(topic => <label key={topic.entryId} className="scribe-source-path">
				<Checkbox checked={chosen.has(topic.entryId)} disabled={busy}
					onChange={event => {
						const checked = event.currentTarget.checked;
						setChosen(current => {
							const next = new Set(current);
							if (checked) next.add(topic.entryId); else next.delete(topic.entryId);
							return next;
						});
					}} />
				<span className="scribe-memory-legacy-item">
					<b>{topic.topic} · {categoryLabel(topic.category)}</b>
					<span>{topic.summary}</span>
					<small>{topic.workspacePath ?? tr('memory-scope-global')} · {new Date(topic.updatedAt).toLocaleString()}</small>
				</span>
			</label>)}
			{!loading && skipped > 0 && <p className="scribe-source-help">{tr('memory-legacy-skipped', { n: skipped })}</p>}
			{result && <p role="status">{tr('memory-legacy-result', { imported: result.imported, skipped: result.skipped })}</p>}
			{error && <p role="alert" className="scribe-source-help">{error}</p>}
		</DialogBody>
		<DialogActions>
			<Button onClick={close}>{result ? tr('close') : tr('cancel')}</Button>
			<Button variant="primary" disabled={busy || loading || !selectedTopics.length} onClick={() => void runImport()}>
				{tr('memory-legacy-import', { n: selectedTopics.length })}
			</Button>
		</DialogActions>
	</DialogLayout>;
}

export function openLegacyImportPreview(host: MemoryHost, onImported?: () => void | Promise<void>) {
	openMemoryModal(host, tr('memory-legacy-title'), 'scribe-memory-manager', (close) =>
		<LegacyImportContent host={host} close={close} onImported={onImported} />);
}

export function notifyMemoryError(error: unknown) {
	new Notice(memoryErrorText(error));
}

export function memorySiteError(error: unknown): string {
	return error instanceof MemoryError ? memoryErrorText(error) : messageOf(error, tr('memory-operation-failed'));
}