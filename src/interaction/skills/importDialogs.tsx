import { DisclosureSummary } from '../../ui/Disclosure';
import { skillDiagnostic } from './skillDiagnostics';
import { tr } from '../locales/translate';
import type { App } from 'obsidian';
import { useEffect, useRef, useState } from 'react';
import type { BuiltinStatus, ImportPreview, ManagedSkillLibrary, SystemCandidate } from '../../skills/library/contracts';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { Input } from '../../ui/Input';
import { ListItem } from '../../ui/ListItem';
import { pickExternalReference } from '../externalReferencePicker';
import { confirmSkill, errorText, openSkillDialog, SaveReview } from './dialog';

function previewText(preview: ImportPreview) {
	return <>
		<p><strong>{preview.name}</strong></p>
		<p>{preview.description}</p>
		<p className="scribe-skill-meta">{preview.source.displayPath ?? preview.source.origin}</p>
		<details><DisclosureSummary>{tr('included-files')} · {preview.files.length}</DisclosureSummary><ul>{preview.files.map((path) => <ListItem key={path}>{path}</ListItem>)}</ul></details>
		{preview.repairs.length > 0 && <div><p>{tr('these-formatting-issues-were-repaired-in-the-import-copy')}</p>
			{preview.repairs.map((repair, index) => <pre key={index} className="scribe-skill-diff"><del>{repair.before}</del>{'\n'}<ins>{repair.after}</ins></pre>)}</div>}
		{preview.status === 'replace' && <p className="scribe-skill-warning">{tr('updating-replaces-the-installed-copy-and-its-supporting-files')}</p>}
		{preview.status === 'conflict' && <p role="alert" className="scribe-skill-error">{tr('a-skill-from-a-different-source-already-uses-this')}</p>}
	</>;
}

export function openPackageReview(app: App, preview: ImportPreview, install: (target?: string, signal?: AbortSignal) => Promise<void>, signal?: AbortSignal, sharedDirectories?: readonly string[]) {
	return openSkillDialog(app, preview.status === 'replace' ? tr('update-imported-skill') : tr('import-skill'),
		(done, active) => <SaveReview done={done} signal={active} sharedDirectories={sharedDirectories} disabled={preview.status === 'conflict'}
			label={preview.status === 'replace' ? tr('update-and-replace') : tr('import')}
			commit={(_, target) => install(target, active)}>{previewText(preview)}</SaveReview>, signal, 'scribe-skill-import-review');
}

type Props = { app: App; library: ManagedSkillLibrary; signal: AbortSignal; changed: () => Promise<void> };

export function droppedPath(file: File, doc: Document): string | undefined {
	type Desktop = Window & { electron?: { webUtils?: { getPathForFile(file: File): string } }; require?: (id: 'electron') => { webUtils?: { getPathForFile(file: File): string } } };
	const win = doc.defaultView as Desktop | null;
	return win?.electron?.webUtils?.getPathForFile(file) || win?.require?.('electron').webUtils?.getPathForFile(file) || (file as File & { path?: string }).path;
}

export function LocalImport({ signal, select, done }: { signal: AbortSignal; select: (source: string) => void; done: () => void }) {
	const [busy, setBusy] = useState(false);
	const lock = useRef(false);
	const [err, setErr] = useState('');
	const [dragging, setDragging] = useState(false);
	const [manual, setManual] = useState(false);
	const [path, setPath] = useState('');
	const host = useRef<HTMLDivElement>(null);
	async function importFrom(choose: () => Promise<string | undefined>) {
		if (lock.current || signal.aborted) return;
		lock.current = true;
		setBusy(true);
		setErr('');
		try {
			const source = await choose();
			if (signal.aborted) return;
			done();
			if (source) select(source);
		} catch (cause) { if (!signal.aborted) setErr(errorText(cause)); }
		finally { lock.current = false; if (!signal.aborted) setBusy(false); }
	}
	function pick(kind: 'folder' | 'zip' | 'md') {
		return importFrom(async () => {
			if (!host.current) return;
			let selected;
			try {
				selected = await pickExternalReference(host.current.ownerDocument, kind === 'folder' ? 'folder' : 'file', tr('choose-a-skill-to-import'), tr);
			} catch (cause) { setManual(true); throw cause; }
			if (!selected) return;
			if (kind === 'md' && !/\.md$/i.test(selected.path)) throw new Error(tr('choose-a-markdown-file'));
			if (kind === 'zip' && !/\.zip$/i.test(selected.path)) throw new Error(tr('choose-a-zip-archive'));
			return selected.path;
		});
	}
	return <DialogLayout>
		<DialogBody className="scribe-skill-dialog-body" ref={host}>
			<Button className="scribe-skill-drop" data-dragging={dragging || undefined} disabled={busy}
				onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragging(true); }}
				onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
				onDrop={(event) => {
					event.preventDefault();
					setDragging(false);
					const file = event.dataTransfer.files[0];
					const doc = event.currentTarget.ownerDocument;
					void importFrom(() => {
						const value = file && droppedPath(file, doc);
						if (!value) throw new Error(tr('choose-a-local-skill-file-or-folder-using-a'));
						return Promise.resolve(value);
					});
				}} onClick={() => void pick('zip')}><Icon name="file-down" /><span>{tr('drop-a-skill-folder-or-a-zip-archive-here')}</span>
				<small>{tr('supports-zip-files-folders-containing-skill-md-and-single')}</small></Button>
			{err && <p role="alert" className="scribe-skill-error">{err}</p>}
			<div className="scribe-skill-inline"><Button disabled={busy} onClick={() => void pick('folder')}><Icon name="folder-open" />{tr('import-folder')}</Button>
				<Button disabled={busy} onClick={() => void pick('zip')}><Icon name="file-down" />{tr('import-zip-archive')}</Button>
				<Button disabled={busy} onClick={() => void pick('md')}><Icon name="file-text" />{tr('import-markdown-file')}</Button></div>
			{manual && <form onSubmit={(e) => { e.preventDefault(); void importFrom(() => Promise.resolve(path.trim())); }}>
				<label>{tr('full-local-path')} <Input value={path} onChange={(e) => setPath(e.currentTarget.value)} /></label>
				<Button type="submit" disabled={busy || !path.trim()}>{tr('preview')}</Button></form>}
		</DialogBody>
	</DialogLayout>;
}

export function SystemImport({ app, library, changed, signal }: Props) {
	const [candidates, setCandidates] = useState<SystemCandidate[]>([]);
	const [warnings, setWarnings] = useState<string[]>([]);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [results, setResults] = useState<Record<string, string>>({});
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const lock = useRef(false);
	async function search() {
		setLoading(true);
		try {
			const result = await library.searchSystem(signal);
			if (!signal.aborted) { setCandidates(result.candidates); setWarnings(result.warnings); setSelected(new Set()); setResults({}); }
		} catch (cause) { if (!signal.aborted) setWarnings([errorText(cause)]); }
		finally { if (!signal.aborted) setLoading(false); }
	}
	useEffect(() => { void search(); }, [library, signal]);
	async function add(items: SystemCandidate[]) {
		if (lock.current || signal.aborted) return;
		lock.current = true;
		setBusy(true);
		try {
			for (const candidate of items) {
				if (signal.aborted) break;
				const status = (value: string) => { if (!signal.aborted) setResults((previous) => ({ ...previous, [candidate.path]: value })); };
				try {
					status(tr('importing'));
					const preview = await library.previewLocal(candidate.path, 'system', signal);
					try {
						if (signal.aborted) break;
						if (preview.status === 'replace' || preview.status === 'conflict' || preview.repairs.length) {
							if (!await openPackageReview(app, preview, (_, active) => library.install(preview, active), signal)) { status(tr('cancelled')); continue; }
						} else await library.install(preview, signal);
					} finally { library.discard(preview); }
					status(tr('imported'));
					if (!signal.aborted) {
						setCandidates((before) => before.map((item) => item.path === candidate.path ? { ...item, status: 'installed' } : item));
						setSelected((before) => { const next = new Set(before); next.delete(candidate.path); return next; });
						await changed();
					}
				} catch (cause) { status(errorText(cause)); }
			}
		} finally { lock.current = false; if (!signal.aborted) setBusy(false); }
	}
	return <DialogLayout>
		<DialogBody className="scribe-skill-dialog-body">
			<p>{tr('import-a-copy-of-skills-from-other-tools-their')}</p>
			<div className="scribe-skill-inline"><Button disabled={busy || loading} onClick={() => void search()}>{tr('refresh')}</Button>
				<Button variant="primary" disabled={busy || loading || !selected.size} onClick={() => void add(candidates.filter((item) => selected.has(item.path)))}>{tr('import-selected')}</Button></div>
			{loading && <p role="status">{tr('searching-for-skills')}</p>}
			{warnings.length > 0 && <div role="alert" className="scribe-skill-warning"><p>{tr('some-locations-could-not-be-checked-refresh-to-retry')}</p>{warnings.map((w, i) => <p key={i}>{skillDiagnostic(w)}</p>)}</div>}
			{!loading && !candidates.length && !warnings.length && <EmptyState>{tr('no-skills-found-in-the-supported-locations')}</EmptyState>}
			{candidates.map((item) => <div key={item.path} className="scribe-skill-card scribe-skill-import-row">
				<Checkbox aria-label={item.name} checked={selected.has(item.path)} disabled={busy || loading || Boolean(item.error) || item.status === 'conflict'}
					onChange={(e) => { const checked = e.currentTarget.checked; setSelected((old) => { const next = new Set(old); if (checked) next.add(item.path); else next.delete(item.path); return next; }); }} />
				<div><strong>{item.name}</strong><p>{item.description}</p><small>{item.sources.join(', ')}</small><small>{item.path}</small>
					<p>{item.status === 'available' ? tr('available-to-import') : item.status === 'conflict' ? tr('name-conflict') : tr('already-imported')}</p>
					{item.error && <p role="alert" className="scribe-skill-error">{item.error}</p>}
					{item.renamedFrom && <p className="scribe-skill-warning">{tr('name-changes-on-import')} · {item.renamedFrom} → {item.name}</p>}
					{Boolean(item.repair?.length) && <details><DisclosureSummary>{tr('view-formatting-repairs')}</DisclosureSummary>{item.repair?.map((change, i) => <pre className="scribe-skill-diff" key={i}><del>{change.before}</del>{'\n'}<ins>{change.after}</ins></pre>)}</details>}
					{results[item.path] && <p role="status">{results[item.path]}</p>}</div>
				<Button variant="primary" disabled={busy || loading || Boolean(item.error) || item.status === 'conflict'} onClick={() => void add([item])}>{item.status === 'installed' ? tr('reimport') : tr('import')}</Button>
			</div>)}
		</DialogBody>
	</DialogLayout>;
}

const builtinLabel = (state: BuiltinStatus['status']) => ({
	installed: tr('installed'), removed: tr('uninstalled'), missing: tr('missing'),
	modified: tr('modified-outside-scribe'), conflict: tr('a-personal-skill-already-uses-this-name'),
})[state];

export function RestoreBuiltins({ app, library, changed, signal }: Props) {
	const [states, setStates] = useState<BuiltinStatus[]>();
	const [error, setError] = useState('');
	const [results, setResults] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const lock = useRef(false);
	useEffect(() => { void library.builtinStatus().then((value) => { if (!signal.aborted) setStates(value); }).catch((e: unknown) => { if (!signal.aborted) setError(errorText(e)); }); }, [library, signal]);
	async function restore(items: BuiltinStatus[]) {
		if (lock.current) return;
		lock.current = true;
		setBusy(true);
		setError('');
		try {
			for (const item of items) {
				if (signal.aborted) break;
				try {
					const state = (await library.builtinStatus()).find((entry) => entry.name === item.name)?.status;
					if (!state || state === 'installed' || state === 'conflict' || signal.aborted) continue;
					const revision = state === 'modified' ? await library.revision(item.name) : undefined;
					if (state === 'modified' && !await confirmSkill(app, tr('reset-built-in-skill'),
						tr('this-replaces-local-changes-with-the-bundled-version') + ' ' + item.name, tr('reset'), signal)) continue;
					if (signal.aborted) break;
					await library.restore(item.name, state, revision);
					if (!signal.aborted) setResults((old) => ({ ...old, [item.name]: tr('restored') }));
				}
				catch (cause) { if (!signal.aborted) setResults((old) => ({ ...old, [item.name]: errorText(cause) })); }
			}
			if (!signal.aborted) { setStates(await library.builtinStatus()); await changed(); }
		} catch (cause) { if (!signal.aborted) setError(errorText(cause)); }
		finally { lock.current = false; if (!signal.aborted) setBusy(false); }
	}
	const recoverable = states?.filter((entry) => entry.status !== 'installed' && entry.status !== 'conflict') ?? [];
	return <DialogLayout>
		<DialogBody className="scribe-skill-dialog-body">
			<p>{tr('restore-uninstalled-skills-or-reset-modified-built-ins-to')}</p>
			{!states && !error && <p role="status">{tr('loading')}</p>}
			{states?.every((entry) => entry.status === 'installed') && <EmptyState>{tr('all-built-in-skills-are-installed')}</EmptyState>}
			{error && <p role="alert" className="scribe-skill-error">{error}</p>}
			<div><Button variant="primary" disabled={busy || !recoverable.length} onClick={() => void restore(recoverable)}>{tr('restore-all')}</Button></div>
			{states?.map((item) => <div className="scribe-skill-card" key={item.name}><div><strong>{item.name}</strong><p>{builtinLabel(item.status)}</p>
				{results[item.name] && <small role="status">{results[item.name]}</small>}</div>
				{item.status !== 'installed' && <Button variant="primary" disabled={busy || item.status === 'conflict'} onClick={() => void restore([item])}>{item.status === 'modified' ? tr('reset') : tr('restore')}</Button>}</div>)}
		</DialogBody>
	</DialogLayout>;
}
