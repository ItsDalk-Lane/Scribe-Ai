import { useState } from 'react';
import { Notice } from 'obsidian';
import { Button } from '../../ui/Button';
import type { TimelineItem } from '../chatTimeline';
import type { MemoryTrace } from '../../orchestration/memory/render';
import type { RetrospectiveFeedbackEntry } from '../../orchestration/memory/retrospectiveState';
import type { ScribeServices } from '../../types';
import { tr } from '../locales/translate';

export type MemoryFeedbackKind = 'write' | 'recall' | 'review';

export interface MemoryFeedbackEntry {
	key: string;
	kind?: MemoryFeedbackKind;
	action: string;
	entryId?: string;
	version?: number;
	/** 撤销必须绑定具体操作编号与完成后的条目版本。 */
	operationId?: string;
	versions?: Record<string, number | null>;
	pending?: boolean;
	duplicate?: boolean;
	used?: boolean;
	removed: boolean;
}

export interface MemoryChatUndoBinding {
	entryId?: string;
	operationId?: string;
	versions?: Record<string, number | null>;
}

export interface MemoryChatActions {
	open(entryId: string | undefined, workspacePath: string): void;
	undo(binding: MemoryChatUndoBinding, workspacePath: string): Promise<{ ok: boolean; message?: string }>;
}

function numberMap(value: unknown): Record<string, number | null> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const result: Record<string, number | null> = {};
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		if (item === null || (typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)) result[key] = item;
	}
	return Object.keys(result).length ? result : undefined;
}

export function memoryFeedbackFromTimeline(items: readonly TimelineItem[]): MemoryFeedbackEntry[] {
	const result: MemoryFeedbackEntry[] = [];
	for (const item of items) {
		if (item.kind !== 'tool' || item.call.name !== 'WriteMemory' || item.skipped || item.resolved || !item.result || item.result.isError) continue;
		let parsed: {
			action?: unknown; id?: unknown; operationId?: unknown; versions?: unknown; pending?: unknown; duplicate?: unknown;
			entry?: { id?: unknown; version?: unknown; status?: unknown };
		};
		try { parsed = JSON.parse(item.result.content) as typeof parsed; } catch { continue; }
		if (!parsed || typeof parsed !== 'object') continue;
		const action = typeof parsed.action === 'string' ? parsed.action : '';
		if (!['remember', 'correct', 'supersede', 'disable', 'forget', 'undo'].includes(action)) continue;
		const entryId = typeof parsed.entry?.id === 'string' ? parsed.entry.id : typeof parsed.id === 'string' ? parsed.id : undefined;
		const operationId = typeof parsed.operationId === 'string' && parsed.operationId ? parsed.operationId : undefined;
		const version = typeof parsed.entry?.version === 'number' && Number.isSafeInteger(parsed.entry.version) ? parsed.entry.version : undefined;
		const versions = numberMap(parsed.versions) ?? (operationId && entryId && version !== undefined ? { [entryId]: version } : undefined);
		const status = typeof parsed.entry?.status === 'string' ? parsed.entry.status : '';
		const pending = parsed.pending === true || status === 'pending' || status === 'pending-validation' || status === 'conflict';
		result.push({
			key: item.id, kind: 'write', action, entryId,
			...(version !== undefined ? { version } : {}),
			...(operationId ? { operationId } : {}),
			...(versions ? { versions } : {}),
			...(pending ? { pending: true } : {}),
			...(parsed.duplicate === true ? { duplicate: true } : {}),
			removed: action === 'disable' || action === 'forget',
		});
	}
	return result;
}

/** 只读取 memoryTrace 中真正被采用的条目，未采用项不算已使用，也不携带任何记忆正文。 */
export function memoryFeedbackFromRecallTrace(taskId: string, traces: readonly MemoryTrace[] | undefined): MemoryFeedbackEntry[] {
	const result: MemoryFeedbackEntry[] = [];
	const seen = new Set<string>();
	for (const item of traces ?? []) {
		if (!item.selected) continue;
		const key = `recall:${taskId}:${item.id}:${item.version}`;
		if (seen.has(key)) continue;
		seen.add(key);
		result.push({ key, kind: 'recall', action: 'recall', entryId: item.id, version: item.version, used: true, removed: false });
	}
	return result;
}

/** 复盘事件只含编号、版本与待确认状态；正文不会复制进聊天或轨迹。 */
export function memoryFeedbackFromRetroEvents(events: readonly RetrospectiveFeedbackEntry[]): MemoryFeedbackEntry[] {
	const result: MemoryFeedbackEntry[] = [];
	for (const event of events) {
		for (const entry of event.entries) {
			const versions = entry.versions ?? (entry.operationId ? { [entry.id]: entry.version } : undefined);
			result.push({
				key: `review:${event.id}:${entry.id}`, kind: 'review',
				action: entry.pending ? 'review-pending' : 'review-updated',
				entryId: entry.id, version: entry.version,
				...(entry.operationId ? { operationId: entry.operationId } : {}),
				...(versions ? { versions } : {}),
				pending: Boolean(entry.pending), removed: false,
			});
		}
	}
	return result;
}

/** 读取当前会话的轻量反馈元数据：召回来自内存索引，复盘来自服务状态，不读取轨迹正文或附件。 */
export async function loadConversationMemoryFeedback(
	services: Pick<ScribeServices, 'orchestration' | 'memoryRetrospective' | 'longTermMemory' | 'settings'>,
	conversationId: string,
	signal?: AbortSignal,
): Promise<Map<string, MemoryFeedbackEntry[]>> {
	const merged = new Map<string, MemoryFeedbackEntry[]>();
	if (services.settings?.memory?.enabled !== true) return merged;
	const append = (taskId: string, entries: readonly MemoryFeedbackEntry[]) => {
		if (!entries.length) return;
		merged.set(taskId, [...(merged.get(taskId) ?? []), ...entries]);
	};
	for (const group of services.longTermMemory?.recallFeedback?.(conversationId) ?? []) {
		append(group.taskId, group.entries.map(entry => ({
			key: `recall:${group.taskId}:${entry.id}:${entry.version}`, kind: 'recall' as const, action: 'recall',
			entryId: entry.id, version: entry.version, used: true, removed: false,
		})));
	}
	const retro = services.memoryRetrospective;
	if (retro?.feedback) {
		try {
			const events = await retro.feedback(conversationId);
			if (signal?.aborted) return merged;
			for (const event of events) append(event.taskId, memoryFeedbackFromRetroEvents([event]));
		} catch { /* 复盘反馈读取失败不阻断聊天。 */ }
	}
	return merged;
}

function feedbackLabel(entry: MemoryFeedbackEntry): string {
	if (entry.kind === 'recall' || entry.action === 'recall') return tr('chat-memory-used');
	if (entry.pending || entry.action === 'review-pending') return tr('chat-memory-pending');
	if (entry.kind === 'review' || entry.action === 'review-saved' || entry.action === 'review-updated') return tr('chat-memory-updated');
	if (entry.action === 'undo') return tr('chat-memory-undo-done');
	if (entry.duplicate) return tr('chat-memory-duplicate');
	if (entry.action === 'disable') return tr('chat-memory-disabled');
	if (entry.action === 'forget') return tr('chat-memory-forgot');
	if (entry.action === 'correct' || entry.action === 'supersede') return tr('chat-memory-removed');
	return tr('chat-memory-saved');
}

export function MemoryFeedbackRow({ entries, workspacePath, actions, canUndo = true }: {
	entries: readonly MemoryFeedbackEntry[]; workspacePath: string; actions?: MemoryChatActions; canUndo?: boolean;
}) {
	const [busy, setBusy] = useState<string>();
	const [expanded, setExpanded] = useState(false);
	if (!entries.length) return null;
	const undo = async (entry: MemoryFeedbackEntry) => {
		if (!actions || busy) return;
		if (!entry.operationId || !entry.versions) {
			new Notice(tr('chat-memory-undo-missing'));
			return;
		}
		setBusy(entry.key);
		try {
			const result = await actions.undo({ entryId: entry.entryId, operationId: entry.operationId, versions: entry.versions }, workspacePath);
			new Notice(result.ok ? tr('chat-memory-undone') : result.message || tr('chat-memory-undo-failed'));
		} catch (cause) {
			new Notice(cause instanceof Error && cause.message ? cause.message : tr('chat-memory-undo-failed'));
		} finally { setBusy(undefined); }
	};
	const row = (entry: MemoryFeedbackEntry) => <div key={entry.key} className="scribe-memory-chat-feedback-row" data-kind={entry.kind ?? 'write'}>
		<span>{feedbackLabel(entry)}</span>
		{actions && entry.entryId && <Button size="sm" variant="ghost" onClick={() => actions.open(entry.entryId, workspacePath)}>
			{tr('chat-memory-details')}
		</Button>}
		{actions && canUndo && entry.entryId && entry.operationId && entry.versions && <Button size="sm" variant="ghost" disabled={busy === entry.key}
			onClick={() => void undo(entry)}>
			{tr('chat-memory-undo')}
		</Button>}
	</div>;
	if (entries.length === 1) {
		return <div className="scribe-memory-chat-feedback" role="group" aria-label={tr('chat-memory-feedback')}>
			{row(entries[0]!)}
		</div>;
	}
	const counts = {
		used: entries.filter(entry => entry.kind === 'recall' || entry.action === 'recall').length,
		pending: entries.filter(entry => entry.pending || entry.action === 'review-pending').length,
		updated: entries.filter(entry => !(entry.kind === 'recall' || entry.action === 'recall') && !(entry.pending || entry.action === 'review-pending')).length,
	};
	return <div className="scribe-memory-chat-feedback" role="group" aria-label={tr('chat-memory-feedback')}>
		<Button size="sm" variant="ghost" className="scribe-memory-chat-feedback-toggle" aria-expanded={expanded}
			onClick={() => setExpanded(value => !value)}>
			{tr('chat-memory-feedback-summary', { total: entries.length, used: counts.used, updated: counts.updated, pending: counts.pending })}
		</Button>
		{expanded && <div className="scribe-memory-chat-feedback-list">{entries.map(row)}</div>}
	</div>;
}
