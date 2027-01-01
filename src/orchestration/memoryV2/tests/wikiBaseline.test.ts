import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { join } from 'node:path';
import { RESIDENT_PATH } from '../db';
import { WIKI_SYSTEM_PROMPT, type BackgroundCard, type WikiOutput } from '../backgroundContract';
import { day, topicSignals } from '../topics';
import { makeService } from './fixtures';
import { session } from './s4MemorySession';
import { ADDRESS, payloadOf, R } from './s5Fix2Harness';
import { json, result } from './s5Fix3CoreHelpers';
import { validateSearchResultShape } from '../toolContract';

// 同一组虚构材料已从特征测试转为目标回归。S0 的脱敏结果保存在文档目录。
const original = '周报必须先列风险，再列进展。';
const second = '周报每周五发送。';
const inverse = '周报禁止列出风险。';
const date = '2026-06-08';
const event = original;
const gap = '发送时刻是否已经确认？';
const empty = (): WikiOutput => ({ summary: [], timeline: [], links: [], gaps: [] });
const claim = (items: BackgroundCard[], text: string): WikiOutput => ({
	...empty(), summary: [{ text, ids: [items.find(item => item.text === original)!.id] }],
});

async function scenario(t: TestContext, generate: (items: BackgroundCard[], round: number) => WikiOutput) {
	let now = Date.UTC(2026, 5, 10, 8);
	const calls: { versions: number[]; packet: WikiOutput }[] = [];
	const h = await session(t, { now: () => now, background: {
		resolveReceiver: () => R, idleDelayMs: 60_000,
		send: async request => {
			await request.onDispatch!(ADDRESS, 0);
			if (request.system !== WIKI_SYSTEM_PROMPT) return result(request);
			const { items } = payloadOf(request) as { items: BackgroundCard[] };
			const packet = generate(items, calls.length);
			calls.push({ versions: items.map(i => i.v), packet });
			return json(packet);
		},
	} });
	const { memory, admin } = h;
	const add = async (summary: string, topic = '周报') => (await memory.createRecord(admin,
		{ scopeType: 'workspace', summary, subject: topic, topic, eventDate: date })).record;
	const first = await add(original);
	await add(second);
	const topic = async () => (await memory.libraryView(admin)).topics.find(item => item.title === '周报')!;
	const id = (await topic()).id;
	async function advance(ms: number) {
		now += ms;
		await memory.backgroundDrain();
	}
	async function read(key = id) {
		const before = h.requests.length;
		const answer = await h.invoke('查询当前周报要求。', { mode: 'detail', id: key }, 'SearchMemory');
		assert.ok(h.requests.length - before >= 2);
		assert.equal(answer.status, 'ok');
		assert.ok(validateSearchResultShape(answer));
		return answer;
	}
	async function inspect() {
		const view = await topic();
		const { DatabaseSync } = await import('node:sqlite');
		const db = new DatabaseSync(memory.dbPath, { readOnly: true });
		try {
			db.prepare('ATTACH DATABASE ? AS resident').run(join(memory.vaultRoot, RESIDENT_PATH));
			const row = db.prepare("SELECT status,content FROM derived_items WHERE kind='wiki'").get();
			const topicRow = db.prepare('SELECT body, states FROM topics WHERE id=?').get(id)!;
			const published = db.prepare("SELECT a.value archive, r.value resident FROM meta a JOIN resident.meta r USING(key) WHERE a.key='published'").get()!;
			assert.equal(published.archive, published.resident);
			assert.ok(db.prepare('SELECT 1 FROM resident.directory WHERE id=?').get(id));
			const received = await read();
			const ranking=topicSignals(db,view.members,'先列风险').get(first.id)??0;
			const tools=h.requests.at(-1)!.messages.filter(m=>m.role==='tool').map(m=>m.content);
			const page = row?.content ? JSON.parse(String(row.content)) as WikiOutput : null;
			t.diagnostic('wiki-trace ' + JSON.stringify({
				ranking,tools:tools.length,versions: calls.map(c => c.versions), published: published.archive,
				archive: row?.status ?? 'none', body: !!topicRow.body, states: view.states.length, visible: view.summary.length,
				parts: page && [page.summary.length, page.timeline.length, page.links.length, page.gaps.length],
				requests: h.requests.slice(-2).map(r => r.messages.map(m => m.role)),
				tool: { fields: Object.keys(received).sort(), items: received.items.length, truncated: received.truncated,
					inverse: received.detail?.includes(inverse), summary: received.detail?.includes('主题概要'),
					timeline: received.detail?.includes('时间线'), gaps: received.gaps.length },
			}));
			return { ranking,tools,page, status: row?.status, view, received, topicRow };
		} finally { db.close(); }
	}
	return { ...h, id, first, add, read, inspect, advance, calls };
}

for (const text of [original, inverse]) void test('Wiki W01 逐项引用 ' + (text === original ? '原句' : '相反结论'), async t => {
	const h = await scenario(t, items => claim(items, text));
	await h.advance(600_000);
	const { page, view, received, ranking,tools } = await h.inspect();
	assert.equal(h.calls[0]!.packet.summary[0]!.ids[0], h.first.id);
	assert.deepEqual(received.items.map(i => i.text).sort(), [original, second].sort());
	const accepted = text === original;
	assert.equal(ranking,accepted?2:0);
	assert.equal(tools.at(-1)?.includes(inverse),false);
	assert.equal(tools.at(-1)?.includes(original),true);
	assert.equal(tools.at(-1)?.includes('主题概要'),accepted);
	assert.equal(page?.summary.some(s => s.text === text) ?? false, accepted);
	assert.equal(view.summary.includes(text), accepted);
	assert.equal(received.detail?.includes('主题概要\n' + text), accepted);
	const record = await h.read(h.first.id);
	assert.equal(record.items.length, 1);
	assert.equal(record.items[0]!.text, original);
});

for (const change of [false, true]) void test('Wiki W02 空结果 ' + (change ? '新增成员对照' : '原成员周期复核'), async t => {
	const h = await scenario(t, (items, round) => round === 0 ? claim(items, original) : empty());
	await h.advance(599_999);
	assert.equal(h.calls.length, 0);
	await h.advance(1);
	const before = await h.inspect();
	assert.equal(before.status, 'valid');
	assert.equal(before.ranking,2);
	assert.ok(before.received.detail?.includes('主题概要\n' + original));
	if (change) await h.add('周报附上日期。');
	await h.advance(7 * day);
	const after = await h.inspect();
	assert.equal(h.calls.length, 2);
	assert.deepEqual(h.calls[1]!.packet, empty());
	assert.equal(after.status, 'invalid');
	assert.equal(after.ranking,0);
	assert.equal(after.tools.at(-1)?.includes('主题概要'),false);
	assert.equal(after.page, null);
	const members = after.view.members.map(m => [m.id, m.version]).sort();
	if (!change) assert.deepEqual(members, before.view.members.map(m => [m.id, m.version]).sort());
	assert.equal(after.received.items.length, change ? 3 : 2);
	const stale = false;
	assert.equal(!!after.topicRow.body, stale);
	assert.equal(after.view.states.length > 0, stale);
	assert.equal(after.view.summary.includes(original), stale);
	assert.equal(after.received.detail?.includes('主题概要\n' + original), stale);
	assert.ok(after.received.items.some(i => i.text === original));
	await h.advance(1);
	assert.equal(h.calls.length, 2);
});

for (const change of ['跨窗口更正未读成员', '原成员周期撤页']) void test('Wiki W06 W19 同轮续读前' + change + '使已投递的首段失效', async t => {
	const h = await scenario(t, (items, round) => round === 0 ? claim(items, original) : empty());
	await h.advance(600_000);
	const other = makeService(t, h.memory.vaultRoot, { ownerContext: '', deviceBinding: '' });
	const page = (await other.libraryView(h.admin)).topics.find(p => p.id === h.id)!;
	assert.equal(page.members.length, 2);
	let calls = 0;
	h.onSearch(async result => {
		if (++calls !== 1) {
			assert.equal(result.status, 'stale');
			return;
		}
		assert.equal(result.items.length, 1);
		assert.ok(result.detail?.includes('主题概要\n' + original));
		const next = result.detail?.match(/W_[a-f0-9]{24}/u)?.[0];
		assert.ok(next);
		if (change === '跨窗口更正未读成员') {
			const unseen = page.members.find(m => m.id !== result.items[0]!.id)!;
			await other.correctRecord(h.admin, { id: unseen.id, expectedVersion: unseen.version, summary: '本周不发送周报。' });
		} else {
			await h.advance(7 * day);
			assert.equal(h.calls.length, 2);
		}
		return next;
	});
	const replay = await h.invoke('按段复查周报。', { mode: 'detail', id: h.id, limit: 1 }, 'SearchMemory');
	assert.equal(calls, 2);
	assert.equal(replay.status, 'stale');
	const sent = h.requests.at(-1)!.messages.filter(m => m.role === 'tool');
	assert.equal(sent.length, 2);
	for (const m of sent) {
		assert.equal(m.content.includes(original), false);
		assert.equal(m.content.includes(second), false);
		assert.equal(m.content.includes('主题概要'), false);
	}
});

void test('Wiki W03 同范围可见的另一主题作为链接目标', async t => {
	let other = '';
	const h = await scenario(t, items => ({ ...claim(items, original), topics: [other] }));
	await h.add('交付预计推迟。', '周报交付风险');
	other = (await h.memory.libraryView(h.admin)).topics.find(item => item.title === '周报交付风险')!.id;
	await h.advance(600_000);
	const { page } = await h.inspect();
	assert.equal(h.calls[0]!.packet.topics![0], other);
	assert.equal(page?.topics?.includes(other),true);
	const topic=(await h.memory.libraryView(h.admin)).topics.find(v=>v.id===h.id)!;
	const proposal=topic.proposals.find(p=>p.edit.kind==='link');
	assert.ok(proposal);
	const edit={id:h.id,version:topic.version,edit:proposal.edit};
	const preview=await h.memory.editWiki(h.admin,edit);
	await h.memory.editWiki(h.admin,{...edit,confirm:preview.confirm});
	assert.ok((await h.read()).detail?.includes(other));
	assert.ok(h.requests.at(-1)?.messages.some(m=>m.role==='tool'&&m.content.includes(other)));
});

void test('Wiki W03 时间线、相关记录、缺口从已保存页面到模型请求', async t => {
	const h = await scenario(t, items => ({ ...claim(items, original), timeline: [{ text: event, at: date, ids: [items.find(c => c.text === original)!.id] }],
		links: [items[1]!.id], gaps: [gap] }));
	await h.advance(600_000);
	const { page, received } = await h.inspect();
	assert.deepEqual(page?.timeline, h.calls[0]!.packet.timeline);
	assert.deepEqual(page?.links, h.calls[0]!.packet.links);
	assert.deepEqual(page?.gaps, [gap]);
	const tool=h.requests.at(-1)!.messages.filter(m=>m.role==='tool').at(-1)!.content;
	for(const part of [date,event,gap,'相关记忆',page.links[0]!]) assert.ok(tool.includes(part));
	assert.deepEqual([received.detail?.includes('时间线'), received.detail?.includes('相关记忆'), received.gaps.includes(gap)],
		[true,true,true]);
});

void test('Wiki W03 21 条成员的编写分包和连续读取', async t => {
	const h = await scenario(t, items => ({ ...empty(), summary: [{ text: items[0]!.text, ids: [items[0]!.id] }] }));
	for (let n = 3; n <= 21; n++) await h.add('周报要点第' + n + '条。');
	await h.advance(600_000);
	const seen=new Set<string>();
	h.onSearch(result=>{
		for(const item of result.items) assert.ok(!seen.has(item.id) && seen.add(item.id));
		if(seen.size<21) return result.detail?.match(/W_[a-f0-9]{24}/u)?.[0];
		return undefined;
	});
	const { page, received, view } = await h.inspect();
	assert.equal(view.members.length, 21);
	assert.deepEqual(h.calls.map(c => c.versions.length), [20, 1]);
	assert.equal(page?.summary.length, 2);
	assert.equal(received.items.length, 20);
	assert.equal(received.truncated, true);
	assert.deepEqual(seen,new Set(view.members.map(i=>i.id)));
	const tools=h.requests.at(-1)!.messages.filter(m=>m.role==='tool');
	assert.equal(tools.length,2);
	for(const m of view.members)assert.equal(tools.filter(r=>r.content.includes(m.id)).length>=1,true);
	const last=view.members.find(m=>!received.items.some(i=>i.id===m.id))!;
	assert.ok(tools[1]!.content.includes(last.summary));
});
