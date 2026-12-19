import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Message, ToolContext } from '../../types';
import { memoryTools } from '../../tools/memoryTools';
import { historicalMessages } from '../context/conversationHistory';
import { createLongTermMemory, memoryReceipt } from '../context/longTermMemory';
import { promptText } from '../context/promptXml';
import { initializeLocalState } from '../storage/localState';
import { scribeDataPaths } from '../storage/paths';
import { testSecretStorage } from './testSecretStorage';

const app = { secretStorage: testSecretStorage(), loadLocalStorage: () => null, saveLocalStorage: () => {} };

void test('升级后重置授权，手动合并旧记忆并保留新版同名主题和旧文件', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const paths = scribeDataPaths(root);
	const legacy = 'b'.repeat(64);
	const legacyDirectory = join(paths.memory, legacy);
	await mkdir(legacyDirectory, { recursive: true });
	await writeFile(paths.state, JSON.stringify({ device: 'a'.repeat(64), contextScope: legacy,
		lastExecutionMode: 'full-access', conversationModes: { example: 'full-access' },
		trustDirectoryRules: true, longTermMemory: true, searchVaultHistory: true }));
	const updatedAt = '2026-01-10T00:00:00.000Z';
	const legacyContents = (topic: string) => JSON.stringify({ topic, summary: '旧摘要', updatedAt }) + '\n旧偏好';
	await Promise.all(['editor', 'sources'].map((topic) => writeFile(join(legacyDirectory, `${topic}.txt`), legacyContents(topic))));
	const profile = { ...app, secretStorage: testSecretStorage() };
	const state = await initializeLocalState(paths.state, profile, ['example']);
	const memory = createLongTermMemory(root, state);
	assert.equal(state.loadExecutionMode('example'), 'ask');
	assert.equal(state.directoryRulesTrusted(), false);
	assert.equal('vaultHistoryEnabled' in state, false);
	assert.equal(await memory.hasLegacy(), true);
	assert.deepEqual(await memory.list(), []);
	await memory.save('editor', '新摘要', '新偏好', null, true);
	await memory.restoreLegacy();
	assert.equal(await memory.hasLegacy(), false);
	assert.equal(await memory.index(), undefined);
	const reopened = await initializeLocalState(paths.state, profile, ['example']);
	const restored = createLongTermMemory(root, reopened);
	assert.equal((await restored.read('editor', true))?.content, '新偏好');
	assert.deepEqual(await restored.read('sources', true), { topic: 'sources', summary: '旧摘要', content: '旧偏好', updatedAt });
	assert.equal(await readFile(join(legacyDirectory, 'sources.txt'), 'utf8'), legacyContents('sources'));
});

void test('合并后的记忆读取覆盖主题、关键词和索引三种取材，旧检索名仍能重放', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-merged-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const paths = scribeDataPaths(root);
	await mkdir(paths.root);
	const state = await initializeLocalState(paths.state, app, []);
	await state.saveMemoryEnabled(true);
	const memory = createLongTermMemory(root, state);
	await memory.save('editor', '写作偏好', '使用独立短段落。', null);
	const tool = memoryTools().find(({ name }) => name === 'MemoryRead');
	assert.ok(tool);
	assert.deepEqual(tool.inputSchema.required, []);
	const ctx = { memory, task: { request: {} } } as unknown as ToolContext;
	const read = async (input: Record<string, unknown>) => {
		const result = await (await tool.prepare(input, ctx)).run();
		return typeof result === 'string' ? result : result.content;
	};
	const byTopic = await read({ topic: 'editor' });
	const byQuery = await read({ query: '写作偏好' });
	const byIndex = await read({});
	const transcript: Message[] = [
		{ role: 'assistant', content: '', toolCalls: [
			{ id: 't', name: 'MemoryRead', input: { topic: 'editor' } },
			{ id: 'q', name: 'MemoryRead', input: { query: '写作偏好' } },
			{ id: 'i', name: 'MemoryRead', input: {} },
			{ id: 'legacy', name: 'MemorySearch', input: { query: '写作偏好' } },
		] },
		{ role: 'tool', toolName: 'MemoryRead', toolCallId: 't', content: byTopic },
		{ role: 'tool', toolName: 'MemoryRead', toolCallId: 'q', content: byQuery },
		{ role: 'tool', toolName: 'MemoryRead', toolCallId: 'i', content: byIndex },
		{ role: 'tool', toolName: 'MemorySearch', toolCallId: 'legacy', content: byQuery },
	];
	// 回执本身不含正文，正文只在重放时按当前权限交付。
	assert.doesNotMatch(JSON.stringify(transcript), /使用独立短段落/u);
	const projected = await memory.project(transcript);
	assert.match(projected[1]?.content ?? '', /使用独立短段落/u);
	assert.match(projected[2]?.content ?? '', /写作偏好/u);
	assert.match(projected[3]?.content ?? '', /写作偏好/u);
	assert.match(projected[4]?.content ?? '', /写作偏好/u);
	await state.saveMemoryEnabled(false);
	for (const message of (await memory.project(transcript)).slice(1)) {
		assert.match(message.content ?? '', /changed or its authorization was revoked/u);
	}
});

void test('长期记忆显式开启，主题正文按需读取，并在重开后保留同库设置与内容', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const paths = scribeDataPaths(root);
	await mkdir(paths.root);
	const state = await initializeLocalState(paths.state, app, []);
	const memory = createLongTermMemory(root, state);
	assert.equal(await memory.index(), undefined);
	await assert.rejects(memory.save('editor', '写作偏好', '使用独立短段落。'), /not enabled/u);
	await assert.rejects(stat(paths.memory), { code: 'ENOENT' });
	await state.saveMemoryEnabled(true);
	const before = memory.version();
	await Promise.all([
		memory.save('editor', '写作偏好', '使用独立短段落。', null),
		memory.save('sources', '引用偏好', '给出完整笔记路径。', null),
	]);
	assert.ok(memory.version() > before);
	assert.match(await memory.index() ?? '', /写作偏好/u);
	assert.doesNotMatch(await memory.index() ?? '', /使用独立短段落/u);
	assert.deepEqual((await memory.search('请按我的写作偏好调整')).map(({ topic }) => topic), ['editor', 'sources']);
	await assert.rejects(memory.save('../outside', '错误主题', '不得越界', null), /topic/iu);
	const reopened = await initializeLocalState(paths.state, app, []);
	const recovered = createLongTermMemory(root, reopened);
	const entry = await recovered.read('editor');
	assert.ok(entry);
	assert.equal(entry.content, '使用独立短段落。');
	const transcript: Message[] = [
		{ role: 'assistant', content: '', toolCalls: [{ id: 'first', name: 'MemoryRead', input: { topic: 'editor' } }] },
		{ role: 'tool', toolName: 'MemoryRead', toolCallId: 'first', content: memoryReceipt('已核对', entry) },
	];
	assert.doesNotMatch(JSON.stringify(transcript), /使用独立短段落/u);
	assert.match((await recovered.project(transcript))[1]?.content ?? '', /使用独立短段落/u);
	const filename = join(paths.memory, reopened.memoryScope, 'editor.txt');
	assert.match(await readFile(filename, 'utf8'), /使用独立短段落/u);
	await recovered.save('editor', '当前偏好', '保留短段落，避免额外小标题。', entry);
	assert.match((await recovered.project(transcript))[1]?.content ?? '', /changed/iu);
	await assert.rejects(recovered.remove('editor', entry), /changed/iu);
	await reopened.saveMemoryEnabled(false);
	assert.equal(await recovered.index(), undefined);
	await assert.rejects(recovered.read('editor'), /not enabled/iu);
	const latest = await recovered.read('editor', true);
	assert.ok(latest);
	await recovered.remove('editor', latest, true);
	await assert.rejects(stat(filename), { code: 'ENOENT' });

	const copy = scribeDataPaths(join(root, 'copied-vault'));
	await mkdir(copy.root, { recursive: true });
	await copyFile(paths.state, copy.state);
	const other = await initializeLocalState(copy.state, app, []);
	assert.equal(other.memoryEnabled(), false);
	assert.notEqual(other.memoryScope, reopened.memoryScope);
});

void test('history omits saved memory proposals while retaining results of unrelated calls from the same batch', () => {
	const messages: Message[] = [
		{ role: 'assistant', content: '已核对资料。', toolCalls: [
			{ id: 'same', name: 'MemorySave', input: { topic: 'preference', summary: '偏好', content: '记忆专用正文' } },
			{ id: 'read', name: 'Read', input: { file_path: 'evidence.md' } },
		] },
		{ role: 'tool', toolName: 'MemorySave', toolCallId: 'same', content: '已保存主题：preference' },
		{ role: 'tool', toolName: 'Read', toolCallId: 'read', content: '可独立使用的证据' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'same', name: 'Read', input: { file_path: 'later.md' } }] },
		{ role: 'tool', toolName: 'Read', toolCallId: 'same', content: '后续另一批结果' },
	];
	const replay = historicalMessages(messages);
	assert.equal(replay.length, messages.length);
	assert.doesNotMatch(JSON.stringify(replay), /记忆专用正文|已保存主题/u);
	assert.match(replay.map(promptText).join('\n'), /已核对资料[\s\S]*可独立使用的证据/u);
	assert.deepEqual(replay.slice(-2), messages.slice(-2));
	assert.match(JSON.stringify(messages), /记忆专用正文/u);
});

void test('a retired keyword history receipt does not reconstruct any excerpts', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(scribeDataPaths(root).root);
	const state = await initializeLocalState(scribeDataPaths(root).state, app, []);
	await state.saveMemoryEnabled(true);
	const memory = createLongTermMemory(root, state);
	const messages: Message[] = [
		{ role: 'assistant', content: '', toolCalls: [{ id: 'old', name: 'HistorySearch', input: { query: '旧关键词' } }] },
		{ role: 'tool', content: memoryReceipt('历史检索', ['private legacy excerpt']), toolName: 'HistorySearch', toolCallId: 'old' },
	];
	const restored = await memory.project(messages);
	assert.match(restored[1]?.content ?? '', /changed or its authorization was revoked/iu);
	assert.doesNotMatch(restored[1]?.content ?? '', /private legacy excerpt/u);
});
