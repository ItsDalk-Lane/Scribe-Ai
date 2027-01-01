import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { AssistantRecord, ModelJsonObject } from '../../modelConversation';
import { chatTurnContent } from '../../interaction/chatTurnContent';
import { emptyExecution, restoreExecution, updateExecution } from '../../interaction/context';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { conversationHistory } from '../../orchestration/context/conversationHistory';
import { createHistorySummarizer } from '../../orchestration/context/historySummary';
import { manualConversationSummary } from '../../orchestration/context/manualConversationSummary';
import { omitProgressUpdate } from '../../orchestration/context/promptContext';
import { promptText } from '../../orchestration/context/promptXml';
import { createRunSummarizer } from '../../orchestration/context/runSummary';
import { createRunContext } from '../../orchestration/runContext';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { parseConversationEntry } from '../../orchestration/storage/taskStore';
import { createTask } from '../../orchestration/taskManager';
import { createToolRegistry } from '../../tools';
import { readTools } from '../../tools/readTools';
import { structuredOutputTool, structuredOutputToolName } from '../../tools/structuredOutputTool';
import type { Message, ModelCoordinator, ModelRequest, ModelResponse, RunContext, RunEvent, SavedRun, ToolCall, ToolCoordinator } from '../../types';
import { createAgentLoop, PROGRESS_UPDATE_INTERVAL_MS } from '../agentLoop';
import { createModelCoordinator } from '../modelCoordinator';
import { normalizeSegmentSummary, splitResponseIntent } from '../responseIntent';
import { createRunState } from '../runState';
import { emptyModelResponse, fakeStream, fixture, fixtureToolIntents, sessionsFor } from './agentFixture';

function requestContains(request: ModelRequest, needle: string): boolean {
	return request.messages.some((message) => {
		if (promptText(message).includes(needle)) return true;
		return message.rawAssistant?.content.some((block) =>
			(block.type === 'text' && block.text.includes(needle))
			|| (block.type === 'thinking' && block.thinking.includes(needle))) ?? false;
	});
}

function responseWithRaw(content: string, toolCalls: ToolCall[], options: {
	modelMs?: number;
	thinking?: string;
	api?: AssistantRecord['protocol'];
	textSignature?: string;
} = {}): ModelResponse {
	const calls = fixtureToolIntents(toolCalls);
	const blocks: AssistantRecord['content'] = [
		...(options.thinking ? [{ type: 'thinking' as const, thinking: options.thinking, thinkingSignature: 'sig-think-1' }] : []),
		...(content ? [{ type: 'text' as const, text: content, ...(options.textSignature && { textSignature: options.textSignature }) }] : []),
		...calls.map((call) => ({ type: 'toolCall' as const, id: call.id, name: call.name, input: call.input as ModelJsonObject })),
	];
	const raw: AssistantRecord = {
		version: 1,
		content: blocks,
		protocol: options.api ?? 'anthropic-messages',
		provider: 'fake',
		model: 'fake',
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: calls.length ? 'tool-calls' : 'end',
		timestamp: Date.now(),
	};
	return {
		raw,
		content,
		toolCalls: calls,
		stopReason: calls.length ? 'tool-calls' : 'end',
		metrics: { endedAt: Date.now(), modelMs: options.modelMs ?? 100 },
	};
}

void test('splitResponseIntent parses scribe-summary and scribe-intent across chunks and clamps to 20 chars', () => {
	assert.equal(splitResponseIntent('<scribe-s', false), undefined);
	assert.equal(splitResponseIntent('<scribe-summary>查阅三篇笔记</scribe-summary>', false), undefined);
	assert.equal(splitResponseIntent('<scribe-summary>查阅三篇笔记</scribe-summary>\n', false), undefined);
	assert.equal(splitResponseIntent('<scribe-summary>查阅三篇笔记</scribe-summary>\n<scribe-i', false), undefined);

	const both = splitResponseIntent(
		'<scribe-summary>查阅三篇笔记并核对结构。</scribe-summary>\n<scribe-intent>检查配置项</scribe-intent>\n接下来修改配置。',
		false,
	);
	assert.deepEqual(both, {
		segmentSummary: '查阅三篇笔记并核对结构',
		intent: '检查配置项',
		content: '接下来修改配置。',
	});

	const reversed = splitResponseIntent(
		'<scribe-intent>检查配置项</scribe-intent>\n<scribe-summary>核对日志并定位原因</scribe-summary>\n开始处理。',
		true,
	);
	assert.deepEqual(reversed, {
		intent: '检查配置项',
		segmentSummary: '核对日志并定位原因',
		content: '开始处理。',
	});

	const clamped = normalizeSegmentSummary('一二三四五六七八九十一二三四五六七八九十🚀多余文字');
	assert.ok(clamped);
	assert.equal(Array.from(clamped).length, 20);
	assert.equal(clamped, '一二三四五六七八九十一二三四五六七八九…');
	assert.equal(normalizeSegmentSummary('<bad>'), undefined);
});

void test('progress reminder fires after 2 minutes of active work, strips reminder and update from later context and summaries, and round-trips storage', async (t) => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, 'a.md'), 'alpha');
	await writeFile(join(cwd, 'b.md'), 'beta');
	const registry = createToolRegistry([readTools]);
	const builder = createContextBuilder(registry);
	const requests: ModelRequest[] = [];
	const events: RunEvent[] = [];

	const responses = [
		// 第 1 轮：仅思考与调工具，耗时超过 2 分钟。
		responseWithRaw('', [{ id: 'c1', name: 'Read', input: { file_path: 'a.md' } }], { modelMs: PROGRESS_UPDATE_INTERVAL_MS + 5_000, thinking: '先读取 a.md' }),
		// 第 2 轮：收到提醒，带 <scribe-summary> 输出阶段性正文并继续调工具。
		responseWithRaw(
			'[SCRIBE_PROGRESS]\n<scribe-summary>查阅 a.md 并核对内容</scribe-summary>\n接下来我准备读取 b.md 并汇总差异。',
			[{ id: 'c2', name: 'Read', input: { file_path: 'b.md' } }],
			{ modelMs: 1_000, thinking: '准备读 b.md' },
		),
		// 第 3 轮：给出最终正式答复。
		responseWithRaw('<scribe-summary>读取 b.md 并对比差异</scribe-summary>\n已完成两篇笔记的比对。', [], { modelMs: 500 }),
	];
	let turnIndex = 0;

	const modelService = {
		stream(request: ModelRequest) {
			requests.push(request);
			const next = responses[turnIndex++]!;
			return {
				async *[Symbol.asyncIterator]() {
					await Promise.resolve();
					if (next.content) {
						const mid = Math.floor(next.content.length / 2);
						yield { type: 'text_delta' as const, delta: next.content.slice(0, mid), contentIndex: 0 };
						yield { type: 'text_delta' as const, delta: next.content.slice(mid), contentIndex: 0 };
					}
				},
				result: () => Promise.resolve(next),
				cancel() {},
			};
		},
	};
	const models = createModelCoordinator(modelService, builder);
	// 把自定义 modelMs 注入 coordinator 返回值以模拟长耗时推理。
	const timedModels: ModelCoordinator = {
		async nextTurn(state, ctx) {
			const response = await models.nextTurn(state, ctx);
			const modelMs = turnIndex === 1 ? PROGRESS_UPDATE_INTERVAL_MS + 5_000 : 1_000;
			return { ...response, metrics: { endedAt: Date.now(), modelMs } };
		},
	};
	const tools: ToolCoordinator = {
		async *runCalls(state) {
			for (const call of state.pendingCalls) {
				yield { call, result: { callId: call.id, content: `read ${call.id}`, isError: false, durationMs: 200 } };
			}
		},
	};

	const loop = createAgentLoop(timedModels, tools);
	const task = createTask({ conversationId: 'conv-progress', instruction: '对比 a.md 和 b.md', refs: [] });
	const ctx = await createRunContext(task, {
		cwd, model: { providerId: 'fake', model: 'fake' }, signal: new AbortController().signal,
		observer: { onEvent: (event) => events.push(event) },
	}, app.vault.configDir);
	const finalState = await loop.run(ctx, createRunState(ctx));

	assert.equal(finalState.status, 'done');
	assert.equal(requests.length, 3);

	// 第 1 轮没有进度提醒；第 2 轮触发了提醒；第 3 轮提醒不再出现。
	assert.equal(requestContains(requests[0]!, 'More than 2 minutes have elapsed since the last progress update'), false);
	assert.equal(requestContains(requests[1]!, 'More than 2 minutes have elapsed since the last progress update'), true);
	assert.equal(requestContains(requests[2]!, 'More than 2 minutes have elapsed since the last progress update'), false);

	// 流式输出给界面的 text-delta 不包含原始 <scribe-summary> 标签，且附带了 segmentSummary。
	const deltas = events.filter((event): event is Extract<RunEvent, { type: 'text-delta' }> => event.type === 'text-delta');
	assert.ok(deltas.some((delta) => delta.text.includes('接下来我准备读取 b.md')));
	assert.ok(deltas.every((delta) => !delta.text.includes('<scribe-summary>')));
	assert.equal(deltas.find((delta) => delta.segmentSummary)?.segmentSummary, '查阅 a.md 并核对内容');

	// 本地记录保留了阶段性正文、progressUpdate 标记和 segmentSummary。
	const assistants = finalState.messages.filter((message) => message.role === 'assistant');
	assert.equal(assistants.length, 3);
	assert.equal(assistants[1]?.progressUpdate, true);
	assert.equal(assistants[1]?.segmentSummary, '查阅 a.md 并核对内容');
	assert.equal(assistants[1]?.content, '接下来我准备读取 b.md 并汇总差异。');
	assert.equal(assistants[2]?.progressUpdate, undefined);
	assert.equal(assistants[2]?.segmentSummary, '读取 b.md 并对比差异');
	assert.equal(assistants[2]?.content, '已完成两篇笔记的比对。');

	// 第 3 轮发给模型的上下文彻底剔除了第 2 轮的阶段性正文，但保留了思考块签名与工具调用配对。
	assert.equal(requestContains(requests[2]!, '接下来我准备读取 b.md'), false);
	assert.equal(requestContains(requests[2]!, '查阅 a.md 并核对内容'), false);
	assert.equal(requestContains(requests[2]!, '[SCRIBE_PROGRESS]'), false);
	assert.ok(deltas.every(delta => !delta.text.includes('SCRIBE_PROGRESS')));
	const thirdTurnSecondAssistant = requests[2]!.messages.find((message) => message.id === assistants[1]!.id);
	assert.ok(thirdTurnSecondAssistant);
	assert.equal(thirdTurnSecondAssistant.content, '');
	assert.equal(thirdTurnSecondAssistant.toolCalls?.[0]?.id, 'c2');
	assert.ok(thirdTurnSecondAssistant.rawAssistant?.content.some((block) => block.type === 'thinking' && block.thinkingSignature === 'sig-think-1'));
	assert.ok(thirdTurnSecondAssistant.rawAssistant?.content.some((block) => block.type === 'toolCall' && block.id === 'c2'));
	assert.ok(thirdTurnSecondAssistant.rawAssistant?.content.every((block) => block.type !== 'text'));

	// 持久化写入并重开：progressUpdate 和 segmentSummary 能完整保存与恢复。
	const store = createConversationStore(join(cwd, 'store'));
	await store.append('conv-progress', [
		{ type: 'start', task, model: ctx.model },
		{ type: 'messages', taskId: task.id, messages: finalState.messages },
	]);
	const reopened = await store.load('conv-progress');
	const restoredAssistants = reopened.runs[0]!.state.messages.filter((message) => message.role === 'assistant');
	assert.equal(restoredAssistants[1]?.progressUpdate, true);
	assert.equal(restoredAssistants[1]?.segmentSummary, '查阅 a.md 并核对内容');
	assert.equal(restoredAssistants[2]?.segmentSummary, '读取 b.md 并对比差异');

	// 跨轮历史与侧聊冻结历史同样剔除 progressUpdate 正文，但保留最终正式回复。
	for (const preserveMaterials of [false, true]) {
		const { history = [] } = conversationHistory(reopened, preserveMaterials);
		assert.ok(history.every((message) => !promptText(message).includes('接下来我准备读取 b.md')));
		assert.ok(history.some((message) => promptText(message).includes('已完成两篇笔记的比对。')));
	}

	// 任务交接摘要、历史自动摘要、手动摘要均不包含 progressUpdate 的阶段性正文。
	const summaryInputs: string[] = [];
	const mockSummaryService = {
		async send(request: ModelRequest) {
			summaryInputs.push(request.messages.map(promptText).join('\n'));
			return emptyModelResponse('已核对两篇笔记。');
		},
	};
	const runSummarizer = createRunSummarizer(ctx, async () => {});
	await runSummarizer.summarize(finalState.messages, finalState.messages.length, 4_000);
	const savedRun: SavedRun = { request: { ...task.request, instruction: '我们决定对比 a.md 和 b.md' }, model: ctx.model, state: finalState };
	const historySummarizer = createHistorySummarizer([savedRun], ctx, mockSummaryService, async () => {});
	const historySummary = await historySummarizer(new Set(finalState.messages), 4_000, 16_000);
	await manualConversationSummary(reopened, mockSummaryService, ctx.model, 'compact', new AbortController().signal, async () => {}, () => {});
	assert.equal(summaryInputs.length, 1);
	assert.ok(runSummarizer.summary && historySummary.text);
	for (const input of [...summaryInputs, runSummarizer.summary.text, historySummary.text]) {
		assert.equal(input.includes('接下来我准备读取 b.md'), false);
	}
});

void test('semantic history fallback runs once and saves coverage even with no durable facts', async (t) => {
	const { app, cwd } = await fixture(t);
	const request = { conversationId: 'summary-fallback', instruction: '请读一下纪要。', refs: [] };
	const task = createTask(request);
	const ctx = await createRunContext(task, {
		cwd, model: { providerId: 'fake', model: 'fake' }, signal: new AbortController().signal, observer: {},
	}, app.vault.configDir);
	const state = createRunState(ctx);
	state.messages.push({ role: 'user', content: request.instruction }, {
		role: 'tool', toolName: 'Read', isError: false, content: '纪要.md（第 1–1 行）\n是否安排待办，供讨论。',
	});
	const sent: ModelRequest[] = [];
	const summaryService = {
		async send(input: ModelRequest) {
			sent.push(input);
			return { ...emptyModelResponse('无'), id: 'semantic-request' };
		},
	};
	const saved: import('../../types').HistorySummary[] = [];
	const runs: SavedRun[] = [{ request, model: ctx.model, state }];
	const dropped = new Set(state.messages);
	const resumable = createHistorySummarizer(runs, ctx, summaryService, async (summary) => { saved.push(summary); });
	assert.equal((await resumable(dropped, 4_000, 16_000)).status, 'saved');
	assert.equal(sent[0]?.maxRetries, 0);
	assert.ok(sent[0]?.signal && !sent[0].signal.aborted);
	assert.deepEqual(sent[0].tools, []);
	assert.deepEqual(saved, [{ throughTaskId: task.id, text: '', requestId: 'semantic-request' }]);
	const reopened = createHistorySummarizer(runs, ctx, summaryService, async () => assert.fail('已处理的历史不应再保存'), saved[0]);
	assert.equal((await reopened(dropped, 4_000, 16_000)).status, 'none');
	assert.equal(sent.length, 1);
});

void test('human wait time does not trigger progress reminder, while voluntary text and final reply stay in context', async (t) => {
	const { app, cwd } = await fixture(t);
	const registry = createToolRegistry([readTools]);
	const builder = createContextBuilder(registry);
	const requests: ModelRequest[] = [];
	const responses = [
		// 第 1 轮：仅耗时 500ms（即便人类审批等了很久，tool result durationMs 也不含人工等待）。
		responseWithRaw('', [{ id: 'c1', name: 'Read', input: { file_path: 'a.md' } }], { modelMs: 500 }),
		// 第 2 轮：未超时，模型自己主动说了一句中间说明并调用工具 → 必须保留进后续上下文。
		responseWithRaw('我先补充检查 b.md 的内容。', [{ id: 'c2', name: 'Read', input: { file_path: 'b.md' } }], { modelMs: 500 }),
		// 第 3 轮：又耗时超 2 分钟但无正文，调 c3。
		responseWithRaw('', [{ id: 'c3', name: 'Read', input: { file_path: 'a.md' } }], { modelMs: PROGRESS_UPDATE_INTERVAL_MS + 1_000 }),
		// 第 4 轮：收到超时提醒，但模型直接给出了最终答复（无工具调用）→ 必须保留进后续对话历史。
		responseWithRaw('<scribe-summary>完成全部核对</scribe-summary>\n全部核对完毕，结果无误。', [], { modelMs: 300 }),
	];
	let index = 0;
	const coordinator = createModelCoordinator({
		stream(request) {
			requests.push(request);
			return fakeStream(responses[index++]!);
		},
	}, builder);
	const timedModels: ModelCoordinator = {
		async nextTurn(state, ctx) {
			const response = await coordinator.nextTurn(state, ctx);
			const modelMs = index === 3 ? PROGRESS_UPDATE_INTERVAL_MS + 1_000 : 500;
			return { ...response, metrics: { endedAt: Date.now(), modelMs } };
		},
	};
	const tools: ToolCoordinator = {
		async *runCalls(state) {
			for (const call of state.pendingCalls) {
				yield { call, result: { callId: call.id, content: 'ok', isError: false, durationMs: 200 } };
			}
		},
	};
	const loop = createAgentLoop(timedModels, tools);
	const task = createTask({ conversationId: 'conv-voluntary', instruction: '检查笔记', refs: [] });
	const ctx = await createRunContext(task, {
		cwd, model: { providerId: 'fake', model: 'fake' }, signal: new AbortController().signal, observer: {},
	}, app.vault.configDir);
	const state = await loop.run(ctx, createRunState(ctx));

	assert.equal(state.status, 'done');
	assert.equal(requests.length, 4);
	// 第 2、3 轮均未超过 2 分钟，不注入提醒。
	assert.equal(requestContains(requests[1]!, 'More than 2 minutes have elapsed since the last progress update'), false);
	assert.equal(requestContains(requests[2]!, 'More than 2 minutes have elapsed since the last progress update'), false);
	// 第 2 轮模型主动写的中间说明没有被标记为 progressUpdate，完整保留在第 3 轮上下文中。
	assert.equal(requestContains(requests[2]!, '我先补充检查 b.md 的内容。'), true);
	// 第 4 轮超时后注入了提醒。
	assert.equal(requestContains(requests[3]!, 'More than 2 minutes have elapsed since the last progress update'), true);
	// 第 4 轮因为没有工具调用而是最终回复，不标记 progressUpdate，保留在历史中。
	const finalAssistant = state.messages.at(-1)!;
	assert.equal(finalAssistant.progressUpdate, undefined);
	assert.equal(finalAssistant.segmentSummary, '完成全部核对');
	assert.equal(finalAssistant.content, '全部核对完毕，结果无误。');
});

void test('progress reminder is skipped for structured JSON schema requests and Google thoughtSignature stays intact when stripping', async (t) => {
	const { app, cwd } = await fixture(t);
	const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
	const call: ToolCall = { id: 'schema', name: structuredOutputToolName, input: { schema } };
	const requests: ModelRequest[] = [];
	const sessions = sessionsFor(app, {
		modelCapabilities: () => ({ structuredOutput: true }),
		stream(request) {
			requests.push(request);
			return fakeStream(requests.length === 1 ? emptyModelResponse('', [call]) : emptyModelResponse('{"ok":true}'));
		},
	}, [structuredOutputTool]);
	// 手动直接检验 contextBuilder 在带 responseSchema 时即使 promptProgressUpdate 为 true 也不注入进度提醒。
	const registry = createToolRegistry([structuredOutputTool]);
	const builder = createContextBuilder(registry);
	const task = createTask({ conversationId: 'schema-skip', instruction: '返回 JSON', refs: [] });
	const ctx: RunContext = {
		...await createRunContext(task, {
			cwd, model: { providerId: 'fake', model: 'fake' }, signal: new AbortController().signal, observer: {},
		}, app.vault.configDir),
		promptProgressUpdate: true,
	};
	const built = await builder.build(ctx, [
		{ role: 'user', content: '返回 JSON' },
		{ role: 'assistant', content: '', toolCalls: [call] },
		{ role: 'tool', toolCallId: call.id, toolName: call.name, content: JSON.stringify({ schema }) },
	], 32_000);
	assert.ok(built.responseSchema);
	assert.equal(requestContains(built, 'More than 2 minutes have elapsed since the last progress update'), false);
	const result = await sessions.submit({ conversationId: 'schema-run', instruction: '返回 JSON', refs: [] }).result;
	assert.equal(result.status, 'done');

	// Google API 带 textSignature 的消息在剥离正文时清空文本但保留签名；非法持久化的过长 segmentSummary 会被存储校验拒绝。
	const googleMessage: Message = {
		role: 'assistant',
		content: '阶段说明正文',
		progressUpdate: true,
		segmentSummary: '查阅资料',
		toolCalls: [{ id: 'g1', name: 'Read', input: { file_path: 'a.md' } }],
		rawAssistant: responseWithRaw('阶段说明正文', [{ id: 'g1', name: 'Read', input: { file_path: 'a.md' } }], {
			api: 'google-generative-ai',
			textSignature: 'sig-google-1',
		}).raw,
	};
	const stripped = omitProgressUpdate(googleMessage);
	assert.equal(stripped.content, '');
	assert.equal(stripped.segmentSummary, undefined);
	assert.deepEqual(
		stripped.rawAssistant?.content.filter((block) => block.type === 'text'),
		[{ type: 'text', text: '', textSignature: 'sig-google-1' }],
	);

	// taskStore 拒绝超过 20 字的 segmentSummary，接受合法记录与不含新字段的旧记录。
	const makeEntry = (extra: Record<string, unknown>) => JSON.stringify({
		type: 'messages',
		taskId: 't',
		messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok', ...extra }],
	});
	assert.ok(parseConversationEntry(makeEntry({}), 1));
	assert.ok(parseConversationEntry(makeEntry({ progressUpdate: true, segmentSummary: '查阅资料并核对结果' }), 1));
	assert.throws(() => parseConversationEntry(makeEntry({ segmentSummary: '一二三四五六七八九十一二三四五六七八九十一' }), 1));
	assert.throws(() => parseConversationEntry(makeEntry({ segmentSummary: '<tag>' }), 1));
});

void test('resumed run restores elapsed active duration from saved messages before firing progress reminder', async (t) => {
	const { app, cwd } = await fixture(t);
	const registry = createToolRegistry([readTools]);
	const builder = createContextBuilder(registry);
	const requests: ModelRequest[] = [];
	const responses = [
		// 续做后的第一轮（restoring = true）不叠加进度提醒，但继续累加耗时。
		responseWithRaw('', [{ id: 'c2', name: 'Read', input: { file_path: 'a.md' } }], { modelMs: 30_000 }),
		// 下一轮（累计 100s + 30s >= 120s）立刻触发进度提醒。
		responseWithRaw('<scribe-summary>续做并核对文件</scribe-summary>\n已完成全部任务。', [], { modelMs: 500 }),
	];
	let index = 0;
	const coordinator = createModelCoordinator({
		stream(request) {
			requests.push(request);
			return fakeStream(responses[index++]!);
		},
	}, builder);
	const timedModels: ModelCoordinator = {
		async nextTurn(state, ctx) {
			const response = await coordinator.nextTurn(state, ctx);
			return { ...response, metrics: { endedAt: Date.now(), modelMs: index === 1 ? 30_000 : 500 } };
		},
	};
	const tools: ToolCoordinator = {
		async *runCalls(state) {
			for (const call of state.pendingCalls) {
				yield { call, result: { callId: call.id, content: 'ok', isError: false, durationMs: 100 } };
			}
		},
	};
	const loop = createAgentLoop(timedModels, tools);
	const task = createTask({ conversationId: 'conv-resume', instruction: '继续核对', refs: [] });
	const ctx = await createRunContext(task, {
		cwd, model: { providerId: 'fake', model: 'fake' }, signal: new AbortController().signal, observer: {},
	}, app.vault.configDir);
	const interrupted = {
		...createRunState(ctx),
		status: 'interrupted' as const,
		turn: 1,
		messages: [
			{ role: 'user' as const, content: '继续核对' },
			{ role: 'assistant' as const, id: 'assistant:old:1', content: '', toolCalls: [{ id: 'c1', name: 'Read', input: { file_path: 'a.md' } }], metrics: { endedAt: 1, modelMs: 60_000 } },
			{ role: 'tool' as const, toolCallId: 'c1', toolName: 'Read', content: 'old', toolDurationMs: 40_000 },
		],
	};
	const finalState = await loop.run(ctx, interrupted);
	assert.equal(finalState.status, 'done');
	assert.equal(requests.length, 2);
	assert.equal(requestContains(requests[0]!, 'More than 2 minutes have elapsed since the last progress update'), false);
	assert.equal(requestContains(requests[1]!, 'More than 2 minutes have elapsed since the last progress update'), true);

	// 旧记录没有并发计时仍按单项耗时计算。新记录只计新增的 5 秒，恢复后累计 95 秒。
	index = 0;
	requests.length = 0;
	const overlap = { ...interrupted, messages: interrupted.messages.map(message => message.role === 'tool'
		? { ...message, toolActiveMs: 5_000 } : message) };
	const fresh = await createRunContext(task, {
		cwd, model: { providerId: 'fake', model: 'fake' }, signal: new AbortController().signal, observer: {},
	}, app.vault.configDir);
	assert.equal((await loop.run(fresh, overlap)).status, 'done');
	assert.equal(requests.length, 2);
	assert.equal(requestContains(requests[1]!, 'More than 2 minutes have elapsed since the last progress update'), false);
});

void test('进度标记可跨增量，兼容工作状态，普通回复中相同的字面量原样保留', () => {
	const marker = '[SCRIBE_PROGRESS]';
	for (const prefix of ['', '<scribe-intent>检查笔记</scribe-intent>\n']) {
		for (let i = 0; i <= marker.length; i++) assert.equal(splitResponseIntent(prefix + marker.slice(0, i), false, true), undefined);
		const parsed = splitResponseIntent(prefix + marker + '\n第二篇待核对。', true, true);
		assert.equal(parsed?.content, '第二篇待核对。');
		assert.equal(parsed?.progressOnly, true);
	}
	assert.equal(splitResponseIntent(marker, true)?.content, marker);
});

void test('两分钟提醒后只给进度时补查一次，拒绝和空转后不再执行，完成及重开都不会把进度当作答复', async t => {
	const { app, cwd } = await fixture(t);
	const promise = '第一篇已读完，接下来我准备核对第二篇笔记。';
	const tagged = '[SCRIBE_PROGRESS]\n第二篇待核对。';
	const conclusion = '两篇笔记的日期一致。';
	const denied = '刚才写文件没有获得批准。我正在再次尝试保存笔记，请你批准这次写入。';
	const read = (id: string) => responseWithRaw('', [{ id, name: 'Read', input: { file_path: id + '.md' } }]);
	for (const scenario of [
		{ text: tagged, follow: [read('b'), responseWithRaw(conclusion, [])] },
		{ text: promise, follow: [responseWithRaw(conclusion, [])] },
		{ text: '第一篇已读完。接下来准备核对第二篇。', follow: [responseWithRaw(conclusion, [])] },
		{ text: promise, follow: [responseWithRaw('接下来我会核对第二篇笔记。', [])], partial: true },
		{ text: tagged, follow: [responseWithRaw(tagged, [])], partial: true },
		{ text: denied, follow: [], denied: true, partial: true },
		{ text: conclusion, follow: [] },
	]) {
		const task = createTask({ conversationId: 'progress-check', instruction: '这两篇笔记的日期是否一致？', refs: [] });
		const requests: ModelRequest[] = [];
		const steps = [read('a'), responseWithRaw(scenario.text, []), ...scenario.follow];
		const models = createModelCoordinator({ stream(request) {
			requests.push(request);
			assert.ok(requests.length <= steps.length);
			return fakeStream(steps[requests.length - 1]!);
		} }, createContextBuilder(createToolRegistry([readTools])));
		let live = emptyExecution;
		const ctx = await createRunContext(task, {
			cwd, model: { providerId: 'fake', model: 'fake' }, signal: new AbortController().signal,
			observer: { onEvent: event => { live = updateExecution(live, event); } },
		}, app.vault.configDir);
		const loop = createAgentLoop(models, {
			async *runCalls(state) {
				for (const call of state.pendingCalls) yield { call, result: { callId: call.id, durationMs: PROGRESS_UPDATE_INTERVAL_MS,
					content: scenario.denied ? '用户未批准本次操作。' : 'ok', isError: Boolean(scenario.denied) } };
			},
		});
		const state = await loop.run(ctx, createRunState(ctx));
		assert.equal(state.status, scenario.partial ? 'partial' : 'done', state.error);
		assert.equal(requests.length, steps.length);
		assert.ok(requestContains(requests[1]!, '[SCRIBE_PROGRESS]'));
		const body = scenario.text.replace('[SCRIBE_PROGRESS]\n', '');
		if (requests[2]) {
			assert.ok(requestContains(requests[2], 'Delivery check.'));
			assert.ok(!requestContains(requests[2], body));
			assert.ok(!requestContains(requests[2], '[SCRIBE_PROGRESS]'));
		}
		for (const execution of [live, restoreExecution({ state, request: task.request, model: ctx.model })]) {
			const turn = chatTurnContent(execution);
			assert.equal(turn.answer, scenario.partial ? '' : conclusion);
			assert.equal(turn.copyText, turn.answer);
			if (body !== conclusion) assert.ok(turn.rows.some(row => row.kind === 'text' && row.content === body));
			assert.ok(!turn.rows.some(row => row.kind === 'text' && row.content.includes('SCRIBE_PROGRESS')));
			if (scenario.partial) assert.ok(turn.rows.some(row => row.kind === 'notice' && row.code === 'partial'));
		}
	}
});

void test('空答复触发补查后中断，重开不能为同一任务再申请一次交付补查', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, '素材.md'), '虚构资料');
	const requests: ModelRequest[] = [];
	const call = { id: 'source', name: 'Read', input: { file_path: '素材.md' } };
	const before = sessionsFor(app, { stream(request) {
		requests.push(request);
		if (requests.length === 1) return fakeStream(emptyModelResponse('接下来我会核对资料。', [call]), request.signal);
		if (requests.length === 3) before.pause(running.taskId);
		return fakeStream(emptyModelResponse(''), request.signal);
	} }, [readTools]);
	t.after(() => before.dispose());
	const conversationId = await before.createConversation();
	const instruction = '创建 摘要.md。';
	const running = before.submit({ conversationId, instruction, refs: [] });
	const paused = await running.result;
	assert.equal(paused.status, 'interrupted', paused.error);
	assert.equal(requests.length, 3);
	assert.ok(requestContains(requests[2]!, 'ended with neither reply text nor tool calls'));
	before.dispose();
	const after = sessionsFor(app, { stream(request) {
		requests.push(request);
		return fakeStream(emptyModelResponse('已创建。'), request.signal);
	} }, [readTools]);
	t.after(() => after.dispose());
	const result = await after.resume(conversationId, running.taskId).result;
	assert.equal(result.status, 'partial', result.error);
	assert.equal(requests.length, 4, '续做只请求一次，不能再请求补查');
	assert.ok(!requestContains(requests[3]!, 'Delivery check.'));
	assert.deepEqual(result.messages.filter(m => m.role === 'user').map(m => m.content), [instruction]);
});

void test('进度瞬态不破坏前缀缓存：进度只往后追加，更早的历史字节逐字冻结', async t => {
	const { app, cwd } = await fixture(t);
	const tagged = '[SCRIBE_PROGRESS]\n接下来核对第二篇。';
	const conclusion = '两篇笔记日期一致。';
	const read = (id: string) => responseWithRaw('', [{ id, name: 'Read', input: { file_path: id + '.md' } }]);
	const task = createTask({ conversationId: 'progress-cache', instruction: '这两篇笔记的日期是否一致？', refs: [] });
	const requests: ModelRequest[] = [];
	// 纯进度回复（不带工具）走瞬态通道：整条进度消息不进入后续模型上下文。
	const steps = [read('a'), responseWithRaw(tagged, []), read('b'), responseWithRaw(conclusion, [])];
	const models = createModelCoordinator({ stream(request) {
		requests.push(request);
		assert.ok(requests.length <= steps.length);
		return fakeStream(steps[requests.length - 1]!);
	} }, createContextBuilder(createToolRegistry([readTools])));
	const ctx = await createRunContext(task, {
		cwd, model: { providerId: 'fake', model: 'fake' }, signal: new AbortController().signal, observer: {},
	}, app.vault.configDir);
	const loop = createAgentLoop(models, {
		async *runCalls(state) {
			for (const call of state.pendingCalls) yield { call, result: { callId: call.id, durationMs: PROGRESS_UPDATE_INTERVAL_MS, content: 'ok', isError: false } };
		},
	});
	const state = await loop.run(ctx, createRunState(ctx));
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 4);
	// 进度正文与标记不进入后续模型上下文（瞬态通道）。
	assert.ok(!requestContains(requests[2]!, '接下来核对第二篇'));
	assert.ok(!requestContains(requests[2]!, '[SCRIBE_PROGRESS]'));
	// 前缀缓存合同：后一次请求的历史前缀（去掉各自尾部提醒）与前一次逐字一致，
	// 进度绝不改写更早的字节，纯进度消息整条移除而不留空壳。
	const frozen = requests[1]!.messages.slice(0, -1);
	assert.ok(frozen.length > 0);
	assert.equal(JSON.stringify(requests[2]!.messages.slice(0, frozen.length)), JSON.stringify(frozen));
	const assistants = (request: ModelRequest) => request.messages.filter(message => message.role === 'assistant').length;
	assert.equal(assistants(requests[2]!), assistants(requests[1]!), '纯进度消息整条瞬态移除，不新增空壳');
});
