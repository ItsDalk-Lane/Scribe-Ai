import { useState } from 'react';
import { Notice } from 'obsidian';
import { Button } from '../../ui/Button';
import type { TimelineItem } from '../chatTimeline';
import type { MemoryTrace } from '../../orchestration/memory/render';
import type { RetrospectiveFeedbackEntry } from '../../orchestration/memory/retrospectiveState';
import type { ScribeServices } from '../../types';
import { allMemoryV2ReceiptsAt } from '../../orchestration/memoryV2/toolReceipts';
import { tr } from '../locales/translate';
import { selectUiText } from '../uiLanguage';
import { dispatches } from '../memoryV2/dispatchView';
import { selectedMemoryPipeline } from '../../orchestration/memoryV2/runtime';

export type MemoryFeedbackKind = 'write' | 'recall' | 'review';

interface SentFeedback {
	taskId: string;
	requestId: string;
	resident: number;
	recall: number;
	tools: number;
}
export interface MemoryFeedbackEntry {
	sent?: SentFeedback;
	key: string;
	kind?: MemoryFeedbackKind;
	action: string;
	entryId?: string;
	version?: number;
	/** 撤销必须绑定具体操作编号与完成后的条目版本。 */
	operationId?: string;
	versions?: Record<string, number | null>;
	/** V2 写入回执的本地撤销凭据；实际受影响版本与资格由本地操作记录核对。 */
	undoToken?: string;
	undoable?: boolean;
	pending?: boolean;
	duplicate?: boolean;
	used?: boolean;
	removed: boolean;
	/** 旧格式写入反馈只读展示，不提供 V2 本地撤销。 */
	legacy?: boolean;
}

export interface MemoryChatUndoBinding {
	entryId?: string;
	operationId?: string;
	versions?: Record<string, number | null>;
	undoToken?: string;
}

export interface MemoryChatActions {
	openSent?(target: SentFeedback, workspacePath: string): void;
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
		const callInput = item.call.input && typeof item.call.input === 'object' && !Array.isArray(item.call.input)
			? item.call.input as Record<string, unknown> : undefined;
		const inputAction = typeof callInput?.action === 'string' ? callInput.action : '';
		let parsed: {
			status?: unknown; action?: unknown; id?: unknown; v?: unknown; undo?: unknown; reason?: unknown;
			operationId?: unknown; versions?: unknown; pending?: unknown; duplicate?: unknown;
			entry?: { id?: unknown; version?: unknown; status?: unknown };
		};
		try { parsed = JSON.parse(item.result.content) as typeof parsed; } catch { continue; }
		if (!parsed || typeof parsed !== 'object') continue;
		// 新版本写入回执只有 status/id/v/undo/reason；动作来自原始工具调用，非 applied 不显示完成进度。
		const v2Keys = ['status', 'id', 'v', 'undo', 'reason'];
		const isV2Result = inputAction !== '' && v2Keys.every(key => key in parsed) && Object.keys(parsed).every(key => v2Keys.includes(key));
		if (isV2Result) {
			if (!['remember', 'correct', 'supersede', 'disable', 'forget', 'undo'].includes(inputAction)) continue;
			if (parsed.status !== 'applied') continue;
			const entryId = typeof parsed.id === 'string' ? parsed.id : undefined;
			const version = typeof parsed.v === 'number' && Number.isSafeInteger(parsed.v) ? parsed.v : undefined;
			const undoToken = typeof parsed.undo === 'string' && parsed.undo ? parsed.undo : undefined;
			const versions = entryId && version !== undefined ? { [entryId]: version } : undefined;
			result.push({
				key: item.id, kind: 'write', action: inputAction, entryId,
				...(version !== undefined ? { version } : {}),
				...(versions ? { versions } : {}),
				...(undoToken ? { undoToken } : {}),
				removed: inputAction === 'disable' || inputAction === 'forget',
			});
			continue;
		}
		const action = typeof parsed.action === 'string' ? parsed.action : '';
		if (!['remember', 'correct', 'supersede', 'disable', 'forget', 'undo'].includes(action)) continue;
		const entryId = typeof parsed.entry?.id === 'string' ? parsed.entry.id : typeof parsed.id === 'string' ? parsed.id : undefined;
		const operationId = typeof parsed.operationId === 'string' && parsed.operationId ? parsed.operationId : undefined;
		const version = typeof parsed.entry?.version === 'number' && Number.isSafeInteger(parsed.entry.version) ? parsed.entry.version : undefined;
		const versions = numberMap(parsed.versions) ?? (operationId && entryId && version !== undefined ? { [entryId]: version } : undefined);
		const status = typeof parsed.entry?.status === 'string' ? parsed.entry.status : '';
		const pending = parsed.pending === true || status === 'pending' || status === 'pending-validation' || status === 'conflict';
		result.push({
			key: item.id, kind: 'write', action, entryId, legacy: true,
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

/** 只从当前会话的发送引用与本地操作读取反馈，不读取轨迹正文或附件。 */
export async function loadConversationMemoryFeedback(
	services: Pick<ScribeServices, 'orchestration' | 'memoryV2' | 'localState' | 'settings'>,
	conversationId: string,
	signal?: AbortSignal,
): Promise<Map<string, MemoryFeedbackEntry[]>> {
	const merged = new Map<string, MemoryFeedbackEntry[]>();
	const pipeline = selectedMemoryPipeline(services.settings);
	if (pipeline !== 'v2') return merged;
	const append = (taskId: string, entries: readonly MemoryFeedbackEntry[]) => {
		if (!entries.length) return;
		merged.set(taskId, [...(merged.get(taskId) ?? []), ...entries]);
	};
	if (services.memoryV2 && services.orchestration?.conversations) {
		try {
			const snapshot = await services.orchestration.conversations.load(conversationId);
			if (signal?.aborted) return merged;
			const context = { actor: services.localState?.memoryScope ?? (services.memoryV2 as unknown as { ownerContext?: string }).ownerContext ?? '', conversationId };
			for (const run of snapshot.runs) {
				if (signal?.aborted) return merged;
				// 聊天只标注该回复最后一次发送，不把多次工具往返、重试或以往选择加在一起。
				const last = dispatches(run, conversationId, context.actor).at(-1);
				const selection = last?.selection;
				const tools = last?.attempt.audit?.tools.length ?? 0;
				if (last && selection && !last.unconfirmed && (selection.residentCount || selection.recallCount || tools)) {
					append(run.state.taskId,[{
						key: 'sent-' + last.key, action: 'sent', removed: false,
						sent: { taskId: run.state.taskId, requestId: last.key,
							resident: selection.residentCount, recall: selection.recallCount, tools },
					}]);
				}
				const receipts = allMemoryV2ReceiptsAt(run.deliveries ?? []);
				for (const receipt of receipts.values()) {
					if (receipt.tool !== 'WriteMemory') continue;
					if (receipt.binding && (receipt.binding.taskId !== run.state.taskId || receipt.binding.conversationId !== conversationId)) continue;
					if (receipt.status !== 'applied' && receipt.status !== 'preview') continue;
					const query = receipt.pendingId ? { pendingId: receipt.pendingId } : receipt.undo ? { undo: receipt.undo } : undefined;
					if (!query) continue;
					const local = await services.memoryV2.getWriteFeedback({...context,taskId:run.state.taskId}, query).catch(() => undefined);
					if (!local || (receipt.status === 'applied' && ((receipt.id && local.entryId !== receipt.id)
						|| (receipt.v !== null && local.version !== receipt.v)))) continue;
					append(run.state.taskId, [{
						key: `v2-saved:${run.state.taskId}:${receipt.token}`, kind: 'write',
						action: local.action, entryId: local.entryId ?? receipt.id ?? undefined,
						...(local.version !== null ? { version: local.version } : {}),
						versions: local.versions,
						...(local.undoable && local.undoToken ? { undoToken: local.undoToken } : {}),
						undoable: local.undoable,
						...(local.duplicate ? { duplicate: true } : {}),
						removed: local.removed,
					}]);
				}
			}
		} catch { /* V2 本地操作记录读取失败不阻断聊天。 */ }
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
	if (entry.action === 'correct' || entry.action === 'supersede') return tr('chat-memory-updated');
	return tr('chat-memory-saved');
}

interface FeedbackProps {
	entries: readonly MemoryFeedbackEntry[];
	workspacePath: string;
	actions?: MemoryChatActions;
	canUndo?: boolean;
	legacyReadOnly?: boolean;
}

export function MemoryFeedbackRow(props: FeedbackProps) {
	const delivery = props.entries.find(entry => entry.sent)?.sent;
	const changes = props.entries.filter(entry => !entry.sent);
	if (!delivery) return changes.length ? <MemoryChanges {...props} entries={changes} /> : null;
	const labels = [
		selectUiText(['Pinned','常驻','常駐']) + ' ' + delivery.resident,
		selectUiText(['Recalled','召回','召回']) + ' ' + delivery.recall,
		...(delivery.tools ? [selectUiText(['Tool receipts','工具回执','工具回執']) + ' ' + delivery.tools] : []),
	];
	const tip = selectUiText(['Sent with this request. This does not confirm model use.','本次请求实际发送的内容，无法据此判断模型是否采用。','本次請求實際傳送的內容，無法據此判斷模型是否採用。']);
	return <>
		<div className="scribe-memory-chat-feedback">
			<Button size="sm" variant="ghost" title={tip} disabled={!props.actions?.openSent}
				onClick={() => props.actions?.openSent?.(delivery,props.workspacePath)}>{labels.join(' · ')}</Button>
		</div>
		{changes.length > 0 && <MemoryChanges {...props} entries={changes} />}
	</>;
}

function MemoryChanges({entries,workspacePath,actions,canUndo=true,legacyReadOnly=false}: FeedbackProps) {
	const [busy, setBusy] = useState<string>();
	const [expanded, setExpanded] = useState(false);
	if (!entries.length) return null;
	const undo = async (entry: MemoryFeedbackEntry) => {
		if (!actions || busy) return;
		if (!entry.undoToken && (!entry.operationId || !entry.versions)) {
			new Notice(tr('chat-memory-undo-missing'));
			return;
		}
		setBusy(entry.key);
		try {
			const result = await actions.undo({
				entryId: entry.entryId,
				...(entry.undoToken ? { undoToken: entry.undoToken } : { operationId: entry.operationId!, versions: entry.versions! }),
			}, workspacePath);
			new Notice(result.ok ? tr('chat-memory-undone') : result.message || tr('chat-memory-undo-failed'));
		} catch (cause) {
			new Notice(cause instanceof Error && cause.message ? cause.message : tr('chat-memory-undo-failed'));
		} finally { setBusy(undefined); }
	};
	const row = (entry: MemoryFeedbackEntry) => <div key={entry.key} className="scribe-memory-chat-feedback-row" data-kind={entry.kind ?? 'write'}>
		<span>{legacyReadOnly && entry.legacy && selectUiText(['Legacy · ','旧版 · ','舊版 · '])}{feedbackLabel(entry)}</span>
		{actions && !(legacyReadOnly && entry.legacy) && entry.entryId && <Button size="sm" variant="ghost" onClick={() => actions.open(entry.entryId, workspacePath)}>
			{tr('chat-memory-details')}
		</Button>}
		{actions && canUndo && !(legacyReadOnly && entry.legacy) && entry.entryId && entry.undoable !== false && (entry.undoToken || entry.operationId && entry.versions) && <Button size="sm" variant="ghost" disabled={busy === entry.key}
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
