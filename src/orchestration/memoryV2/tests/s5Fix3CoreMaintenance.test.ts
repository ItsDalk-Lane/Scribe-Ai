import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { harness3, ADDRESS, BELIEF, fictionalEmbedder, commitTask3, R, payloadOf, messagesEntry, ordinaryMessages, startEntry, type Fix3Harness } from './s5Fix3Harness';
import { finishEntry } from './fixtures';
import { task, json, result, rows, restricted, sent } from './s5Fix3CoreHelpers';
import { memoryV2VectorCachePath } from '../quickVectors';
import { DREAM_SYSTEM_PROMPT, EXTRACT_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT, type BackgroundCard, type BackgroundEvidence } from '../backgroundContract';

async function manual(h: Fix3Harness, n: number, personal = false, shared = false) {
	for (let i=0; i<n; i++) await h.service.createRecord(h.ctx, { summary: shared?'共用规则。':'周报独立规则' + i + '。', body:'周报独立规则' + i + '。', subject: '周报', topic: '周报',
		scopeType: personal ? 'personal' : 'workspace', confirmations: { scopeExpansion: true } });
}
async function automatic(h: Fix3Harness, n: number) {
	for (let i=0; i<n; i++) await commitTask3(h, { id: 'auto' + i, taskId: 't' + i, instruction: '以后项目' + i + '归档核验清单。', extractRecipient: R });
	await h.service.backgroundDrain();
	assert.equal((await h.service.listRecords(h.ctx, { status: 'active' })).length,n);
	await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace'});
	await h.service.backgroundDrain();
}
for (const mode of ['merge','dream-sensitive','wiki-sensitive','evidence']) void test('S5-FIX3-M 整理与主题实际证据 ' + mode, async t => {
	const h = await harness3(t, { consolidate: true, limits: { dailyLimit: 100, monthlyLimit: 100 }, send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		const p = payloadOf(req) as { items: BackgroundCard[]; evidence: BackgroundEvidence[] };
		if (req.system === EXTRACT_SYSTEM_PROMPT) {
			const quote = p.evidence.find(e => e.kind === 'user')!.text, subject = quote.match(/项目\d+/u)![0];
			return json({ candidates: [{ ...BELIEF, quote, summary: quote.slice(2), topic: '归档', subject, when: subject }] });
		}
		if (req.system === DREAM_SYSTEM_PROMPT && (mode === 'merge' || mode === 'dream-sensitive')) {
			return json({ proposals: [{ type: mode === 'merge' ? 'merge' : 'link', ids: p.items.map(i => i.id),
				refs: p.evidence.map(e => e.id), text: mode === 'merge' ? '可合并。' : restricted, when: '' }] });
		}
		if (mode === 'wiki-sensitive' && req.system === WIKI_SYSTEM_PROMPT) {
			return json({ summary: [{ text: restricted, ids: [p.items[0]!.id] }], timeline: [], links: [], gaps: [] });
		}
		return result(req);
	} });
	await automatic(h,mode === 'evidence' ? 21 : 2);
	const packets = h.calls.filter(r => r.system === DREAM_SYSTEM_PROMPT).map(r => payloadOf(r) as { items: BackgroundCard[]; evidence: BackgroundEvidence[] });
	assert.ok(packets.length);
	if (mode === 'evidence') {
		assert.equal(new Set(packets.flatMap(p => p.items.map(i => i.id))).size, 21);
		assert.equal(new Set(packets.flatMap(p => p.evidence.map(e => e.id))).size,21);
		assert.ok(packets.every(p => p.evidence.length>0 && p.items.every(i => i.refs.some(id => p.evidence.some(e => e.id === id)))));
	} else {
		const kind = mode === 'merge' ? 'consolidation-merge' : mode === 'dream-sensitive' ? 'consolidation-link' : 'wiki';
		assert.equal((await rows(h,"SELECT id FROM derived_items WHERE kind=? AND status='valid'",kind)).length, 0);
		if (mode.endsWith('sensitive')) assert.ok((await h.service.backgroundListJobs(h.ctx)).some(j => j.error === 'restricted-batch'));
	}
});
for (const mode of ['different','same','personal','days']) void test('S5-FIX3-W 自动维护、跨包汇总和续跑 ' + mode, async t => {
	let now = Date.parse('2026-06-05T12:00:00Z');
	const h = await harness3(t, { consolidate: true, now: () => now, limits: { dailyLimit: mode === 'days' ? 1 : 100 }, send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		if (req.system !== WIKI_SYSTEM_PROMPT) return result(req);
		const items = (payloadOf(req) as { items: BackgroundCard[] }).items;
		return json({ summary: items.slice(0,4).map(i => ({ text: mode === 'same' ? '共用规则。' : i.text, ids: [i.id] })), timeline: [], links: items.slice(0,3).map(i => i.id), gaps: [] });
	} });
	await manual(h,mode === 'personal' ? 2 : 21, mode === 'personal', mode === 'same');
	if (mode === 'days') {
		await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
		for (let d = 0; d < 5; d++) { await h.service.backgroundDrain(); now += 86400000; }
		for (const prompt of [WIKI_SYSTEM_PROMPT]) {
			const packets = h.calls.filter(r => r.system === prompt).map(r => (payloadOf(r) as { items: BackgroundCard[] }).items);
			assert.deepEqual([packets.length, new Set(packets.flatMap(p => p.map(i => i.id))).size], [2,21]);
		}
	} else { await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'personal'});await h.service.backgroundDrain(); }
	if (mode === 'personal') {
		assert.equal(h.calls.length, 1);
		assert.ok(h.calls.every(r => (payloadOf(r) as { items: BackgroundCard[] }).items.every(i => i.scope === 'personal')));
		return;
	}
	const wiki = (await rows(h,"SELECT * FROM derived_items WHERE kind='wiki' AND status='valid'"))[0]!;
	assert.ok(wiki);
	const page = JSON.parse(String(wiki.content)) as { summary: { text: string; ids: string[] }[] };
	assert.equal(page.summary.length, mode === 'same' ? 1 : 5);
	assert.equal(new Set(page.summary.flatMap(i => i.ids)).size,5);
	assert.equal((await rows(h,'SELECT * FROM derived_inputs WHERE derived_id=?',String(wiki.id))).length,21);
});

async function vectorCount(h: Fix3Harness) {
	try { return (JSON.parse(await readFile(memoryV2VectorCachePath(h.vault),'utf8')) as { rows: unknown[] }).rows.length; }
	catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw e; }
}
for (const mode of ['cancel','pause']) void test('S5-FIX3-I 计算中阻止迟到索引落盘 ' + mode, async t => {
	const embedder = fictionalEmbedder();
	let received: AbortSignal | undefined, stopped = false;
	embedder.embed = async (texts, _query, signal) => {
		received = signal;
		const job = (await h.service.backgroundListJobs(h.ctx)).find(j => j.kind === 'index' && j.status === 'running')!;
		if (mode === 'cancel') stopped = await h.service.backgroundCancel(job.id, h.ctx);
		else { h.service.backgroundPause(); stopped = true; }
		return texts.map(() => new Float32Array(8).fill(0.2));
	};
	const h = await harness3(t, { embedder });
	await manual(h,1);
	await h.service.backgroundDrain();
	assert.ok(stopped);
	const jobs = await h.service.backgroundListJobs(h.ctx);
	assert.deepEqual([received?.aborted,await vectorCount(h),jobs.some(j => j.kind === 'index' && j.status === 'success')], [true,0,false]);
});
for (const mode of ['delete','replace','preferences']) void test('S5-FIX3-I 来源撤回后自动清理旧向量 ' + mode, async t => {
	const h = await harness3(t, { embedder: fictionalEmbedder(), send: sent });
	await task(h);
	await h.service.backgroundDrain();
	assert.equal(await vectorCount(h),1);
	if (mode === 'delete') { await h.raw.delete('one'); await h.service.handleConversationDeleted('one'); }
	else if (mode === 'replace') {
		await h.raw.replaceFrom('one','t-one',[startEntry('one','t-one','新要求。',{ workspace: h.ctx.workspace }),
			messagesEntry('t-one',ordinaryMessages('新要求。')),finishEntry('t-one','done')]);
		await h.service.handleConversationChanged('one');
	} else { h.authorize.allowed = false; await h.service.handleSourcePreferencesChanged(); }
	await h.service.backgroundDrain(); await h.service.backgroundDrain();
	assert.equal((await h.service.listRecords(h.ctx, {})).filter(r => r.verification === 'ok' && r.status === 'active').length,0);
	assert.equal(await vectorCount(h),0);
});
