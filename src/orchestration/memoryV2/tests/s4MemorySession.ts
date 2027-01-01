import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { MemoryV2ToolCard, MemoryV2SearchResult, MemoryV2WriteResult } from '../toolTypes';
import type { ModelRequest, ModelResponse, ModelStream, RuntimeLayer, ToolApproval, ToolCall } from '../../../types';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { createMemoryTools } from '../../../tools/memoryTools';
import { subagentTools } from '../../../tools/subagentTools';
import { readTools } from '../../../tools/readTools';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { makeService } from './fixtures';
import type { MemoryV2ServiceOptions } from '../service';

const ADDRESS = 'https://main.fixture.invalid/v1/chat';
const receiver = {
	providerId: 'deep-fixture', model: 'fixture-deep', protocol: 'anthropic-messages',
	baseUrl: 'https://deep.fixture.invalid/v1', fingerprint: 'fixture-only',
};

// 仅替代模型响应与深度接收端。提交、工具声明、权限、审批、执行、回执投影和持久化使用产品入口。
export async function session(t: TestContext, options: { derived?:boolean; originals?: boolean; echoRule?: boolean; contextWindow?:number; localProbe?:(request:ModelRequest)=>Promise<ModelResponse> } & Pick<MemoryV2ServiceOptions, 'now' | 'background' | 'wikiDocument' | 'documentChat' | 'historyPolicy' | 'authorizeSource'> = {}) {
	const { app, cwd } = await fixture(t);
	const root = await realpath(cwd);
	const store = createConversationStore(join(root, 'transcripts-s4-fix5'));
	const deep: string[] = [];
	const approvals: ToolApproval[] = [];
	const memory = makeService(t, root, { ownerContext: '', deviceBinding: '', conversations: store,
		now: options.now, background: options.background, wikiDocument:options.wikiDocument, documentChat:options.documentChat,
		...(options.originals?{authorization:()=>({originalTextAuthorized:true})}:{}),
		...(options.historyPolicy?{historyPolicy:options.historyPolicy}:{}),
		...(options.authorizeSource?{authorizeSource:options.authorizeSource}:{}), deep: {
		resolveReceiver: () => receiver,
		send: async request => {
			const url = receiver.baseUrl + '/messages';
			await request.beforeSend?.(url);
			await request.onTransmission?.(url);
			await request.onDispatch?.(url, 0);
			const content = request.messages[0]!.content;
			deep.push(content);
			const { items } = JSON.parse(content.slice(content.indexOf('\n') + 1)) as { items: MemoryV2ToolCard[] };
			const { id, text } = items[0]!;
			return emptyModelResponse(JSON.stringify({ selected: [id], facts: [{ text: options.echoRule ? text : '周报应复核。', ids: [id] }], inferences: [], gaps: [], advice: '' }));
		},
	} });
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false,
		deepEnabled: true, deepAuthorized: true });
	const registry = createToolRegistry([readTools, createMemoryTools(() => 'v2'), ...options.derived?[subagentTools]:[]]);
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider'; settings.model = options.localProbe?'scribe-wiki-eval':'test-model';
	if(options.derived)settings.providerModels={'test-provider':['scribe-wiki-eval']};
	settings.memoryV2 = { runtime: 'v2',...(options.originals?{originalTextAuthorized:true}:{}) }; settings.memory = { enabled: false };
	const requests: ModelRequest[] = [];
	let call: ToolCall | undefined;
	let follow: ((result:MemoryV2SearchResult)=>string|undefined|Promise<string|undefined>)|undefined;
	const stream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async (): Promise<ModelResponse> => {
			if(options.localProbe){
				requests.push(request);
				return options.localProbe(request);
			}
			await request.beforeSend?.(ADDRESS);
			await request.onTransmission?.(ADDRESS);
			await request.onDispatch?.(ADDRESS, 0);
			requests.push(request);
			if (!call && follow) {
				const tool=request.messages.at(-1);
				if(tool?.role==='tool') {
					const next=await follow(JSON.parse(tool.content) as MemoryV2SearchResult);
					if(next) call={id:'next-'+requests.length,name:'SearchMemory',input:{mode:'detail',id:next}};
				}
			}
			if (!call) return emptyModelResponse('完成。');
			const current = call;
			call = undefined;
			assert.ok(request.tools.some(tool => tool.name === current.name));
			return emptyModelResponse('', [current]);
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const coordinator = createModelCoordinator({ stream, tracksDispatch: true as const,
		contextLimits: () => ({ contextWindow: options.contextWindow??128_000, maxTokens: options.contextWindow?1_024:8_192 }),
	}, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const models = { ...coordinator, modelConnection: (providerId: string, model: string) =>
		({ api: 'openai-completions', baseUrl: options.localProbe?'http://127.0.0.1:1234/v1':'https://main.fixture.invalid/v1', providerId, model, source: 'configured' as const }) } as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const admin = { actor: '', workspace: { mode: 'vault' as const, path: root }, conversationId };
	function invoke(instruction: string, input: Record<string, unknown>, name?: 'WriteMemory', conversation?: string): Promise<MemoryV2WriteResult>;
	function invoke(instruction: string, input: Record<string, unknown>, name: 'SearchMemory', conversation?: string): Promise<MemoryV2SearchResult>;
	async function invoke(instruction: string, input: Record<string, unknown>, name = 'WriteMemory', conversation = conversationId) {
		const id = 'fix5-call-' + requests.length;
		call = { id, name, input };
		const state = await sessions.submit({ conversationId: conversation, instruction, refs: [] },
			{ approve: async approval => { approvals.push(approval); return true; } }, undefined, { executionMode: 'full-access' }).result;
		assert.equal(state.status, 'done', state.error);
		const receipt = requests.at(-1)?.messages.find(message => message.toolCallId === id);
		assert.ok(receipt, '接收端应收到同一调用编号的工具回执');
		return JSON.parse(receipt.content) as MemoryV2SearchResult | MemoryV2WriteResult;
	}
	return { memory, admin, sessions, invoke, deep, approvals, requests, store,
		onSearch: (callback:NonNullable<typeof follow>)=>{follow=callback;} };
}
