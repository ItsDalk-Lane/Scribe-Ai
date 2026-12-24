import assert from 'node:assert/strict';
import type { App, FileSystemAdapter } from 'obsidian';
import { join } from 'node:path';
import type { LongTermMemoryService } from '../../orchestration/memory/runtime';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createSkillRegistry } from '../../orchestration/context/skills';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createSessionController } from '../../orchestration/sessionController';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createToolRegistry } from '../../tools';
import { backupTools } from '../../tools/backupTools';
import { chatTaskTools } from '../../tools/chatTaskTools';
import { deferredSearchName, deferredTools } from '../../tools/deferredTools';
import { createToolExecutor } from '../../tools/executor';
import { readTools } from '../../tools/readTools';
import { searchTools } from '../../tools/searchTools';
import { writeTools } from '../../tools/writeTools';
import type { McpManager } from '../../tools/external/mcp';
import type { ModelRequest, ModelResponse, ModelService, ModelStream, RunContext, RuntimeLayer, ToolCall, ToolDefinition, ToolModule } from '../../types';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import { emptyModelResponse, fakeStream, fixture } from './agentFixture';

/** 每一步是一次模型请求：字符串是最终答复，函数按当次请求给出应答（可以先异步做点别的事，例如改动文件）。 */
export type Step = string | ModelResponse | ((request: ModelRequest) => ModelResponse | Promise<ModelResponse>);

export interface Scripted {
	requests: ModelRequest[];
	service: Pick<ModelService, 'stream' | 'contextLimits' | 'toolTransport' | 'tracksDispatch'>;
}

/**
 * 与真实服务一致：地址确认、请求实际发出后，模型才应答。
 * dispatched=false 模拟不跟踪派发的旧服务：提交发生在发送前检查通过之后。
 */
export function scripted(steps: Step[], options: { dispatched?: () => void; beforeSendOnly?: boolean;
	transport?: import('../../tools/toolWindow').ToolTransport } = {}): Scripted {
	const requests: ModelRequest[] = [];
	const transport = options.transport;
	return { requests, service: {
		...(transport && { toolTransport: () => transport }),
		...(options.beforeSendOnly ? {} : { tracksDispatch: true as const }),
		stream(request: ModelRequest): ModelStream {
			const response = Promise.resolve().then(async () => {
				await request.beforeSend?.('https://model.test/chat');
				if (!options.beforeSendOnly) {
					await request.onDispatch?.('https://model.test/chat', 0);
					options.dispatched?.();
				}
				requests.push(request);
				const step = steps[requests.length - 1];
				if (step === undefined) throw new Error('unexpected model request');
				return typeof step === 'string' ? emptyModelResponse(step) : typeof step === 'function' ? step(request) : step;
			});
			return {
				async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
				result: () => response,
				cancel() {},
			};
		},
	} };
}

/** modules 也可以按“全部已注册工具”的读取入口来构造，供工具发现使用。 */
export interface RestartOptions {
	service: Scripted['service'];
	modules?: ToolModule[] | ((all: () => ToolDefinition[]) => ToolModule[]);
	memory?: LongTermMemoryService;
	models?: Pick<ModelService, 'modelCapabilities' | 'send'>;
	/** 改写默认设置，例如换一个模型。 */
	settings?: (settings: import('../../types').ScribeSettings) => void;
	/** 每轮开跑前改写运行上下文，用来模拟撤权等变化。 */
	prepare?: (ctx: RunContext) => void;
	/** MCP 管理器；传入后主聊天带 MCP 运行对象（配合 modules 里登记它的工具）。 */
	mcp?: McpManager;
}

/** 每次调用都新建组装器、协调器和代理循环，共用同一个会话目录，相当于一次进程重启。 */
export function restart(app: App, options: RestartOptions) {
	const settings = normalizeSettings(null);
	settings.providerId = 'test-model-service';
	settings.model = 'test-model';
	options.settings?.(settings);
	let registry!: ReturnType<typeof createToolRegistry>;
	registry = createToolRegistry(typeof options.modules === 'function' ? options.modules(() => registry.all())
		: options.modules ?? defaultModules(() => registry.all()));
	const models = createModelCoordinator({ ...options.service,
		contextLimits: options.service.contextLimits ?? (() => ({ contextWindow: 128_000, maxTokens: 8192 })) }, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const bind = bindAgent(createAgentLoop(models, tools, options.mcp));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models,
		createAgent(ctx, state) {
			options.prepare?.(ctx);
			return bind(ctx, state);
		} };
	const store = createConversationStore(join((app.vault.adapter as FileSystemAdapter).getBasePath(), 'transcripts'));
	// 与真实插件一致：普通聊天带技能注册表，技能工具才可见。
	const skills = createSkillRegistry(app, settings, async () => {}, { draft: async () => false, install: async () => false });
	const sessions = createSessionController(app, settings, runtime, store, undefined, options.models, undefined, skills,
		undefined, undefined, undefined, undefined, undefined, options.memory, undefined, options.mcp);
	return { store, sessions };
}

/** 与主聊天相同的常用工具：读写、搜索、共享待办和工具发现。 */
export function defaultModules(all: () => ToolDefinition[], extra: ToolModule[] = []): ToolModule[] {
	return [readTools, searchTools, writeTools, backupTools, chatTaskTools, ...extra, deferredTools(all)];
}

export async function ask(sessions: ReturnType<typeof restart>['sessions'], conversationId: string, instruction: string,
	options: { replaceFromTaskId?: string; executionMode?: 'ask' | 'full-access'; refs?: import('../../types').NoteRef[] } = {}) {
	const run = await sessions.submit({ conversationId, instruction, refs: options.refs ?? [] }, {}, options.replaceFromTaskId,
		{ executionMode: options.executionMode ?? 'full-access' }).result;
	assertDone(run);
	return run;
}

function assertDone(run: { status: string; error?: string }) {
	if (run.status !== 'done') throw new Error(`run ${run.status}: ${run.error ?? ''}`);
}

export type Sessions = ReturnType<typeof restart>['sessions'];
export type Store = ReturnType<typeof restart>['store'];

/** 请求里实际送出的全部文字。 */
export function text(request: ModelRequest): string {
	return request.messages.map(({ content, promptSections }) => [content, ...(promptSections ?? []).map(({ text }) => text)].join('\n')).join('\n');
}

/** 两个请求从开头起原样相同的消息数。 */
export function sharedPrefix(previous: ModelRequest, next: ModelRequest): number {
	let index = 0;
	while (index < previous.messages.length && index < next.messages.length
		&& JSON.stringify(previous.messages[index]) === JSON.stringify(next.messages[index])) index++;
	return index;
}

/** 重启或续聊后，上一请求除最后一条临时提醒外的消息必须逐字节一致（以实际序列化的字节为准）。 */
export function assertReplayed(previous: ModelRequest, next: ModelRequest, what: string) {
	assert.equal(JSON.stringify(next.messages.slice(0, previous.messages.length - 1)), JSON.stringify(previous.messages.slice(0, -1)), what);
}

/** 上一请求除最后一条临时提醒外，全部消息应是下一请求的原样前缀。 */
export function assertStablePrefix(previous: ModelRequest, next: ModelRequest, what: string) {
	const shared = sharedPrefix(previous, next);
	assert.ok(shared >= previous.messages.length - 1, `${what}：上一请求 ${previous.messages.length} 条消息里只有前 ${shared} 条原样保留`);
}

/** 发送前检查被拒绝：请求没有发出。 */
export function failBeforeSend(request: ModelRequest, message = '发送前失败'): ModelResponse {
	const original = request.beforeSend;
	request.beforeSend = async () => { await original?.('https://model.test/chat'); throw new Error(message); };
	return emptyModelResponse('不应到达');
}

export { deferredSearchName, fixture };
export type { ToolCall };
