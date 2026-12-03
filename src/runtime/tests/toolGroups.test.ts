import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { readTools } from '../../tools/readTools';
import { searchTools } from '../../tools/searchTools';
import { writeTools } from '../../tools/writeTools';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import type { ToolCall, ToolContext } from '../../types';
import { emptyModelResponse, fakeStream, fixture, sessionsFor } from './agentFixture';

const read = (path: string, id = path): ToolCall => ({ id, name: 'Read', input: { file_path: path } });
const glob: ToolCall = { id: 'glob', name: 'Glob', input: { pattern: '*.md' } };
const paired = (messages: { role: string; toolCallId?: string; isError?: boolean; skipped?: boolean }[]) =>
	messages.filter(({ role }) => role === 'tool').map(({ toolCallId, isError, skipped }) => [toolCallId, !!isError, !!skipped]);

void test('混合批次在写入两侧各自并发，写入独占且交付顺序不变', { timeout: 8000 }, async (t) => {
	const { app, cwd, files, activity } = await notes(t, 4);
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
	const { app, files, activity } = await notes(t, 2);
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

void test('并发组带组标识、屏障不带，供计时按组取最慢跨组求和', async (t) => {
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
	for (const name of ['web_search', 'WaitConversations', 'ShellJobOutput', 'call_tool', 'mcp__fake__Read']) {
		assert.equal(executor.concurrentCall!({ id: 'x', name, input: {} }, ctx), false, name);
		assert.equal(await executor.prepareConcurrentGroup!([base, { id: 'x', name, input: {} }], ctx), undefined, name);
	}
	// 库内独立读取仍成组。
	assert.ok(await executor.prepareConcurrentGroup!([base, read(files[1]!)], ctx));
	// 同一文件重复读取整组退串行。
	assert.equal(await executor.prepareConcurrentGroup!([base, read(files[0]!, 'again')], ctx), undefined);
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
				await (wait ? wait(path) : new Promise((resolve) => setTimeout(resolve, 5)));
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
	let secondDone!: () => void;
	const second = new Promise<void>((resolve) => { secondDone = resolve; });
	const { app, files, activity } = await notes(t, 4, async (path) => {
		if (path === '0.md') return head;
		if (path === '1.md') secondDone();
		await new Promise((resolve) => setTimeout(resolve, 2));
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
	await second;
	await new Promise((resolve) => setTimeout(resolve, 10));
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
