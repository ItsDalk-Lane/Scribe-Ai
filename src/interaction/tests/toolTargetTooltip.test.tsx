import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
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
});
