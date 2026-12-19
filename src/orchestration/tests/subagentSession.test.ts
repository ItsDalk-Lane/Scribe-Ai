import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { AssistantRecord } from '../../modelConversation';
import type { App } from 'obsidian';
import { createAgentLoop } from '../../runtime/agentLoop';
import { bindAgent } from '../../runtime/createAgent';
import { createModelCoordinator } from '../../runtime/modelCoordinator';
import { createRunState } from '../../runtime/runState';
import { createToolCoordinator } from '../../runtime/toolCoordinator';
import { createToolRegistry } from '../../tools';
import { chatTaskTools } from '../../tools/chatTaskTools';
import { createToolExecutor } from '../../tools/executor';
import { readTools } from '../../tools/readTools';
import { writeTools } from '../../tools/writeTools';
import { contactSubagentTool, manageSubagentsTool, reportToParentTool, subagentTools } from '../../tools/subagentTools';
import type { ModelRequest, ModelService, ModelStream, ScribeSettings, SubagentController, SubagentNote, ToolCall } from '../../types';
import { createContextBuilder } from '../context/contextBuilder';
import { promptText } from '../context/promptXml';
import { createSessionController } from '../sessionController';
import { normalizeSettings } from '../settings/defaults';
import { createTask } from '../taskManager';
import { createConversationStore } from '../storage/conversationStore';
import { testSecretStorage } from './testSecretStorage';
import { fixtureToolIntents } from '../../runtime/tests/agentFixture';

const model = { providerId: 'test-provider', model: 'subagent-fixture' };

function reply(content: string, calls: ToolCall[] = [], gate?: Promise<void>, signal?: AbortSignal): ModelStream {
	calls = fixtureToolIntents(calls);
	const raw: AssistantRecord = {
		version: 1,
		content: [
			...(content ? [{ type: 'text' as const, text: content }] : []),
			...calls.map((call) => ({ type: 'toolCall' as const, id: call.id, name: call.name, input: call.input as Record<string, string> })),
		],
		protocol: 'openai-completions',
		provider: model.providerId,
		model: model.model,
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: calls.length ? 'tool-calls' : 'end',
		timestamp: Date.now(),
	};
	return {
		async *[Symbol.asyncIterator]() {
			await gate;
			signal?.throwIfAborted();
			if (content) yield { type: 'text_delta', delta: content, contentIndex: 0 };
		},
		result: () => Promise.resolve({ raw, content, toolCalls: calls, stopReason: calls.length ? 'tool-calls' : 'end' }),
		cancel() {},
	};
}

function report(request: ModelRequest, content: string, gate?: Promise<void>): ModelStream {
	// Follow-ups include earlier tool calls, so bind the receipt to the pending assignment.
	const assignment = request.messages.filter(({ taskPrompt }) => taskPrompt?.assignment).at(-1)?.content
		?? request.messages.find(({ role }) => role === 'user')?.content ?? '';
	const id = 'report-' + Buffer.from(assignment).toString('base64url').slice(-48);
	if (request.messages.some(({ toolCallId }) => toolCallId === id)) return reply('已交稿。');
	return reply('', [{ id, name: reportToParentTool, input: { action: 'report', message: content } }], gate, request.signal);
}

function incoming(request: ModelRequest): SubagentNote[] {
	const successfulCalls = new Set(request.messages.filter(({ role, isError }) => role === 'tool' && !isError).map(({ toolCallId }) => toolCallId));
	const handled = new Set(request.messages.flatMap(({ toolCalls }) => toolCalls ?? []).flatMap(({ id, name, input }) => {
		if (!successfulCalls.has(id)) return [];
		const { result_id, question_id } = input as { result_id?: string; question_id?: string };
		return name === 'review_subagent_result' ? [result_id] : name === contactSubagentTool ? [question_id] : [];
	}));
	const notes = new Map<string, SubagentNote>();
	for (const message of request.messages) {
		for (const { tag, text } of message.promptSections ?? []) {
			if (tag !== 'collaboration-update' || !text.startsWith('Collaboration update\n')) continue;
			for (const note of JSON.parse(text.slice(text.indexOf('\n') + 1)) as SubagentNote[]) {
				if (message.taskPrompt?.notice && note.kind === 'result' && !note.review) {
					if (!handled.has(note.id) && request.messages.at(-1)?.promptSections?.some(({ text }) => text.includes('A subagent submission is awaiting review'))) {
						notes.set(note.id, { ...note, review: { status: 'pending' } });
					}
				} else notes.set(note.id, note);
			}
		}
	}
	return [...notes.values()].filter((note) => {
		if (note.text) assert.ok(!request.system?.includes(JSON.stringify(note)));
		return !handled.has(note.id) || note.kind === 'result' && note.review?.status !== 'pending';
	});
}

function lastConversationMessage(request: ModelRequest) {
	return request.messages.filter(({ content, promptSections }) => content || !promptSections?.length).at(-1);
}

function actionOptions(request: ModelRequest, name: string) {
	const properties = request.tools.find((tool) => tool.name === name)?.inputSchema.properties as
		{ action?: { enum: string[] } } | undefined;
	return properties?.action?.enum;
}

function acceptPending(request: ModelRequest): ToolCall[] {
	return incoming(request).filter(({ kind, review }) => kind === 'result' && review?.status === 'pending').map(({ id, status }) =>
		({ id: `review-${id}`, name: 'review_subagent_result', input: status === 'done'
			? { result_id: id, decision: 'use' }
			: { result_id: id, decision: 'blocked', reason: '任务中途停止。' } }));
}

/** 运行环境为来稿新起的一轮：请求正文带 notice 标记。 */
function noticeRequest(request: ModelRequest): boolean {
	return request.messages.some(({ taskPrompt }) => taskPrompt?.notice === true);
}

async function untilCondition(check: () => boolean | Promise<boolean>, timeout = 6_000): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < timeout) {
		if (await check()) return;
		await delay(20);
	}
	throw new Error('condition timed out');
}

/** 整棵树安静：没有后台轮，也没有仍在跑或排队的子助手。 */
function treeIdle(sessions: ReturnType<typeof createSessionController>, conversationId: string): boolean {
	if (sessions.activity.activeRun(conversationId)) return false;
	return !sessions.subagents!.snapshot(conversationId).agents.some(({ status, queued }) =>
		queued || status === 'running' || status === 'awaiting-approval');
}

void test('a different model service waits for consent and stopping a worker dismisses only its own request', { timeout: 5_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'scribe-subagent-route-'));
	const app = { secretStorage: testSecretStorage(), vault: { adapter: { getBasePath: () => root }, configDir: 'fixture-vault-config', getFileByPath: () => null } } as unknown as App;
	const registry = createToolRegistry([subagentTools]);
	const foreign = { providerId: 'another-provider', model: 'alternate' };
	const authorized: string[] = [];
	const origin = (selection: typeof model) => selection.providerId === model.providerId ? 'https://main.test' : 'https://other.test';
	let rootId: string;
	const models = createModelCoordinator({
		stream(request) {
			if (request.sessionId === rootId) {
				const calls = !noticeRequest(request) && lastConversationMessage(request)?.role === 'user' ? ['A', 'B'].map((name) => ({
					id: `spawn-${name}`, name: 'spawn_agent',
					input: { message: `Check ${name}`, nickname: name, model: `${foreign.providerId}/${foreign.model}` },
				})) : acceptPending(request);
				return reply(calls.length ? '' : 'Parent finished', calls, request.beforeSend?.(`${origin(request)}/chat`));
			}
			const send = request.beforeSend?.(`${origin(request)}/chat`).then(() => {
				if (!authorized.includes(request.sessionId!)) authorized.push(request.sessionId!);
			});
			assert.ok(send);
			return report(request, 'Worker finished', send);
		},
	}, createContextBuilder(registry));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime = { newState: createRunState, createAgent: bindAgent(createAgentLoop(models, tools)), models, tools };
	const settings = normalizeSettings({ ...model, providerModels: { [model.providerId]: [model.model], [foreign.providerId]: [foreign.model] } });
	const sessions = createSessionController(app, settings, runtime, createConversationStore(join(root, 'conversations')),
		undefined, { modelOrigin: origin, send: () => { throw new Error('Unexpected auxiliary request'); } });
	t.after(async () => { sessions.dispose(); await rm(root, { recursive: true, force: true }); });
	rootId = await sessions.createConversation();
	const controls = sessions.subagents!;
	const until = (condition: () => boolean) => new Promise<void>((resolve) => {
		const ready = () => {
			if (condition()) { unsubscribe(); resolve(); }
		};
		const unsubscribe = controls.subscribe(rootId, ready);
		t.after(unsubscribe);
		ready();
	});
	const main = sessions.submit({ conversationId: rootId, instruction: 'Use the alternate model to check A and B.', refs: [] });
	await until(() => controls.snapshot(rootId).requests.length === 2);
	const { requests } = controls.snapshot(rootId);
	assert.equal(authorized.length, 0);
	assert.ok(requests.every((item) => item.kind === 'send' && item.preview.address === 'https://other.test/chat'));
	await controls.stop(rootId, requests[0]!.agentId);
	assert.deepEqual(controls.snapshot(rootId).requests.map(({ id }) => id), [requests[1]!.id]);
	controls.respond(rootId, requests[1]!.id, true);
	await until(() => controls.snapshot(rootId).agents.some(({ status }) => status === 'done'));
	assert.deepEqual(authorized, [requests[1]!.agentId]);
	assert.deepEqual(controls.snapshot(rootId).agents.map(({ status }) => status).sort(), ['cancelled', 'done']);
	const run = await main.result;
	assert.equal(run.status, 'done', run.error);
	// 子助手向父级发起的请求与父级答复都要落盘：停下的记为中断，同意的记为允许。
	const journal = createConversationStore(join(root, 'conversations'));
	const records = (await Promise.all(requests.map(({ agentId }) => journal.subagentThreads.read(rootId, agentId)))).flatMap((items) => items.map(({ record }) => record));
	const asked = records.flatMap((record) => record.kind === 'request' ? [record.request.id] : []);
	assert.deepEqual(asked.sort(), requests.map(({ id }) => id).sort());
	const answers = records.filter((record) => record.kind === 'request-answer');
	assert.equal(answers.length, 2);
	const stopped = answers.find((record) => record.requestId === requests[0]!.id);
	const allowed = answers.find((record) => record.requestId === requests[1]!.id);
	assert.equal(stopped?.aborted, true);
	assert.equal(stopped?.allowed, false);
	assert.equal(allowed?.allowed, true);
});

void test('a dispatched worker completes the parent checklist item while an explorer can only read it', { timeout: 5_000 }, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-subagent-checklist-'));
	const app = { secretStorage: testSecretStorage(), vault: { adapter: { getBasePath: () => directory }, configDir: 'fixture-vault-config', getFileByPath: () => null } } as unknown as App;
	const registry = createToolRegistry([subagentTools, chatTaskTools]);
	const store = createConversationStore(join(directory, 'conversations'));
	let conversationId: string;
	const models = createModelCoordinator({ stream(request) {
		if (request.sessionId === conversationId) {
			if (request.messages.some(({ toolCallId }) => toolCallId === 'created')) {
				// 主聊天可以不等后台分工直接收尾；这里先等结果再核对，保留核对路径的覆盖。
				const reviews = acceptPending(request);
				const running = sessions.subagents?.snapshot(conversationId).agents.some(({ status }) =>
					status === 'idle' || status === 'running' || status === 'awaiting-approval');
				return reviews.length ? reply('', reviews) : running ? reply('', [{ id: 'wait', name: 'wait_agent', input: {} }]) : reply('已核对分工。');
			}
			return reply('', [
				{ id: 'created', name: 'TaskCreate', input: { subject: '核对引用', description: '核对来源' } },
				...['worker', 'explorer'].map((role) => ({ id: role, name: 'spawn_agent', input: { agent_type: role, message: role } })),
			]);
		}
		const readsOnly = request.messages.some(({ role, content }) => role === 'user' && content === 'explorer');
		const permitted = request.tools.map(({ name }) => name);
		assert.ok(permitted.includes('TaskList'));
		assert.equal(permitted.includes('TaskUpdate'), !readsOnly);
		if (request.messages.some(({ toolCallId }) => toolCallId === 'inspect')) return report(request, '已汇报。');
		const update = (id: string, input: Record<string, string>) => ({ id, name: 'TaskUpdate', input: { taskId: '1', ...input } });
		return reply('', [
			{ id: 'inspect', name: 'TaskList', input: { taskId: '1' } },
			...(readsOnly ? [update('forbidden', { subject: '越权改名' })] : [update('claim', { status: 'in_progress' }), update('finish', { status: 'completed' })]),
		]);
	} }, createContextBuilder(registry));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime = { newState: createRunState, createAgent: bindAgent(createAgentLoop(models, tools)), models, tools };
	const sessions = createSessionController(app, normalizeSettings(model), runtime, store);
	t.after(async () => { sessions.dispose(); await rm(directory, { recursive: true, force: true }); });
	conversationId = await sessions.createConversation();
	const main = await sessions.submit({ conversationId, instruction: '派人核对引用。', refs: [] }).result;
	assert.equal(main.status, 'done', main.error);
	const { agents } = sessions.subagents!.snapshot(conversationId);
	assert.equal(agents.length, 2);
	for (const agent of agents) {
		assert.equal(agent.status, 'done');
		const receipt = (id: string) => agent.runs[0]?.state.messages.find(({ toolCallId }) => toolCallId === id);
		assert.equal(receipt('inspect')?.isError, false);
		if (agent.role === 'explorer') assert.match(receipt('forbidden')?.content ?? '', /Tool not authorized/u);
		else {
			const claim = JSON.parse(receipt('claim')?.content ?? '{}') as { owner?: string; status?: string };
			assert.deepEqual([claim.owner, claim.status], [agent.id, 'in_progress']);
			assert.equal(receipt('finish')?.isError, false);
		}
	}
	const item = await store.chatTasks.get(conversationId, '1');
	assert.deepEqual([item.subject, item.status], ['核对引用', 'completed']);
});

function untilSnapshot(controls: SubagentController, id: string, ready: () => boolean) {
	return new Promise<void>((resolve) => {
		const check = () => { if (ready()) { unsubscribe(); resolve(); } };
		const unsubscribe = controls.subscribe(id, check);
		check();
	});
}

async function collaborationFixture(t: TestContext, stream: ModelService['stream'], overrides: Partial<ScribeSettings> = {}, withRead = false) {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-subagent-handoff-'));
	const app = { secretStorage: testSecretStorage(), vault: { adapter: { getBasePath: () => directory }, configDir: 'fixture-vault-config', getFileByPath: () => null } } as unknown as App;
	const registry = createToolRegistry(withRead ? [subagentTools, readTools] : [subagentTools]);
	const store = createConversationStore(join(directory, 'conversations'));
	const open = (stream: ModelService['stream']) => {
		const models = createModelCoordinator({ stream }, createContextBuilder(registry));
		const tools = createToolCoordinator(app, createToolExecutor(registry));
		const runtime = { newState: createRunState, createAgent: bindAgent(createAgentLoop(models, tools)), models, tools };
		const sessions = createSessionController(app, normalizeSettings({ ...model, ...overrides }), runtime, store);
		t.after(() => sessions.dispose());
		return sessions;
	};
	const sessions = open(stream);
	t.after(() => rm(directory, { recursive: true, force: true }));
	return { sessions, store, open, directory };
}

void test('子助手的签收稿按原行验收，回执条数与实到数量分别交给父助手', { timeout: 8_000 }, async (t) => {
	let conversationId: string;
	let resultChecked = false;
	const path = '签收台账.md';
	const receipts = [
		{ id: 'G-1-A', path, line: 2, quantity: 24 },
		{ id: 'G-1-B', path, line: 3, quantity: 17 },
	];
	const stream: ModelService['stream'] = (request) => {
		const beforeSend = request.beforeSend?.('https://fixture.test/chat');
		const result = (id: string) => request.messages.find(({ toolCallId }) => toolCallId === id);
		const call = (id: string, name: string, input: unknown) => reply('', [{ id, name, input }], beforeSend);
		if (request.sessionId === conversationId) {
			if (!noticeRequest(request) && !result('spawn')) return call('spawn', 'spawn_agent',
				{ message: '逐条核对批次 G-1 的签收回执和实到件数。', agent_type: 'explorer' });
			const reviews = acceptPending(request);
			if (reviews.length) return reply('', reviews, beforeSend);
			const completed = request.messages.find(({ content, toolName }) =>
				toolName === 'review_subagent_result' && content.includes('verifiedReceiptTotals'));
			if (completed) {
				const receipt = JSON.parse(completed.content) as { verifiedReceiptTotals?: unknown };
				assert.deepEqual(receipt.verifiedReceiptTotals,
					[{ group: 'G-1', receiptCount: 2, receivedQuantity: 41, unit: '件' }]);
				resultChecked = true;
			}
			return reply('汇总完毕。', [], beforeSend);
		}
		if (!result('read')) return call('read', 'Read', { file_path: path });
		const requestReport = (id: string, rows?: typeof receipts, group = 'G-1') => call(id, reportToParentTool,
			{ action: 'report', message: '两条有效回执。', ...(rows && { receipt_groups: [{ group, unit: '件', receipts: rows }] }) });
		if (!result('missing')) return requestReport('missing');
		assert.match(result('missing')!.content, /receipt_groups/u);
		if (!result('wrong')) return requestReport('wrong', [{ ...receipts[0]!, quantity: 2 }, receipts[1]!]);
		assert.match(result('wrong')!.content, /could not be verified/u);
		if (!result('duplicate')) return requestReport('duplicate', [receipts[0]!, receipts[0]!]);
		assert.match(result('duplicate')!.content, /duplicate receipt ID/u);
		if (!result('region')) return requestReport('region', receipts, '地区文件');
		assert.match(result('region')!.content, /user-specified batch IDs/u);
		return requestReport('valid', receipts);
	};
	const { sessions, store, directory } = await collaborationFixture(t, stream, {}, true);
	await writeFile(join(directory, path), '# 签收\nG-1-A 已签收 24 件\nG-1-B 已签收 17 件\n');
	conversationId = await sessions.createConversation();
	await sessions.submit({ conversationId, instruction: '委派核对批次 G-1 的签收回执和实到件数。', refs: [] }).result;
	await untilCondition(() => Object.values(sessions.subagents!.snapshot(conversationId).submissions ?? {}).length === 1);
	const review = await sessions.submit({ conversationId, instruction: '验收批次 G-1 的签收回执和实到件数。', refs: [] }).result;
	assert.equal(review.status, 'done', review.error);
	await untilCondition(() => resultChecked && treeIdle(sessions, conversationId));
	const { agents, submissions } = sessions.subagents!.snapshot(conversationId);
	const draft = Object.values(submissions ?? {})[0]!;
	assert.match(draft.text, /G-1-A 已签收 24 件/u);
	assert.match(draft.text, /G-1-B 已签收 17 件/u);
	assert.equal(draft.review?.status, 'passed');
	const records = await store.subagentThreads.read(conversationId, agents[0]!.id);
	const saved = records.map(({ record }) => record).find(record => record.kind === 'submission');
	assert.equal(saved?.receiptGroups?.[0]?.receipts.length, 2);
});

for (const interrupted of [false, true]) {
	void test(interrupted ? '子助手中断重开后按请求指引交稿并送达主聊' : '子助手按补交指引交稿并送达主聊', { timeout: 8_000 }, async (t) => {
		let conversationId: string;
		let workerStarted = false;
		let recovered = false;
		let reportObserved = false;
		const draft = '完整稿件。\n结论已附上。';
		let release = () => {};
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const stream: ModelService['stream'] = (request) => {
			const beforeSend = request.beforeSend?.('https://fixture.test/chat');
			if (request.sessionId === conversationId) {
				if (!noticeRequest(request) && !request.messages.some(({ toolCallId }) => toolCallId === 'spawn')) {
					return reply('', [{ id: 'spawn', name: 'spawn_agent', input: { message: '整理完整稿件。' } }], beforeSend);
				}
				const reviews = acceptPending(request);
				if (noticeRequest(request)) assert.ok(request.messages.some(({ content, taskPrompt }) => taskPrompt?.notice && content === draft));
				return reply(reviews.length ? '' : '已收齐。', reviews, beforeSend);
			}
			const text = request.messages.map(promptText).join('\n');
			if (!workerStarted) {
				workerStarted = true;
				assert.match(text, /Use the report action of report_to_parent/u);
				const ready = interrupted ? Promise.all([beforeSend, gate]).then(() => {}) : beforeSend;
				return reply(interrupted ? '' : draft, [], ready, request.signal);
			}
			assert.ok(!request.messages.some(({ toolCallId }) => toolCallId === 'submit'), '子助手交稿后无需再请求模型确认');
			if (interrupted) assert.ok(recovered);
			else assert.match(text, /The final draft is still only in this thread\. Use the report action of report_to_parent/u);
			const tool = /Use the (\w+) action of (\w+) to submit the complete final draft/u.exec(text);
			assert.ok(tool);
			assert.ok(actionOptions(request, tool[2]!)?.includes(tool[1]!));
			reportObserved = true;
			return reply('', [{ id: 'submit', name: tool[2]!, input: { action: tool[1]!, message: draft } }], beforeSend);
		};
		const { sessions, store, open } = await collaborationFixture(t, stream);
		conversationId = await sessions.createConversation();
		const root = sessions.submit({ conversationId, instruction: '委派整理报告。', refs: [] });
		await untilCondition(() => workerStarted);
		assert.equal((await root.result).status, 'done');
		let current = sessions;
		if (interrupted) {
			const old = sessions.subagents!;
			sessions.dispose();
			release();
			await untilCondition(() => old.snapshot(conversationId).agents[0]?.status === 'interrupted');
			current = open(stream);
			const controls = current.subagents!;
			await controls.load(conversationId);
			const agent = controls.snapshot(conversationId).agents[0]!;
			assert.equal(agent.status, 'interrupted');
			const unsubscribe = controls.subscribe(conversationId, () => {
				for (const request of controls.snapshot(conversationId).requests) {
					if (request.kind === 'send') controls.respond(conversationId, request.id, true);
				}
			});
			t.after(unsubscribe);
			recovered = true;
			await controls.resume(conversationId, agent.id);
		}
		await untilCondition(() => treeIdle(current, conversationId) && Object.values(current.subagents!.snapshot(conversationId).submissions ?? {})
			.some(({ review }) => review?.status === 'pending'));
		assert.equal((await store.load(conversationId)).runs.length, 1);
		const review = await current.submit({ conversationId, instruction: '现在核对后台交付的完整稿件。', refs: [] }).result;
		assert.equal(review.status, 'done', review.error);
		await untilCondition(() => treeIdle(current, conversationId) && Object.values(current.subagents!.snapshot(conversationId).submissions ?? {})
			.some(({ review }) => review?.status === 'passed'));
		assert.ok(reportObserved);
		const received = (await store.load(conversationId)).runs.flatMap(({ request, state }) =>
			request.subagentNotice?.kind === 'result' ? [request.instruction] : state.messages
				.filter(({ subagentActivity }) => subagentActivity?.kind === 'result').map(({ content }) => content));
		assert.deepEqual(received, [draft]);
	});
}

void test('a submitted result stays quiet and reaches the main chat on its next requested turn', { timeout: 8_000 }, async (t) => {
	let conversationId: string;
	let release = () => {};
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const { sessions, store } = await collaborationFixture(t, (request) => {
		if (request.sessionId !== conversationId) return report(request, '主动交付的结果', gate);
		if (!noticeRequest(request) && !request.messages.some(({ toolCallId }) => toolCallId === 'spawn')) {
			return reply('', [{ id: 'spawn', name: 'spawn_agent', input: { message: '慢任务', nickname: 'slow' } }]);
		}
		if (request.messages.filter(({ role, taskPrompt }) => role === 'user' && taskPrompt).at(-1)?.content.includes('只查看后台来稿')) {
			assert.ok(incoming(request).some(({ text }) => text === '主动交付的结果'));
			assert.ok(!request.tools.some(({ name }) => name === 'review_subagent_result'));
			return reply('已查看原稿。');
		}
		const reviews = acceptPending(request);
		if (reviews.length) {
			assert.ok(request.messages.at(-1)?.promptSections?.some(({ text }) => text.includes('A subagent submission is awaiting review')));
		}
		return reply(reviews.length ? '' : '先结束本轮', reviews);
	});
	conversationId = await sessions.createConversation();
	const controls = sessions.subagents!;
	const first = await sessions.submit({ conversationId, instruction: '分工核对', refs: [] }).result;
	assert.equal(first.status, 'done', first.error);
	const beforeResult = await store.load(conversationId);
	assert.equal(beforeResult.runs.length, 1);
	assert.equal(beforeResult.runs[0]?.state.waitingForMailbox, undefined);
	release();
	await untilCondition(() => treeIdle(sessions, conversationId) && Object.values(controls.snapshot(conversationId).submissions ?? {}).length === 1);
	assert.equal((await store.load(conversationId)).runs.length, 1);
	assert.equal(controls.supervisor?.().find(row => row.conversationId === conversationId)?.attention, 'review');
	const peek = await sessions.submit({ conversationId, instruction: '只查看后台来稿。', refs: [] }).result;
	assert.equal(peek.status, 'done', peek.error);
	assert.equal(peek.messages.at(-1)?.content, '已查看原稿。');
	assert.equal(peek.turn, 1);
	assert.equal(Object.values(controls.snapshot(conversationId).submissions ?? {})[0]?.review?.status, 'pending');
	const review = await sessions.submit({ conversationId, instruction: '查收后台稿件。', refs: [] }).result;
	assert.equal(review.status, 'done', review.error);
	const saved = await store.load(conversationId);
	const receipt = saved.runs[2]!;
	assert.equal(receipt.request.subagentNotice, undefined);
	assert.ok(receipt.state.messages.some(({ content }) => content.includes('主动交付的结果')));
	assert.equal(saved.runs.length, 3);
	const submission = Object.values(controls.snapshot(conversationId).submissions ?? {})[0];
	assert.equal(submission?.review?.status, 'passed');
});

void test('a delivered and accepted child result permits the first final answer and replaces the pending handoff', { timeout: 8_000 }, async (t) => {
	let conversationId: string;
	let calls = 0;
	const { sessions } = await collaborationFixture(t, (request) => {
		if (request.sessionId !== conversationId) return report(request, '实际结果是 323。');
		calls++;
		if (calls === 1) return reply('', [{ id: 'spawn', name: 'spawn_agent', input: { message: '核算乘积。' } }]);
		if (calls === 2) return reply('', [{ id: 'wait', name: 'wait_agent', input: {} }]);
		if (calls === 3) {
			const reviews = acceptPending(request);
			assert.equal(reviews.length, 1);
			assert.ok(request.messages.at(-1)?.promptSections?.some(({ text }) => text.includes('accept directly when evidence is sufficient')));
			return reply('', reviews);
		}
		assert.equal(calls, 4);
		const notes = incoming(request).filter(({ kind }) => kind === 'result');
		assert.deepEqual(notes.map(({ review, text }) => [review?.status, text]), [['passed', '实际结果是 323。']]);
		assert.ok(request.messages.at(-1)?.promptSections?.some(({ text }) => text.includes('return only the conclusion')));
		return reply('323');
	});
	conversationId = await sessions.createConversation();
	const result = await sessions.submit({ conversationId, instruction: '派一位子助手核算乘积，只汇报结论。', refs: [] }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(calls, 4);
	assert.equal(result.messages.at(-1)?.content, '323');
});

void test('收到子助手来稿后仍按用户要求只交表格', { timeout: 8_000 }, async (t) => {
	let conversationId: string;
	let turns = 0;
	const table = '| 项目 | 结果 |\n| --- | --- |\n| 乘积 | 323 |';
	const { sessions } = await collaborationFixture(t, request => {
		if (request.sessionId !== conversationId) return report(request, '实际结果是 323。');
		if (++turns === 1) return reply('', [{ id: 'spawn', name: 'spawn_agent', input: { message: '核算乘积。' } }]);
		const reviews = acceptPending(request);
		if (reviews.length) return reply('', reviews);
		if (turns === 2) return reply('', [{ id: 'wait', name: 'wait_agent', input: {} }]);
		return reply(table + '\n\n这是子助手核对的结果。');
	});
	conversationId = await sessions.createConversation();
	const result = await sessions.submit({ conversationId, instruction: '派人核算乘积。只交付表格。', refs: [] }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(result.messages.at(-1)?.content, table);
});

void test('steering wakes an explicit subagent wait and preserves the child and the original round', { timeout: 6_000 }, async (t) => {
	let conversationId: string;
	let releaseWorker = () => {};
	const worker = new Promise<void>((resolve) => { releaseWorker = resolve; });
	let recordExplicitWait = (_at: number) => {};
	const explicitWait = new Promise<number>((resolve) => { recordExplicitWait = resolve; });
	t.after(() => releaseWorker());
	const parentRequests: ModelRequest[] = [];
	const { sessions, store } = await collaborationFixture(t, (request) => {
		if (request.sessionId !== conversationId) return report(request, '交付结果', worker);
		parentRequests.push(request);
		if (parentRequests.length === 1) return reply('', [{ id: 'spawn', name: 'spawn_agent', input: { message: '查找证据' } }]);
		if (parentRequests.length === 2) return reply('', [{ id: 'wait', name: 'wait_agent', input: { timeout_ms: 30_000 } }]);
		const reviews = acceptPending(request);
		return reply(reviews.length ? '' : '已经核对', reviews);
	});
	conversationId = await sessions.createConversation();
	const controls = sessions.subagents!;
	const request = { conversationId, instruction: '派发并等待结果', refs: [] };
	const run = sessions.submit(request, { onEvent(event) {
		if (event.type !== 'state' || !event.state.waitingForMailbox) return;
		const began = event.state.mailboxWaitStartedAt;
		if (began === undefined) return;
		if (event.state.pendingCalls.some(({ id }) => id === 'wait')) recordExplicitWait(began);
	} });
	await explicitWait;
	const waitingRun = await store.load(conversationId);
	assert.equal(waitingRun.runs[0]?.step?.phase, 'mailbox');
	assert.equal(waitingRun.runs[0]?.step?.call?.id, 'wait');
	assert.ok(sessions.canSteer(conversationId, run.taskId));
	assert.equal(parentRequests.length, 2);

	const rejected = { id: 'out-of-scope', request: { ...request, instruction: '查阅未授权的资料', refs: [{ path: '../private.md' }] } };
	await store.enqueue(conversationId, rejected);
	await assert.rejects(sessions.steer(run.taskId, rejected), /无法接受/u);
	assert.equal(parentRequests.length, 2);

	const accepted = { id: 'update', request: { ...request, instruction: '补充要求，着重核对证据' } };
	await store.enqueue(conversationId, accepted);
	await sessions.steer(run.taskId, accepted);
	assert.equal(parentRequests.length, 3);
	assert.equal(parentRequests[2]?.messages.filter(({ id }) => id === 'steer:update').length, 1);
	assert.ok(parentRequests[2]?.messages.some(({ toolCallId, content }) => toolCallId === 'wait' && content.includes('"interruptedBySteering":true')));
	assert.equal(controls.snapshot(conversationId).agents[0]?.status, 'running');

	releaseWorker();
	const result = await run.result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(result.taskId, run.taskId);
	assert.ok((result.mailboxWaitMs ?? 0) > 0);
	const saved = await store.load(conversationId);
	assert.ok(saved.runs.length >= 1);
	assert.deepEqual(saved.queue ?? [], []);
	assert.equal(saved.runs[0]?.state.messages.filter(({ id }) => id === 'steer:update').length, 1);
});

void test('one slot runs a nested worker and the delegator is woken by its result', { timeout: 5_000 }, async (t) => {
	let conversationId: string;
	const mainId = 'spawn-parent';
	const nestedId = 'spawn-grandchild';
	const { sessions, store } = await collaborationFixture(t, (request) => {
		const { messages, sessionId } = request;
		const types = request.tools.map(({ name }) => name);
		const isDelegator = sessionId !== conversationId && types.includes('spawn_agent');
		if (sessionId === conversationId && !messages.some(({ toolCallId }) => toolCallId === mainId)) {
			return reply('', [{ id: mainId, name: 'spawn_agent', input: { nickname: 'researcher', message: 'Research' } }]);
		}
		if (isDelegator && !messages.some(({ toolCallId }) => toolCallId === nestedId)) {
			return reply('', [{ id: nestedId, name: 'spawn_agent', input: { nickname: 'checker', message: 'Check' } }]);
		}
		const reviews = acceptPending(request);
		if (reviews.length) return reply('', reviews);
		if (sessionId === conversationId) return reply('核对结束。');
		if (isDelegator && !messages.some(({ toolName }) => toolName === 'review_subagent_result')) return reply('等待下级结果。');
		return report(request, isDelegator ? '已整理核对稿' : '核对稿');
	}, { subagents: { mode: 'auto', maxConcurrent: 1, maxDepth: 2, roles: [] } });
	conversationId = await sessions.createConversation();
	const result = await sessions.submit({ conversationId, instruction: '分两层核对', refs: [] }).result;
	assert.equal(result.status, 'done', result.error);
	await untilCondition(() => {
		const items = Object.values(sessions.subagents!.snapshot(conversationId).submissions ?? {});
		return items.some(({ to }) => to === 'root');
	}, 10_000);
	assert.equal((await store.load(conversationId)).runs.length, 1);
	const review = await sessions.submit({ conversationId, instruction: '核对后台来稿。', refs: [] }).result;
	assert.equal(review.status, 'done', review.error);
	await untilCondition(() => treeIdle(sessions, conversationId), 10_000);
	const { agents, submissions, error } = sessions.subagents!.snapshot(conversationId);
	const [parent, child] = agents;
	assert.equal(parent?.agentPath, '/root/researcher');
	assert.equal(child?.agentPath, '/root/researcher/checker', JSON.stringify({
		error, parentTools: parent?.runs.flatMap(({ state }) => state.messages.filter(({ role }) => role === 'tool')),
	}));
	assert.ok(parent && child);
	assert.equal(child.parentId, parent.id);
	assert.deepEqual(Object.values(submissions ?? {}).map(({ to, review }) => [to, review?.status]), [[parent.id, 'passed'], ['root', 'passed']]);
	assert.ok(parent?.runs.some(({ request }) => request.subagentNotice?.kind === 'result'));
	const events = await store.subagentThreads.read(conversationId, parent.id);
	assert.ok(events.some(({ record }) => record.kind === 'run'));
});

void test('stopping the root leaves its child alive and a letter to an idle thread starts its next turn', { timeout: 8_000 }, async (t) => {
	let conversationId: string;
	let release = () => {};
	const gate = new Promise<void>((resolve) => { release = resolve; });
	t.after(release);
	const workerCalls = new Map<string, number>();
	const { sessions } = await collaborationFixture(t, (request) => {
		if (request.sessionId !== conversationId) {
			const id = request.sessionId!;
			workerCalls.set(id, (workerCalls.get(id) ?? 0) + 1);
			return report(request, '独立结果', gate);
		}
		const last = lastConversationMessage(request);
		if (last?.role === 'user' && ['开始', '再派一项'].includes(last.content)) {
			const nickname = last.content === '开始' ? 'first' : 'second';
			return reply('', [{ id: 'spawn-' + nickname, name: 'spawn_agent', input: { nickname, message: nickname } }]);
		}
		if (last?.role === 'user' && last.content === '留一封信') {
			return reply('', [{ id: 'mail', name: contactSubagentTool, input: { target: '/root/first', message: '下轮注意来源' } }]);
		}
		const reviews = acceptPending(request);
		return reply(reviews.length ? '' : '收尾', reviews);
	}, { subagents: { mode: 'auto', maxConcurrent: 1, maxDepth: 1, roles: [] } });
	conversationId = await sessions.createConversation();
	const controls = sessions.subagents!;
	const main = sessions.submit({ conversationId, instruction: '开始', refs: [] });
	await untilSnapshot(controls, conversationId, () => controls.snapshot(conversationId).agents[0]?.status === 'running');
	const first = controls.snapshot(conversationId).agents[0];
	assert.ok(first);
	await sessions.cancel(main.taskId);
	assert.equal((await main.result).status, 'cancelled');
	assert.equal(controls.snapshot(conversationId).agents[0]?.status, 'running');
	release();
	await untilSnapshot(controls, conversationId, () => Object.values(controls.snapshot(conversationId).submissions ?? {}).some(({ from }) => from === first.id));
	assert.equal((await sessions.submit({ conversationId, instruction: '再派一项', refs: [] }).result).status, 'done');
	const cold = controls.snapshot(conversationId).agents.find(({ id }) => id === first.id);
	assert.ok(cold?.runs[0]?.state.messages.every(({ content }) => content === ''));
	const offset = Date.now() + 6 * 60_000;
	const clock = t.mock.method(Date, 'now', () => offset);
	await controls.load(conversationId);
	clock.mock.restore();
	assert.ok(controls.snapshot(conversationId).agents.every(({ runs }) => runs[0]?.state.messages.every(({ content }) => content === '')));
	const before = workerCalls.get(first.id) ?? 0;
	assert.equal((await sessions.submit({ conversationId, instruction: '留一封信', refs: [] }).result).status, 'done');
	// 行为变更：验收已通过的空闲子助手收到留言即开启新一轮。
	await untilSnapshot(controls, conversationId, () => (workerCalls.get(first.id) ?? 0) > before);
	// 留言成为新一轮的任务简报，而不只是信箱里的一封信。
	const woken = controls.snapshot(conversationId).agents.find(({ id }) => id === first.id);
	assert.match(woken?.runs.at(-1)?.request.instruction ?? '', /下轮注意来源/u);
});

void test('a tool-disabled worker can explicitly submit a full text draft', { timeout: 5_000 }, async (t) => {
	let conversationId: string;
	const workerModel = 'text-only-fixture';
	const { sessions } = await collaborationFixture(t, (request) => {
		if (request.sessionId !== conversationId) {
			assert.deepEqual(request.tools, []);
			return reply('[SCRIBE_SUBMISSION]\n这是明确提交的原稿。\n[/SCRIBE_SUBMISSION]');
		}
		if (!request.messages.some(({ toolCallId }) => toolCallId === 'spawn')) {
			return reply('', [{ id: 'spawn', name: 'spawn_agent', input: { model: workerModel, message: '写出核对稿' } }]);
		}
		const reviews = acceptPending(request);
		return reply(reviews.length ? '' : '已完成验收。', reviews);
	}, {
		providerModels: { [model.providerId]: [model.model, workerModel] },
		modelOverrides: { [model.providerId]: { [workerModel]: { capabilities: { tools: false } } } },
	});
	conversationId = await sessions.createConversation();
	const run = await sessions.submit({ conversationId, instruction: '派出只输出文本的助手', refs: [] }).result;
	assert.equal(run.status, 'done', run.error);
	await untilCondition(() => treeIdle(sessions, conversationId), 8_000);
	assert.deepEqual(Object.values(sessions.subagents!.snapshot(conversationId).submissions ?? {}).map(({ text }) => text), ['这是明确提交的原稿。']);
});

void test('the child limit is shared and separate approvals cannot overwrite each other on the same file', { timeout: 5_000 }, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-subagent-edits-'));
	const cwd = join(directory, 'vault');
	const file = join(directory, 'outside.txt');
	await mkdir(cwd);
	await writeFile(file, 'target\nkeep');
	const app = { secretStorage: testSecretStorage(), vault: {
		adapter: { getBasePath: () => cwd }, configDir: 'fixture-vault-config', getFileByPath: () => null,
	} } as unknown as App;
	const registry = createToolRegistry([readTools, writeTools, subagentTools]);
	const turns = new Map<string, number>();
	let rootId: string;
	const models = createModelCoordinator({ stream(request) {
		const id = request.sessionId!;
		const turn = (turns.get(id) ?? 0) + 1;
		turns.set(id, turn);
		if (id === rootId) {
			return turn === 1 ? reply('', ['one', 'two', 'three'].map((name) => ({
				id: `spawn-${name}`, name: 'spawn_agent', input: { message: name, nickname: name, agent_type: 'worker' },
			}))) : reply('Main completed its review.', acceptPending(request));
		}
		const firstUser = request.messages.find(({ role, content }) => role === 'user' && content);
		const name = firstUser?.content.split('\n')[0];
		if (turn === 1) return reply('', [{ id: 'read', name: 'Read', input: { file_path: file } }]);
		if (turn === 2) return reply('', [{ id: 'edit', name: 'Edit', input: { file_path: file, old_string: 'target', new_string: name } }]);
		return report(request, 'Reported the file result.');
	} }, createContextBuilder(registry));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime = { newState: createRunState, createAgent: bindAgent(createAgentLoop(models, tools)), models, tools };
	const store = createConversationStore(join(directory, 'conversations'));
	const sessions = createSessionController(app, normalizeSettings({
		...model, subagents: { mode: 'auto', maxConcurrent: 2, maxDepth: 1, roles: [] },
	}), runtime, store);
	t.after(async () => { sessions.dispose(); await rm(directory, { recursive: true, force: true }); });
	rootId = await sessions.createConversation();
	const controls = sessions.subagents!;
	const until = (test: () => boolean) => new Promise<void>((resolve) => {
		const notify = () => {
			if (test()) { unsubscribe(); resolve(); }
		};
		const unsubscribe = controls.subscribe(rootId, notify);
		t.after(unsubscribe);
		notify();
	});
	const main = sessions.submit({ conversationId: rootId, instruction: 'Compare parallel edits.',
		refs: [{ path: file, kind: 'file' }] }, {}, undefined, { executionMode: 'ask' });
	await until(() => controls.snapshot(rootId).requests.length === 2);
	const rootRun = await main.result;
	const { requests, agents } = controls.snapshot(rootId);
	assert.ok(requests.every((request) => request.kind === 'approval' && request.approval.before === 'target\nkeep'));
	const first = requests.find(({ agentId }) => agentId === agents[0]?.id)!;
	const second = requests.find(({ agentId }) => agentId !== first.agentId)!;
	controls.respond(rootId, first.id, true);
	await until(() => controls.snapshot(rootId).agents[0]!.runs[0]?.state.messages.some((message) => message.toolCallId === 'edit') === true);
	await untilCondition(() => Object.values(controls.snapshot(rootId).submissions ?? {}).some(({ text }) =>
		text.includes('Reported the file result.') && text.includes('"outcome":"allow-once"')));
	assert.deepEqual(controls.snapshot(rootId).requests.map(({ id }) => id), [second.id]);
	assert.equal((await store.load(rootId)).runs.length, 1, '等待另一张审批卡时只把先到的报告留在邮箱');
	controls.respond(rootId, second.id, true);
	await until(() => controls.snapshot(rootId).agents[1]!.runs[0]?.state.messages.some((message) => message.toolCallId === 'edit') === true);
	assert.equal(await readFile(file, 'utf8'), 'one\nkeep');
	const blocked = controls.snapshot(rootId).agents[1]!.runs[0]?.state.messages.find((message) => message.toolCallId === 'edit');
	assert.equal(blocked?.isError, true);
	assert.match(blocked?.content ?? '', /changed.*again/);
	await until(() => controls.snapshot(rootId).agents[2]?.runs[0]?.state.messages.some(({ toolCallId }) => toolCallId === 'edit') === true
		|| controls.snapshot(rootId).requests.some(({ agentId }) => agentId === controls.snapshot(rootId).agents[2]?.id));
	for (const request of controls.snapshot(rootId).requests) controls.respond(rootId, request.id, false);
	await until(() => controls.snapshot(rootId).agents.every(({ status }) => status !== 'running' && status !== 'awaiting-approval'));
	await untilCondition(() => treeIdle(sessions, rootId), 8_000);
	assert.equal(rootRun.status, 'done', JSON.stringify({ error: rootRun.error,
		tools: rootRun.messages.filter(({ role }) => role === 'tool').slice(-8) }));
	assert.equal(rootRun.messages.find((message) => message.toolCallId === 'spawn-three')?.isError, false);
});

for (const variant of ['accept', 'repeated-error', 'continued-revision'] as const) {
	void test(`the main agent coordinates and reviews parallel work (${variant})`, { timeout: 8_000 }, async (t) => {
		const directory = await mkdtemp(join(tmpdir(), 'scribe-coordinated-work-'));
		const app = { secretStorage: testSecretStorage(), vault: { adapter: { getBasePath: () => directory }, configDir: 'fixture-vault-config', getFileByPath: () => null } } as unknown as App;
		const store = createConversationStore(join(directory, 'conversations'));
		let finishIndependent = () => {};
		let startWaiting = () => {};
		let startChild = () => {};
		const independentDone = new Promise<void>((resolve) => { finishIndependent = resolve; });
		const waited = new Promise<void>((resolve) => { startWaiting = resolve; });
		const childStarted = new Promise<void>((resolve) => { startChild = resolve; });
		const actions: string[] = [];
		const registry = createToolRegistry([subagentTools, () => [{
			name: 'fixture_budget',
			description: '核算本地预算',
			inputSchema: { type: 'object' },
			isReadOnly: true, effects: [],
			prepare: () => ({ async run() {
				await childStarted;
				actions.push('budget');
				finishIndependent();
				return '核对完成，预算 5050 元。';
			} }),
		}]]);
		const tool = (id: string, name: string, input = {}) => reply('', [{ id, name, input }]);
		let conversationId: string;
		let resultToRead: string | undefined;
		let nextRevision = false;
		const revision = '把台账的 170 分钟校正为 165 分钟，保留来源。';
		const draft = '初稿：台账登记 170 分钟。';
		const corrected = '修订稿：分段相加为 165 分钟，原台账登记 170 分钟。';
		const service = createModelCoordinator({ stream(request) {
			const { messages } = request;
			const last = lastConversationMessage(request);
			const notes = incoming(request);
			const sections = messages.flatMap(({ promptSections }) => promptSections ?? []);
			if (request.sessionId !== conversationId) {
				assert.deepEqual(actionOptions(request, reportToParentTool), ['report', 'ask', 'send']);
				assert.ok(request.tools.some(({ name }) => name === reportToParentTool));
				assert.ok(!request.tools.some(({ name }) => name === 'spawn_agent'));
				assert.ok(sections.some(({ tag, text }) => tag === 'subagent-assignment' && text === '用原始刷卡记录核算出勤。'));
				assert.ok(sections.some(({ tag, text }) => tag === 'subagent-state' && text.includes('Current subagent ID')));
				assert.ok(!sections.some(({ tag }) => tag === 'available-subagents'));
				const revisionRequest = messages.filter(({ role, content }) => role === 'user' && content.startsWith(revision)).at(-1);
				if (revisionRequest) return report(request, variant === 'accept' || (variant === 'continued-revision' && revisionRequest.content.endsWith('3')) ? corrected
					: `仍有错误的修订稿 ${revisionRequest.content.at(-1)}。`, waited);
				if (messages.some(({ toolCallId }) => toolCallId === 'question')) {
					assert.ok(messages.some(({ content }) => content.includes('09:00–12:00'))
						|| notes.some(({ text }) => text.includes('09:00–12:00')));
					if (!actions.includes('draft')) actions.push('draft');
					return report(request, draft);
				}
				startChild();
				return reply('', [{ id: 'question', name: reportToParentTool,
					input: { action: 'ask', message: '统计窗口是哪段时间？' } }], independentDone, request.signal);
			}
			if (last?.role === 'user' && last.content === 'What is 2 plus 2?') return reply('4');
			if (last?.role === 'user') {
				assert.ok(sections.some(({ tag, text }) => tag === 'available-subagents' && text.includes('"name":"explorer"')));
				assert.ok(!sections.some(({ tag }) => tag === 'subagent-assignment'));
				assert.ok(sections.every(({ text }) => !text.includes('以下 JSON 是同一对话内的协作消息和结果')));
				// 还没派人时，联系、等待、验收和读原稿都没有对象，不占定义。
				assert.deepEqual(request.tools.map(({ name }) => name).filter((name) => name !== 'fixture_budget').sort(),
					[manageSubagentsTool, 'spawn_agent'].sort());
				assert.deepEqual(actionOptions(request, manageSubagentsTool), ['list', 'interrupt', 'close', 'reopen']);
				return tool('spawn', 'spawn_agent', {
					nickname: '出勤审核', system_instructions: '用原始刷卡记录核算出勤。', message: '核对出勤。仅有原台账 170 分钟。',
				});
			}
			if (last?.toolCallId === 'spawn') return tool('budget', 'fixture_budget');
			const question = notes.find(({ kind }) => kind === 'question');
			if (question) {
				actions.push('answer');
				assert.deepEqual(request.tools.find(({ name }) => name === contactSubagentTool)?.inputSchema.required, ['target', 'message', 'intent']);
				assert.deepEqual(actionOptions(request, manageSubagentsTool), ['list']);
				return reply('', [
					{ id: 'listed', name: manageSubagentsTool, input: { action: 'list' } },
					{ id: 'answer', name: contactSubagentTool,
						input: { target: question.from, question_id: question.id, message: '正确窗口为 09:00–12:00。' } },
					{ id: 'blocked-close', name: manageSubagentsTool, input: { action: 'close', target: question.from } },
				]);
			}
			const result = notes.find(({ kind, review }) => kind === 'result' && review?.status === 'pending');
			if (result) {
				if (result.text === corrected) {
					assert.ok(result.path);
					resultToRead = result.path;
					return tool('defer', 'review_subagent_result', { result_id: result.id, decision: 'defer' });
				}
				const previousReviews = messages.filter(({ toolName }) => toolName === 'review_subagent_result').length;
				const correctAgain = previousReviews + 1;
				nextRevision = true;
				return tool(`revise-${correctAgain}`, 'review_subagent_result', {
					result_id: result.id, decision: 'revise', reason: '未按实际时段重算。',
					error_key: variant === 'continued-revision' ? `issue-${correctAgain}` : 'attendance-total',
					message: revision + '修订序号 ' + correctAgain,
				});
			}
			if (last?.toolName === 'review_subagent_result' && last.content.includes('has stopped')) {
				return reply('正式答复：预算 5050 元，签到未通过。请确认哪份台账是有效来源？');
			}
			if (last?.toolCallId === 'defer') {
				assert.ok(!notes.some(({ text }) => text.includes(corrected)));
				return tool('read', 'read_subagent_result', { path: resultToRead });
			}
			if (last?.toolCallId === 'read') {
				assert.match(last.content, /165 分钟/);
				return reply('正式答复：预算 5050 元，核对后的出勤为 165 分钟。');
			}
			const waits = messages.filter(({ toolName }) => toolName === 'wait_agent').length;
			return tool(`wait-${waits}`, 'wait_agent');
		} }, createContextBuilder(registry));
		const tools = createToolCoordinator(app, createToolExecutor(registry));
		const runtime = { newState: createRunState, createAgent: bindAgent(createAgentLoop(service, tools)), models: service, tools };
		const settings = normalizeSettings(model);
		const connect = () => createSessionController(app, settings, runtime, store);
		const sessions = connect();
		t.after(async () => {
			startChild(); finishIndependent(); startWaiting();
			sessions.dispose();
			await rm(directory, { recursive: true, force: true });
		});
		conversationId = await sessions.createConversation();
		const simple = await sessions.submit({ conversationId, instruction: 'What is 2 plus 2?', refs: [] }).result;
		assert.equal(simple.status, 'done', simple.error);
		assert.equal(sessions.subagents?.snapshot(conversationId).agents.length, 0);

		const main = sessions.submit({ conversationId, instruction: '先核预算，同时核对出勤，再提供汇总。', refs: [] }, {
			onEvent(event) {
				if (event.type === 'tool-start' && event.call.name === 'wait_agent'
					&& nextRevision) startWaiting();
			},
		});
		const state = await main.result;
		assert.equal(state.status, 'done', state.error);
		assert.deepEqual(actions, ['budget', 'answer', 'draft']);
		assert.match(state.messages.at(-1)?.content ?? '', /正式答复/);
		assert.match(state.messages.find(({ toolCallId }) => toolCallId === 'listed')?.content ?? '', /出勤审核/u);
		assert.equal(state.messages.find(({ toolCallId }) => toolCallId === 'blocked-close')?.skipped, true);
		const markers = state.messages.filter(({ subagentActivity }) => subagentActivity?.kind === 'result');
		assert.equal(markers.length, variant === 'continued-revision' ? 4 : 2);
		const [first, second] = markers;
		assert.ok(first?.subagentActivity && second?.subagentActivity);
		assert.equal(first.subagentActivity.agentId, second.subagentActivity.agentId);
		const between = state.messages.slice(state.messages.indexOf(first), state.messages.indexOf(second));
		assert.ok(between.some(({ toolCallId }) => toolCallId === 'revise-1'));
		assert.ok(between.some(({ toolName }) => toolName === 'wait_agent'));
		const saved = await store.load(conversationId);
		assert.deepEqual(saved.runs.at(-1)?.state.messages.filter(({ subagentActivity }) => subagentActivity?.kind === 'result'), markers);
		const reopened = connect();
		t.after(() => reopened.dispose());
		await reopened.subagents!.load(conversationId);
		const submissions = reopened.subagents!.snapshot(conversationId).submissions;
		assert.equal(submissions?.[first.subagentActivity.id]?.text, draft);
		assert.deepEqual(submissions?.[first.subagentActivity.id]?.review, { status: 'returned', reason: '未按实际时段重算。' });
		const finalSubmission = submissions?.[markers.at(-1)!.subagentActivity!.id];
		if (variant !== 'repeated-error') {
			assert.equal(finalSubmission?.review?.status, 'passed');
			assert.equal(finalSubmission?.text, corrected);
		} else {
			assert.equal(finalSubmission?.review?.status, 'blocked');
			assert.match(finalSubmission.review.reason ?? '', /same key error/u);
			assert.match(state.messages.at(-1)?.content ?? '', /签到未通过/u);
		}
		assert.equal(saved.runs.at(-1)?.subagentReport, undefined);
	});
}

void test('a reopened worker receives only uncommitted inbox instructions and repairs a missing receipt once', { timeout: 5_000 }, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-worker-inbox-'));
	const store = createConversationStore(join(directory, 'conversations'));
	const app = { secretStorage: testSecretStorage(), vault: { adapter: { getBasePath: () => directory }, configDir: 'fixture-vault-config', getFileByPath: () => null } } as unknown as App;
	const registry = createToolRegistry([subagentTools]);
	const sent: string[][] = [];
	const service = createModelCoordinator({ stream(request) {
		const gate = request.beforeSend?.('https://fixture.test/chat').then(() => {
			sent.push(request.messages.filter((m) => m.role === 'user').map((m) => m.content));
		});
		return report(request, '已完成。', gate);
	} }, createContextBuilder(registry));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime = { newState: createRunState, createAgent: bindAgent(createAgentLoop(service, tools)), models: service, tools };
	const sessions = createSessionController(app, normalizeSettings(model), runtime, store);
	t.after(async () => { sessions.dispose(); await rm(directory, { recursive: true, force: true }); });
	const id = await sessions.createConversation();
	const root = createTask({ conversationId: id, instruction: '委派核查', refs: [] });
	const child = createTask({ conversationId: id, instruction: '核查资料', refs: [] });
	const agentId = 'worker';
	const received = { id: 'earlier', kind: 'message' as const, from: 'user', to: agentId, text: '仅检查清单中前两项' };
	const pending = { ...received, id: 'newer', text: '把结论写成一段' };
	await store.append(id, [
		{ type: 'start', task: root, model },
		{ type: 'subagent', agentId, record: { kind: 'create', agent: { id: agentId, rootTaskId: root.id, role: 'worker', name: '核查', model } } },
		{ type: 'subagent', agentId, record: { kind: 'run', entry: { type: 'start', task: child, model } } },
		...[received, pending].map((note) => ({ type: 'subagent' as const, agentId, record: { kind: 'note' as const, note } })),
		{ type: 'subagent', agentId, record: { kind: 'run', entry: { type: 'messages', taskId: child.id, messages: [
			{ role: 'user', content: child.request.instruction }, { role: 'user', id: 'steer:earlier', content: received.text },
			{ role: 'assistant', content: '已收到前一条。' },
		] } } },
	]);
	const controls = sessions.subagents!;
	await controls.load(id);
	const delivered = async () => (await store.subagentThreads.read(id, agentId)).flatMap(({ record }) => record.kind === 'delivered' ? record.ids : []);
	assert.deepEqual(await delivered(), [received.id]);
	const finished = new Promise<void>((resolve) => {
		const unsubscribe = controls.subscribe(id, () => {
			const snapshot = controls.snapshot(id);
			for (const request of snapshot.requests) if (request.kind === 'send') controls.respond(id, request.id, true);
			if (snapshot.agents[0]?.status === 'done') resolve();
		});
		t.after(unsubscribe);
	});
	await controls.resume(id, agentId);
	await finished;
	assert.ok(sent.length >= 1);
	for (const note of [received, pending]) {
		assert.equal(sent[0]!.filter((text) => text === note.text).length, 1, note.id);
		assert.equal(controls.snapshot(id).agents[0]?.runs[0]?.state.messages.filter((m) => m.id === 'steer:' + note.id).length, 1);
	}
	assert.deepEqual(await delivered(), [received.id, pending.id]);
});

void test('计划可以派出只读探索，重开后的子任务也受同一权限限制', { timeout: 8_000 }, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-plan-exploration-'));
	const cwd = join(directory, 'vault');
	const outside = join(directory, 'outside.md');
	await mkdir(cwd);
	await Promise.all([writeFile(outside, 'OUTSIDE-ONLY'), writeFile(join(cwd, 'evidence.md'), 'VAULT-EVIDENCE')]);
	const app = { secretStorage: testSecretStorage(), vault: { adapter: { getBasePath: () => cwd }, configDir: 'fixture-config', getFileByPath: () => null } } as unknown as App;
	const store = createConversationStore(join(directory, 'conversations'));
	const registry = createToolRegistry([readTools, writeTools, subagentTools]);
	const leaked = 'PARENT-PLAN-ONLY';
	let id: string;
	const models = createModelCoordinator({ stream(request) {
		if (request.sessionId === id) {
			return request.messages.some(({ toolCallId }) => toolCallId === 'spawn-plan')
				? reply('已核对探索资料。', acceptPending(request))
				: reply('', [{ id: 'spawn-plan', name: 'spawn_agent', input: { agent_type: 'worker', fork_turns: 'all', message: '只核对库内证据。' } }]);
		}
		assert.ok(!request.tools.some(({ name }) => name === 'Write'));
		assert.doesNotMatch(request.messages.map(promptText).join('\n'), new RegExp(leaked, 'u'));
		const last = lastConversationMessage(request);
		if (last?.role === 'tool') return report(request, '已核对。');
		return reply('', [
			{ id: 'attempt-write', name: 'Write', input: { file_path: 'forbidden.md', content: 'unexpected' } },
			{ id: 'outside-evidence', name: 'Read', input: { file_path: outside } },
			{ id: 'inside-evidence', name: 'Read', input: { file_path: 'evidence.md' } },
		]);
	} }, createContextBuilder(registry));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime = { newState: createRunState, createAgent: bindAgent(createAgentLoop(models, tools)), models, tools };
	const connect = () => createSessionController(app, normalizeSettings(model), runtime, store);
	const sessions = connect();
	t.after(async () => { sessions.dispose(); await rm(directory, { recursive: true, force: true }); });
	id = await sessions.createConversation();
	const state = await sessions.submit({ conversationId: id, intent: 'plan', instruction: leaked, refs: [{ path: outside, kind: 'file' }] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(state.status, 'done', state.error);
	await untilCondition(() => treeIdle(sessions, id), 8_000);
	const initial = sessions.subagents!.snapshot(id).agents[0];
	assert.ok(initial);
	assert.deepEqual(initial.runs[0]?.request.refs, []);
	const create = (await store.subagentThreads.read(id, initial.id)).find(({ record }) => record.kind === 'create')?.record;
	assert.ok(create?.kind === 'create' && create.readOnly && create.planning && !create.history);
	const checkRun = ({ state: { messages } }: (typeof initial.runs)[number]) => {
		assert.equal(messages.find(({ toolCallId }) => toolCallId === 'attempt-write')?.isError, true);
		assert.equal(messages.find(({ toolCallId }) => toolCallId === 'outside-evidence')?.isError, true);
		assert.match(messages.find(({ toolCallId }) => toolCallId === 'inside-evidence')?.content ?? '', /VAULT-EVIDENCE/u);
	};
	checkRun(sessions.subagents!.snapshot(id).agents[0]!.runs[0]!);
	sessions.dispose();
	const reopened = connect();
	t.after(() => reopened.dispose());
	const agents = reopened.subagents!;
	await agents.load(id);
	const completed = new Promise<void>((resolve) => {
		const unsubscribe = agents.subscribe(id, () => {
			const agent = agents.snapshot(id).agents[0];
			if (agent?.runs.length === 2 && agent.status === 'done') { unsubscribe(); resolve(); }
		});
		t.after(unsubscribe);
	});
	await agents.addInstruction(id, initial.id, '再核对一次库内证据。', 'full-access');
	await completed;
	checkRun(agents.snapshot(id).agents[0]!.runs[1]!);
	await assert.rejects(access(join(cwd, 'forbidden.md')), { code: 'ENOENT' });
});
