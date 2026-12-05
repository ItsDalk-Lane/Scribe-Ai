import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor, within } from '@testing-library/react/pure';
import type ScribeAiPlugin from '../../main';
import type { McpSettings } from '../../tools/external/mcpConfig';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { center, layoutGrid, pointer } from '../../ui/tests/sortableDom';
import type { McpSettingsManager, McpServerView } from '../mcpSettingsControls';
import { mockModalHost } from './modalHost';

const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));

void test('MCP settings filter and reorder server rows while keeping loading and local launch decisions', async t => {
	mockModalHost(t);
	const { renderMcpSettings } = await import('../McpSettings');
	const document = testWindow.document as unknown as Document;
	const root = document.body.createDiv();
	const panel = root.createDiv();
	const modalHost = root.createDiv();
	let current: McpSettings = { threshold: 4000, loading: 'auto', servers: [
		{ id: 'local', name: 'Local notes', type: 'stdio', command: 'fixture-program', enabled: false, tags: ['Team'] },
		{ id: 'http', name: 'Remote notes', type: 'http', url: 'https://mcp.invalid/notes', enabled: true, description: 'Team workspace' },
		{ id: 'sse', name: 'Event feed', type: 'sse', url: 'https://mcp.invalid/events', enabled: false },
	] };
	let observer: (() => void) | undefined;
	const unsubscribe = t.mock.fn(() => { observer = undefined; });
	const setLoading = t.mock.fn<McpSettingsManager['setLoading']>(async (loading, threshold) => {
		current = { ...current, loading, threshold };
		observer?.();
	});
	const reorder = t.mock.fn<McpSettingsManager['reorder']>(async (fromId, toId) => {
		const servers = [...current.servers];
		const to = servers.findIndex(({ id }) => id === toId);
		const [server] = servers.splice(servers.findIndex(({ id }) => id === fromId), 1);
		assert.ok(server && to !== -1);
		servers.splice(to, 0, server);
		current = { ...current, servers };
		observer?.();
	});
	const setEnabled = t.mock.fn<McpSettingsManager['setEnabled']>(async () => {});
	const snapshot = t.mock.fn((): McpServerView[] =>
		current.servers.map(server => ({ server, state: server.enabled ? 'ready' : 'disabled', tools: [] })));
	const mcp = {
		settings: () => current, setLoading, reorder, setEnabled, snapshot,
		subscribe: (callback: () => void) => { observer = callback; return unsubscribe; },
	};
	const plugin = { app: { modalHost }, services: { tools: { mcp } } } as unknown as ScribeAiPlugin;
	t.after(layoutGrid());
	const dispose = renderMcpSettings(panel, plugin);
	t.after(() => { if (observer) dispose(); root.remove(); });
	const ui = within(panel);
	const host = within(document.body);
	const state = within(ui.getByRole('radiogroup', { name: 'Filter by enabled state' }));
	const options = state.getAllByRole<HTMLInputElement>('radio');
	const selected = () => options.map(option => option.checked);
	const rows = () => ui.queryAllByRole('listitem').map(row => row.dataset.serverId);
	assert.deepEqual(selected(), [true, false, false]);
	assert.deepEqual(rows(), ['local', 'http', 'sse']);
	assert.ok(ui.getAllByRole('listitem').every(row => row.classList.contains('scribe-ui-list-item')));
	assert.ok(ui.getByRole('button', { name: 'Add server' }).classList.contains('scribe-ui-button'));

	const search = ui.getByRole<HTMLInputElement>('searchbox', { name: 'Search MCP servers…' });
	assert.ok(search.classList.contains('scribe-ui-input'));
	dispatchInDom(() => fireEvent.input(search, { target: { value: '  TEAM  ' } }));
	assert.deepEqual(rows(), ['local', 'http']);
	click(state.getByRole('radio', { name: 'Enabled' }));
	assert.deepEqual(rows(), ['http']);
	assert.deepEqual(selected(), [false, true, false]);
	const paints = snapshot.mock.callCount();
	const enabled = state.getByRole('radio', { name: 'Enabled' });
	click(enabled);
	assert.equal(snapshot.mock.callCount(), paints + 1);
	dispatchInDom(() => {
		fireEvent.keyDown(search, { key: ' ' });
		enabled.focus();
		fireEvent.keyUp(enabled, { key: ' ' });
		fireEvent.keyDown(enabled, { key: ' ', repeat: true });
		fireEvent.keyUp(enabled, { key: ' ' });
		fireEvent.keyDown(enabled, { key: ' ' });
		search.focus();
		enabled.focus();
		fireEvent.keyUp(enabled, { key: ' ' });
		fireEvent.keyDown(enabled, { key: ' ' });
		fireEvent.keyDown(enabled, { key: 'Escape' });
		fireEvent.keyUp(enabled, { key: ' ' });
	});
	assert.equal(snapshot.mock.callCount(), paints + 1);
	dispatchInDom(() => {
		fireEvent.keyDown(enabled, { key: ' ' });
		fireEvent.keyDown(enabled, { key: ' ', repeat: true });
		fireEvent.keyUp(enabled, { key: ' ' });
	});
	assert.equal(snapshot.mock.callCount(), paints + 2);
	assert.ok(ui.getByRole<HTMLButtonElement>('button', { name: 'Reorder Remote notes' }).disabled);

	const filter = () => ui.getByRole('button', { name: /^Filter/u });
	click(filter());
	click(host.getByRole('menuitemcheckbox', { name: 'SSE' }));
	assert.equal(filter().querySelector('.scribe-ui-badge')?.textContent, '1');
	assert.equal(ui.getByText('No servers match the current filters.').classList.contains('scribe-ui-empty-state'), true);
	click(filter());
	assert.equal(host.getByRole('menuitemcheckbox', { name: 'SSE' }).getAttribute('aria-checked'), 'true');
	click(host.getByRole('menuitemcheckbox', { name: 'SSE' }));
	click(state.getByRole('radio', { name: 'All' }));
	assert.deepEqual(rows(), ['local', 'http']);

	const handle = ui.getByRole<HTMLButtonElement>('button', { name: 'Reorder Remote notes' });
	assert.ok(handle.classList.contains('scribe-ui-icon-button') && !handle.draggable);
	assert.ok(handle.closest('[role="list"]')?.classList.contains('scribe-sortable'));
	handle.focus();
	click(handle);
	assert.ok(host.getByRole<HTMLButtonElement>('menuitem', { name: 'Move down' }).disabled);
	click(host.getByRole('menuitem', { name: 'Move up' }));
	assert.deepEqual(reorder.mock.calls.map(call => call.arguments), [['http', 'local']]);
	assert.deepEqual(rows(), ['http', 'local']);
	assert.equal(document.activeElement, ui.getByRole('button', { name: 'Reorder Remote notes' }));
	await waitFor(() => assert.equal(ui.getByRole('status').textContent, 'Moved Remote notes.'));

	// 拖动：按住第二台的手柄拖到首台中线上方，其余行实时让位；松手后换位保存，落位后焦点回到同一台的手柄上。
	const list = ui.getByRole('list');
	const local = ui.getByRole<HTMLButtonElement>('button', { name: 'Reorder Local notes' });
	local.focus();
	pointer.down(local, 10, center(1));
	pointer.move(10, center(0) - 5);
	assert.deepEqual(rows(), ['local', 'http']);
	assert(list.hasAttribute('data-sorting'));
	pointer.up(10, center(0) - 5);
	await waitFor(() => assert.deepEqual(reorder.mock.calls.map(call => call.arguments), [['http', 'local'], ['local', 'http']]));
	assert.deepEqual(rows(), ['local', 'http']);
	await waitFor(() => assert.equal(ui.getByRole('status').textContent, 'Moved Local notes.'));
	// 元素之间用严格相等比较：断言失败时不对界面元素生成差异，那会遍历整棵带循环引用的页面树。
	await waitFor(() => assert.ok(document.activeElement === ui.getByRole('button', { name: 'Reorder Local notes' }),
		'focus returns to the handle of the dragged server'));
	await waitFor(() => assert.ok(!list.hasAttribute('data-sorting')));
	assert.ok(list.querySelector('.scribe-sort-overlay') === null);

	const threshold = ui.getByRole<HTMLInputElement>('spinbutton', { name: 'Character threshold' });
	dispatchInDom(() => fireEvent.change(threshold, { target: { value: '2.5' } }));
	assert.equal(threshold.value, '4000');
	assert.equal(setLoading.mock.callCount(), 0);
	dispatchInDom(() => fireEvent.change(threshold, { target: { value: '120' } }));
	dispatchInDom(() => fireEvent.change(ui.getByRole('combobox', { name: 'MCP tool loading' }), { target: { value: 'direct' } }));
	assert.deepEqual(setLoading.mock.calls.map(call => call.arguments), [['auto', 120], ['direct', 120]]);
	assert.ok(threshold.closest('label')?.hidden);

	const toggle = ui.getByRole<HTMLButtonElement>('switch', { name: 'Enable Local notes' });
	assert.ok(toggle.classList.contains('scribe-ui-switch'));
	click(toggle);
	assert.ok(toggle.disabled);
	assert.equal(setEnabled.mock.callCount(), 0);
	const prompt = within(host.getByRole('dialog'));
	assert.ok(prompt.getByText('Allow this local service on this device'));
	click(prompt.getByRole('button', { name: 'Cancel' }));
	await waitFor(() => assert.ok(!ui.getByRole<HTMLButtonElement>('switch', { name: 'Enable Local notes' }).disabled));
	assert.equal(setEnabled.mock.callCount(), 0);
	assert.equal(ui.getByRole('switch', { name: 'Enable Local notes' }).getAttribute('aria-checked'), 'false');

	click(ui.getByRole('button', { name: 'Add server' }));
	click(host.getByRole('menuitem', { name: 'Import configuration' }));
	assert.ok(within(host.getByRole('dialog')).getByText('Import MCP configuration'));
	click(ui.getByRole('button', { name: 'Add server' }));
	assert.ok(host.getByRole('menuitem', { name: 'Quick create' }));
	dispose();
	assert.equal(unsubscribe.mock.callCount(), 1);
	assert.equal(host.queryByRole('menu'), null);
	assert.equal(host.queryByRole('dialog'), null);
});

void test('MCP editor updates the tools radio name in place and keeps the selected section', async t => {
	mockModalHost(t);
	const { renderMcpSettings } = await import('../McpSettings');
	const document = testWindow.document as unknown as Document;
	const root = document.body.createDiv();
	const panel = root.createDiv();
	const modalHost = root.createDiv();
	const server = { id: 'local', name: 'Local fixture', command: 'fixture-program', type: 'stdio', enabled: false } as const;
	let tools: McpServerView['tools'] = [];
	const listeners = new Set<() => void>();
	const mcp = {
		settings: (): McpSettings => ({ loading: 'auto', threshold: 4000, servers: [server] }),
		draft: () => server,
		snapshot: (): McpServerView[] => [{ server, state: 'disabled', tools }],
		subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
	};
	const plugin = { app: { modalHost }, services: { tools: { mcp } } } as unknown as ScribeAiPlugin;
	const dispose = renderMcpSettings(panel, plugin);
	t.after(() => { dispose(); root.remove(); });
	click(within(panel).getByRole('button', { name: 'Local fixture · Disabled' }));
	const dialog = within(modalHost).getByRole('dialog');
	const editor = within(dialog);
	const group = within(editor.getByRole('radiogroup', { name: 'Server settings' }));
	const general = group.getByRole<HTMLInputElement>('radio', { name: 'General' });
	const toolsRadio = group.getByRole<HTMLInputElement>('radio', { name: 'Tools (0)' });
	const toolsLabel = document.getElementById(toolsRadio.getAttribute('aria-labelledby') ?? '');
	assert.equal(toolsLabel?.textContent, 'Tools (0)');
	assert.ok(general.checked && !toolsRadio.checked);
	assert.notEqual(toolsRadio.name, within(panel).getAllByRole<HTMLInputElement>('radio')[0]?.name);
	click(toolsRadio);
	toolsRadio.focus();
	assert.ok(toolsRadio.checked && !general.checked);
	assert.equal(editor.queryByRole('textbox', { name: 'Name' }), null);
	assert.ok(editor.getByText('Save and enable this server to see its tools.'));

	tools = [{ name: 'fixture-tool', inputSchema: { type: 'object' }, enabled: false }];
	for (const listener of listeners) listener();
	assert.equal(group.getByRole('radio', { name: 'Tools (1)' }), toolsRadio);
	assert.equal(toolsLabel?.textContent, 'Tools (1)');
	assert.equal(document.activeElement, toolsRadio);
	assert.ok(toolsRadio.checked && editor.getByRole('button', { name: 'fixture-tool' }));
	const search = editor.getByRole<HTMLInputElement>('searchbox', { name: 'Search tools…' });
	dispatchInDom(() => fireEvent.input(search, { target: { value: 'missing' } }));
	assert.ok(editor.getByText('No matching tools.'));
	click(general);
	assert.ok(general.checked && editor.getByRole('textbox', { name: 'Name' }));
	click(toolsRadio);
	assert.equal(search.value, 'missing');

	dispatchInDom(() => fireEvent.keyDown(toolsRadio, { key: 'Escape' }));
	assert.equal(within(modalHost).queryByRole('dialog'), null);
	assert.equal(listeners.size, 1);
});
