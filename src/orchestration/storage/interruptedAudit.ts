import { splitResponseIntent } from '../../runtime/responseIntent';
import { latestIncompleteReply, newContinuationText } from '../../runtime/continuationText';
import type { ApprovalRecord, ConversationAudit, ConversationEntry, RunBoundary, Message, SavedRun, StreamBatch, StreamDelta } from '../../types';

type RunEvent = Extract<ConversationAudit, { kind: 'run' }>;
type ToolEvent = Extract<ConversationAudit, { kind: 'tool' }>;
export interface OpenAuditRun {
	run: RunEvent;
	boundaries: RunBoundary[];
	streams: StreamBatch[];
	approvals: ApprovalRecord[];
	tools: ToolEvent[];
	draft?: { id: string; blocks: Map<string, StreamDelta & { at: number; lastAt: number }> };
}

export function rememberAudit(run: SavedRun, entry: ConversationEntry): void {
	if(entry.type==='audit' && entry.audit.kind==='transmission'){
		const {requestId,attempt,send,phase,status}=entry.audit;
		const key=JSON.stringify([requestId,attempt,send]);
		const states=run.transmissionOutcomes??={};
		if(phase==='cancelled') states[key]='cancelled';
		else if(phase==='error'||(status!==undefined && status>=400)) states[key]='failed';
		else if(phase==='ended'&&!states[key]&&(status===undefined||status>=200&&status<300)) states[key]='success';
		return;
	}
	if (entry.type === 'audit' && entry.audit.kind === 'run') {
		if (entry.audit.phase === 'start') run.openAudit = { run: entry.audit, boundaries: [], streams: [], approvals: [], tools: [] };
		else if (run.openAudit?.run.id === entry.audit.id) delete run.openAudit;
		return;
	}
	const open = run.openAudit;
	if (!open) return;
	switch (entry.type) {
		case 'boundary': {
			const { kind, step, turn } = entry.boundary;
			if (kind === 'step-start' || kind === 'turn-start') open.boundaries.push(entry.boundary);
			else open.boundaries = open.boundaries.filter((item) => item.turn !== turn
				|| item.kind !== (kind === 'step-end' ? 'step-start' : 'turn-start') || item.step !== step);
			break;
		}
		case 'messages':
			// 结束审计未写入但实际回执已入盘。只关联本次仍打开、审批号相同的调用。
			for (const message of entry.messages) {
				if (message.role !== 'tool' || message.skipped || typeof message.isError !== 'boolean'
					|| !message.execution?.completionIssues?.includes('tool-audit-end')) continue;
				const index = open.tools.findIndex(tool => tool.callId === message.toolCallId && tool.approvalId === message.approvalId);
				if (index < 0) continue;
				const { callId, tool, approvalId, readOnly, destructive, at, operation, impacts } = open.tools[index]!;
				open.tools[index] = { kind: 'tool', callId, tool, approvalId, readOnly, destructive, at, phase: 'end',
					ok: !message.isError, code: message.shellStatus ?? 'recovered-from-tool-result',
					operation, impacts, progress: message.execution.progress, externalRequest: message.execution.externalRequest,
					completionIssues: message.execution.completionIssues, fileCommitted: message.execution.fileCommitted };
			}
			// 思考结束时的异步检查点可能晚于正文增量落盘。空正文并未接管已保存的回复。
			if (entry.messages.some((message) => message.role === 'assistant' && (message.id === open.draft?.id
				? !message.incomplete || !!message.content : !message.incomplete && !message.local))) delete open.draft;
			break;
		case 'retry':
			if (open.draft?.id === entry.retry.event.messageId) delete open.draft;
			break;
		case 'audit':
			if (entry.audit.kind === 'auxiliary-stream') recallStream(open, entry.audit.batch);
			if (entry.audit.kind === 'tool') {
				const tool = entry.audit;
				open.tools = open.tools.filter(({ callId }) => callId !== tool.callId);
				if (tool.phase === 'start') open.tools.push(tool);
			}
			break;
		case 'stream': {
			const { requestId } = entry.batch;
			recallStream(open, entry.batch);
			if (entry.batch.channel === 'auxiliary') break;
			const draft = open.draft?.id === requestId ? open.draft : { id: requestId, blocks: new Map<string, StreamDelta & { at: number; lastAt: number }>() };
			for (const delta of entry.batch.deltas) {
				if (delta.kind === 'tool-input') continue;
				const key = `${delta.kind}:${delta.contentIndex}`;
				const at = entry.batch.at + delta.dt;
				const previous = draft.blocks.get(key);
				if (previous) { previous.text += delta.text; previous.lastAt = at; }
				else draft.blocks.set(key, { ...delta, at, lastAt: at });
			}
			if (draft.blocks.size) open.draft = draft;
			break;
		}
		case 'approval':
			if (entry.approval.phase === 'request') open.approvals.push(entry.approval);
			else open.approvals = open.approvals.filter((item) => item.approvalId !== entry.approval.approvalId);
			break;
	}
}

function recallStream(open: OpenAuditRun, batch: StreamBatch): void {
	const { requestId, attempt, end } = batch;
	open.streams = open.streams.filter((item) => item.requestId !== requestId || item.attempt !== attempt);
	if (!end) open.streams.push({ ...batch, deltas: [] });
}

export function restoreInterruptedDraft(run: SavedRun): void {
	const draft = run.openAudit?.draft;
	if (!draft || run.finalized || run.state.status !== 'interrupted') return;
	const blocks = [...draft.blocks.values()];
	const texts = blocks.filter(({ kind }) => kind === 'text');
	const original = texts.map(({ text }) => text).join('');
	const content = splitResponseIntent(original, true)?.content ?? original;
	const messages = run.state.messages;
	const last = messages.at(-1);
	const previous = last?.id === draft.id ? latestIncompleteReply(messages.slice(0, -1)) : latestIncompleteReply(messages);
	const remaining = previous ? newContinuationText(previous, content) : content;
	// 保留已完成思考的原始耗时与元数据。只有新正文或后续思考需要再写一次恢复记录。
	const saved = last?.id === draft.id && last.incomplete ? last.thinkingBlocks : undefined;
	const thinking = new Map(saved?.map(block => [block.contentIndex, block]));
	let added = false;
	for (const { kind, text, contentIndex, at, lastAt } of blocks) {
		if (kind !== 'thinking' || !text.trim()) continue;
		const earlier = thinking.get(contentIndex);
		if (earlier && (earlier.redacted || text.length <= earlier.thinking.length || !text.startsWith(earlier.thinking))) continue;
		thinking.set(contentIndex, { type: 'thinking', thinking: text, contentIndex, durationMs: Math.max(0, lastAt - at) });
		added = true;
	}
	if (!remaining && !added) return;
	const message: Message = { id: draft.id, role: 'assistant', incomplete: true, content: remaining,
		...(texts[0]?.contentIndex && { textIndex: texts[0].contentIndex }),
		...(thinking.size && { thinkingBlocks: [...thinking.values()] }) };
	if (last?.id === draft.id && last.incomplete) messages[messages.length - 1] = message;
	else messages.push(message);
	run.recoveredReply = message;
}

export function interruptedAudit(taskId: string, restored: SavedRun, at: number): ConversationEntry[] {
	const open = restored.openAudit;
	if (!open) return [];
	return [
		...(restored.recoveredReply ? [{ type: 'messages' as const, taskId, messages: [restored.recoveredReply] }] : []),
		...open.approvals.map((approval): ConversationEntry => ({ type: 'approval', taskId, approval: {
			...approval, at, phase: 'decision', outcome: 'aborted', decidedBy: 'runtime',
			instruction: '运行意外中断，未找到已保存的审批决定。',
		} })),
		...open.tools.map((event): ConversationEntry => ({
			type: 'audit', taskId, audit: event.phase === 'end' ? { ...event, at } : {
				kind: 'tool', phase: 'end', at, callId: event.callId, tool: event.tool, approvalId: event.approvalId,
				operation: event.operation, impacts: event.impacts,
				readOnly: event.readOnly, destructive: event.destructive, outcome: 'interrupted', code: 'result-unknown-after-crash' },
		})),
		...open.streams.map((batch): ConversationEntry => {
			const closed: StreamBatch = { ...batch, end: { at, outcome: 'aborted' } };
			return closed.channel === 'auxiliary'
				? { type: 'audit', taskId, audit: { kind: 'auxiliary-stream', at, batch: closed } }
				: { type: 'stream', taskId, batch: closed };
		}),
		...[...open.boundaries].reverse().map((boundary): ConversationEntry => ({ type: 'boundary', taskId, boundary: {
			...boundary, kind: boundary.kind === 'turn-start' ? 'turn-end' : 'step-end', outcome: 'interrupted', at,
		} })),
		{ type: 'audit', taskId, audit: { kind: 'run', id: open.run.id, phase: 'end', at, status: 'interrupted',
			reason: '从磁盘恢复时发现前一次运行没有收尾记录。' } },
	];
}
