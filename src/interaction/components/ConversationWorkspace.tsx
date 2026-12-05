import { basename, resolve } from 'node:path';
import { Modal, type App, type FileSystemAdapter } from 'obsidian';
import { useEffect, useId, useRef, useState } from 'react';
import type { SessionController, Workspace } from '../../types';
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

function CreateWorkspace({ app, paths, sessions, onCreated, close }: {
	app: App;
	paths: readonly WorkspaceItem[];
	sessions: SessionController;
	onCreated: (workspace: Workspace) => Promise<void>;
	close: () => void;
}) {
	const [folder, setFolder] = useState<WorkspaceItem>();
	const [pending, setPending] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [error, setError] = useState('');
	const active = useRef(true);
	useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

	async function stage(getPath: () => Promise<string | undefined>) {
		if (pending) return;
		setPending(true);
		setError('');
		try {
			const path = await getPath();
			if (!path || !active.current) return;
			const choice = await sessions.previewWorkspace?.(path);
			if (!choice || !active.current) return;
			if (choice.workspace.mode === 'vault' || paths.some(item => item.path === choice.workspace.path)) {
				throw new Error(tr('workspace-duplicate'));
			}
			setFolder(workspaceItem(choice.workspace.path));
		} catch (cause) {
			if (active.current) setError(String(cause instanceof Error ? cause.message : cause));
		} finally {
			if (active.current) setPending(false);
		}
	}

	async function create() {
		if (!folder || pending || !sessions.addWorkspace) return;
		setPending(true);
		setError('');
		try {
			const workspace = await sessions.addWorkspace(folder.path);
			if (!active.current) return;
			await onCreated(workspace);
			if (active.current) close();
		} catch (cause) {
			if (active.current) setError(String(cause instanceof Error ? cause.message : cause));
		} finally {
			if (active.current) setPending(false);
		}
	}

	function pick(document: Document) {
		return stage(async () => (await pickExternalReference(document, 'folder', tr('workspace-choose-folder'), tr))?.path);
	}

	return <DialogLayout className="scribe-workspace-create-layout">
		<DialogBody className="scribe-workspace-create-body" data-dragging={dragging || undefined} data-staged={Boolean(folder)}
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
				});
			}}>
			{folder ? <div className="scribe-workspace-staged">
				<div className="scribe-workspace-staged-row">
					<Icon name="folder" size="sm" />
					<bdi ref={element => { if (element) setTooltip(element, folder.path); }}>{folder.name}</bdi>
					<IconButton icon="x" variant="ghost" size="sm" disabled={pending} aria-label={tr('remove-folder')}
						onClick={() => { setFolder(undefined); setError(''); }} />
				</div>
				<Button variant="ghost" className="scribe-workspace-replace" disabled={pending}
					onClick={event => void pick(event.currentTarget.ownerDocument)}><Icon name="folder-plus" size="sm" />{tr('workspace-change-folder')}</Button>
			</div> : <Button variant="ghost" className="scribe-workspace-drop-target" disabled={pending}
				onClick={event => void pick(event.currentTarget.ownerDocument)}>
				<span className="scribe-workspace-drop-icon"><Icon name="folder-plus" /></span>
				<span>{tr('workspace-choose-folder')}</span>
				<small>{tr('workspace-drop-folder')}</small>
			</Button>}
		</DialogBody>
		{error && <p className="scribe-workspace-error" role="alert">{error}</p>}
		<DialogActions>
			<Button variant="ghost" onClick={close}>{tr('cancel')}</Button>
			<Button variant="primary" disabled={!folder || pending} onClick={() => void create()}>{tr('workspace-create')}</Button>
		</DialogActions>
	</DialogLayout>;
}

export function ConversationWorkspace({ app, sessions, current, paths, disabled, locked, onSelect, onError }: {
	app: App;
	sessions: SessionController;
	current: WorkspaceItem;
	paths: readonly WorkspaceItem[];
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
		const modal = new Modal(app);
		modal.modalEl.addClass('scribe-workspace-create');
		modal.setTitle(tr('workspace-create'));
		const root = createModalContentRoot(modal, app.keymap);
		creating.current = modal;
		modal.onClose = () => {
			creating.current = null;
			queueMicrotask(() => {
				root.unmount();
				if (trigger.current?.isConnected && !trigger.current.disabled) trigger.current.focus({ preventScroll: true });
			});
		};
		setOpen(false);
		modal.open();
		root.render(<CreateWorkspace app={app} sessions={sessions} paths={paths} close={() => modal.close()}
			onCreated={workspace => creating.current === modal ? onSelect(workspace.path, workspace).catch(onError) : Promise.resolve()} />);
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
					if (element) setTooltip(element, `${name}\n${path}`, { placement: 'right', classes: ['scribe-workspace-path-tooltip'] });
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
