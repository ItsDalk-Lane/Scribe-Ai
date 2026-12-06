import { basename, resolve } from 'node:path';
import { Modal, type App, type FileSystemAdapter } from 'obsidian';
import { useEffect, useId, useRef, useState } from 'react';
import type { SessionController, Workspace } from '../../types';
import type { WorkspaceGroup } from '../../orchestration/workspace';
import { Button } from '../../ui/Button';
import { DialogActions, DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Input } from '../../ui/Input';
import { Popover } from '../../ui/Popover';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { setTooltip } from '../../ui/host/tooltip';
import { hasDroppableReferences, resolveDroppedReferences } from '../droppedReferences';
import { pickExternalReference } from '../externalReferencePicker';
import { tr } from '../locales/translate';

export function workspaceLabel(workspace: Workspace): string {
	return tr(workspace.mode === 'directory' ? 'workspace-directory' : 'workspace-vault');
}

export interface WorkspaceItem {
	path: string;
	name: string;
}

export function workspaceItem(path: string): WorkspaceItem {
	return { path, name: basename(path) || path };
}

export function setWorkspacePathTooltip(element: HTMLElement, name: string, paths: readonly string[]) {
	// Obsidian only clamps the horizontal position of top and bottom tooltips.
	setTooltip(element, [name, ...paths].join('\n'), { placement: 'bottom', classes: ['scribe-workspace-path-tooltip'] });
}

function WorkspaceEditor({ app, paths, sessions, edit, onCreated, close }: {
	app: App;
	paths: readonly string[];
	sessions: SessionController;
	edit?: WorkspaceGroup;
	onCreated?: (workspace: Workspace) => Promise<void>;
	close: () => void;
}) {
	const [folders, setFolders] = useState(() => edit?.folders.map(workspaceItem) ?? []);
	const [pending, setPending] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [error, setError] = useState('');
	const active = useRef(true);
	useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

	async function stage(getPath: () => Promise<string | undefined>, replace: number) {
		if (pending) return;
		setPending(true);
		setError('');
		try {
			const path = await getPath();
			if (!path || !active.current) return;
			const choice = await sessions.previewWorkspace?.(path);
			if (!choice || !active.current) return;
			if (choice.workspace.mode === 'vault' || paths.includes(choice.workspace.path)
				|| folders.some((item, index) => index !== replace && item.path === choice.workspace.path)) {
				throw new Error(tr('workspace-duplicate'));
			}
			const next = folders.slice();
			next.splice(replace, 1, workspaceItem(choice.workspace.path));
			setFolders(next);
		} catch (cause) {
			if (active.current) setError(String(cause instanceof Error ? cause.message : cause));
		} finally {
			if (active.current) setPending(false);
		}
	}

	async function save() {
		if (!folders.length || pending) return;
		setPending(true);
		setError('');
		try {
			if (edit) await sessions.editWorkspaceGroup?.(edit, folders.map(folder => folder.path));
			else if (sessions.addWorkspace && folders[0]) {
				const workspace = await sessions.addWorkspace(folders[0].path);
				if (active.current) await onCreated?.(workspace);
			}
			if (active.current) close();
		} catch (cause) {
			if (active.current) setError(String(cause instanceof Error ? cause.message : cause));
		} finally {
			if (active.current) setPending(false);
		}
	}

	function pick(document: Document, replace: number) {
		return stage(async () => (await pickExternalReference(document, 'folder', tr('workspace-choose-folder'), tr))?.path, replace);
	}

	return <DialogLayout className="scribe-workspace-create-layout">
		<DialogBody className="scribe-workspace-create-body" data-dragging={dragging || undefined} data-staged={Boolean(folders.length)}
			onDragOver={event => {
				if (!hasDroppableReferences(app, event.dataTransfer)) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = pending ? 'none' : 'copy';
				setDragging(!pending);
			}}
			onDragLeave={event => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
			}}
			onDrop={event => {
				event.preventDefault();
				setDragging(false);
				const { dataTransfer, currentTarget: { ownerDocument } } = event;
				void stage(async () => {
					const result = await resolveDroppedReferences(app, dataTransfer, ownerDocument);
					const [ref] = result.refs;
					if (result.error || result.refs.length !== 1 || ref?.kind !== 'folder') throw new Error(tr('workspace-drop-one-folder'));
					return ref.addedExternal ? ref.path : resolve((app.vault.adapter as FileSystemAdapter).getBasePath(), ref.path);
				}, edit ? folders.length : 0);
			}}>
			{folders.length ? <div className="scribe-workspace-staged">
				{folders.map((folder, index) => <div className="scribe-workspace-staged-row" key={folder.path}>
					<Icon name="folder" size="sm" />
					<bdi ref={element => { if (element) setTooltip(element, folder.path); }}>{folder.name}</bdi>
					{edit && <IconButton icon="folder-sync" variant="ghost" size="sm" disabled={pending}
						aria-label={`${tr('workspace-change-folder')} · ${folder.name}`}
						onClick={event => void pick(event.currentTarget.ownerDocument, index)} />}
					<IconButton icon="x" variant="ghost" size="sm" disabled={pending}
						aria-label={edit ? `${tr('remove-folder')} · ${folder.name}` : tr('remove-folder')}
						onClick={() => { setFolders(folders.filter(item => item !== folder)); setError(''); }} />
				</div>)}
				<Button variant="ghost" className="scribe-workspace-replace" disabled={pending}
					onClick={event => void pick(event.currentTarget.ownerDocument, edit ? folders.length : 0)}>
					<Icon name="folder-plus" size="sm" />{tr(edit ? 'workspace-add-folder' : 'workspace-change-folder')}
				</Button>
			</div> : <Button variant="ghost" className="scribe-workspace-drop-target" disabled={pending}
				onClick={event => void pick(event.currentTarget.ownerDocument, 0)}>
				<span className="scribe-workspace-drop-icon"><Icon name="folder-plus" /></span>
				<span>{tr('workspace-choose-folder')}</span>
				<small>{tr('workspace-drop-folder')}</small>
			</Button>}
		</DialogBody>
		{edit && <p className="scribe-workspace-edit-note">{tr('workspace-edit-existing-chats')}</p>}
		{error && <p className="scribe-workspace-error" role="alert">{error}</p>}
		<DialogActions>
			<Button variant="ghost" onClick={close}>{tr('cancel')}</Button>
			<Button variant="primary" disabled={!folders.length || pending} onClick={() => void save()}>{tr(edit ? 'save' : 'workspace-create')}</Button>
		</DialogActions>
	</DialogLayout>;
}

export function openWorkspaceEditor({ restoreFocus, ...props }: Omit<Parameters<typeof WorkspaceEditor>[0], 'close'> & { restoreFocus: () => void }) {
	const modal = new Modal(props.app);
	modal.modalEl.addClass('scribe-workspace-create');
	modal.setTitle(tr(props.edit ? 'workspace-edit' : 'workspace-create'));
	const root = createModalContentRoot(modal, props.app.keymap);
	modal.onClose = () => queueMicrotask(() => { root.unmount(); restoreFocus(); });
	modal.open();
	root.render(<WorkspaceEditor {...props} close={() => modal.close()} />);
	return modal;
}

export function ConversationWorkspace({ app, sessions, current, paths, reservedPaths, disabled, locked, onSelect, onError }: {
	app: App;
	sessions: SessionController;
	current: WorkspaceItem;
	paths: readonly WorkspaceItem[];
	reservedPaths?: readonly string[];
	disabled: boolean;
	locked: boolean;
	onSelect: (path: string, prepared?: Workspace) => Promise<void>;
	onError: (error: unknown) => void;
}) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState('');
	const search = useRef<HTMLInputElement>(null);
	const optionId = useId();
	const trigger = useRef<HTMLButtonElement>(null);
	const creating = useRef<Modal>(null);
	const rows = paths.filter(({ name, path }) => `${name}\n${path}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
	useEffect(() => () => creating.current?.close(), []);
	useEffect(() => {
		if (disabled || locked) setOpen(false);
	}, [disabled, locked]);

	function create() {
		if (creating.current) return;
		setOpen(false);
		creating.current = openWorkspaceEditor({ app, sessions, paths: reservedPaths ?? paths.map(item => item.path),
			restoreFocus: () => {
				creating.current = null;
				if (trigger.current?.isConnected && !trigger.current.disabled) trigger.current.focus({ preventScroll: true });
			}, onCreated: workspace => creating.current ? onSelect(workspace.path, workspace).catch(onError) : Promise.resolve() });
	}

	function select(path: string) {
		setOpen(false);
		void onSelect(path).catch(onError);
	}

	const control = <Button ref={trigger} size="sm" variant="ghost" className="scribe-workspace-trigger" disabled={disabled || locked}
		aria-label={`${tr('workspace-label')} · ${current.name}`}>
		{!locked && <Icon name="folder" size="sm" />}<bdi>{current.name}</bdi>{!locked && <Icon name="chevron-down" size="sm" />}
	</Button>;
	if (locked) return control;
	return <Popover trigger={control} open={open && !disabled} onOpenChange={next => { setOpen(next); if (next) setQuery(''); }}
		className="scribe-workspace-picker" aria-label={tr('workspace-choose')} side="top" align="start" sideOffset={6} collisionPadding={8}
		initialFocus={search} finalFocus={() => creating.current ? false : trigger.current}>
		<div className="scribe-workspace-search">
			<Icon name="search" size="sm" />
			<Input ref={search} size="sm" type="search" value={query} aria-label={tr('workspace-search')}
				placeholder={tr('workspace-search')} onChange={event => setQuery(event.target.value)}
				onKeyDown={event => {
					if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
					event.preventDefault();
					if (rows.length === 1 && rows[0]) select(rows[0].path);
				}} />
		</div>
		<div className="scribe-workspace-options" role="group" aria-label={tr('workspace-label')}>
			{rows.map(({ path, name }, index) => <Button key={path} variant="ghost" size="sm" className="scribe-workspace-option"
				aria-labelledby={`${optionId}-${index}`}
				aria-current={path === current.path || undefined} ref={element => {
					if (element) setWorkspacePathTooltip(element, name, [path]);
				}}
				onClick={() => select(path)}>
				<Icon name="folder" size="sm" /><bdi id={`${optionId}-${index}`}>{name}</bdi>{path === current.path && <Icon name="check" size="sm" />}
			</Button>)}
			{!rows.length && <div className="scribe-workspace-no-results">{tr('workspace-no-results')}</div>}
		</div>
		{sessions.addWorkspace &&
			<div className="scribe-workspace-footer"><Button variant="ghost" size="sm" className="scribe-workspace-option" onClick={create}>
				<Icon name="folder-plus" size="sm" />{tr('workspace-create')}
			</Button></div>}
	</Popover>;
}
