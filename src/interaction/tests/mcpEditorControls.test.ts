import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor, within } from '@testing-library/react/pure';
import type ScribeAiPlugin from '../../main';
import type { McpSettings } from '../../tools/external/mcpConfig';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import type { McpServerView, McpSettingsManager } from '../mcpSettingsControls';
import { mockModalHost } from './modalHost';

void test('MCP editor retains searches and details while applying tool changes and closing obsolete writes', async t => {
	mockModalHost(t);
	const { renderMcpSettings } = await import('../McpSettings');
	const document = testWindow.document as unknown as Document;
	const root = document.body.createDiv();
	const panel = root.createDiv();
	const modalHost = root.createDiv();
	let view: McpServerView = {
		server: { id: 'remote', name: 'Remote fixture', type: 'http', url: 'https://mcp.invalid/mcp', enabled: true },
		state: 'ready', version: '2.3.4', tools: [
			{ name: 'Alpha', description: 'Read entries', inputSchema: { type: 'object' }, enabled: true,
				readOnlyMark: { signature: 'alpha-definition', active: false } },
			{ name: 'Beta', description: 'Check results', inputSchema: { type: 'object' }, enabled: false },
		],
	};
	const observers = new Set<() => void>();
	const publish = () => { for (const observer of observers) observer(); };
	const pending: { fail: (error: Error) => void; succeed: () => void }[] = [];
	const setToolEnabled = t.mock.fn<McpSettingsManager['setToolEnabled']>((_id, name, enabled) => new Promise((resolve, fail) => {
		pending.push({ fail, succeed: () => {
			view = { ...view, tools: view.tools.map(tool => tool.name === name ? { ...tool, enabled } : tool) };
			publish();
			resolve();
		} });
	}));
	const save = t.mock.fn<McpSettingsManager['save']>(async draft => {
		view = { ...view, server: draft, state: draft.enabled ? 'ready' : 'disabled' };
		publish();
	});
	const setEnabled = t.mock.fn<McpSettingsManager['setEnabled']>(async () => {});
	const setToolReadOnly = t.mock.fn<McpSettingsManager['setToolReadOnly']>(async (_id, name, signature, active) => {
		view = { ...view, tools: view.tools.map(tool => tool.name === name ? { ...tool, readOnlyMark: { signature, active } } : tool) };
		publish();
	});
	const mcp = {
		settings: (): McpSettings => ({ loading: 'auto', threshold: 4000, servers: [view.server] }),
		snapshot: () => [view],
		draft: () => view.server,
		subscribe: (observer: () => void) => { observers.add(observer); return () => { observers.delete(observer); }; },
		setToolEnabled, setToolReadOnly, save, setEnabled,
	};
	const plugin = { app: { modalHost }, services: { tools: { mcp } } } as unknown as ScribeAiPlugin;
	const dispose = renderMcpSettings(panel, plugin);
	t.after(() => { dispose(); root.remove(); });
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const dialogs = within(modalHost);
	function serverAction(status: string) {
		const action = within(panel).getByRole('button', { name: 'Remote fixture · ' + status });
		assert.equal(action.dataset.testTooltip, status);
		assert.equal(action.getAttribute('aria-description'), status);
		assert.ok(!action.hasAttribute('title'));
		return action;
	}
	function open() {
		click(serverAction('Connected'));
		return within(dialogs.getByRole('dialog'));
	}
	const editor = open();
	assert.equal(editor.getByText('Connected · 2.3.4').closest('[role="status"]')?.className, 'scribe-mcp-status');
	const serverSwitch = editor.getByRole('switch', { name: 'Enable server' });
	assert.ok(serverSwitch.classList.contains('scribe-ui-switch') && serverSwitch.closest('.scribe-ui-dialog-body'));
	assert.ok(editor.getByRole('textbox', { name: 'Name' }));
	assert.equal(editor.getByRole<HTMLButtonElement>('button', { name: 'Save' }).dataset.variant, 'primary');
	assert.ok(editor.getByRole('button', { name: 'Cancel' }).closest('.scribe-ui-dialog-actions'));
	assert.equal(editor.getByRole<HTMLButtonElement>('button', { name: 'Delete' }).dataset.variant, 'danger');

	click(editor.getByRole('radio', { name: 'Tools (2)' }));
	assert.equal(editor.queryByRole('switch', { name: 'Treat as read-only · Beta' }), null);
	const readOnlySwitch = () => editor.getByRole('switch', { name: 'Treat as read-only · Alpha' });
	assert.equal(readOnlySwitch().getAttribute('aria-checked'), 'false');
	click(readOnlySwitch());
	await waitFor(() => assert.equal(readOnlySwitch().getAttribute('aria-checked'), 'true'));
	assert.deepEqual(setToolReadOnly.mock.calls.map(({ arguments: args }) => args), [['remote', 'Alpha', 'alpha-definition', true]]);
	const search = editor.getByRole<HTMLInputElement>('searchbox', { name: 'Search tools…' });
	assert.ok(search.classList.contains('scribe-ui-input'));
	assert.equal(editor.queryByText(/Confirm a tool is read-only/u), null);
	const fill = (value: string) => dispatchInDom(() => fireEvent.input(search, { target: { value } }));
	fill('missing');
	assert.ok(editor.getByText('No matching tools.').classList.contains('scribe-ui-empty-state'));
	fill('  ALPHA read  ');
	assert.ok(!editor.queryByRole('button', { name: 'Beta' }));
	function title() { return editor.getByRole<HTMLButtonElement>('button', { name: 'Alpha' }); }
	function toolSwitch() { return editor.getByRole<HTMLButtonElement>('switch', { name: 'Enabled · Alpha' }); }
	assert.ok(title().classList.contains('scribe-ui-button') && title().querySelector('.scribe-ui-icon'));
	assert.equal(title().dataset.testTooltip, 'Alpha');
	assert.ok(!title().hasAttribute('title') && !title().hasAttribute('aria-description'));
	click(title());
	assert.equal(title().getAttribute('aria-expanded'), 'true');
	assert.match(editor.getByLabelText('Tool parameters').textContent ?? '', /"type": "object"/u);
	click(editor.getByRole('radio', { name: 'General' }));
	click(editor.getByRole('radio', { name: 'Tools (2)' }));
	assert.equal(search.value, '  ALPHA read  ');
	assert.equal(title().getAttribute('aria-expanded'), 'true');

	assert.ok(toolSwitch().classList.contains('scribe-ui-switch'));
	click(toolSwitch());
	assert.deepEqual(setToolEnabled.mock.calls.map(call => call.arguments), [['remote', 'Alpha', false]]);
	title().focus();
	fill('ALPHA read');
	assert.ok(document.activeElement === title(), 'repainting keeps the focused tool title');
	assert.ok(toolSwitch().disabled);
	pending[0]?.fail(new Error('Fixture tool write failed'));
	await editor.findByRole('alert');
	assert.equal(editor.getByRole('alert').textContent, 'Fixture tool write failed');
	assert.equal(toolSwitch().getAttribute('aria-checked'), 'true');
	await waitFor(() => assert.ok(!toolSwitch().disabled));

	click(toolSwitch());
	pending[1]?.succeed();
	await waitFor(() => assert.ok(toolSwitch().getAttribute('aria-checked') === 'false' && !toolSwitch().disabled));
	assert.equal(title().getAttribute('aria-expanded'), 'true');
	click(toolSwitch());
	assert.deepEqual(setToolEnabled.mock.calls.map(call => call.arguments), [
		['remote', 'Alpha', false], ['remote', 'Alpha', false], ['remote', 'Alpha', true],
	]);
	click(editor.getByRole('button', { name: 'Cancel' }));
	assert.equal(observers.size, 1);
	const reopened = open();
	pending[2]?.fail(new Error('Obsolete fixture result'));
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.ok(!reopened.queryByRole('alert'));
	click(reopened.getByRole('switch', { name: 'Enable server' }));
	assert.equal(setEnabled.mock.callCount(), 0);
	assert.equal(save.mock.callCount(), 0);
	click(reopened.getByRole('button', { name: 'Save' }));
	await waitFor(() => assert.ok(!dialogs.queryByRole('dialog'), reopened.queryByRole('alert')?.textContent ?? 'saving closes the editor'));
	assert.equal(save.mock.calls[0]?.arguments[0].enabled, false);
	assert.equal(setEnabled.mock.callCount(), 0);
	serverAction('Disabled');
	view = { ...view, state: 'error', error: 'Fixture connection error' };
	publish();
	serverAction('Connection failed · Fixture connection error');
	for (const [name, state, error, status, description] of [
		['Disabled', 'disabled', undefined, 'Disabled', null],
		['disabled', 'disabled', undefined, 'Disabled', 'Disabled'],
		['Sign-in  required', 'auth', undefined, 'Sign-in required', null],
		['Sign-in\u00a0required', 'auth', undefined, 'Sign-in required', 'Sign-in required'],
		['Connection failed · line one line two', 'error', 'line one\nline two', 'Connection failed · line one\nline two', 'Connection failed · line one\nline two'],
		['Connection failed · line one line two', 'error', 'line one  line two', 'Connection failed · line one  line two', 'Connection failed · line one  line two'],
		['Connection failed · diagnostic', 'error', 'diagnostic\u2003', 'Connection failed · diagnostic\u2003', null],
		['Connection failed · diagnostic', 'error', 'diagnostic\u00a0', 'Connection failed · diagnostic\u00a0', 'Connection failed · diagnostic\u00a0'],
	] as const) {
		view = { ...view, server: { ...view.server, name }, state, error };
		publish();
		const action = panel.querySelector<HTMLButtonElement>('button[data-mcp-action="edit"]');
		assert.ok(action);
		const accessible = document.getElementById(action.getAttribute('aria-labelledby') ?? '');
		assert.equal(accessible?.getAttribute('aria-label'), `${name} · ${status}`);
		assert.equal(action.dataset.testTooltip, status);
		assert.equal(action.getAttribute('aria-description'), description, name);
	}
	assert.equal(observers.size, 1);
});
