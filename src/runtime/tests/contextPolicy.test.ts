import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promptText } from '../../orchestration/context/promptXml';
import { createRunContext } from '../../orchestration/runContext';
import { initializeLocalState } from '../../orchestration/storage/localState';
import { scribeDataPaths } from '../../orchestration/storage/paths';
import { createTask } from '../../orchestration/taskManager';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { memoryTools } from '../../tools/memoryTools';
import { writeTools } from '../../tools/writeTools';
import type { Message, ModelRequest, ModelResponse, ModelStream } from '../../types';
import { emptyModelResponse, fakeStream, fixture, sessionsFor } from './agentFixture';
import { testSecretStorage } from '../../orchestration/tests/testSecretStorage';

function model(respond: (request: ModelRequest) => ModelResponse | Promise<ModelResponse>) {
	return {
		stream(request: ModelRequest): ModelStream {
			const response = Promise.resolve().then(async () => {
				await request.beforeSend?.('https://model.test/chat');
				return respond(request);
			});
			return {
				async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
				result: () => response,
				cancel() {},
			};
		},
	};
}

async function preferences(cwd: string) {
	const paths = scribeDataPaths(cwd);
	await mkdir(paths.root);
	return initializeLocalState(paths.state, { secretStorage: testSecretStorage(), loadLocalStorage: () => null, saveLocalStorage: () => {} }, []);
}

void test('会话内查询只读并发，准备后撤权时一并阻止，旧跨会话工具已注销', async t => {
	const { app, cwd } = await fixture(t);
	let enabled = true;
	const task = createTask({ conversationId: 'memory', instruction: '核对', refs: [] });
	const run = await createRunContext(task, { cwd, signal: new AbortController().signal, observer: {},
		model: { providerId: 'p', model: 'm' } }, app.vault.configDir, () => enabled, false, 'auto-review');
	const registry = createToolRegistry([memoryTools]);
	assert.deepEqual(registry.all().map(t => t.name), ['SearchChatHistory', 'SearchMemory', 'WriteMemory']);
	const executor = createToolExecutor(registry);
	const searches: string[] = [];
	const ctx = { ...run, app, historySearch(query: string) { searches.push(query); return query; },
		recall: { enabled: () => enabled, lookup: async (q: string) => { searches.push(q); return q; },
			binding: () => ({ recipient: '', workspace: '', reading: { at: 0, recipient: '' } }),
			replayLines: async () => ({ lines: [] }),
			project: async (messages: Message[]) => ({ messages, context: undefined, hasEvidence: false, trace: [], memoryWrite: undefined, dispatched() {}, valid: async () => enabled }) } };
	assert.equal(registry.lookup!('SearchLocal'), undefined);
	const local = { name: 'SearchChatHistory', id: 'read', input: { query: '原话', intent: '搜索' } };
	const search = { name: 'SearchChatHistory', id: 'search', input: { query: '  引用  ', offset: 3, i: '检索' } };
	const group = await executor.prepareConcurrentGroup!([local, search], ctx);
	assert.ok(group);
	enabled = false;
	for (const execute of group) assert.match((await execute()).content, /not authorized/u);
	assert.deepEqual(searches, []);
	enabled = true;
	assert.equal((await executor.execute(local, ctx)).content, '原话');
	assert.equal((await executor.execute(search, ctx)).content, '引用');
	assert.deepEqual(searches, ['原话', '引用']);
});

void test('trusted directory rules reach the model before a first write in that directory', async (t) => {
	const { app, cwd } = await fixture(t);
	const state = await preferences(cwd);
	await state.saveDirectoryRulesTrust(true);
	const folder = join(cwd, 'drafts');
	await mkdir(folder);
	await writeFile(join(folder, 'AGENTS.md'), '正文首行填写“初稿”。');
	const path = join(folder, 'new.md');
	app.vault.getFileByPath = (name) => existsSync(join(cwd, name)) ? { path: name } as ReturnType<typeof app.vault.getFileByPath> : null;
	app.vault.read = (file) => readFile(join(cwd, file.path), 'utf8');
	let step = 0;
	const sessions = sessionsFor(app, model(async (request) => {
		const text = request.messages.map(promptText).join('\n');
		switch (++step) {
			case 1:
				assert.doesNotMatch(text, /正文首行填写/u);
				return emptyModelResponse('', [{ id: 'early', name: 'Write', input: { file_path: 'drafts/new.md', content: '未按规则' } }]);
			case 2:
				await assert.rejects(readFile(path), { code: 'ENOENT' });
				assert.match(text, /write was not executed/iu);
				assert.match(text, /<project-rules>\s+drafts\/AGENTS\.md[\s\S]*正文首行填写/u);
				return emptyModelResponse('', [{ id: 'corrected', name: 'Write', input: { file_path: 'drafts/new.md', content: '初稿\n多一行' } }]);
			case 3:
				assert.equal(await readFile(path, 'utf8'), '初稿\n多一行');
				return emptyModelResponse('已完成。');
			default: throw new Error('unexpected model turn');
		}
	}), [writeTools], undefined, undefined, state);
	const result = await sessions.submit({ instruction: '建立该目录的新笔记。', conversationId: 'folder-rules', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.deepEqual(result.messages.filter(({ role }) => role === 'tool').map(({ toolCallId, isError }) => [toolCallId, isError]), [
		['early', true], ['corrected', false],
	]);
});

for (const explicitFolder of [false, true]) {
	void test(explicitFolder ? '明确的保存目录在首个请求交付规则' : '明确的写入路径在首个请求交付目录规则', async (t) => {
		const { app, cwd } = await fixture(t);
		const state = await preferences(cwd);
		await state.saveDirectoryRulesTrust(true);
		await Promise.all(['drafts', 'sources'].map((name) => mkdir(join(cwd, name))));
		await Promise.all([
			writeFile(join(cwd, 'drafts', 'AGENTS.md'), '正文首行填“目录初稿”。'),
			writeFile(join(cwd, 'sources', 'AGENTS.md'), '不适用于输出的来源规则。'),
		]);
		app.vault.getFileByPath = (name) => existsSync(join(cwd, name)) ? { path: name } as ReturnType<typeof app.vault.getFileByPath> : null;
		app.vault.read = (file) => readFile(join(cwd, file.path), 'utf8');
		let requests = 0;
		let approved = 0;
		const path = join(cwd, 'drafts', 'new.md');
		const sessions = sessionsFor(app, model(async (request) => {
			requests++;
			const text = request.messages.map(promptText).join('\n');
			assert.match(text, /<project-rules>\s+drafts\/AGENTS\.md[\s\S]*目录初稿/u);
			assert.doesNotMatch(text, /不适用于输出的来源规则/u);
			if (requests === 1) {
				const instruction = request.messages.find(({ content }) => content.startsWith('把总结保存到'));
				assert.ok(instruction);
				assert.match(promptText(instruction), /without searching directories or re-reading rule files[\s\S]*<project-rules>\s+drafts\/AGENTS\.md/u);
				return emptyModelResponse('', [{ id: 'write', name: 'Write', input: { file_path: 'drafts/new.md', content: '目录初稿\n正文' } }]);
			}
			assert.equal(await readFile(path, 'utf8'), '目录初稿\n正文');
			return emptyModelResponse('已保存。');
		}), [writeTools], undefined, undefined, state);
		const result = await sessions.submit({ instruction: explicitFolder ? '把总结保存到目录 `drafts`，正文只写两行。' : '把总结保存到「drafts/new.md」，保留标题。',
			conversationId: 'explicit-output', refs: [{ path: 'sources', kind: 'folder' }] },
		{ approve: async () => { await assert.rejects(readFile(path), { code: 'ENOENT' }); approved++; return true; } },
		undefined, { executionMode: 'ask' }).result;
		assert.equal(result.status, 'done', result.error);
		assert.equal(requests, 2);
		assert.equal(approved, 1);
		assert.equal(await readFile(path, 'utf8'), '目录初稿\n正文');
	});
}
