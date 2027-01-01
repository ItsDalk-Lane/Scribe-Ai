import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
	makeService, ownerContext, tempVault, tempDirectory, conversationStore, workspaceObject, TEST_OWNER, TEST_DEVICE,
} from './fixtures';
import type { MemoryV2Context, MemoryV2RecipientBinding } from '../types';
import type { ModelRequest, ModelResponse } from '../../../types';
import { DREAM_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT } from '../backgroundContract';
import type { MemoryV2QuickEmbedder } from '../quickTypes';
import { memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey } from '../quickVectors';

/** S5-FIX1 整理、主题与本地索引维护红绿回归。 */

const R: MemoryV2RecipientBinding = { providerId: 'bg', model: 'bg-model', protocol: 'openai-completions', baseUrl: 'https://bg.example/v1', fingerprint: 'fp-bg' };
const ADDRESS = 'https://bg.example/v1/chat/completions';
const USER_PREFIX = '本次输入（只读 JSON）\n';

function response(content: string): ModelResponse {
	return { content, toolCalls: [], stopReason: 'end', raw: {} as never };
}

function payloadOf(request: ModelRequest): Record<string, unknown> {
	return JSON.parse(request.messages[0]!.content.slice(USER_PREFIX.length)) as Record<string, unknown>;
}

/** 虚构本机嵌入器：确定性向量，只用于验证产品接线与生命周期，不代表真实 BGE 推理。 */
function fictionalEmbedder(identity = 'fictional-bge-v1', dimensions = 8): MemoryV2QuickEmbedder & { calls: string[][] } {
	const calls: string[][] = [];
	return {
		calls,
		identity: () => identity,
		dimensions: () => dimensions,
		isolated: true,
		available: () => true,
		embed: async (texts, _query, signal) => {
			calls.push([...texts]);
			if (signal.aborted) throw new Error('aborted');
			return texts.map(text => {
				const vector = new Float32Array(dimensions);
				for (let index = 0; index < dimensions; index++) vector[index] = ((text.charCodeAt(index % Math.max(1, text.length)) || 0) % 97) / 97;
				return vector;
			});
		},
	};
}

async function harness(t: Parameters<typeof makeService>[0], options: {
	send?: (request: ModelRequest) => Promise<ModelResponse>;
	embedder?: MemoryV2QuickEmbedder;
	verifyWorkspace?: (workspace: import('../../workspace').Workspace) => Promise<boolean> | boolean;
	now?: () => number;
} = {}) {
	const vault = await tempVault(t);
	const calls: ModelRequest[] = [];
	const service = makeService(t, vault, {
		conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
		...(options.embedder ? { quick: { embedder: options.embedder } } : {}),
		...(options.verifyWorkspace ? { verifyWorkspace: options.verifyWorkspace } : {}),
		...(options.now ? { now: options.now } : {}),
		background: {
			resolveReceiver: () => R,
			idleDelayMs: 60_000,
			send: async request => {
				calls.push(request);
				await request.beforeSend?.(ADDRESS);
				if (options.send) return await options.send(request);
				await request.onDispatch?.(ADDRESS, 0);
				return response(JSON.stringify({ proposals: [] }));
			},
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true,     });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	return { vault, service, ctx, calls };
}

type H = Awaited<ReturnType<typeof harness>>;

async function seedVerifiedRecord(h: H, summary: string, subject: string, eventDate: string) {
	return h.service.createRecord(h.ctx, { summary, subject, topic: subject, kind: 'cognition', scopeType: 'workspace', eventDate });
}

void test('S5-FIX1-C01 整理必须携带真实获准短证据；过期与仅限本地材料不得进入整理和主题请求', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === WIKI_SYSTEM_PROMPT) return response(JSON.stringify({ summary: [], timeline: [], links: [], gaps: [] }));
			if (request.system === DREAM_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
			const evidence = (payloadOf(request) as { evidence: { id: string; kind: string; text: string }[] }).evidence;
			const user = evidence.find(item => item.kind === 'user')!;
			return response(JSON.stringify({ candidates: [{ cid: 'C1', kind: 'belief', subject: user.text.slice(2, 8), topic: '归档', summary: user.text.replace(/^以后/u, ''), when: '批量归档', refs: [user.id], quote: user.text, steps: [], result: '', limit: '' }] }));
		},
	});
	const { captureTaskGrant } = await import('../capture');
	const { startEntry, messagesEntry, finishEntry, ordinaryMessages } = await import('./fixtures');
	for (const [id, taskId, instruction] of [['c-c1a', 't-c1a', '以后归档前先校验清单。'], ['c-c1b', 't-c1b', '以后归档前补齐漏项。']] as const) {
		const grant = await captureTaskGrant(h.service, {
			ownerContext: TEST_OWNER, request: { conversationId: id, instruction, refs: [], workspace: { mode: 'vault', path: h.vault } } as never,
			capturedBy: 'submit', recipient: R, extractRecipient: R, workspace: { mode: 'vault', path: h.vault }, taskId,
		});
		const raw = conversationStore(h.vault);
		await raw.append(id, [
			startEntry(id, taskId, instruction, { workspace: { mode: 'vault', path: h.vault }, memoryV2Grant: grant } as never),
			messagesEntry(taskId, ordinaryMessages(instruction)),
			finishEntry(taskId, 'done'),
		]);
		h.service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	}
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	// 两项获准事实的对象不同但同名。用户先合并，再按稳定编号核对过期输入过滤。
	const views=async()=> (await h.service.libraryView(h.ctx)).topics.filter(t=>t.title==='归档');
	const [left,right]=await views();
	assert.ok(left&&right);
	const op={id:left.id,version:left.version,edit:{kind:'merge' as const,target:right.id}};
	const {confirm}=await h.service.editWiki(h.ctx,op);
	await h.service.editWiki(h.ctx,{...op,confirm});
	// 过期条目。
	await h.service.createRecord(h.ctx, { summary: '过期规则。', subject: left.members[0]!.subject,topic:'归档', kind: 'cognition', scopeType: 'workspace', validity: { from: 1, until: 2 } });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '归档',topicId:(await views())[0]!.id });
	await h.service.backgroundDrain();
	const dream = h.calls.find(request => request.system === DREAM_SYSTEM_PROMPT);
	assert.ok(dream, '未发出整理请求');
	const payload = payloadOf(dream) as { items: { text: string }[]; evidence: { id: string; kind: string; text: string }[] };
	assert.equal(payload.evidence.length > 0, true, '整理证据集合恒空');
	assert.equal(payload.items.some(item => item.text.includes('过期规则')), false, '过期材料进入整理请求');
	const wiki = h.calls.find(request => request.system === WIKI_SYSTEM_PROMPT);
	assert.ok(wiki);
	const wikiPayload = payloadOf(wiki) as { items: { text: string }[] };
	assert.equal(wikiPayload.items.some(item => item.text.includes('过期规则')), false, '过期材料进入主题请求');
});

void test('S5-FIX1-C02 目录工作区排程保留设备与签名版本；启用真实凭证核验后两项任务仍可执行', async t => {
	const directory = await tempDirectory(t);
	const verified: string[] = [];
	const h = await harness(t, {
		verifyWorkspace: workspace => {
			verified.push(JSON.stringify([workspace.mode, workspace.path, workspace.device ?? '', workspace.version ?? '']));
			return workspace.mode !== 'directory' || (Boolean(workspace.version) && workspace.device === TEST_DEVICE);
		},
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify(request.system === WIKI_SYSTEM_PROMPT ? { summary: [], timeline: [], links: [], gaps: [] } : { proposals: [] }));
		},
	});
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(directory) };
	await h.service.createRecord(ctx, { summary: '目录规则甲。', subject: '目录', topic: '目录', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await h.service.createRecord(ctx, { summary: '目录规则乙。', subject: '目录', topic: '目录', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-08' });
	await h.service.backgroundEnqueueConsolidation(ctx, { scopeType: 'workspace', topic: '目录' });
	await h.service.backgroundDrain();
	const jobs = await h.service.backgroundListJobs(ctx);
	assert.equal(jobs.length > 0, true);
	assert.equal(jobs.every(job => job.status !== 'stale' && job.error !== 'workspace-changed'), true, '目录工作区任务报工作区不可用');
	const modelJobs = jobs.filter(job => job.kind === 'dream' || job.kind === 'wiki');
	assert.equal(modelJobs.length >= 2, true);
	assert.equal(modelJobs.every(job => job.status === 'success'), true, '目录工作区模型任务未成功');
	assert.equal(h.calls.length,1,'手工档案只有主题维护需要请求');
});

void test('S5-FIX1-C03 跨工作区待办隔离：工作区 B 不得列出工作区 A 的待办', async t => {
	const vault = await tempVault(t);
	const dirA = await tempDirectory(t);
	const dirB = await tempDirectory(t);
	const service = makeService(t, vault, { conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }) });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true,   });
	const ctxA: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dirA) };
	const ctxB: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dirB) };
	await service.createRecord(ctxA, { summary: '甲区规则一。', subject: '甲', kind: 'cognition', scopeType: 'workspace' });
	await service.createRecord(ctxA, { summary: '甲区规则二。', subject: '甲', kind: 'cognition', scopeType: 'workspace' });
	await service.createRecord(ctxB, { summary: '乙区规则一。', subject: '乙', kind: 'cognition', scopeType: 'workspace' });
	await service.createRecord(ctxB, { summary: '乙区规则二。', subject: '乙', kind: 'cognition', scopeType: 'workspace' });
	await service.backgroundEnqueueConsolidation(ctxA, { scopeType: 'workspace' });
	await service.backgroundEnqueueConsolidation(ctxB, { scopeType: 'workspace' });
	const jobsB = await service.backgroundListJobs(ctxB);
	const jobsA = await service.backgroundListJobs(ctxA);
	assert.equal(jobsB.length > 0, true);
	assert.equal(jobsA.length > 0, true);
	const bindingB = await service.resolveWorkspace(workspaceObject(dirB));
	const bindingA = await service.resolveWorkspace(workspaceObject(dirA));
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(service.dbPath, { readOnly: true });
	const rows = handle.prepare('SELECT id, workspace_key FROM background_jobs').all() as { id: string; workspace_key: string }[];
	handle.close();
	const keyById = new Map(rows.map(row => [row.id, row.workspace_key]));
	const keyOf = (id: string) => keyById.get(id);
	const allKeys = new Set(rows.map(row => row.workspace_key));
	assert.equal(allKeys.size, 2, '待办未按真实工作区隔离');
	assert.equal(jobsB.every(job => keyOf(job.id) === bindingB.key), true, '工作区 B 列出了工作区 A 的待办');
	assert.equal(jobsA.every(job => keyOf(job.id) === bindingA.key), true, '工作区 A 列出了工作区 B 的待办');
});

void test('S5-FIX1-C04 同一天修改记录后重新安排主题必须产生新待办；内容无变化隔天零调用', async t => {
	let day = Date.parse('2026-06-03T08:00:00Z');
	const h = await harness(t, {
		now: () => day,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify(request.system === WIKI_SYSTEM_PROMPT ? { summary: [], timeline: [], links: [], gaps: [] } : { proposals: [] }));
		},
	});
	const record = await seedVerifiedRecord(h, '周报先列风险。', '周报', '2026-06-03');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	await h.service.backgroundDrain();
	const before = h.calls.length;
	assert.equal(before > 0, true);
	// 同一天修改记录后重新安排主题。
	await h.service.correctRecord(h.ctx, { id: record.record.id, expectedVersion: 1, summary: '周报先列风险，再列进展。' });
	const enqueued = await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	assert.equal(enqueued >= 1, true, '同一天修改记录后新增待办为零');
	await h.service.backgroundDrain();
	assert.equal(h.calls.length > before, true);
	// 内容没有变化，隔天不应再产生整理和主题请求。
	const settled = h.calls.length;
	day = Date.parse('2026-06-04T08:00:00Z');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, settled, '内容无变化隔天仍产生整理和主题请求');
});

void test('S5-FIX1-C05 主题重建事务性替换：旧页失效、新页有效，且按完整基础版本集合决定是否重建', async t => {
	let day = Date.parse('2026-06-03T08:00:00Z');
	const h = await harness(t, {
		now: () => day,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system !== WIKI_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
			const items = (payloadOf(request) as { items: { id: string; text: string; at: string | null }[] }).items;
			return response(JSON.stringify({
				summary: items.map(item => ({ text: item.text, ids: [item.id] })),
				timeline: items.filter(item => item.at).map(item => ({ at: item.at!, text: item.text, ids: [item.id] })),
				links: items.map(item => item.id), gaps: [],
			}));
		},
	});
	const record = await seedVerifiedRecord(h, '周报先列风险。', '周报', '2026-06-03');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	await h.service.backgroundDrain();
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const countValid = () => {
		const handle = new Sqlite!.DatabaseSync(h.service.dbPath, { readOnly: true });
		const row = handle.prepare("SELECT COUNT(*) AS c FROM derived_items WHERE kind = 'wiki' AND status = 'valid'").get() as { c: number };
		handle.close();
		return Number(row.c);
	};
	assert.equal(countValid(), 1);
	// 隔天修改基础记录后重建：旧页必须失效，新页有效，任务成功。
	day = Date.parse('2026-06-04T08:00:00Z');
	await h.service.correctRecord(h.ctx, { id: record.record.id, expectedVersion: 1, summary: '周报先列风险，再列进展。' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	const drained = await h.service.backgroundDrain();
	assert.equal(drained.failed, 0, '隔天重建任务显示成功但旧页失效');
	assert.equal(countValid(), 1, '重建后没有有效新页或留下多份有效页');
});

void test('S5-FIX1-C06 超过单包上限须稳定分组并完整覆盖；时间线日期必须得到全部引用卡片支持', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system !== WIKI_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
			const items = (payloadOf(request) as { items: { id: string; text: string; at: string | null }[] }).items;
			// 两条不同日期来源，只让其中一个日期相符。
			const first = items.find(item => item.at === '2026-06-03');
			const second = items.find(item => item.at === '2026-06-08');
			const mixed = first && second
				? [{ at: first.at!, text: '混合日期。', ids: [first.id, second.id] }]
				: [];
			return response(JSON.stringify({ summary: [], timeline: mixed, links: [], gaps: [] }));
		},
	});
	for (let index = 0; index < 21; index++) {
		await seedVerifiedRecord(h, `归档规则${index}。`, '归档', index % 2 === 0 ? '2026-06-03' : '2026-06-08');
	}
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '归档' });
	await h.service.backgroundDrain();
	const wikiCalls = h.calls.filter(request => request.system === WIKI_SYSTEM_PROMPT);
	const covered = new Set<string>();
	for (const request of wikiCalls) {
		const items = (payloadOf(request) as { items: { id: string }[] }).items;
		assert.equal(items.length <= 20, true);
		for (const item of items) covered.add(item.id);
	}
	assert.equal(covered.size, 21, '21 条记录只有前 20 条进入处理');
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(h.service.dbPath, { readOnly: true });
	const rows = handle.prepare("SELECT content FROM derived_items WHERE kind = 'wiki' AND status = 'valid'").all() as { content?: string }[];
	handle.close();
	const timelineCount = rows.reduce((total, row) => {
		const parsed = JSON.parse(row.content ?? '{}') as { timeline?: unknown[] };
		return total + (parsed.timeline?.length ?? 0);
	}, 0);
	assert.equal(timelineCount, 0, '引用两条不同日期来源时只要一个日期相符便通过');
});

void test('S5-FIX1-C07 空集合失效只影响本范围；另一范围同主题不受影响', async t => {
	const vault = await tempVault(t);
	const dirA = await tempDirectory(t);
	const dirB = await tempDirectory(t);
	const calls: ModelRequest[] = [];
	const service = makeService(t, vault, {
		conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
		background: {
			resolveReceiver: () => R,
			idleDelayMs: 60_000,
			send: async request => {
				calls.push(request);
				await request.beforeSend?.(ADDRESS);
				await request.onDispatch?.(ADDRESS, 0);
				const items = (payloadOf(request) as { items?: { id: string; text: string; at: string | null }[] }).items ?? [];
				return response(JSON.stringify(request.system === WIKI_SYSTEM_PROMPT
					? { summary: items.map(item => ({ text: item.text, ids: [item.id] })), timeline: [], links: [], gaps: [] }
					: { proposals: [] }));
			},
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true,   });
	const ctxA: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dirA) };
	const ctxB: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dirB) };
	const recordB = await service.createRecord(ctxB, { summary: '乙区周报规则。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await service.backgroundEnqueueConsolidation(ctxB, { scopeType: 'workspace', topic: '周报' });
	await service.backgroundDrain();
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const validIn = (scopeKey: string) => {
		const handle = new Sqlite!.DatabaseSync(service.dbPath, { readOnly: true });
		const row = handle.prepare("SELECT COUNT(*) AS c FROM derived_items WHERE kind = 'wiki' AND status = 'valid' AND scope_key = ?").get(scopeKey) as { c: number };
		handle.close();
		return Number(row.c);
	};
	const bindingB = await service.resolveWorkspace(workspaceObject(dirB));
	const bindingA = await service.resolveWorkspace(workspaceObject(dirA));
	assert.equal(validIn(bindingB.key), 1);
	// A 区空集合失效操作不得影响 B 区同主题页。
	await service.backgroundEnqueueConsolidation(ctxA, { scopeType: 'workspace', topic: '周报' });
	await service.backgroundDrain();
	assert.equal(validIn(bindingB.key), 1, '空集合失效操作未按真实范围限定');
	assert.equal(validIn(bindingA.key), 0);
	void recordB;
});

void test('S5-FIX1-C08 后台实际构建并维护本地向量索引：新增、编辑、失效、撤回、重建与模型变化', async t => {
	const embedder = fictionalEmbedder();
	const h = await harness(t, { embedder });
	const record = await seedVerifiedRecord(h, '归档前先校验清单。', '归档', '2026-06-03');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	assert.equal(embedder.calls.length > 0, true, '文档嵌入调用为零，没有生成向量索引');
	const vectorPath = memoryV2VectorCachePath(h.vault);
	const raw = JSON.parse(await readFile(vectorPath, 'utf8')) as { version: number; identity: string; dimensions: number; rows: { key: string; vector: number[] }[] };
	assert.equal(raw.identity, 'fictional-bge-v1');
	assert.equal(raw.dimensions, 8);
	const binding = await h.service.resolveWorkspace({ mode: 'vault', path: h.vault });
	const libraryId = (await import('../scope')).libraryIdForVault;
	const key = memoryV2VectorKey({
		libraryId: await libraryId(h.vault), scopeType: 'workspace', scopeKey: binding.key,
		recordId: record.record.id, version: 1, contentHash: memoryV2VectorContentHash(record.record),
		identity: raw.identity, dimensions: raw.dimensions,
	});
	assert.equal(raw.rows.some(row => row.key === key), true, '新增条目没有生成向量');
	// 编辑后旧向量必须失效并生成新版本向量。
	await h.service.correctRecord(h.ctx, { id: record.record.id, expectedVersion: 1, summary: '归档前先校验清单并补齐。' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const afterEdit = JSON.parse(await readFile(vectorPath, 'utf8')) as typeof raw;
	assert.equal(afterEdit.rows.some(row => row.key === key), false, '编辑后旧向量仍保留');
	// 忘记后向量必须撤下。
	await h.service.forgetRecord(h.ctx, { id: record.record.id, expectedVersion: 2 });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const afterForget = JSON.parse(await readFile(vectorPath, 'utf8')) as typeof raw;
	assert.equal(afterForget.rows.length, 0, '撤回后向量未清理');
});

void test('S5-FIX1-C09 模型或维度变化后旧向量不可比较；禁用本地语义时清理并且前台不补向量', async t => {
	const embedder = fictionalEmbedder('fictional-bge-v1', 8);
	const h = await harness(t, { embedder });
	await seedVerifiedRecord(h, '归档前先校验清单。', '归档', '2026-06-03');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const vectorPath = memoryV2VectorCachePath(h.vault);
	const first = JSON.parse(await readFile(vectorPath, 'utf8')) as { identity: string; dimensions: number; rows: unknown[] };
	assert.equal(first.rows.length, 1);
	// 更换模型身份：旧向量整体不可比较，必须重建。
	await writeFile(vectorPath, JSON.stringify({ ...first, identity: 'fictional-bge-v2' }), 'utf8');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	// 禁用本地语义后清理现存向量。
	await h.service.updateLibrarySettings(ownerContext(), { localSemantic: false });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const cleaned = await readFile(vectorPath, 'utf8').catch(() => '');
	const parsed = cleaned ? JSON.parse(cleaned) as { rows?: unknown[] } : { rows: [] };
	assert.equal((parsed.rows ?? []).length, 0, '禁用后未清理现存向量');
	// 前台召回不得新增文档嵌入调用。
	const before = embedder.calls.length;
	await h.service.quickPrepare(h.ctx, { instruction: '归档流程是什么？', grant: null });
	assert.equal(embedder.calls.length, before, '前台增加了补向量或生成请求');
});

void test('S5-FIX1-C10 索引维护异常降级：嵌入失败时保留文本检索且不阻断其他后台任务', async t => {
	const failing: MemoryV2QuickEmbedder = {
		identity: () => 'fictional-failing', dimensions: () => 8, isolated: true, available: () => true,
		embed: async () => { throw new Error('模拟嵌入失败'); },
	};
	const h = await harness(t, { embedder: failing });
	await seedVerifiedRecord(h, '归档前先校验清单。', '归档', '2026-06-03');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	const drained = await h.service.backgroundDrain();
	assert.equal(drained.processed >= 1, true);
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.length, 1, '索引异常导致记录丢失');
	const grant = await h.service.captureGrant(h.ctx, { request: { conversationId: 'conv-c10', instruction: '归档流程是什么？', refs: [] }, entry: 'agent', capturedBy: 'submit', recipient: R, workspace: { mode: 'vault', path: h.vault }, taskId: 'task-c10', targetVersion: 'tv-c10' });
	const prepared = await h.service.quickPrepare({ ...h.ctx, conversationId: 'conv-c10', taskId: 'task-c10', targetVersion: 'tv-c10', recipient: R }, { instruction: '归档流程是什么？', grant });
	assert.equal(prepared.allowed, true, '索引异常后文本检索不可用');
});

void test('S5-FIX1-C11 索引文件原子写入：损坏或中断不得留下半份索引', async t => {
	const embedder = fictionalEmbedder();
	const h = await harness(t, { embedder });
	await seedVerifiedRecord(h, '归档前先校验清单。', '归档', '2026-06-03');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const vectorPath = memoryV2VectorCachePath(h.vault);
	const good = await readFile(vectorPath, 'utf8');
	// 模拟中断留下的半份文件：后台重建必须恢复完整索引而不是沿用损坏内容。
	await mkdir(join(h.vault, '.scribe-ai', 'memory-v2'), { recursive: true });
	await writeFile(vectorPath, good.slice(0, Math.floor(good.length / 2)), 'utf8');
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const repaired = JSON.parse(await readFile(vectorPath, 'utf8')) as { rows: unknown[] };
	assert.equal(repaired.rows.length, 1, '损坏索引未被重建');
});
