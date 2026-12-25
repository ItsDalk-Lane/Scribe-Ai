import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { ADDRESS, CHAT, harness3, ordinaryMessages, payloadOf } from './s5Fix3Harness';
import { json, rows, task } from './s5Fix3CoreHelpers';
import { EXTRACT_SYSTEM_PROMPT, type BackgroundCandidate, type BackgroundEvidence } from '../backgroundContract';

export function messagesFor(instruction: string, command: string, receipt: string) {
	const messages = ordinaryMessages(instruction);
	messages[1]!.toolCalls![0]!.input = { command };
	messages[2]!.content = receipt;
	return messages;
}

// 完整提交和下一会话的真实准备入口。断言提取实际看到了目标证据，避免未派发或响应格式错误造成假通过。
export async function checkRecall(t: TestContext, input: {
	instruction: string; candidate: BackgroundCandidate; ask: string; allowed: boolean; date?: string;
	tool?: { command: string; receipt: string };
	follow?: { user: string } | { receipt: string; failed?: boolean };
	omitted?: boolean;
}) {
	const { instruction, candidate, ask, tool, allowed } = input;
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		return json({ candidates: [candidate] });
	} });
	const messages = tool ? messagesFor(instruction, tool.command, tool.receipt) : ordinaryMessages(instruction);
	if (input.follow) appendStatement(messages,input.follow);
	await task(h, 'source', instruction, messages);
	assert.deepEqual([h.dispatches, h.calls[0]?.system === EXTRACT_SYSTEM_PROMPT], [1, true]);
	const evidence = payloadOf(h.calls[0]!).evidence as BackgroundEvidence[];
	if (input.follow) {
		const tail=Object.values(input.follow)[0] as string;
		assert.equal(evidence.some(e=>e.text===tail), !input.omitted);
		if (input.omitted) assert.ok(h.calls.every(request=>!JSON.stringify(payloadOf(request)).includes(tail)));
	}
	const cited = evidence.find(item => item.id === candidate.refs[0]);
	assert.deepEqual([cited?.kind, cited?.text], [tool ? 'verified' : 'user', tool?.receipt ?? instruction]);
	const job = (await h.service.backgroundListJobs(h.ctx)).find(j => j.kind === 'extract');
	assert.ok(job && (job.status === 'success' || job.error === 'candidate-failed'), job?.error);
	const ctx = { ...h.ctx, conversationId: 'other', taskId: 'lookup', targetVersion: 'other-version', recipient: CHAT };
	const grant = await h.service.captureGrant(ctx, { request: { instruction: ask, conversationId: 'other', refs: [] }, entry: 'agent',
		capturedBy: 'submit', recipient: CHAT, workspace: h.ctx.workspace, taskId: 'lookup', targetVersion: 'other-version' });
	const prepared = await h.service.quickPrepare(ctx, { instruction: ask, grant });
	const active = await h.service.listRecords(h.ctx, { status: 'active' });
	const dbRows = await rows(h, "SELECT r.id,v.event_date FROM records r JOIN record_versions v ON r.id=v.record_id AND r.current_version=v.version WHERE r.status='active'");
	t.diagnostic(JSON.stringify({ active: active.length, recall: prepared.recallCards.length, verified: active[0]?.evidenceKind,
		date: dbRows[0]?.event_date ?? null, status: job.status }));
	assert.deepEqual([active.length, prepared.recallCards.length, dbRows.length], allowed ? [1, 1, 1] : [0, 0, 0]);
	if (!allowed) return;
	const saved = await h.service.getRecord(h.ctx, active[0]!.id);
	assert.ok(saved);
	assert.equal(prepared.recallCards[0]?.recordId, saved.id);
	assert.equal(prepared.recallCards[0]?.text, candidate.summary);
	assert.equal(saved.summary, candidate.summary);
	assert.equal(saved.evidenceKind, tool ? 'verified' : 'unverified');
	if (candidate.kind === 'belief') return;
	if (!tool) assert.match(saved.body, /^用户(?:报告|自述)/u);
	const date = tool ? cited?.at : input.date;
	assert.deepEqual([saved.eventDate ?? null, dbRows[0]?.event_date, prepared.recallCards[0]?.at], [date ?? null, date ?? null, date ?? null]);
}

export function appendStatement(messages: import('../../../types').Message[], follow: { user:string } | { receipt:string; failed?:boolean }) {
	if ('user' in follow) {
		messages.splice(-1,0,{ role:'user',content:follow.user });
		return;
	}
	const next=messagesFor('请核实归档', '检查最终状态', follow.receipt);
	next[1]!.toolCalls![0]!.id='call-2';
	next[2]!.toolCallId='call-2';
	if(follow.failed) next[2]!.isError=true;
	messages.splice(-1,0,next[1]!,next[2]!);
}
