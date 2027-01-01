import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { App } from 'obsidian';
import { createModelService } from '../../../src/communication/providers';
import { createContextBuilder } from '../../../src/orchestration/context/contextBuilder';
import { createSkillRegistry } from '../../../src/orchestration/context/skills';
import { promptText } from '../../../src/orchestration/context/promptXml';
import { createSessionController } from '../../../src/orchestration/sessionController';
import { normalizeSettings } from '../../../src/orchestration/settings/defaults';
import { createConversationStore } from '../../../src/orchestration/storage/conversationStore';
import { initializeLocalState } from '../../../src/orchestration/storage/localState';
import { testSecretStorage } from '../../../src/orchestration/tests/testSecretStorage';
import { createAgentLoop } from '../../../src/runtime/agentLoop';
import { bindAgent } from '../../../src/runtime/createAgent';
import { createModelCoordinator } from '../../../src/runtime/modelCoordinator';
import { createRunState } from '../../../src/runtime/runState';
import { emptyModelResponse } from '../../../src/runtime/tests/agentFixture';
import { createToolCoordinator } from '../../../src/runtime/toolCoordinator';
import { createToolLayer } from '../../../src/tools';
import { sceneTools } from '../../../src/tools/toolVisibility';
import type { Message, ModelRequest, ModelResponse, ModelService } from '../../../src/types';
import { M1, M2, files, nativeIndex, type Step } from './problems';

const [, , policy, variant] = process.argv;
const cases = policy === 'M1' ? M1 : M2;
const providerId = 'openai', model = 'gpt-5.2';
const unavailable = (): never => assert.fail('离线对照不允许联网、辅助请求或额外审批');
const service = createModelService({
	read: async () => undefined, readSecret: async () => undefined, list: async () => [], modify: unavailable, delete: unavailable,
}, { configure() {}, logs: () => [], fetch: unavailable }, {});
let indexFails = false;
let decide: (request: ModelRequest) => ModelResponse = unavailable;
let available: string[] = [];

const stream: ModelService['stream'] = request => {
	let response: ModelResponse;
	const address = service.modelOrigin!(request) + '/v1/chat/completions';
	return {
		async *[Symbol.asyncIterator]() {
			await request.beforeSend?.(address);
			await request.onTransmission?.(address);
			await request.onDispatch?.(address, 0);
			response = decide(request);
			if (response.content) yield { type: 'text_delta', delta: response.content, contentIndex: 0 };
		},
		result: async () => response,
		cancel() {},
	};
};

// 新建运行时和存储实例，重开场景只保留相同的磁盘资料。
async function start(root: string, indexed = false) {
	const cwd = join(root, 'vault'), directory = join(root, 'history');
	const app = {
		workspace: { getActiveFile: () => null },
		cli: { handlers: new Map([['search', { handler: async (flags: { query: string }) => {
			if (indexFails) throw new Error('Synthetic index failure');
			return nativeIndex(flags);
		} }]]) },
		secretStorage: testSecretStorage(), loadLocalStorage: () => null, saveLocalStorage() {},
		vault: { adapter: { getBasePath: () => cwd }, configDir: 'offline-config', getFileByPath: (path: string) => indexed && Object.prototype.hasOwnProperty.call(files, path) ? { path } : null,
			readBinary: ({ path }: { path: string }) => readFile(join(cwd, path)), getFiles: () => [] },
		...(indexed && { metadataCache: { getFileCache: () => ({
			frontmatter: { 状态: '过期缓存值', 其他: '禁止带入' }, headings: [{ heading: '进展' }, { heading: '无关' }],
		}) } }),
	} as unknown as App;
	const settings = normalizeSettings({ providerId, model, providerModels: { [providerId]: [model] } });
	const store = createConversationStore(directory, undefined, directory, undefined, true);
	const tools = createToolLayer(store.shellJobHistory, undefined, directory, undefined, app);
	const builder = createContextBuilder(tools.registry, app);
	const models = createModelCoordinator({ ...service, stream }, {
		async build(ctx, ...args) {
			const request = await builder.build(ctx, ...args);
			const scope = request.toolScope!;
			assert.equal(scope.channelTargets.size, 0);
			// 与本机按需搜索执行时相同的复核，不用首批声明数代替可发现范围。
			available = scope.direct.has('search_tools')
				? sceneTools(tools.registry.all(), ctx, 'execute')
					.filter(t => !t.mcp && !['search_tools', 'call_tool'].includes(t.name)).map(t => t.name).sort() : [];
			return request;
		},
	});
	const coordinator = createToolCoordinator(app, tools.executor);
	const runtime = { newState: createRunState, createAgent: bindAgent(createAgentLoop(models, coordinator)), models, tools: coordinator };
	const local = await initializeLocalState(join(root, 'state.json'), app, [], directory);
	const skills = createSkillRegistry(app, settings, unavailable, { draft: unavailable, install: unavailable });
	const sessions = createSessionController(app, settings, runtime, store, service.thinkingOptions,
		{ ...service, send: unavailable }, tools.shellJobs, skills, undefined, local, undefined, undefined, () => 'en');
	return { sessions, store };
}

async function run(env: Awaited<ReturnType<typeof start>>, number: number, index: number,
	conversationId: string, kind: 'fresh' | 'followup' | 'restart') {
	const problem = cases[number - 1]!;
	const id = policy + '-' + (kind === 'fresh' ? String(number).padStart(2, '0') + 'ab'[index] : kind);
	const instruction = problem.texts[index]!;
	const requests: { names: string[]; bytes: number; next: string }[] = [];
	const calls: (Step & { id: string })[] = [];
	let cursor = 0, answerSent = false;
	let initialScope: string[] | undefined;
	let discovering: string | undefined;
	let failure: unknown;
	decide = request => {
		try {
			const step = requests.length;
			assert.ok(step < 8 && !answerSent, id + ' 发生额外补问或发现循环');
			const names = request.tools.map(t => t.name);
			assert.ok(names.length <= 20);
			assert.deepEqual(request.toolExecutionAllowList, names);
			assert.ok(!names.includes('SearchMemory') && !names.includes('WriteMemory'));
			if (!step) initialScope = available;
			if (problem.noTools) assert.deepEqual([names, available], [[], []]);
			if (kind !== 'fresh' && !step) assert.ok(request.messages.some(m => m.role === 'assistant'), '重开或追问丢失历史');
			if (policy === 'M1' && number === 1 && !step && kind === 'fresh') {
				assert.ok(available.includes('ReadFiles') && available.includes('run_code'));
			}
			const messages = request.messages.map(m => ({ role: m.role, content: promptText(m),
				toolCalls: m.toolCalls, toolCallId: m.toolCallId, toolName: m.toolName }));
			const { system, tools } = request;
			assert.ok(request.messages.some(m => m.content.includes(instruction)), id + ' 指令原文缺失');
			const reminders = request.messages.flatMap(m => m.promptSections ?? []).filter(s => s.tag === 'system-reminder').map(s => s.text).join('\n');
			if (variant === 'candidate') {
				if (policy === 'M1') assert.doesNotMatch(reminders, /When cross-checking notes by tag/u);
				else assert.doesNotMatch(reminders, /Compute once in run_code|Correct the script directly|Suggested run_code patterns/u);
			}
			if (policy === 'M2' && !step) {
				assert.equal(Boolean(request.calculationDelivery), [1, 9, 12].includes(number));
				if (number === 2) assert.equal(names.includes('run_code'), variant === 'baseline' || kind !== 'fresh');
				if (number === 6) assert.ok(names.includes('run_code'), '明确点名仍应可用');
			}
			if (request.calculationDelivery) assert.match(reminders, /deliver=true/u);
			if (policy === 'M2' && calls.at(-1)?.failure) {
				assert.equal(reminders.includes('Correct the script directly'), variant === 'baseline');
			}
			if (discovering) {
				assert.ok(names.includes(discovering), id + ' 未加载 ' + discovering);
				discovering = undefined;
			}
			const current = problem.steps[cursor];
			let next = current;
			if (current && !names.includes(current.name)) {
				assert.ok(names.includes('search_tools') && available.includes(current.name), id + ' 无法发现 ' + current.name);
				discovering = current.name;
				next = { name: 'search_tools', input: { query: current.name } };
			} else if (current) cursor++;
			if (step) {
				const previous = calls.at(-1)!;
				const delivered = request.messages.find(m => m.role === 'tool' && m.toolCallId === previous.id);
				assert.ok(delivered, id + ' 工具结果没有抵达下一次请求');
				if (previous.failure) assert.match(delivered.content, previous.failure);
				else previous.check?.(delivered);
			}
			const packet = JSON.stringify({ system, tools, messages });
			if (process.env.SCRIBE_EVAL_EXPORT) {
				appendFileSync(process.env.SCRIBE_EVAL_EXPORT,
					JSON.stringify({ policy, variant, id, step, system, tools, messages }) + '\n', { mode: 0o600 });
			}
			requests.push({ names, bytes: Buffer.byteLength(packet), next: next?.name ?? 'answer' });
			if (next) {
				const call = { id: id + '-' + step, name: next.name, input: next.input };
				indexFails = next.name === 'ObsidianSearch' && Boolean(next.failure);
				calls.push({ ...next, id: call.id });
				return emptyModelResponse('', [call]);
			}
			assert.ok(!problem.direct, '应由产品直接给出结果');
			answerSent = true;
			return emptyModelResponse(problem.answer);
		} catch (error) {
			failure = error;
			throw error;
		}
	};
	const state = await env.sessions.submit({ conversationId, instruction, refs: [] }, {
		askUser: { available: () => true, request: unavailable }, approve: unavailable,
	}, undefined, { executionMode: 'ask' }).result;
	if (failure) throw failure;
	assert.equal(state.status, 'done', id + ': ' + state.error);
	assert.equal(cursor, problem.steps.length, id + ' 有步骤未完成');
	const saved = (await env.store.load(conversationId)).runs.at(-1)!.state.messages;
	const answer = saved.at(-1)!.content;
	assert.equal(answer, problem.answer, id);
	const receipts = saved.filter(m => m.role === 'tool');
	assert.equal(receipts.length, calls.length);
	const checked = [];
	for (const [i, message] of receipts.entries()) {
		const call = calls[i]!;
		assert.equal(message.toolCallId, call.id);
		assert.equal(message.toolName, call.name);
		assert.equal(message.isError, Boolean(call.failure), id + ': ' + message.content.slice(0, 400));
		if (call.failure) assert.match(message.content, call.failure);
		else if (call.name === 'search_tools') {
			assert.deepEqual(JSON.parse(message.content).tools, [{ name: call.input.query, direct: true }]);
		} else call.check?.(message);
		if (call.name !== 'search_tools') checked.push([call.name, message.isError, message.content]);
	}
	return { id, kind, requests, answer, available: initialScope, receipts: checked };
}

// 提供相同的索引字段名，但查询参数里故意省略字段。只检查实际回执，不把补选当作模型能力。
async function checkImplicitFields(env: Awaited<ReturnType<typeof start>>) {
	for (const named of [false, true]) for (const source of ['出处', '来源']) {
		const instruction = '只读，查找 #资料 各笔记的' + (named ? '状态属性和进展小节' : '属性和小节') + '并标注' + source + '。';
		let receipt: Message | undefined;
		let calls = 0;
		decide = request => {
			if (++calls === 1) return emptyModelResponse('', [{ id: 'query', name: 'ObsidianSearch', input: { query: 'tag:#资料' } }]);
			receipt = request.messages.find(m => m.role === 'tool' && m.toolCallId === 'query');
			return emptyModelResponse('已检查查询范围。');
		};
		const conversationId = await env.sessions.createConversation();
		const state = await env.sessions.submit({ conversationId, instruction, refs: [] },
			{ approve: unavailable }, undefined, { executionMode: 'ask' }).result;
		assert.equal(state.status, 'done', state.error);
		assert.equal(calls, 2);
		assert.ok(receipt && !receipt.isError);
		assert.doesNotMatch(receipt.content, /过期缓存值|禁止带入/u);
		const actual = JSON.parse(receipt.content);
		assert.deepEqual(actual.paths, ['else/2.md', 'scope/1.md']);
		// 现有补选还依赖“出处”等词。候选只撤掉清单预选，不能把这一层差异误报为已解决。
		if (named && source === '出处') M1[0]!.steps[0]!.check!(receipt);
		else assert.equal(actual.notes, undefined);
	}
}

async function main() {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-fixture-')));
	let env: Awaited<ReturnType<typeof start>> | undefined;
	try {
		await mkdir(join(root, 'history'));
		for (const [path, data] of Object.entries(files)) {
			const file = join(root, 'vault', path);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, data);
		}
		env = await start(root);
		const rows = [];
		let replayId = '';
		for (let n = 1; n <= cases.length; n++) for (const index of [0, 1]) {
			const id = await env.sessions.createConversation();
			rows.push(await run(env, n, index, id, 'fresh'));
			if (n === 1 && index === 0) replayId = id;
		}
		const continuation = policy === 'M1' ? 1 : 2;
		rows.push(await run(env, continuation, 1, replayId, 'followup'));
		env.sessions.dispose();
		env = await start(root);
		assert.equal((await env.store.load(replayId)).runs.length, 2);
		rows.push(await run(env, continuation, 0, replayId, 'restart'));
		for (const [path, data] of Object.entries(files)) assert.equal(await readFile(join(root, 'vault', path), 'utf8'), data);
		if (policy === 'M1') {
			env.sessions.dispose();
			env = await start(root, true);
			await checkImplicitFields(env);
		}
		process.stdout.write(JSON.stringify(rows));
	} finally {
		env?.sessions.dispose();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
