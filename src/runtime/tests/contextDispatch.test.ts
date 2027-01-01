import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { collectMemoryV2Selection } from '../../orchestration/memoryV2/quickDelivery';
import { makeService } from '../../orchestration/memoryV2/tests/fixtures';
import { createSessionController } from '../../orchestration/sessionController';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { readTools } from '../../tools/readTools';
import type { ModelRequest } from '../../types';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import { emptyModelResponse } from './agentFixture';
import { fixture, scripted, text } from './deliveryFixture';

const address = 'https://model.test/chat';
const pin = '派发核对专用 E2-PRIVATE-RULE，发布前先查清单。';
const note = '派发核对旧版本 E2-OLD-NOTE';
const options = { executionMode: 'full-access' as const };

type AfterCheck = (request: ModelRequest) => Promise<void>;

/** 仅替代网络。通道先执行发送前检查，再由每个场景决定是否发出、何时重试或中断。 */
async function setup(t: TestContext) {
	const { app, cwd } = await fixture(t);
	const file = join(cwd, '清单.md');
	await writeFile(file, note);
	const directory = join(cwd, 'transcripts');
	const open = (checks: AfterCheck[], tracked = true) => {
		const store = createConversationStore(directory);
		const memory = makeService(t, cwd, { ownerContext: '', deviceBinding: '', conversations: store });
		const dispatched = t.mock.method(memory, 'dispatched');
		const settings = normalizeSettings(null);
		settings.providerId = 'test-provider';
		settings.model = 'test-model';
		settings.memoryV2 = { runtime: 'v2' };
		settings.memory = { enabled: false };
		const { service, requests } = scripted(checks.map(check => async (request: ModelRequest) => {
			await check(request);
			return emptyModelResponse('已核对。');
		}), { beforeSendOnly: true });
		const registry = createToolRegistry([readTools]);
		const models = createModelCoordinator({ ...service, ...(tracked && { tracksDispatch: true as const }),
			contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8192 }),
		}, createContextBuilder(registry, app));
		const tools = createToolCoordinator(app, createToolExecutor(registry));
		const runtime = { newState: createRunState, tools, models, createAgent: bindAgent(createAgentLoop(models, tools)) };
		const sessions = createSessionController(app, settings, runtime, store, undefined, {
			modelConnection: (providerId, model) => ({ api: 'openai-completions', baseUrl: 'https://model.test', providerId, model, source: 'configured' }),
			send: request => service.stream(request).result(),
		}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
		t.after(() => sessions.dispose());
		return { sessions, requests, memory, dispatched, store };
	};
	const start = async (checks: AfterCheck[], tracked = true) => {
		const host = open(checks, tracked);
		const { sessions, memory } = host;
		await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
		await memory.createRecord({ actor: '', workspace: { mode: 'vault', path: cwd } }, {
			summary: pin, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
		});
		const id = await sessions.createConversation();
		const task = sessions.submit({ conversationId: id, instruction: '核对发布清单。', refs: [{ path: '清单.md' }] }, {}, undefined, options);
		return { ...host, id, task };
	};
	const saved = async (id: string) => {
		const run = (await createConversationStore(directory).load(id)).runs.at(-1)!;
		const files = (await readdir(directory, { recursive: true })).filter(name => name.includes(id) && name.endsWith('.jsonl'));
		assert.ok(files.length);
		for (const path of files) assert.ok(!(await readFile(join(directory, path), 'utf8')).includes(pin), '会话文件不得保存记忆原文');
		return { run, entries: run.deliveries ?? [] };
	};
	return { open, start, saved, file };
}

async function send(request: ModelRequest) {
	await request.authorizeWire?.(address, 0);
	await request.onTransmission?.(address);
	await request.onDispatch!(address, 0);
}

void test('同一次派发重复通知只确认一次，同一请求的不同发送序号分别留证', async t => {
	const env = await setup(t);
	const host = await env.start([async request => {
		await request.authorizeWire?.(address, 0);
		await request.onTransmission?.(address);
		const notify = (send: number) => request.onDispatch!(address, send);
		await Promise.all([notify(0), notify(0)]);
		await notify(0);
		await notify(1);
		await notify(1);
	}]);
	const run = await host.task.result;
	assert.equal(run.status, 'done', run.error);
	assert.equal(host.requests.length, 1);
	assert.ok(text(host.requests[0]!).includes(pin));
	assert.ok(text(host.requests[0]!).includes(note));
	const { entries } = await env.saved(host.id);
	assert.equal(host.dispatched.mock.callCount(), 1);
	assert.equal(entries.filter(item => item.kind === 'materials').length, 1);
	const selections = entries.filter(item => item.kind === 'memory-v2');
	assert.equal(selections.length, selections[0]?.parts, '同一选择按块拆分，只写一份');
	assert.ok(collectMemoryV2Selection(selections).complete);
	assert.equal(selections[0]?.header.residentCount, 1);
	const attempts = entries.filter(item => item.kind === 'memory-v2-attempt');
	assert.deepEqual(attempts.map(item => [item.attempt, item.send]), [[0, 0], [0, 1]]);
	assert.ok(attempts.every(item => item.group === selections[0]?.group && item.requestId && item.requestId === attempts[0]?.requestId));
});

void test('兼容通道只能确认普通材料，稍后收到实际派发通知才可补交记忆', async t => {
	for (const confirmed of [false, true]) {
		const env = await setup(t);
		const host = await env.start([async request => {
			await request.commitTools?.();
			if (confirmed) await send(request);
		}], false);
		const result = await host.task.result;
		assert.equal(result.status, 'done', result.error);
		assert.ok(text(host.requests[0]!).includes(pin));
		const { run, entries } = await env.saved(host.id);
		assert.equal(entries.filter(item => item.kind === 'materials').length, 1);
		assert.ok(run.promptCheckpoints?.length);
		assert.ok(run.toolWindows?.length);
		assert.equal(host.dispatched.mock.callCount(), Number(confirmed));
		assert.equal(collectMemoryV2Selection(entries).found, confirmed);
		assert.equal(collectMemoryV2Selection(entries).complete, confirmed);
		assert.equal(entries.filter(item => item.kind === 'memory-v2-attempt').length, Number(confirmed));
	}
});

void test('地址检查已通过、传输前拒绝，不推进提示、工具窗口、笔记或记忆', async t => {
	const env = await setup(t);
	const host = await env.start([async request => {
		await request.onTransmission?.(address);
		throw new Error('模拟传输前拒绝');
	}]);
	assert.equal((await host.task.result).status, 'failed');
	assert.equal(host.requests.length, 1);
	assert.ok(text(host.requests[0]!).includes(pin));
	assert.ok(text(host.requests[0]!).includes(note));
	assert.equal(host.dispatched.mock.callCount(), 0);
	const { run, entries } = await env.saved(host.id);
	assert.deepEqual(entries, []);
	assert.deepEqual(run.promptCheckpoints ?? [], []);
	assert.deepEqual(run.toolWindows ?? [], []);
});

void test('通过地址检查后撤权，传输前复核拒绝原请求，仅重建后发出的版本留证', async t => {
	const env = await setup(t);
	const host = await env.start([async request => {
		await host.memory.revokeAll({ actor: '' }, '模拟发送前撤权');
		await request.authorizeWire!(address, 0);
	}, send]);
	const result = await host.task.result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(host.requests.length, 2);
	assert.ok(text(host.requests[0]!).includes(pin));
	assert.ok(!text(host.requests[1]!).includes(pin));
	const { entries } = await env.saved(host.id);
	assert.equal(entries.filter(item => item.kind === 'materials').length, 1);
	assert.ok(!entries.some(item => item.kind === 'memory-v2' && item.header.residentCount));
	assert.deepEqual(entries.filter(item => item.kind === 'memory-v2-attempt').map(item => item.attempt), [1]);
});

void test('实际派发后中断，重启时已撤权的记忆和来源已变的笔记均不再附带', async t => {
	const env = await setup(t);
	const before = await env.start([async request => {
		await send(request);
		before.sessions.pause(before.task.taskId);
	}]);
	const paused = await before.task.result;
	assert.equal(paused.status, 'interrupted');
	assert.ok(text(before.requests[0]!).includes(pin));
	assert.ok(text(before.requests[0]!).includes(note));
	const { entries } = await env.saved(before.id);
	assert.equal(entries.filter(item => item.kind === 'memory-v2-attempt').length, 1);
	assert.equal(entries.filter(item => item.kind === 'materials').length, 1);
	before.sessions.dispose();
	await before.memory.dispose();
	await writeFile(env.file, '中断后替换 E2-NEW-NOTE');
	const after = env.open([send]);
	await after.memory.revokeAll({ actor: '' }, '模拟中断期间撤权');
	const resumed = await after.sessions.resume(before.id, paused.taskId, {}, options).result;
	assert.equal(resumed.status, 'done', resumed.error);
	assert.equal(after.requests.length, 1);
	assert.doesNotMatch(text(after.requests[0]!), /E2-PRIVATE-RULE|E2-OLD-NOTE|E2-NEW-NOTE/u);
	const saved = await env.saved(before.id);
	assert.equal(saved.entries.filter(item => item.kind === 'materials').length, 1);
	const attempts = saved.entries.filter(item => item.kind === 'memory-v2-attempt');
	assert.equal(attempts.length, 2);
	assert.notEqual(attempts[0]?.requestId, attempts[1]?.requestId, '重启后恢复的请求须与中断前的请求区分');
});

void test('派发尝试记录一度写入失败，结束前补写且不再次请求模型', async t => {
	const env = await setup(t);
	let writes = 0;
	const host = await env.start([async request => {
		const append = host.store.append.bind(host.store);
		host.store.append = async (id, entries, options) => {
			if (entries.some(item => item.type === 'context-delivery' && item.delivery.kind === 'memory-v2-attempt')
				&& ++writes === 1) throw new Error('模拟第一次写盘失败');
			return append(id, entries, options);
		};
		await send(request);
	}]);
	const result = await host.task.result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(result.deliveryUnconfirmed, undefined);
	assert.equal(host.requests.length, 1);
	assert.equal(host.dispatched.mock.callCount(), 1);
	assert.equal(writes, 2);
	const { run, entries } = await env.saved(host.id);
	assert.equal(run.state.deliveryUnconfirmed, undefined);
	assert.equal(entries.filter(item => item.kind === 'memory-v2-attempt').length, 1);
	assert.ok(collectMemoryV2Selection(entries).complete);
});

void test('尝试记录不因上一笔用量写入失败而遗失', async t => {
	const env = await setup(t);
	let writes = 0;
	const host = await env.start([async request => {
		const append = host.store.append.bind(host.store);
		host.store.append = async (id, entries, options) => {
			if (entries.some(item => item.type === 'auxiliary-usage') && ++writes === 1) throw new Error('模拟上一笔用量写盘失败');
			return append(id, entries, options);
		};
		await send(request);
		await request.onDispatch!(address, 1);
	}]);
	await host.task.result;
	assert.ok(writes > 0);
	assert.equal(host.requests.length, 1);
	const { entries } = await env.saved(host.id);
	assert.deepEqual(entries.filter(item => item.kind === 'memory-v2-attempt').map(item => item.send), [0, 1]);
});
