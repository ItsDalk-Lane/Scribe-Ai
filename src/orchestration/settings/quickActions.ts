import type { ModelRequest } from '../../types';
import { isThinkingLevel } from './thinking';

export type QuickActionModel = Pick<ModelRequest, 'providerId' | 'model'>;
type Entry = { id: string; name: string; visible: boolean };
export type QuickAction = Entry & { kind: 'action'; prompt: string; model?: QuickActionModel; thinkingLevel?: string };
export type QuickGroup = Entry & { kind: 'group'; children: QuickEntry[] };
export type QuickEntry = QuickAction | QuickGroup;
export interface QuickActionSettings { enabled: boolean; limit: number; entries: QuickEntry[] }

export const QUICK_GROUP_LIMIT = 3;
export const DEFAULT_QUICK_ACTIONS: QuickActionSettings = { enabled: true, limit: 4, entries: [] };

export function normalizeQuickActions(input?: unknown, legacyModel?: QuickActionModel): QuickActionSettings {
	const raw = input && typeof input === 'object' ? input as Partial<QuickActionSettings> : undefined;
	const ids = new Set<string>();
	const entries = (input: unknown, depth: number): QuickEntry[] => {
		if (!Array.isArray(input)) return [];
		const result: QuickEntry[] = [];
		for (const value of input as (Partial<QuickAction> | Partial<QuickGroup>)[]) {
			if (!value || typeof value.id !== 'string' || !value.id || ids.has(value.id)
				|| typeof value.name !== 'string' || !value.name.trim()) continue;
			const common = { id: value.id, name: Array.from(value.name.trim()).slice(0, 20).join(''), visible: value.visible !== false };
			ids.add(value.id);
			if (value.kind === 'group') {
				if (depth < QUICK_GROUP_LIMIT) result.push({ ...common, kind: 'group', children: entries(value.children, depth + 1) });
			} else if (value.kind === 'action' && typeof value.prompt === 'string' && value.prompt.trim()) {
				const choice = value.model;
				const model = typeof choice?.providerId === 'string' && choice.providerId && typeof choice.model === 'string' && choice.model
					? { providerId: choice.providerId, model: choice.model } : legacyModel;
				result.push({ ...common, kind: 'action', prompt: value.prompt.trim(), ...(model && { model }),
					...(model && isThinkingLevel(value.thinkingLevel) && { thinkingLevel: value.thinkingLevel }) });
			}
		}
		return result;
	};
	const limit = raw?.limit;
	return { enabled: raw?.enabled !== false, limit: typeof limit === 'number' && Number.isInteger(limit) ? Math.min(12, Math.max(2, limit)) : 4,
		entries: entries(raw?.entries, 0) };
}

export function visibleQuickEntries(entries: readonly QuickEntry[]): QuickEntry[] {
	return entries.flatMap((entry): QuickEntry[] => {
		if (!entry.visible) return [];
		if (entry.kind === 'action') return [entry];
		const children = visibleQuickEntries(entry.children);
		return children.length ? [{ ...entry, children }] : [];
	});
}

export function quickPrompt(template: string, selection: string): string {
	return template.includes('{}') ? template.replaceAll('{}', () => selection) : template + '\n\n' + selection;
}

export function findQuickEntry(entries: QuickEntry[], id: string, depth = 0): { entry: QuickEntry; siblings: QuickEntry[]; depth: number } | undefined {
	for (const entry of entries) {
		if (entry.id === id) return { entry, siblings: entries, depth };
		if (entry.kind === 'group') {
			const found = findQuickEntry(entry.children, id, depth + 1);
			if (found) return found;
		}
	}
	return undefined;
}

export function quickGroupHeight(entry: QuickEntry): number {
	return entry.kind === 'action' ? 0 : 1 + Math.max(0, ...entry.children.map(quickGroupHeight));
}

export function listQuickEntries(entries: readonly QuickEntry[]): QuickEntry[] {
	return entries.flatMap(entry => entry.kind === 'group' ? [entry, ...listQuickEntries(entry.children)] : [entry]);
}

function quickEntryIds(entries: readonly QuickEntry[], ids = new Set<string>()): Set<string> {
	for (const entry of entries) {
		ids.add(entry.id);
		if (entry.kind === 'group') quickEntryIds(entry.children, ids);
	}
	return ids;
}

export function availableQuickMembers(candidates: readonly QuickEntry[], children: readonly QuickEntry[], depth: number): QuickEntry[] {
	const taken = quickEntryIds(children);
	return candidates.filter(entry => depth + 1 + quickGroupHeight(entry) <= QUICK_GROUP_LIMIT
		&& ![...quickEntryIds([entry])].some(id => taken.has(id)));
}

/** Apply a complete group draft once. An existing entry added to any level of the group moves with its subtree. */
export function saveQuickEntry(entries: QuickEntry[], draft: QuickEntry): QuickEntry[] {
	const previous = findQuickEntry(entries, draft.id);
	const previousChildren = previous?.entry.kind === 'group' ? previous.entry.children : [];
	const memberIds = quickEntryIds(draft.kind === 'group' ? draft.children : []);
	if (previous) previous.siblings.splice(previous.siblings.indexOf(previous.entry), 1, draft);
	else entries.push(draft);
	const removeMovedMembers = (items: QuickEntry[]): QuickEntry[] => items.flatMap((entry): QuickEntry[] => {
		if (entry === draft) return [entry];
		if (memberIds.has(entry.id)) return [];
		return entry.kind === 'group' ? [{ ...entry, children: removeMovedMembers(entry.children) }] : [entry];
	});
	return [...removeMovedMembers(entries), ...removeMovedMembers(previousChildren)];
}
