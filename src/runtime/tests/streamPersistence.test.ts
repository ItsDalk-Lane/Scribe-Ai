import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test, type TestContext } from 'node:test';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import type { ModelStreamEvent, StreamBatch } from '../../types';
import { createAgentLoop } from '../agentLoop';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { emptyModelResponse, fixture } from './agentFixture';

const text = (delta: string, contentIndex = 0): ModelStreamEvent => ({ type: 'text_delta', delta, contentIndex });

async function playback(t: TestContext, events: ModelStreamEvent[], mode: 'ready' | 'live' | 'failure' | 'stop' | 'observer') {
	const { cwd, app } = await fixture(t);
	const model = { providerId: 'fake', model: 'fake' };
	const controller = new AbortController();
	const task = createTask({ conversationId: 'stream', instruction: '整理', refs: [] });
	const committed: StreamBatch[] = [], visible: string[] = [], groups: number[] = [], order: string[] = [];
	const delivered: string[] = [];
	const ctx = await createRunContext(task, { cwd, model, signal: controller.signal, observer: {
		onEvent(event) {
			if (event.type === 'thinking-delta' || event.type === 'text-delta') {
				const saved = committed.flatMap(batch => batch.deltas).filter(delta => delta.kind !== 'tool-input');
				assert.equal(saved[delivered.length]?.text, event.text);
				delivered.push(event.text);
			}
			if (event.type !== 'text-delta') return;
			const saved = committed.flatMap(batch => batch.deltas).filter(delta => delta.kind === 'text');
			assert.equal(saved[visible.length]?.text, event.text);
			visible.push(event.text);
			if (mode === 'observer' && visible.length === 2) controller.abort();
		},
	} }, app.vault.configDir);
	ctx.recordRequest = async () => {};
	ctx.recordStream = async batch => {
		order.push(batch.end?.outcome ?? 'single');
		committed.push(batch);
	};
	ctx.modelLogGroups = {
		prepared: async () => assert.fail(), usage: async () => assert.fail(),
		fragments: async batches => {
			groups.push(batches.length);
			assert.ok(batches.length <= 32);
			assert.ok(batches.every(batch => !batch.end && batch.send === 0 && batch.deltas.length === 1
				&& batch.deltas[0]!.kind === batches[0]!.deltas[0]!.kind && batch.deltas[0]!.contentIndex === batches[0]!.deltas[0]!.contentIndex));
			assert.ok(batches.reduce((total, batch) => total + Buffer.byteLength(batch.deltas[0]!.text), 0) <= 64 * 1024);
			await Promise.resolve();
			if (mode === 'failure') throw new Error('写入失败');
			order.push('group');
			committed.push(...batches);
		},
	};
	const coordinator = createModelCoordinator({
		stream(request) {
			const capture = request.requestCapture!;
			capture.lastDispatch = { send: 0, observe: async () => { order.push('proof'); } };
			return {
				inputComplete: mode !== 'live',
				async *[Symbol.asyncIterator]() {
					for (const [index, event] of events.entries()) {
						if (index === 2 && mode === 'stop') controller.abort();
						yield event;
					}
				},
				result: async () => emptyModelResponse(events.map(e => e.type === 'text_delta' ? e.delta : '').join('')),
				cancel() {
					order.push('cancel');
					capture.pendingUsage = new Promise<void>(resolve => setImmediate(() => { order.push('usage'); resolve(); }));
				},
			};
		},
	}, { build: async () => ({ ...model, messages: [], tools: [] }) });
	const result = coordinator.nextTurn(createRunState(ctx), ctx);
	if (mode === 'failure') await assert.rejects(result, /写入失败/u);
	else if (mode === 'stop' || mode === 'observer') await assert.rejects(result, { name: 'AbortError' });
	else await result;
	return { committed, visible, delivered, groups, order };
}

void test('首段与输出证明独立同步，慢流逐条提交，积压不跨内容块、思考和工具输入', async t => {
	const events: ModelStreamEvent[] = [text('首'), ...Array.from({ length: 34 }, () => text('甲')), text('乙', 1),
		{ type: 'thinking_delta', contentIndex: 2, delta: '思考' }, { type: 'toolcall_delta', contentIndex: 3, delta: '{}' },
		text('丙'.repeat(15_000), 4), text('丁'.repeat(15_000), 4), text('尾'.repeat(30_000), 4)];
	const ready = await playback(t, events, 'ready');
	const live = await playback(t, events, 'live');
	assert.deepEqual(ready.order.slice(0, 2), ['single', 'proof']);
	assert.deepEqual(ready.groups, [32, 2, 1, 1, 1]);
	assert.deepEqual(live.groups, []);
	assert.deepEqual(ready.visible, live.visible);
	const deltas = (batches: StreamBatch[]) => batches.flatMap(b => b.deltas).map(({ dt: _dt, ...d }) => d);
	assert.deepEqual(deltas(ready.committed), deltas(live.committed));
	assert.equal(ready.order.at(-1), 'ok');
});

void test('提交失败不重放整批、不显示未确认文字，先清理用量再记录失败', async t => {
	const result = await playback(t, [text('首'), text('甲'), text('乙')], 'failure');
	assert.deepEqual(result.visible, ['首']);
	assert.deepEqual(result.groups, [2]);
	assert.deepEqual(result.order, ['single', 'proof', 'cancel', 'usage', 'error']);
});

void test('取消立即传递，未显示的已接收增量仍持久化，通知中取消会停在已确认的前缀', async t => {
	const events = [text('首'), text('甲'), text('乙')];
	const stopped = await playback(t, events, 'stop');
	assert.deepEqual(stopped.visible, ['首']);
	assert.deepEqual(stopped.order, ['single', 'proof', 'cancel', 'group', 'usage', 'aborted']);
	const observed = await playback(t, events, 'observer');
	assert.deepEqual(observed.visible, ['首', '甲']);
	assert.deepEqual(observed.order, ['single', 'proof', 'group', 'cancel', 'usage', 'aborted']);
});

void test('参数和可见思考分片首条独立提交，类型、块边界与非增量事件截断分组', async t => {
	const think = (delta: string): ModelStreamEvent => ({ type: 'thinking_delta', contentIndex: 0, delta });
	const input = (delta: string, contentIndex: number): ModelStreamEvent => ({ type: 'toolcall_delta', contentIndex, delta });
	const events: ModelStreamEvent[] = [
		{ type: 'thinking_start', contentIndex: 0 }, think('前'), think('中'), think('后'),
		{ type: 'thinking_end', contentIndex: 0, content: '前中后' },
		input('{"file_path":', 1), input('"a', 1), input('.md"}', 1),
		input('{', 2), input('}', 2), text('正文', 3),
	];
	const ready = await playback(t, events, 'ready');
	const live = await playback(t, events, 'live');
	assert.deepEqual(ready.groups, [2, 2, 1]);
	assert.deepEqual(live.groups, []);
	assert.deepEqual(ready.delivered, ['前', '中', '后', '正文']);
	assert.deepEqual(ready.delivered, live.delivered);
	assert.deepEqual(ready.order, ['single', 'proof', 'group', 'single', 'group', 'single', 'group', 'single', 'ok']);
	const content = (batches: StreamBatch[]) => batches.flatMap(b => b.deltas).map(({ dt: _dt, ...d }) => d);
	assert.deepEqual(content(ready.committed), content(live.committed));
	const denied = await playback(t, events.slice(5), 'failure');
	assert.deepEqual(denied.visible, []);
	assert.deepEqual(denied.order, ['single', 'proof', 'cancel', 'usage', 'error']);
});

void test('工具参数未收齐、同步失败或任务取消时不启动工具，完整结果只执行一次', async t => {
	const { cwd, app } = await fixture(t);
	const model = { providerId: 'fake', model: 'fake' };
	for (const fault of ['截断', '同步失败', '取消', '无'] as const) {
		const controller = new AbortController();
		const task = createTask({ conversationId: 'args', instruction: '检查资料', refs: [] });
		const ctx = await createRunContext(task, { cwd, model, signal: controller.signal, observer: {} }, app.vault.configDir);
		const call = { id: 'inspect', name: 'Echo', input: { intent: '核对资料', value: '正文' } };
		const parts = ['{"intent":"核对资料",', '"value":', '"正文"', '}'];
		const saved: string[] = [];
		let runs = 0, requests = 0, finished = false;
		ctx.recordRequest = async () => {};
		ctx.recordStream = async batch => {
			for (const delta of batch.deltas) if (delta.kind === 'tool-input') saved.push(delta.text);
			if (batch.end?.outcome === 'ok') finished = true;
		};
		ctx.modelLogGroups = {
			prepared: async () => assert.fail(), usage: async () => assert.fail(),
			fragments: async batches => {
				if (fault === '同步失败') throw new Error('参数落盘失败');
				saved.push(...batches.flatMap(batch => batch.deltas.map(d => d.text)));
				if (fault === '取消') controller.abort();
			},
		};
		const models = createModelCoordinator({
			stream(request) {
				request.requestCapture!.lastDispatch = { send: 0, observe: async () => {} };
				const first = ++requests === 1;
				return {
					inputComplete: true,
					async *[Symbol.asyncIterator]() {
						if (!first) { yield text('已完成'); return; }
						for (const part of parts.slice(0, fault === '截断' ? 3 : 4)) {
							yield { type: 'toolcall_delta' as const, contentIndex: 0, delta: part };
						}
					},
					async result() {
						if (fault === '截断') throw new Error('参数未完整接收');
						return first ? emptyModelResponse('', [call]) : emptyModelResponse('已完成');
					},
					cancel() {},
				};
			},
		}, { build: async () => ({ ...model, messages: [], tools: [] }) });
		const loop = createAgentLoop(models, {
			async *runCalls() {
				runs++;
				assert.ok(finished);
				assert.deepEqual(JSON.parse(saved.join('')), call.input);
				yield { call, result: { callId: call.id, content: '核对通过', isError: false } };
			},
		});
		const result = await loop.run(ctx, createRunState(ctx));
		assert.equal(runs, fault === '无' ? 1 : 0, fault);
		assert.equal(requests, fault === '无' ? 2 : 1, fault);
		assert.equal(result.status, fault === '无' ? 'done' : fault === '取消' ? 'cancelled' : 'failed', result.error);
		assert.deepEqual(result.pendingCalls, []);
	}
});
