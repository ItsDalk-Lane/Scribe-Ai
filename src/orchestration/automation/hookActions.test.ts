import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { App } from 'obsidian';
import type { ModelService, ScribeSettings, SessionController } from '../../types';
import { normalizeSettings } from '../settings/defaults';
import { createHookExecutor } from './hookActions';
import { rewriteDirectory } from './rewriteHistory';
import { vaultNoteSummaries } from './noteSummary';
import { newRule } from './rules';

void test('hook actions write summaries in place, reject stale rewrites, focus commands and save distinct Agent output files', async t => {
	const root = await mkdtemp(join(tmpdir(), 'scribe-hook-actions-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = 'Note.md';
	const actual = join(root, path);
	const file = { path, extension: 'md' };
	await writeFile(actual, '---\ntype: meeting\n---\nOriginal text');
	const commandCalls: string[] = [];
	let activeFile: typeof file | null = null, current = true;
	const app = {
		vault: { configDir: 'settings', adapter: { getBasePath: () => root },
			getFileByPath: (name: string) => current && name === path ? file : null,
			read: () => readFile(actual, 'utf8'),
			async process(_file: unknown, update: (text: string) => string) { await writeFile(actual, update(await readFile(actual, 'utf8'))); } },
		workspace: { async openLinkText() { activeFile = file; }, getActiveFile: () => activeFile },
		commands: { executeCommandById(id: string) { commandCalls.push(id); return id === 'example:save'; } },
	} as unknown as App;
	const settings: ScribeSettings = normalizeSettings({ providerId: 'test-provider', model: 'test-model' });
	let duringRewrite: () => Promise<unknown> = async () => {};
	let reply = 'Rewritten text', progressOnly = false;
	const models = { modelConnection: () => ({ baseUrl: 'https://example.test' }), async send() {
		await duringRewrite();
		return { stopReason: 'end', toolCalls: [], content: reply, progressOnly };
	} } as unknown as ModelService;
	let agentRequests = 0;
	const sessions = { async runHook() {
		return { taskId: `job-${++agentRequests}`, status: 'limit', turn: 1, pendingCalls: [],
			messages: [{ role: 'assistant', content: 'Partial reply' }], error: 'Stopped before final answer' };
	} } as unknown as SessionController;
	const notes = vaultNoteSummaries(app.vault, async (source, options) => {
		assert.equal(source, 'Original text');
		assert.equal(options.prompt, '');
		return { summary: 'Short summary', tokens: 14 };
	});
	const hooks = createHookExecutor(app, settings, models, sessions, notes);
	const signal = new AbortController().signal;
	const event = { trigger: 'file-modified', path } as const;
	const rule = { ...newRule('hook'), title: 'Test', prompt: 'Rewrite {{fileName}}' };
	assert.deepEqual(await hooks.readProperties!(path), { type: 'meeting' });
	assert.deepEqual(await hooks.run(rule, 'test', event, signal), { tokens: 14 });
	assert.match(await readFile(actual, 'utf8'), /摘要: "Short summary"\n---\nOriginal text/u);
	const rewrite = { ...rule, hook: { ...rule.hook, action: 'rewrite' as const } };
	duringRewrite = () => writeFile(actual, 'User edit');
	await assert.rejects(hooks.run(rewrite, 'test', event, signal), /版本已变化/u);
	assert.equal(await readFile(actual, 'utf8'), 'User edit');
	duringRewrite = async () => {};
	const data = join(root, '.scribe-ai');
	const applied = await hooks.run(rewrite, 'test', event, signal);
	const copy = await rewriteDirectory(data, applied.rewriteId!);
	assert.equal(await readFile(join(copy, 'original.md'), 'utf8'), 'User edit');
	assert.equal(await readFile(actual, 'utf8'), 'Rewritten text');
	const original = '\uFEFF---\r\ntags: [一]\r\n---\r\n第一段。\r\n保留原始换行和 [[链接]]。\r\n';
	await writeFile(actual, original);
	for (reply of ['第一段。\r\n保留原始换行和 [[链接]]。\r\n', '---\ntags: [一]\n---\n第一段。', '---\n---\n' + 'x'.repeat(100),
		original.replace('tags: [一]', '# 仅注释'), original.replace('tags: [一]', 'tags: ['), original.replace('tags:', 'new:')]) {
		const draft = await hooks.run(rewrite, 'test', event, signal);
		assert.equal(draft.draft, true);
		assert.equal(await readFile(actual, 'utf8'), original);
		const directory = await rewriteDirectory(data, draft.rewriteId!);
		assert.equal(await readFile(join(directory, 'draft.md'), 'utf8'), reply);
		assert.equal(await readFile(join(directory, 'original.md'), 'utf8'), original);
	}
	reply = original.replace('第一段', '已改写');
	progressOnly = true;
	await assert.rejects(hooks.run(rewrite, 'test', event, signal), /未返回完整/u);
	assert.equal(await readFile(actual, 'utf8'), original);
	progressOnly = false;
	const updated = await hooks.run(rewrite, 'test', event, signal);
	assert.equal(await readFile(actual, 'utf8'), reply);
	const directory = await rewriteDirectory(data, updated.rewriteId!);
	await writeFile(actual, await readFile(join(directory, 'original.md')));
	assert.equal(await readFile(actual, 'utf8'), original);
	await rm(join(data, 'rewrite-history'), { recursive: true });
	await writeFile(join(data, 'rewrite-history'), 'unavailable');
	await assert.rejects(hooks.run(rewrite, 'test', event, signal), /数据目录/u);
	assert.equal(await readFile(actual, 'utf8'), original);

	const command = { ...rule, hook: { trigger: 'file-renamed' as const, action: 'command' as const, commandId: 'example:save', focusFile: true } };
	await hooks.run(command, 'test', { trigger: 'file-renamed', path, oldPath: 'Before.md' }, signal);
	assert.equal(activeFile === file, true);
	current = false;
	await hooks.run(command, 'test', { trigger: 'file-deleted', path }, signal);
	assert.deepEqual(commandCalls, ['example:save']);
	await assert.rejects(hooks.run({ ...command, hook: { ...command.hook, focusFile: false, commandId: 'missing' } }, 'test', event, signal), /命令无法运行/u);

	const output = { ...rule, hook: { ...rule.hook, action: 'agent-task' as const, outputPath: 'Out/{slug}-{fileName}' } };
	const results = await Promise.all([hooks.run(output, 'test', event, signal), hooks.run(output, 'test', event, signal)]);
	assert.deepEqual(results.map(result => result.outputPath).sort(), ['Out/test-Note-1.md', 'Out/test-Note.md']);
	for (const result of results) {
		assert.equal(await hooks.ownsOutput!(result.outputPath!, 'test'), true);
		assert.equal(await hooks.ownsOutput!(result.outputPath!, 'other'), false);
	}
	assert.match(await readFile(join(root, 'Out/test-Note.md'), 'utf8'), /incomplete: true[\s\S]+Partial reply/u);
	await assert.rejects(hooks.run({ ...output, hook: { ...output.hook, outputPath: 'settings/result.md' } }, 'test', event, signal), /允许范围/u);
	assert.equal(agentRequests, 2);
});
