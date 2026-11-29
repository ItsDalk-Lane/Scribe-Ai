import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor, within } from '@testing-library/react/pure';
import type ScribeAiPlugin from '../../main';
import type { McpSettings } from '../../tools/external/mcpConfig';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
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
	const mcp = {
		settings: () => current, setLoading, reorder, setEnabled,
		snapshot: (): McpServerView[] => current.servers.map(server => ({ server, state: server.enabled ? 'ready' : 'disabled', tools: [] })),
		subscribe: (callback: () => void) => { observer = callback; return unsubscribe; },
	};
	const plugin = { app: { modalHost }, services: { tools: { mcp } } } as unknown as ScribeAiPlugin;
	const dispose = renderMcpSettings(panel, plugin);
	t.after(() => { if (observer) dispose(); root.remove(); });
	const ui = within(panel);
	const host = within(document.body);
	const state = within(ui.getByRole('group', { name: 'Filter by enabled state' }));
	const options = state.getAllByRole('button');
	const pressed = () => options.map(option => option.getAttribute('aria-pressed'));
	const rows = () => ui.queryAllByRole('listitem').map(row => row.dataset.serverId);
	assert.deepEqual(pressed(), ['true', 'false', 'false']);
	assert.deepEqual(rows(), ['local', 'http', 'sse']);
	assert.ok(ui.getAllByRole('listitem').every(row => row.classList.contains('scribe-ui-list-item')));
	assert.ok(ui.getByRole('button', { name: 'Add server' }).classList.contains('scribe-ui-button'));

	const search = ui.getByRole<HTMLInputElement>('searchbox', { name: 'Search MCP servers…' });
	assert.ok(search.classList.contains('scribe-ui-input'));
	dispatchInDom(() => fireEvent.input(search, { target: { value: '  TEAM  ' } }));
	assert.deepEqual(rows(), ['local', 'http']);
	click(state.getByRole('button', { name: 'Enabled' }));
	assert.deepEqual(rows(), ['http']);
	assert.deepEqual(pressed(), ['false', 'true', 'false']);
	assert.ok(ui.getByRole<HTMLButtonElement>('button', { name: 'Reorder Remote notes' }).disabled);

	const filter = () => ui.getByRole('button', { name: /^Filter/u });
	click(filter());
	click(host.getByRole('menuitemcheckbox', { name: 'SSE' }));
	assert.equal(filter().querySelector('.scribe-ui-badge')?.textContent, '1');
	assert.equal(ui.getByText('No servers match the current filters.').classList.contains('scribe-ui-empty-state'), true);
	click(filter());
	assert.equal(host.getByRole('menuitemcheckbox', { name: 'SSE' }).getAttribute('aria-checked'), 'true');
	click(host.getByRole('menuitemcheckbox', { name: 'SSE' }));
	click(state.getByRole('button', { name: 'All' }));
	assert.deepEqual(rows(), ['local', 'http']);

	const handle = ui.getByRole<HTMLButtonElement>('button', { name: 'Reorder Remote notes' });
	assert.ok(handle.draggable && handle.classList.contains('scribe-ui-icon-button'));
	handle.focus();
	click(handle);
	assert.ok(host.getByRole<HTMLButtonElement>('menuitem', { name: 'Move down' }).disabled);
	click(host.getByRole('menuitem', { name: 'Move up' }));
	assert.deepEqual(reorder.mock.calls.map(call => call.arguments), [['http', 'local']]);
	assert.deepEqual(rows(), ['http', 'local']);
	assert.equal(document.activeElement, ui.getByRole('button', { name: 'Reorder Remote notes' }));
	await waitFor(() => assert.equal(ui.getByRole('status').textContent, 'Moved Remote notes.'));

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
