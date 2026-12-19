import assert from 'node:assert/strict';
import { link, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { readTools } from '../../tools/readTools';
import { searchTools } from '../../tools/searchTools';
import { writeTools } from '../../tools/writeTools';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import type { RunEvent, ToolCall, ToolContext } from '../../types';
import { emptyExecution, updateExecution } from '../../interaction/context';
import { timelineRows } from '../../interaction/chatTimeline';
import { collaborationRows } from '../../interaction/subagentTimeline';
import { processTimelineSegments } from '../../interaction/processSegments';
import { emptyModelResponse, fakeStream, fixture, sessionsFor } from './agentFixture';

const read = (path: string, id = path): ToolCall => ({ id, name: 'Read', input: { file_path: path } });
const glob: ToolCall = { id: 'glob', name: 'Glob', input: { pattern: '*.md' } };
const paired = (messages: { role: string; toolCallId?: string; isError?: boolean; skipped?: boolean }[]) =>
	messages.filter(({ role }) => role === 'tool').map(({ toolCallId, isError, skipped }) => [toolCallId, !!isError, !!skipped]);

void test('混合批次在写入两侧各自并发，写入独占且交付顺序不变', { timeout: 8000 }, async (t) => {
	let releaseFirst = () => {};
	const firstGroup = new Promise<void>(resolve => { releaseFirst = resolve; });
	let releaseSecond = () => {};
	const secondGroup = new Promise<void>(resolve => { releaseSecond = resolve; });
	t.after(() => { releaseFirst(); releaseSecond(); });
	let firstStarted = 0;
	let secondStarted = 0;
	const { app, cwd, files, activity } = await notes(t, 4, (path) => {
		if (path === '0.md' || path === '1.md') {
			if (++firstStarted === 2) releaseFirst();
			return firstGroup;
		}
		if (++secondStarted === 2) releaseSecond();
		return secondGroup;
	});
	const write: ToolCall = { id: 'write', name: 'Write', input: { file_path: 'created.md', content: '新文件' } };
	const calls = [read(files[0]!), read(files[1]!), glob, write, read(files[2]!), read(files[3]!)];
	const batches = [calls];
	const sessions = sessionsFor(app, { stream: () => fakeStream(emptyModelResponse('核对', batches.shift())) },
		[readTools, searchTools, writeTools]);
	t.after(() => sessions.dispose());
	const result = await sessions.submit({ conversationId: 'grouped-mixed', instruction: '核对', refs: [] }, {
		approve: async () => {
			// 屏障启动时前一组必须已全部交付，不允许还有读取在飞。
			assert.equal(activity.current, 0);
			return true;
		},
	}).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(activity.peak, 2);
	assert.deepEqual(paired(result.messages), calls.map(({ id }) => [id, false, false]));
	assert.equal(await readFile(join(cwd, 'created.md'), 'utf8'), '新文件');
});

void test('只读段混入搜索工具仍整段并发，不再退回串行', { timeout: 8000 }, async (t) => {
	let releaseReads = () => {};
	const bothReading = new Promise<void>(resolve => { releaseReads = resolve; });
	t.after(releaseReads);
	let started = 0;
	const { app, files, activity } = await notes(t, 2, () => {
		if (++started === 2) releaseReads();
		return bothReading;
	});
	const calls = [read(files[0]!), glob, read(files[1]!)];
	const batches = [calls];
	const sessions = sessionsFor(app, { stream: () => fakeStream(emptyModelResponse('核对', batches.shift())) },
		[readTools, searchTools]);
	t.after(() => sessions.dispose());
	const result = await sessions.submit({ conversationId: 'grouped-readonly', instruction: '核对', refs: [] }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(activity.peak, 2);
	assert.deepEqual(paired(result.messages), calls.map(({ id }) => [id, false, false]));
});

void test('并发组共享组标识，串行屏障不带组标识', async (t) => {
	const { app, files } = await notes(t, 2);
	const registry = createToolRegistry([readTools, searchTools, writeTools]);
	const executor = createToolExecutor(registry);
	const coordinator = createToolCoordinator(app, executor);
	const run = await runContext(t, app);
	const write: ToolCall = { id: 'write', name: 'Write', input: { file_path: 'made.md', content: 'x' } };
	const calls = [read(files[0]!), read(files[1]!), write];
	const state = { ...createRunState(run), pendingCalls: calls };
	const seen: { id: string; group?: number }[] = [];
	for await (const { call, group } of coordinator.runCalls(state, run, async () => true)) {
		seen.push({ id: call.id, group });
	}
	assert.equal(seen.length, 3);
	assert.ok(seen[0]!.group !== undefined && seen[0]!.group === seen[1]!.group);
	assert.equal(seen[2]!.group, undefined);
});

void test('分类器失败封闭：外发、阻塞等待、延迟通道与 MCP 同名都不并发', async (t) => {
	const { app, files } = await notes(t, 2);
	const registry = createToolRegistry([readTools, searchTools]);
	const executor = createToolExecutor(registry);
	const run = await runContext(t, app);
	const ctx = { ...run, app } as ToolContext;
	const base = read(files[0]!);
	for (const name of ['web_search', 'web_fetch', 'WaitConversations', 'ShellJobOutput', 'call_tool', 'mcp__fake__Read']) {
		assert.equal(executor.concurrentCall!({ id: 'x', name, input: {} }, ctx), false, name);
		assert.equal(await executor.prepareConcurrentGroup!([base, { id: 'x', name, input: {} }], ctx), undefined, name);
	}
	// 库内独立读取仍成组。
	assert.ok(await executor.prepareConcurrentGroup!([base, read(files[1]!)], ctx));
	// 同一文件重复读取整组退串行。
	assert.equal(await executor.prepareConcurrentGroup!([base, read(files[0]!, 'again')], ctx), undefined);
});

void test('并发以真实文件身份去重，路径别名、硬链接、非笔记以及库外文件均不能混入', async t => {
	const { app, cwd, files } = await notes(t, 3);
	const ctx = { ...await runContext(t, app), app } as ToolContext;
	const executor = createToolExecutor(createToolRegistry([readTools]));
	const group = (a: string, b: string) => executor.prepareConcurrentGroup!([read(a), read(b, 'second')], ctx);
	assert.ok(await group(files[0]!, files[1]!));
	assert.equal(await group(files[0]!, './' + files[0]!), undefined);
	await writeFile(join(cwd, 'other.txt'), 'plain text');
	assert.equal(await group(files[0]!, 'other.txt'), undefined);
	await link(join(cwd, files[1]!), join(cwd, 'same.md'));
	assert.equal(await group(files[0]!, 'same.md'), undefined);
	const outside = await fixture(t);
	const external = join(outside.cwd, 'external.md');
	await writeFile(external, 'another vault');
	assert.equal(await group(files[0]!, external), undefined);
	if (process.platform !== 'win32') {
		await symlink(files[2]!, join(cwd, 'alias.md'));
		assert.equal(await group(files[2]!, 'alias.md'), undefined);
	}
});

void test('只读段末尾出现需要串行的动态读取时，整段回退且保持交付顺序', async t => {
	const { app, files, activity } = await notes(t, 2);
	const executor = createToolExecutor(createToolRegistry([readTools]));
	const coordinator = createToolCoordinator(app, executor);
	const run = await runContext(t, app);
	const calls = [read(files[0]!), read(files[1]!), read('note-source:list')];
	const state = { ...createRunState(run), pendingCalls: calls };
	const delivered: string[] = [];
	for await (const { call, group } of coordinator.runCalls(state, run, async () => true)) {
		assert.equal(group, undefined);
		delivered.push(call.id);
	}
	assert.deepEqual(delivered, calls.map(call => call.id));
	assert.equal(activity.peak, 1);
});

async function notes(t: import('node:test').TestContext, count: number, wait?: (path: string) => Promise<void>) {
	const { app, cwd } = await fixture(t);
	const files = Array.from({ length: count }, (_, i) => `${i}.md`);
	await Promise.all(files.map((path) => writeFile(join(cwd, path), path + '\n第二行')));
	const activity = { current: 0, peak: 0, starts: [] as string[], finishes: [] as string[] };
	Object.assign(app.vault, {
		getFileByPath: (path: string) => files.includes(path) ? { path } : null,
		async readBinary({ path }: { path: string }) {
			activity.starts.push(path);
			activity.peak = Math.max(activity.peak, ++activity.current);
			try {
				await (wait ? wait(path) : delay(5));
				return await readFile(join(cwd, path));
			} finally { activity.finishes.push(path); activity.current--; }
		},
	});
	return { app, cwd, files, activity };
}

async function runContext(t: import('node:test').TestContext, app: import('obsidian').App) {
	const cwd = (app.vault.adapter as unknown as { getBasePath(): string }).getBasePath();
	const task = createTask({ conversationId: 'groups', instruction: '核对', refs: [] });
	return createRunContext(task, { cwd, model: { providerId: 'p', model: 'm' },
		signal: new AbortController().signal, observer: {} }, app.vault.configDir, () => true, false, 'full-access');
}
void test('并发上限来自插件设置：1 全串行，慢头不阻塞补位', { timeout: 8000 }, async (t) => {
	let releaseHead!: () => void;
	const head = new Promise<void>((resolve) => { releaseHead = resolve; });
	t.after(releaseHead);
	let thirdStarted!: () => void;
	const third = new Promise<void>((resolve) => { thirdStarted = resolve; });
	const { app, files, activity } = await notes(t, 4, async (path) => {
		if (path === '0.md') return head;
		if (path === '2.md') thirdStarted();
		await delay(2);
	});
	const registry = createToolRegistry([readTools]);
	const executor = createToolExecutor(registry);
	const run = await runContext(t, app);
	const calls = files.map((path) => read(path));

	// 上限 1 用不带闸门的另一份夹具，避免慢头把串行验证卡住。
	const plain = await notes(t, 4);
	const plainRun = await runContext(t, plain.app);
	const serial = createToolCoordinator(plain.app, createToolExecutor(createToolRegistry([readTools])), () => 1);
	for await (const _ of serial.runCalls({ ...createRunState(plainRun), pendingCalls: calls }, plainRun, async () => true)) { void _; }
	assert.equal(plain.activity.peak, 1);

	// 上限 2：第二项完成后立即补位第三项，此时慢头仍在飞。
	const sliding = createToolCoordinator(app, executor, () => 2);
	const collected: string[] = [];
	const driver = (async () => {
		for await (const { call } of sliding.runCalls({ ...createRunState(run), pendingCalls: calls }, run, async () => true)) {
			collected.push(call.id);
		}
	})();
	await third;
	assert.ok(activity.starts.includes('2.md'), '慢头未交付时就应补位第三项');
	assert.ok(!activity.finishes.includes('0.md'));
	releaseHead();
	await driver;
	assert.deepEqual(collected, calls.map(({ id }) => id));
});

void test('上限越界钳制并且不受非数值影响', async () => {
	const { normalizeSettings } = await import('../../orchestration/settings/defaults');
	assert.equal(normalizeSettings({ toolConcurrency: 99 }).toolConcurrency, 8);
	assert.equal(normalizeSettings({ toolConcurrency: 0 }).toolConcurrency, 1);
	assert.equal(normalizeSettings({ toolConcurrency: 3 }).toolConcurrency, 3);
	assert.equal(normalizeSettings({ toolConcurrency: 'many' as unknown as number }).toolConcurrency, 4);
	assert.equal(normalizeSettings({}).toolConcurrency, 4);
});

/** 用真实协调器跑同一批调用，把运行事件按界面方式归约，比较并发与串行的折叠结果。 */
async function foldedRun(t: import('node:test').TestContext, limit: number) {
	const { app, files, activity } = await notes(t, 3);
	const registry = createToolRegistry([readTools, searchTools]);
	const run = await runContext(t, app);
	let execution = emptyExecution;
	const feed = (event: RunEvent) => { execution = updateExecution(execution, event); };
	const ctx = { ...run, observer: { onEvent: feed } };
	const coordinator = createToolCoordinator(app, createToolExecutor(registry), () => limit);
	const batches = [
		[read(files[0]!), glob, read(files[1]!)],
		[read(files[2]!), { id: 'grep', name: 'Grep', input: { pattern: '第二行' } } as ToolCall],
	];
	for (const [index, pendingCalls] of batches.entries()) {
		feed({ type: 'text-delta', messageId: 'm' + index, contentIndex: 0, text: '第' + index + '段' });
		for await (const _ of coordinator.runCalls({ ...createRunState(run), pendingCalls }, ctx, async () => true)) { void _; }
	}
	const rows = collaborationRows(timelineRows(execution.items));
	const running = processTimelineSegments(rows, { hasFinalReply: false, running: true });
	feed({ type: 'text-delta', messageId: 'final', contentIndex: 0, text: '结论' });
	const sealed = processTimelineSegments(collaborationRows(timelineRows(execution.items)), { hasFinalReply: true, running: false });
	const shape = (entries: readonly unknown[]) => JSON.stringify(entries, (key: string, value: unknown) =>
		key === 'durationMs' || key === 'result' || key === 'shellOutput' ? undefined : value);
	return { peak: activity.peak, order: rows.map((row) => row.kind === 'tool-group' ? row.members.map((m) => m.call.id) : row.kind === 'tool' ? row.call.id : row.kind),
		running: shape(running), sealed: shape(sealed) };
}

void test('并发与串行的过程流折叠一致：顺序、计数与封口都不受启动交错影响', { timeout: 8000 }, async (t) => {
	const concurrent = await foldedRun(t, 4);
	const serial = await foldedRun(t, 1);
	// 先确认两侧确实一个并发一个串行，否则对照没有意义。
	assert.ok(concurrent.peak >= 2, '并发侧峰值 ' + concurrent.peak);
	assert.equal(serial.peak, 1);
	assert.deepEqual(concurrent.order, serial.order);
	assert.equal(concurrent.running, serial.running);
	assert.equal(concurrent.sealed, serial.sealed);
	// 运行中最后一段保持展开，出现最终正文后才封口。
	assert.ok(concurrent.running.includes('"kind":"tool"'));
	assert.ok(concurrent.sealed.includes('"kind":"segment"'));
	assert.match(concurrent.sealed, /读取 \d+ 个文件/u);
});
