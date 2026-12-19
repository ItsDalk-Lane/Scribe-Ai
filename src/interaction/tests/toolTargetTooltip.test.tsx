import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import type { App } from 'obsidian';

void test('tool note links keep their name, selectable arguments and current note lookup with a host tooltip', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:tool-target-tooltip', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:tool-target-tooltip' ? {
			source: `exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, text) => element.setAttribute('aria-label', text);
				exports.Keymap = { isModEvent: () => false };`, format: 'commonjs', shortCircuit: true,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { ToolActivityRow } = await import('../components/ToolActivityRow');
	const file = { path: 'notes/长标题.md' };
	const input = { file_path: file.path, limit: 20 };
	const openFile = t.mock.fn<(note: typeof file) => void>();
	let available = true;
	const app = {
		vault: { adapter: { getBasePath: () => '/fixtures' }, getName: () => 'Test vault',
			getFileByPath: (path: string) => available && path === file.path ? file : null },
		workspace: { getLeaf: () => ({ openFile }) },
	} as unknown as App;
	const view = renderInDom(t, <ToolActivityRow app={app} call={{ id: 'call', name: 'Read', input }}
		status="running" statusLabel="Reading" expanded onToggle={() => {}} />);
	const link = view.getByRole('link', { name: `Open ${file.path}` });
	assert.equal(link.getAttribute('title'), null);
	assert.equal(link.getAttribute('aria-label'), file.path);
	assert.equal(link.getAttribute('aria-description'), file.path);
	assert.equal(link.closest('pre')?.textContent, JSON.stringify(input, null, 2));
	dispatchInDom(() => fireEvent.click(link));
	assert.deepEqual(openFile.mock.calls.map(call => call.arguments), [[file]]);
	available = false;
	dispatchInDom(() => fireEvent.click(link));
	assert.equal(openFile.mock.callCount(), 1);

	available = true;
	const historicalRoot = '/original-project';
	const history = renderInDom(t, <>
		<ToolActivityRow app={app} call={{ id: 'media', name: 'GenerateImage', input: {} }}
			result={{ callId: 'media', isError: true, content: '请核对保存位置。', execution: { fileCommitted: true,
				externalRequest: { kind: 'media', state: 'responded', deliveryFailed: true, saved: { kind: 'image', path: 'unverified.png' } } } }}
			status="done" statusLabel="Done" expanded onToggle={() => {}} />
		<ToolActivityRow app={app} call={{ id: 'saved', name: 'Write', input }} workspaceRoot={historicalRoot}
			result={{ callId: 'saved', isError: false, content: 'Saved', execution: { fileCommitted: true, completionIssues: ['file-change'] } }}
			status="done" statusLabel="Done" expanded onToggle={() => {}} />
		<ToolActivityRow app={app} call={{ id: 'project-read', name: 'Read', input }} workspaceRoot={historicalRoot}
			status="done" statusLabel="Done" expanded onToggle={() => {}} />
		<ToolActivityRow app={app} call={{ id: 'outside-read', name: 'Read', input: { file_path: '../fixtures/notes/长标题.md' } }} workspaceRoot={historicalRoot}
			status="done" statusLabel="Done" expanded onToggle={() => {}} />
		<ToolActivityRow app={app} call={{ id: 'past-command', name: 'Bash', input: { command: 'pwd' } }} workspaceRoot={historicalRoot}
			result={{ callId: 'past-command', isError: false, shellStatus: 'success', content: historicalRoot, execution: { cwd: historicalRoot, readOnly: true } }}
			status="done" statusLabel="Done" expanded onToggle={() => {}} />
	</>);
	assert.equal(history.queryAllByRole('link').length, 0);
	assert.ok(history.getByRole('button', { name: /File saved, delivery failed/u }));
	assert.doesNotMatch(history.container.textContent ?? '', /unverified/u);
	assert.ok(history.getByRole('button', { name: /Write .*Follow-up incomplete/u }));
	assert.match(history.container.textContent ?? '', /The file operation completed/u);
	assert.ok(history.getByRole('button', { name: /Read · notes\/长标题\.md/u }));
	// 工作区之外的目标显示解析后的绝对路径，分隔符随平台。
	const outside = resolve(historicalRoot, '../fixtures/notes/长标题.md');
	assert.ok(history.getByRole('button', { name: (name) => name.startsWith(`Read · ${outside} · `) }));
	assert.match(history.getByRole('region', { name: 'Working directory' }).textContent ?? '', /\/original-project/u);
});
