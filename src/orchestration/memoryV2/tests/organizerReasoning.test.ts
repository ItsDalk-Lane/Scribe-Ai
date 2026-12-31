import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundReasoningPreference } from '../backgroundOps';
import { DREAM_SYSTEM_PROMPT, EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT, type BackgroundCard } from '../backgroundContract';
import { ownerContext, tempDirectory, workspaceObject } from './fixtures';
import { ADDRESS, BELIEF, commitTask, harness, payloadOf, response } from './s5Fix2Harness';

void test('A05 A06 按证据范围、条件和目标数量建议档位，不改变提取或整理材料', () => {
	const evidence = [{ id: 'U1', kind: 'user', text: BELIEF.quote, at: '2026-06-03' }];
	const statement = { ...BELIEF, summary: BELIEF.quote };
	const receipt = { ...evidence[0], id: 'V1', kind: 'verified' };
	const first = { id: 'M1', scope: 'workspace', text: '清单先写总数。', when: '客户清单', at: null, refs: ['U1'] };
	const cards = [first, { ...first, id: 'M2' }];
	const decide = (stage: 'reconcile' | 'dream', patch: Record<string, unknown> = {}) =>
		backgroundReasoningPreference(stage, { candidate: statement, current: cards, items: cards, evidence, skills: false, ...patch });
	assert.equal(backgroundReasoningPreference('extract', { evidence }), 'low');
	for (const text of ['周报只在竹简项目使用。','我喜欢出行带水杯，当天往返除外。','Please use a list except for quotes.']) {
		assert.equal(backgroundReasoningPreference('extract', { evidence: [{ ...evidence[0], text }] }), 'medium');
	}
	assert.equal(backgroundReasoningPreference('extract', { evidence: [...evidence, receipt] }), undefined);
	assert.equal(backgroundReasoningPreference('extract', { evidence: [...evidence, { ...evidence[0], id: 'U2' }] }), undefined);
	assert.equal(backgroundReasoningPreference('extract', { evidence: [{ ...evidence[0], text: '字'.repeat(81) }] }), undefined);
	assert.equal(backgroundReasoningPreference('wiki', { items: cards }), undefined);
	for (const stage of ['reconcile', 'dream'] as const) {
		assert.equal(decide(stage), stage === 'dream' ? 'low' : 'medium');
		assert.equal(decide(stage, { evidence: [receipt] }), undefined);
		for (const other of [cards.concat({ ...first, id: 'M3' }), cards.map(c => ({ ...c, scope: 'personal' })),
			cards.map(c => ({ ...c, text: '文'.repeat(81) }))]) {
			assert.equal(decide(stage, { items: other, current: other }), undefined);
		}
	}
	assert.equal(decide('reconcile', { current: [first] }), 'low');
	for (const [quote, prior] of [
		['清单默认列出费用。', '清单默认不列出费用。'],
		['清单默认不列出费用。', '清单默认列出费用。'],
		['清单先列费用，再列进度。', '清单先列进度，再列费用。'],
	] as const) {
		assert.equal(decide('reconcile', { current: [{ ...first, text: prior }], candidate: { ...statement, quote, summary: quote },
			evidence: [{ ...evidence[0], text: quote }] }), 'medium');
	}
	assert.equal(decide('reconcile', { candidate: { ...statement, kind: 'method' } }), undefined);
	assert.equal(decide('reconcile', { candidate: BELIEF }), undefined);
	assert.equal(decide('reconcile', { evidence: [{ ...evidence[0], text: BELIEF.quote + '仅限本周。' }] }), undefined);
	assert.equal(decide('dream', { skills: true }), undefined);
	const varied = { ...first, id: 'M2', text: '清单先写总数，再写金额。' };
	for (const when of ['客户清单', '客户 清单。', '']) {
		assert.equal(decide('dream', { items: [first, { ...varied, when }] }), undefined);
	}
	assert.equal(decide('dream', { items: [first, { ...varied, when: '内部清单' }] }), 'medium');
	assert.equal(decide('dream', { items: [first, { ...first, id: 'M2', at: '2026-06-04' }] }), undefined);
	assert.equal(decide('dream', { items: [first, { ...first, id: 'M2', refs: ['missing'] }] }), undefined);
	assert.equal(decide('dream', { items: [first, { ...first, id: 'M2', refs: ['U1', 'U2'] }] }), undefined);
});

void test('A05 A09 A19 自动选档保持同一接收方，裁决和整理均不读取另一个工作区的同名档案', async t => {
	const device = 'a'.repeat(64);
	const place = async () => ownerContext({ entry: 'agent', workspace: workspaceObject(await tempDirectory(t), device) });
	const [a, b] = await Promise.all([place(), place()]);
	const stages: string[] = [];
	const packets: string[] = [];
	const h = await harness(t, { now: () => Date.parse('2026-06-03T10:01:00Z'), deviceBinding: device, verifyWorkspace: () => true,
		authorizeSource: () => ({ allowed: true }),
		send: async req => {
			await req.onTransmission?.(ADDRESS);
			await req.onDispatch?.(ADDRESS, 0);
			const data = payloadOf(req);
			if (req.system === EXTRACT_SYSTEM_PROMPT) {
				stages.push('extract');
				const text = (data.evidence as { text: string }[])[0]!.text;
				const when = text.slice(0, 4);
				return response(JSON.stringify({ candidates: [{ ...BELIEF, quote: text, summary: text, when, preference: null }] }));
			}
			if (req.system === RECONCILE_SYSTEM_PROMPT) {
				stages.push('reconcile');
				packets.push(JSON.stringify(data));
				const { id, v } = (data.current as BackgroundCard[])[0]!;
				return response(JSON.stringify({ action: 'parallel', target: { id, v }, refs: ['U1'], reason: '适用对象不同。' }));
			}
			if (req.system === DREAM_SYSTEM_PROMPT) {
				stages.push('dream');
				packets.push(JSON.stringify(data));
				return response('{"proposals":[]}');
			}
			return response('{"summary":[],"timeline":[],"links":[],"gaps":[]}');
		} });
	const give = async (ctx: typeof a, id: string, instruction: string) => {
		await commitTask(h, { id, taskId: id, workspace: ctx.workspace, instruction, messages: [
			{ role: 'user', content: instruction }, { role: 'assistant', content: '收到。' },
		] });
		await h.service.backgroundDrain();
	};
	await give(b, 'other', '松柏项目周报一律注明银色印章。');
	await give(a, 'first', '星河项目周报一律列出成本。');
	await give(a, 'second', '石榴项目周报一律列出进展。');
	await h.service.backgroundEnqueueConsolidation(a, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	assert.deepEqual(stages.slice(0, 4), ['extract', 'extract', 'extract', 'reconcile']);
	assert.ok(stages.includes('dream'));
	for (const req of h.calls) {
		assert.equal(req.model, h.state.extract?.model);
		assert.equal(req.providerId, h.state.extract?.providerId);
		assert.deepEqual(req.tools, []);
		assert.equal(req.maxTokens, undefined);
		const medium = req.system === EXTRACT_SYSTEM_PROMPT || req.system === DREAM_SYSTEM_PROMPT;
		assert.equal(req.reasoningPreference, medium ? 'medium' : req.system === RECONCILE_SYSTEM_PROMPT ? 'low' : undefined);
	}
	assert.ok(packets.every(p => !p.includes('松柏') && !p.includes('银色印章')));
	assert.equal((await h.service.listRecords(a)).length, 2);
	assert.equal((await h.service.listRecords(b)).length, 1);
	assert.deepEqual(await h.service.listRules(b), []);
});
