import { useState, type ReactNode } from 'react';
import { Modal } from 'obsidian';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { DialogActions, DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { EmptyState } from '../../ui/EmptyState';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { confirmAction } from '../ConfirmModal';
import { tr } from '../locales/translate';
import type { MemoryHost, WorkspaceEntry } from './memoryCommon';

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
