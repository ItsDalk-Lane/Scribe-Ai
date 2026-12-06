import { useEffect, useState } from 'react';
import type ScribeAiPlugin from '../../main';
import { locateAll } from '../../orchestration/annotations/locate';
import type { Annotation } from '../../orchestration/annotations/model';
import { normalizeVaultRelativePath } from '../../tools/support/pathUtils';
import { useHostDocument } from '../../ui/host/PortalProvider';
import { isPublicVaultPath } from '../vaultSuggestions';
import { readAnnotationNote } from './navigation';

export type AnnotationEntry = { record: Annotation } & (
	{ status: 'located'; from: number; to: number }
	| { status: 'missing-note' | 'missing-text' | 'unavailable' }
);

export const missingAnnotation = ({ status }: AnnotationEntry) => status === 'missing-note' || status === 'missing-text';

export function entriesInAnnotationNote(text: string, records: readonly Annotation[]): AnnotationEntry[] {
	return locateAll(text, records).map(({ record, lost, from, to }) => lost
		? { record, status: 'missing-text' } : { record, status: 'located', from, to });
}

export function annotationTarget(entry: AnnotationEntry): string | undefined {
	return entry.status === 'located' ? JSON.stringify([entry.record.path, entry.from, entry.to]) : undefined;
}

/** Scan only annotated notes. Refresh changed paths and ignore results superseded by a later read. */
export function useAnnotationCatalog(plugin: ScribeAiPlugin) {
	const { annotations } = plugin.services;
	const { vault, workspace } = plugin.app;
	const win = useHostDocument()?.defaultView ?? window;
	const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
	const [index, setIndex] = useState(() => new Map<string, AnnotationEntry[]>());
	useEffect(() => {
		let active = true;
		let editorTimer: number | undefined;
		const pending = new Map<string, object>();
		const known = new Set<string>();
		const editors = new Set<string>();
		async function inspect(path: string) {
			const records = annotations.recordsOf(path);
			if (!active || (!records.length && !known.has(path))) return;
			const ticket = {};
			known.add(path);
			pending.set(path, ticket);
			let entries: AnnotationEntry[] = [];
			if (records.length && normalizeVaultRelativePath(path) === path && isPublicVaultPath(vault, path)) {
				const file = vault.getFileByPath(path);
				if (!file || file.extension !== 'md') entries = records.map(record => ({ record, status: 'missing-note' }));
				else {
					try { entries = entriesInAnnotationNote(await readAnnotationNote(plugin.app, file), records); }
					catch { entries = records.map(record => ({ record, status: 'unavailable' })); }
				}
			}
			if (!active || pending.get(path) !== ticket) return;
			pending.delete(path);
			if (!records.length) known.delete(path);
			setIndex(previous => {
				const next = new Map(previous);
				if (entries.length) next.set(path, entries);
				else next.delete(path);
				return next;
			});
		}
		const affected = (path: string) => {
			const paths = new Set([...known, ...annotations.list().map(record => record.path)]);
			for (const note of paths) if (note === path || note.startsWith(path + '/')) void inspect(note);
		};
		const unbind = annotations.subscribe(affected);
		const events = [vault.on('create', file => affected(file.path)), vault.on('delete', file => affected(file.path)),
			vault.on('rename', (file, oldPath) => { affected(oldPath); affected(file.path); }),
			vault.on('modify', file => { void inspect(file.path); })];
		const editorEvent = workspace.on('editor-change', (_editor, info) => {
			if (!info.file || !annotations.recordsOf(info.file.path).length) return;
			editors.add(info.file.path);
			win.clearTimeout(editorTimer);
			editorTimer = win.setTimeout(() => {
				for (const path of editors) void inspect(path);
				editors.clear();
			}, 180);
		});
		void annotations.load().then(async ready => {
			if (!active) return;
			if (ready) {
				for (const path of new Set(annotations.list().map(record => record.path))) {
					if (!active) return;
					await inspect(path);
				}
			}
			if (active) setState(ready ? 'ready' : 'error');
		});
		return () => {
			active = false;
			win.clearTimeout(editorTimer);
			unbind();
			for (const event of events) vault.offref(event);
			workspace.offref(editorEvent);
		};
	}, [annotations, plugin, vault, workspace, win]);
	return { state, entries: [...index.values()].flat() };
}
