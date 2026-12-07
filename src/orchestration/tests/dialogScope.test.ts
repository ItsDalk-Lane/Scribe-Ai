import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { App } from 'obsidian';
import { createToolLayer } from '../../tools';
import { createRunContext } from '../runContext';
import { createTask } from '../taskManager';

void test('普通对话只读取显式资料，默认搜索不扫描整个笔记库', async (t) => {
	const temp = await mkdtemp(join(tmpdir(), 'scribe-dialog-scope-'));
	t.after(() => rm(temp, { recursive: true, force: true }));
	const cwd = await realpath(temp);
	await mkdir(join(cwd, 'scope'));
	await mkdir(join(cwd, 'scope', 'private'));
	await mkdir(join(cwd, '.scribe-ai'));
	await writeFile(join(cwd, 'note.md'), 'visible original note');
	await writeFile(join(cwd, 'hidden.md'), 'hidden regular note');
	await writeFile(join(cwd, 'scope', 'member.md'), 'visible folder member');
	await writeFile(join(cwd, 'scope', 'private', 'settings.md'), 'hidden configuration');
	await writeFile(join(cwd, '.scribe-ai', 'local.md'), 'hidden private data');
	// Windows 的普通权限不能创建文件符号链接，经链接读到范围外文件的拒绝只在其他平台上核对。
	const linked = process.platform !== 'win32';
	if (linked) await symlink(join(cwd, 'hidden.md'), join(cwd, 'scope', 'redirect.md'));
	const run = await createRunContext(createTask({
		conversationId: 'fixture', conversationKind: 'dialog', instruction: 'fixture',
		refs: [{ path: 'note.md' }, { path: 'scope', kind: 'folder' }, { path: '.scribe-ai/local.md' }],
	}), { cwd, model: { providerId: 'fixture', model: 'fixture' }, signal: new AbortController().signal, observer: {} },
	'scope/private', () => true, false, 'full-access');
	const { executor } = createToolLayer();
	const invoke = (name: string, input: object) => executor.execute({ id: 'call', name, input }, { ...run, app: { vault: { configDir: 'scope/private', getFileByPath: () => null } } as unknown as App });
	assert.match((await invoke('Read', { file_path: 'note.md' })).content, /visible original note/);
	for (const path of ['hidden.md', ...(linked ? ['scope/redirect.md'] : []), 'scope/private/settings.md', '.scribe-ai/local.md']) {
		assert.equal((await invoke('Read', { file_path: path })).isError, true, path);
	}
	assert.equal((await invoke('Write', { file_path: 'note.md', content: 'unexpected' })).isError, true);
	const found = await invoke('Glob', { pattern: '*.md' });
	assert.equal(found.isError, false);
	assert.match(found.content, /note\.md/);
	assert.match(found.content, /member\.md/);
	assert.doesNotMatch(found.content, /hidden|settings|redirect|local/u);
});
