import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { App } from 'obsidian';
import { createContextBuilder } from '../context/contextBuilder';
import { createRunPromptContext } from '../context/promptContext';
import { promptText } from '../context/promptXml';
import { chatSystemPrompt, childSystemPrompt } from '../context/systemPrompt';
import { createRunContext } from '../runContext';
import { saveAssetPaths } from '../storage/conversationAssets';
import {
	ensureConversationViewDirectory,
	readConversationViewFile,
	VIEW_HTML_MAX_BYTES,
	ViewFileError,
	viewDirectoryPath,
	viewDirectoryRelative,
} from '../storage/interactiveViews';
import { createToolRegistry } from '../../tools';
import { writeTools } from '../../tools/writeTools';
import type { Message, RunContext, Task } from '../../types';

async function tempVault(t: test.TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'scribe-views-'));
	t.after(async () => { await rm(dir, { recursive: true, force: true }); });
	return dir;
}

void test('creates private views directory and reads validated HTML fragments', async (t) => {
	const vault = await tempVault(t);
	const conversationId = 'conv-101';
	const relDir = await ensureConversationViewDirectory(vault, conversationId);
	assert.equal(relDir, viewDirectoryRelative(conversationId));

	const file = join(viewDirectoryPath(vault, conversationId), 'usage-chart.html');
	await writeFile(file, '<div class="card"><h1>看板</h1></div>', 'utf8');

	const fromRelative = await readConversationViewFile(vault, conversationId, `${relDir}/usage-chart.html`);
	assert.equal(fromRelative.html, '<div class="card"><h1>看板</h1></div>');
	assert.equal(fromRelative.relativePath, `${relDir}/usage-chart.html`);

	const fromAbsolute = await readConversationViewFile(vault, conversationId, file);
	assert.equal(fromAbsolute.html, '<div class="card"><h1>看板</h1></div>');
});

void test('rejects outside paths, symlinks, full documents and oversized files', async (t) => {
	const vault = await tempVault(t);
	await ensureConversationViewDirectory(vault, 'conv-a');
	await ensureConversationViewDirectory(vault, 'conv-b');
	const dirA = viewDirectoryPath(vault, 'conv-a');
	const dirB = viewDirectoryPath(vault, 'conv-b');
	await writeFile(join(dirB, 'secret.html'), '<p>b</p>', 'utf8');
	await writeFile(join(dirA, 'full-doc.html'), '<!doctype html><html><body>hi</body></html>', 'utf8');
	await writeFile(join(dirA, 'huge.html'), 'a'.repeat(VIEW_HTML_MAX_BYTES + 1), 'utf8');
	// Windows 的普通权限不能创建文件符号链接，经链接越界的拒绝只在其他平台上核对。
	if (process.platform !== 'win32') await symlink(join(dirB, 'secret.html'), join(dirA, 'linked.html'));

	const expectCode = async (ref: string, expected: string) => {
		await assert.rejects(
			() => readConversationViewFile(vault, 'conv-a', ref),
			(error: unknown) => error instanceof ViewFileError && error.code === expected,
			ref,
		);
	};

	await expectCode('.scribe-ai/conversations/conv-a/views/missing.html', 'missing');
	await expectCode('.scribe-ai/conversations/conv-b/views/secret.html', 'outside');
	await expectCode('.scribe-ai/conversations/conv-a/views/../secret.html', 'outside');
	if (process.platform !== 'win32') await expectCode('.scribe-ai/conversations/conv-a/views/linked.html', 'outside');
	await expectCode('.scribe-ai/conversations/conv-a/views/full-doc.html', 'invalid-fragment');
	await expectCode('.scribe-ai/conversations/conv-a/views/huge.html', 'too-large');
});

void test('resolves forked parent view references through conversation asset aliases', async (t) => {
	const vault = await tempVault(t);
	const parentRef = '.scribe-ai/conversations/conv-parent/views/report.html';
	const childRelDir = await ensureConversationViewDirectory(vault, 'conv-child');
	const childRef = `${childRelDir}/report.html`;
	await writeFile(join(viewDirectoryPath(vault, 'conv-child'), 'report.html'), '<section>分叉视图</section>', 'utf8');
	await saveAssetPaths(join(vault, '.scribe-ai', 'conversations', 'conv-child'), new Map([[parentRef, childRef]]));

	const loaded = await readConversationViewFile(vault, 'conv-child', parentRef);
	assert.equal(loaded.relativePath, childRef);
	assert.equal(loaded.html, '<section>分叉视图</section>');
});

void test('allows writing current conversation views via normal approval while keeping other private files blocked', async (t) => {
	const vault = await tempVault(t);
	const conversationId = 'conv-write';
	const relDir = await ensureConversationViewDirectory(vault, conversationId);
	await mkdir(join(vault, '.scribe-ai', 'conversations', 'conv-other', 'views'), { recursive: true });
	await writeFile(join(vault, '.scribe-ai', 'settings.json'), '{}', 'utf8');

	const task: Task = {
		id: 'task-1',
		status: 'running',
		createdAt: 0,
		updatedAt: 0,
		request: { instruction: '画个图', refs: [], conversationId },
	};
	const configDir = '.vault-config';
	const run = await createRunContext(task, {
		cwd: vault,
		model: { providerId: 'test', model: 'm' },
		signal: new AbortController().signal,
		observer: {},
		checkModel: () => {},
	}, configDir, () => true, false, 'ask');

	const write = writeTools().find(({ name }) => name === 'Write')!;
	const target = `${relDir}/my-chart.html`;
	const prepared = await write.prepare({ file_path: target, content: '<div>ok</div>' }, {
		...run,
		app: { vault: { configDir, getFileByPath: () => null } } as unknown as App,
	});
	// ask 模式下必须走审批，不能直接静默写入。
	assert.ok(prepared.approval);
	assert.equal(prepared.approval.target, target);
	await prepared.run();
	assert.equal(await readFile(join(viewDirectoryPath(vault, conversationId), 'my-chart.html'), 'utf8'), '<div>ok</div>');

	// 其他对话的视图目录和全局设置仍被拒绝。
	await assert.rejects(async () => await write.prepare(
		{ file_path: '.scribe-ai/conversations/conv-other/views/steal.html', content: '<div />' },
		{ ...run, app: { vault: { configDir, getFileByPath: () => null } } as unknown as App },
	));
	await assert.rejects(async () => await write.prepare(
		{ file_path: '.scribe-ai/settings.json', content: '{}' },
		{ ...run, app: { vault: { configDir, getFileByPath: () => null } } as unknown as App },
	));
});

void test('announces visualization directory in environment only when visualize skill is authorized and keeps system prompt clean', async (t) => {
	// 系统提示词里不再包含旧的 view 围栏规则。
	for (const prompt of [chatSystemPrompt, childSystemPrompt]) {
		assert.doesNotMatch(prompt, /信息串为 view 的围栏代码块/u);
		assert.doesNotMatch(prompt, /--view-background/u);
	}

	const vault = await tempVault(t);
	const registry = createToolRegistry([() => writeTools()]);
	const builder = createContextBuilder(registry);
	const conversationId = 'conv-ctx';
	let authorizedNames: string[] = ['visualize'];
	const journal = createRunPromptContext([], undefined, async () => {});
	const run = await createRunContext({
		id: 'task-ctx',
		status: 'running',
		createdAt: 0,
		updatedAt: 0,
		request: { instruction: '帮我做交互图', refs: [], conversationId },
	}, {
		cwd: vault,
		model: { providerId: 'test', model: 'm' },
		signal: new AbortController().signal,
		observer: {},
		checkModel: () => {},
	}, '.vault-config', () => true, false, 'ask');

	const ctx: RunContext = {
		...run,
		promptContext: journal,
		skillRun: {
			project: async (messages: Message[]) => ({ messages, guidance: undefined, instructionsByMessage: new Map(), beforeSend: undefined, authorizedNames }),
		} as unknown as RunContext['skillRun'],
	};

	const first = await builder.build(ctx, [{ role: 'user', content: '帮我做交互图' }], 64_000);
	const joinedFirst = first.messages.map((message) => promptText(message)).join('\n');
	assert.match(joinedFirst, new RegExp(`Visualization directory for this session: \\.scribe-ai/conversations/${conversationId}/views`, 'u'));
	await first.beforeSend?.('https://example.test');
	await first.onDispatch?.('https://example.test', 0);

	// 技能撤销后发出失效提醒，且不再保留旧目录提示。
	authorizedNames = [];
	const second = await builder.build(ctx, [
		{ role: 'user', content: '帮我做交互图' },
		{ role: 'assistant', content: '好的' },
		{ role: 'user', content: '继续' },
	], 64_000);
	const joinedSecond = second.messages.map((message) => promptText(message)).join('\n');
	assert.doesNotMatch(joinedSecond, /Visualization directory for this session:/u);
	assert.match(joinedSecond, /output directory for this session is no longer available/u);
});
