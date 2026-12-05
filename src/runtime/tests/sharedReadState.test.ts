import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLiveSkillCache, discoverLiveSkills } from '../../skills/discovery';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { conversationTools } from '../../tools/conversationTools';
import { skillTools } from '../../tools/skillTools';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import type { App } from 'obsidian';
import type { ToolContext } from '../../types';

const configDir = 'fixture-vault-config';

async function workspace(t: import('node:test').TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-shared-read-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const vault = join(root, 'vault');
	const shared = join(root, 'shared');
	await mkdir(vault);
	await mkdir(shared);
	return { root, vault, shared };
}

async function skill(dir: string, name: string, description: string) {
	await mkdir(dir, { recursive: true });
	const path = join(dir, 'SKILL.md');
	await writeFile(path, `---\nname: ${name}\ndescription: ${description}\n---\n${name} 的正文`);
	return path;
}

void test('技能目录缓存被并发共享时结果与串行一致，条目不串味', async (t) => {
	const { vault, shared } = await workspace(t);
	const ids = await Promise.all(Array.from({ length: 4 }, (_, i) => skill(join(shared, 's' + i), 'skill' + i, '说明' + i)));
	const scan = (cache: ReturnType<typeof createLiveSkillCache>) =>
		discoverLiveSkills(vault, configDir, [], [shared], new Set(), { cache, issues: [] });
	// 串行基线用独立缓存。
	const baseline = (await scan(createLiveSkillCache())).map((item) => [item.id, item.name, item.description]);
	assert.deepEqual(baseline.map(([id]) => id).sort(), [...ids].sort());
	// 同一个缓存被多次并发扫描共享。
	const cache = createLiveSkillCache();
	for (let round = 0; round < 3; round++) {
		const results = await Promise.all(Array.from({ length: 6 }, () => scan(cache)));
		for (const result of results) {
			assert.deepEqual(result.map((item) => [item.id, item.name, item.description]), baseline);
		}
	}
	// 命中缓存后再并发改一个技能，其余条目不受影响。
	await skill(join(shared, 's0'), 'skill0', '改过的说明');
	const after = await Promise.all(Array.from({ length: 4 }, () => scan(cache)));
	for (const result of after) {
		assert.equal(result.find((item) => item.name === 'skill0')?.description, '改过的说明');
		assert.equal(result.find((item) => item.name === 'skill1')?.description, '说明1');
	}
});

void test('对话存储并发读取与串行结果一致，快照互不污染', async (t) => {
	const { root } = await workspace(t);
	const directory = join(root, 'conversations');
	await mkdir(directory);
	const store = createConversationStore(directory, undefined, directory, undefined, true);
	for (const id of ['chat-a', 'chat-b']) {
		await store.createEmpty(id);
		const taskId = id + '-run';
		await store.append(id, [
			{ type: 'start', task: { id: taskId, request: { conversationId: id, instruction: id + ' 的问题', refs: [] },
				status: 'pending', createdAt: 1, updatedAt: 1 }, model: { providerId: 'p', model: 'm' } },
			{ type: 'messages', taskId, messages: [{ role: 'assistant', content: id + ' 的回答' }] },
			{ type: 'finish', taskId, status: 'done', turn: 1 },
		]);
	}
	const shape = (value: unknown) => JSON.stringify(value);
	const serial = { a: shape(await store.load('chat-a')), b: shape(await store.load('chat-b')), list: shape(await store.list()) };
	for (let round = 0; round < 3; round++) {
		const [a, b, list, a2] = await Promise.all([store.load('chat-a'), store.load('chat-b'), store.list(), store.load('chat-a')]);
		assert.equal(shape(a), serial.a);
		assert.equal(shape(b), serial.b);
		assert.equal(shape(list), serial.list);
		assert.equal(shape(a2), serial.a);
		// 两次读取拿到的是各自独立的快照，改一个不影响另一个。
		assert.notEqual(a, a2);
		a.runs.length = 0;
		assert.equal(shape(a2), serial.a);
		assert.equal(shape(await store.load('chat-a')), serial.a);
	}
});

void test('技能读取与对话读取进入并发资格，等待类仍保持屏障', async (t) => {
	const { vault } = await workspace(t);
	const registry = createToolRegistry([conversationTools, skillTools]);
	const executor = createToolExecutor(registry);
	const app = { vault: { configDir, adapter: { getBasePath: () => vault } } } as unknown as App;
	const run = await createRunContext(createTask({ conversationId: 'c', instruction: '核对', refs: [] }),
		{ cwd: vault, model: { providerId: 'p', model: 'm' }, signal: new AbortController().signal, observer: {} },
		configDir, () => true, false, 'ask');
	const ctx = { ...run, app } as ToolContext;
	for (const name of ['read_skill', 'ListConversations', 'ReadConversation']) {
		assert.equal(executor.concurrentCall!({ id: name, name, input: {} }, ctx), true, name);
	}
	for (const name of ['WaitConversations', 'list_curated_skills', 'install_skill', 'DeleteConversation']) {
		assert.equal(executor.concurrentCall!({ id: name, name, input: {} }, ctx), false, name);
	}
});
