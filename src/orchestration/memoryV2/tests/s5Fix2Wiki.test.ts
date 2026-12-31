import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, response, harness, waitFor, openDb, payloadOf } from './s5Fix2Harness';
import { WIKI_SYSTEM_PROMPT } from '../backgroundContract';
import { ownerContext } from './fixtures';

/** S5-FIX2 组 11：多主题工作区授权范围、手工/编辑自动增量维护、集合变化复核、分包失效整页处理。 */

function wikiResponder() {
	return async (request: import('../../../types').ModelRequest) => {
		await request.onDispatch?.(ADDRESS, 0);
		if (request.system !== WIKI_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
		const payload = payloadOf(request) as { items: { id: string; text: string; at: string | null }[] };
		return response(JSON.stringify({
			summary: [{ text: payload.items.map(item => item.text).join('；'), ids: [payload.items[0]!.id] }],
			timeline: [], links: payload.items.slice(0, 6).map(item => item.id), gaps: [],
		}));
	};
}

async function validWikiCount(dbPath: string): Promise<number> {
	const handle = await openDb(dbPath);
	const row = handle.prepare("SELECT COUNT(*) AS c FROM derived_items WHERE kind = 'wiki' AND status = 'valid'").get() as { c: number };
	handle.close();
	return Number(row.c);
}

void test('S5-FIX2-W01 同一工作区同时存在周报与季报：指定重建周报不得因范围版本不一致失效', async t => {
	const h = await harness(t, { consolidate: true, send: wikiResponder() });
	await h.service.createRecord(h.ctx, { summary: '周报先列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await h.service.createRecord(h.ctx, { summary: '外发周报只列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-08' });
	await h.service.createRecord(h.ctx, { summary: '季报先列收益。', subject: '季报', topic: '季报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-30' });
	await h.service.createRecord(h.ctx, { summary: '季报附风险说明。', subject: '季报', topic: '季报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-07-01' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	await h.service.backgroundDrain();
	const jobs = await h.service.backgroundListJobs(ownerContext());
	const wiki = jobs.find(job => job.kind === 'wiki')!;
	assert.ok(wiki);
	assert.equal(wiki.status, 'success', `多主题工作区主题任务失效：${wiki.error ?? ''}`);
	// 手工保存自动维护周报与季报两个主题页，指定重建周报成功且不影响另一主题。
	assert.equal(await validWikiCount(h.service.dbPath), 1,'仅重建请求的主题');
});

void test('S5-FIX2-W02 手工保存同主题记录自动安排主题维护', async t => {
	let now=100000;const h = await harness(t, {now:()=>now,consolidate: true,idleDelayMs:30,send:wikiResponder() });
	await h.service.createRecord(h.ctx, { summary: '周报先列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await h.service.createRecord(h.ctx, { summary: '外发周报只列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-08' });
	now+=600000;await h.service.backgroundDrain();
	const settled = await waitFor(async () => {
		const jobs = await h.service.backgroundListJobs(ownerContext());
		return jobs.some(job => job.kind === 'wiki' && job.status === 'success');
	}, 5000);
	assert.equal(settled, true, '手工保存两条同主题记录后自动调度只有整理和索引没有主题任务');
	assert.equal(await validWikiCount(h.service.dbPath), 1);
});

void test('S5-FIX2-W03 编辑后原主题页失效必须自动生成替代页', async t => {
	let now=100000;const h = await harness(t, {now:()=>now,consolidate: true,idleDelayMs:30,send:wikiResponder() });
	const first = await h.service.createRecord(h.ctx, { summary: '周报先列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await h.service.createRecord(h.ctx, { summary: '外发周报只列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-08' });
	now+=600000;await h.service.backgroundDrain();
	await waitFor(async () => (await validWikiCount(h.service.dbPath)) === 1, 5000);
	await h.service.correctRecord(h.ctx, { id: first.record.id, expectedVersion: 1, summary: '周报先列风险，再列进展。' });
	now+=600000;await h.service.backgroundDrain();
	const rebuilt = await waitFor(async () => {
		if ((await validWikiCount(h.service.dbPath)) !== 1) return false;
		const handle = await openDb(h.service.dbPath);
		const row = handle.prepare("SELECT content FROM derived_items WHERE kind = 'wiki' AND status = 'valid'").get() as { content: string } | undefined;
		handle.close();
		return Boolean(row?.content?.includes('再列进展'));
	}, 5000);
	assert.equal(rebuilt, true, '编辑后原主题页失效没有自动生成替代页');
});

void test('S5-FIX2-W04 主题请求期间新增同主题记录：旧输入生成的页不得成为有效页', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, {
		consolidate: true,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system !== WIKI_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
			await gate;
			const payload = payloadOf(request) as { items: { id: string; text: string }[] };
			return response(JSON.stringify({ summary: [{ text: payload.items[0]!.text, ids: [payload.items[0]!.id] }], timeline: [], links: [], gaps: [] }));
		},
	});
	await h.service.createRecord(h.ctx, { summary: '周报先列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await h.service.createRecord(h.ctx, { summary: '外发周报只列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-08' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.some(request => request.system === WIKI_SYSTEM_PROMPT));
	await h.service.createRecord(h.ctx, { summary: '周报新增第三条。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-10' });
	release!();
	await draining;
	assert.equal(await validWikiCount(h.service.dbPath), 0, '请求期间新增记录后旧输入生成的页仍成为有效页');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs.filter(job => job.kind === 'wiki' && job.status === 'success').length, 0);
});

void test('S5-FIX2-W05 任一分包引用越界：整页按失效处理，不得以残缺覆盖显示成功', async t => {
	let packet = 0;
	const h = await harness(t, {
		consolidate: true,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system !== WIKI_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
			packet++;
			const payload = payloadOf(request) as { items: { id: string; text: string }[] };
			if (packet === 1) {
				return response(JSON.stringify({ summary: [{ text: '越界结论。', ids: ['M999'] }], timeline: [], links: [], gaps: [] }));
			}
			return response(JSON.stringify({ summary: [{ text: payload.items[0]!.text, ids: [payload.items[0]!.id] }], timeline: [], links: [], gaps: [] }));
		},
	});
	for (let index = 0; index < 21; index++) {
		await h.service.createRecord(h.ctx, { summary: `周报规则 ${index}。`, subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	}
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	await h.service.backgroundDrain();
	const jobs = await h.service.backgroundListJobs(ownerContext());
	const wiki = jobs.find(job => job.kind === 'wiki')!;
	assert.notEqual(wiki.status, 'success', '分包失效依赖仍以残缺覆盖显示成功');
	assert.equal(await validWikiCount(h.service.dbPath), 0, '分包越界后仍生成有效主题页');
});