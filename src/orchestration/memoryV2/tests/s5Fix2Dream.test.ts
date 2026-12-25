import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BELIEF, R, ADDRESS, response, harness, commitTask, payloadOf } from './s5Fix2Harness';
import { DREAM_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT, EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT } from '../backgroundContract';
import { serializeMemoryMarkdown, type MemoryEntryContent } from '../../memory/markdown';
import { DEFAULT_MEMORY_ROOT, memoryEntryPath, workspaceScopeId } from '../../memory/paths';
import type { MemoryV2Context } from '../types';
import { TEST_OWNER } from './fixtures';

/** S5-FIX2 组 10：受限卡片不得进入任何派发；同任务证据不构成独立来源；事件日期、完整建议与分包覆盖。 */

function oldEntry(id: string, summary: string, scope: MemoryEntryContent['scope'], category: MemoryEntryContent['category']): MemoryEntryContent {
	return {
		version: 1, status: 'active', title: id, summary, tags: [], conditions: [],
		experience: { success: '', steps: [] }, failures: [], result: '', verification: '', evidence: [], supersedes: [],
		notes: '', createdAt: 1, updatedAt: 1, category, scope, id,
	};
}

async function importRestrictedCard(h: { vault: string; service: import('../service').MemoryV2Service; ctx: MemoryV2Context }) {
	const wsId = workspaceScopeId('/tmp/fictional-workspace');
	const binding = await h.service.resolveWorkspace({ mode: 'vault', path: h.vault });
	const entry = oldEntry('restricted-card', '仅限本地处理，禁止外发的归档规则。', { kind: 'workspace', workspaceId: wsId }, 'decision');
	const path = memoryEntryPath(DEFAULT_MEMORY_ROOT, entry.scope, entry.category, entry.id);
	const absolute = join(h.vault, path);
	await mkdir(join(absolute, '..'), { recursive: true });
	await writeFile(absolute, serializeMemoryMarkdown(entry), 'utf8');
	const preview = await h.service.previewLegacyImport(h.ctx, { workspaceMapping: { [wsId]: binding.key } });
	await h.service.confirmLegacyImport(h.ctx, { token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey), workspaceMapping: { [wsId]: binding.key } });
}

void test('S5-FIX2-M01 仅限本地处理的手写记录不得进入整理与主题实际请求', async t => {
	const h = await harness(t, {
		consolidate: true,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === WIKI_SYSTEM_PROMPT) {
				const payload = payloadOf(request) as { items: { id: string; text: string }[] };
				return response(JSON.stringify({ summary: [{ text: payload.items[0]!.text, ids: [payload.items[0]!.id] }], timeline: [], links: [], gaps: [] }));
			}
			return response(JSON.stringify({ proposals: [] }));
		},
	});
	await importRestrictedCard(h);
	await h.service.createRecord(h.ctx, { summary: '周报先列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await h.service.createRecord(h.ctx, { summary: '外发周报只列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-08' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	await h.service.backgroundDrain();
	const sent = h.calls.map(request => request.messages[0]!.content).join('\n');
	assert.equal(sent.includes('仅限本地处理'), false, '受限手写记录进入整理或主题实际请求');
});

void test('S5-FIX2-M02 同一任务两条消息生成的记录不得支持跨任务规律建议', async t => {
	const h = await harness(t, {
		consolidate: true,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === EXTRACT_SYSTEM_PROMPT) {
				return response(JSON.stringify({ candidates: [
					{ ...BELIEF, subject: '归档甲', topic: '归档甲', summary: '归档前先校验清单。', when: '批量归档', quote: '以后归档前先校验清单。', refs: ['U1'] },
					{ ...BELIEF, cid: 'C2', subject: '归档乙', topic: '归档乙', summary: '归档后复核结果。', when: '批量归档', quote: '以后归档后复核结果。', refs: ['U2'] },
				] }));
			}
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				return response(JSON.stringify({ action: 'add', target: null, refs: ['U1'], reason: '无旧项。' }));
			}
			if (request.system === DREAM_SYSTEM_PROMPT) {
				const payload = payloadOf(request) as { items: { id: string }[]; evidence: { id: string }[] };
				return response(JSON.stringify({ proposals: [{ type: 'pattern', ids: payload.items.map(item => item.id), refs: payload.evidence.map(item => item.id), text: '两次归档都先校验清单。', when: '批量归档' }] }));
			}
			return response(JSON.stringify({ summary: [], timeline: [], links: [], gaps: [] }));
		},
	});
	const instruction = '以后归档前先校验清单。';
	await commitTask(h, {
		instruction, extractRecipient: R,
		messages: [
			{ role: 'user', content: instruction },
			{ role: 'user', content: '以后归档后复核结果。' },
			{ role: 'assistant', content: '已完成。' },
		],
	});
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.length, 2, '同一任务两项记录未写入');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const handle = await (await import('./s5Fix2Harness')).openDb(h.service.dbPath);
	const derived = handle.prepare("SELECT COUNT(*) AS c FROM derived_items WHERE kind LIKE 'consolidation-%' AND status = 'valid'").get() as { c: number };
	handle.close();
	assert.equal(Number(derived.c), 0, '同一原始任务的两条证据被当成独立来源写成跨任务规律');
});

void test('S5-FIX2-M03 整理证据日期使用事件发生日而不是来源入库日', async t => {
	const h = await harness(t, {
		consolidate: true,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === EXTRACT_SYSTEM_PROMPT) return response(JSON.stringify({ candidates: [BELIEF] }));
			if (request.system === DREAM_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
			return response(JSON.stringify({ summary: [], timeline: [], links: [], gaps: [] }));
		},
	});
	await commitTask(h, { extractRecipient: R, finishedAt: Date.parse('2026-06-03T10:00:00Z') });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	await h.service.createRecord(h.ctx, { summary: '另一条规则。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const dream = h.calls.find(request => request.system === DREAM_SYSTEM_PROMPT)!;
	assert.ok(dream);
	const evidence = (payloadOf(dream) as { evidence: { id: string; at: string }[] }).evidence;
	const auto = evidence.find(item => !item.id.startsWith('src_manual'));
	assert.ok(auto, '整理缺少自动学习来源证据');
	assert.equal(auto.at, '2026-06-03', '证据日期使用来源入库日期未对应实际事件日期');
});

void test('S5-FIX2-M04 建议存储完整保留结论、条件、类型与对应证据', async t => {
	const h = await harness(t, {
		consolidate: true,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === EXTRACT_SYSTEM_PROMPT) {
				const evidence = (payloadOf(request) as { evidence: { kind: string; text: string }[] }).evidence;
				const user = evidence.find(item => item.kind === 'user')!;
				return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: user.text.replace(/^以后/u, ''), quote: user.text }] }));
			}
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				const payload = payloadOf(request) as { current: { id: string; v: number }[] };
				const target = payload.current[0]!;
				return response(JSON.stringify({ action: 'parallel', target: { id: target.id, v: target.v }, refs: ['U1'], reason: '条件不同可并存。' }));
			}
			if (request.system === DREAM_SYSTEM_PROMPT) {
				const payload = payloadOf(request) as { items: { id: string }[]; evidence: { id: string }[] };
				if (payload.items.length < 2 || payload.evidence.length < 2) return response(JSON.stringify({ proposals: [] }));
				return response(JSON.stringify({ proposals: [{ type: 'pattern', ids: payload.items.slice(0, 2).map(item => item.id), refs: payload.evidence.slice(0, 2).map(item => item.id), text: '两次任务都确认了周报顺序。', when: '周报' }] }));
			}
			return response(JSON.stringify({ summary: [], timeline: [], links: [], gaps: [] }));
		},
	});
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后外发周报只列风险。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const { openDb } = await import('./s5Fix2Harness');
	const handle = await openDb(h.service.dbPath);
	const rows = handle.prepare("SELECT content FROM derived_items WHERE kind = 'consolidation-pattern' AND status = 'valid'").all() as { content: string }[];
	handle.close();
	assert.equal(rows.length >= 1, true, '独立来源的规律建议未写入');
	const stored = JSON.parse(rows[0]!.content) as { type?: string; when?: string; refs?: string[]; ids?: string[]; text?: string };
	assert.equal(stored.type, 'pattern', '建议存储仅保留结论');
	assert.equal(stored.when, '周报', '建议存储缺少适用条件');
	assert.equal(Array.isArray(stored.refs) && stored.refs.length >= 2, true, '建议存储缺少对应短证据');
});

void test('S5-FIX2-M05 二十一条记录的整理完整覆盖而不是只处理前二十项', async t => {
	const h = await harness(t, {
		consolidate: true,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify({ proposals: [] }));
		},
	});
	for (let index = 0; index < 21; index++) {
		await h.service.createRecord(h.ctx, { summary: `整理规则 ${index}。`, subject: '整理', topic: '整理', kind: 'cognition', scopeType: 'workspace' });
	}
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const dreams = h.calls.filter(request => request.system === DREAM_SYSTEM_PROMPT);
	const covered = new Set<string>();
	for (const request of dreams) {
		for (const item of (payloadOf(request) as { items: { id: string }[] }).items) covered.add(item.id);
	}
	assert.equal(covered.size, 21, '21 条记录的整理只处理前 20 项');
	void TEST_OWNER;
});