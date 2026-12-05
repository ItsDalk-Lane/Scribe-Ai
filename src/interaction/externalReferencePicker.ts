import { messages } from './locales/messages';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { NoteRef } from '../types';

export type ExternalReferenceMode = NonNullable<NoteRef['kind']> | 'path';
type PickerText = (key: 'enter-the-full-path-to-a-file-or-folder' | 'the-path-must-point-to-a-file-or-folder'
	| 'the-system-file-picker-is-unavailable') => string;
const defaultPickerText: PickerText = key => messages[key][1];
type OpenProperty = 'openFile' | 'openDirectory' | 'dontAddToRecent';

const openProperties: Record<ExternalReferenceMode, OpenProperty[]> = {
	file: ['openFile', 'dontAddToRecent'],
	folder: ['openDirectory', 'dontAddToRecent'],
	path: ['openFile', 'openDirectory', 'dontAddToRecent'],
};

interface DesktopWindow extends Window {
	electronWindow?: unknown;
	electron?: {
		remote?: {
			getCurrentWindow?: () => unknown;
			dialog?: {
				showOpenDialog(owner: unknown, options: {
					title: string;
					properties: OpenProperty[];
				}): Promise<{ canceled: boolean; filePaths: string[] }>;
			};
		};
	};
}

export async function externalReferenceAt(path: string, mode: ExternalReferenceMode, tr = defaultPickerText): Promise<NoteRef> {
	if (!isAbsolute(path)) throw new Error(tr('enter-the-full-path-to-a-file-or-folder'));
	const info = await stat(path);
	const kind = info.isDirectory() ? 'folder' : info.isFile() ? 'file' : undefined;
	if (!kind || (mode !== 'path' && mode !== kind)) throw new Error(tr('the-path-must-point-to-a-file-or-folder'));
	return { path, kind, addedExternal: true };
}

export function canPickExternalReference(document: Document): boolean {
	const window = document.defaultView as DesktopWindow | null;
	return Boolean(window?.electron?.remote?.dialog?.showOpenDialog
		&& (window.electronWindow || window.electron.remote.getCurrentWindow));
}

export async function pickExternalReference(document: Document, mode: ExternalReferenceMode, title: string, tr = defaultPickerText): Promise<NoteRef | null> {
	const window = document.defaultView as DesktopWindow | null;
	const remote = window?.electron?.remote;
	const owner = window?.electronWindow ?? remote?.getCurrentWindow?.();
	if (!owner || !remote?.dialog) throw new Error(tr('the-system-file-picker-is-unavailable'));
	const result = await remote.dialog.showOpenDialog(owner, {
		title,
		properties: openProperties[mode],
	});
	if (result.canceled) return null;
	return externalReferenceAt(result.filePaths[0] ?? '', mode, tr);
}
