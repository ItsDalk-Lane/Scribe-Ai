import assert from 'node:assert/strict';
import { ADDRESS, BELIEF, R, commitTask3, openDb, payloadOf, response, type Fix3Harness, type ModelRequest } from './s5Fix3Harness';
import { EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT, DREAM_SYSTEM_PROMPT } from '../backgroundContract';
export async function rows(h: Fix3Harness, sql: string, ...args: string[]) {
	const db = await openDb(h.service.dbPath);
	try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
export async function task(h: Fix3Harness, id = 'one', instruction = BELIEF.quote, messages?: import('../../../types').Message[]) {
	await commitTask3(h, { id, taskId: 't-' + id, instruction, messages, extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
}
export function json(value: unknown) { return response(JSON.stringify(value)); }
export const restricted = '仅限本地处理，禁止外发。';
export function result(request: ModelRequest, action = 'parallel') {
	const p = payloadOf(request) as { current: { id: string; v: number }[]; evidence: { kind: string; text: string }[]; items: { id: string; text: string }[] };
	if (request.system === EXTRACT_SYSTEM_PROMPT) {
		const quote = p.evidence.find(e => e.kind === 'user')!.text;
		return json({ candidates: [{ ...BELIEF, quote, summary: quote.replace(/^以后/u, '') }] });
	}
	if (request.system === RECONCILE_SYSTEM_PROMPT) {
		const { id, v } = p.current[0]!;
		return json({ action, target: action === 'add' ? null : { id, v }, refs: ['U1'], reason: '已核对适用范围。' });
	}
	if (request.system === DREAM_SYSTEM_PROMPT) return json({ proposals: [] });
	const first = p.items[0]!;
	return json({ summary: [{ text: first.text, ids: [first.id] }], timeline: [], links: [first.id], gaps: [] });
}
export async function sent(request: ModelRequest) {
	assert.ok(request.onDispatch);
	await request.onDispatch(ADDRESS, 0);
	return result(request);
}
