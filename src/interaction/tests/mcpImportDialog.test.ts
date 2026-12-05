import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor, within } from '@testing-library/react/pure';
import type ScribeAiPlugin from '../../main';
import { createMcpManager } from '../../tools/external/mcp';
import type { McpSettings } from '../../tools/external/mcpConfig';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';

void test('MCP import previews without writing, retries safely, and keeps a reopened draft after an earlier save', async t => {
	mockModalHost(t);
	const { renderMcpSettings } = await import('../McpSettings');
	const document = testWindow.document as unknown as Document;
	const root = document.body.createDiv();
	const panel = root.createDiv();
	const modalHost = root.createDiv();
	let current: McpSettings = { loading: 'auto', threshold: 4000, servers: [
		{ id: 'existing', name: 'Existing', type: 'stdio', command: 'fixture-program', enabled: false },
	] };
	const secrets = new Map<string, string>();
	const writes: { fail: (error: Error) => void; succeed: () => void }[] = [];
	const manager = createMcpManager({
		settings: () => current,
		commit: next => new Promise((resolve, fail) =>
			writes.push({ fail, succeed: () => { current = next; resolve(); } })),
		storage: {
			getSecret: key => secrets.get(key) ?? null,
			setSecret: (key, value) => { if (value) secrets.set(key, value); else secrets.delete(key); },
			listSecrets: () => [...secrets.keys()],
		},
		connect: () => assert.fail('Import must leave every server disabled'),
		openBrowser: () => assert.fail('Import must not open a browser'),
		cwd: process.cwd(),
		clientInfo: { name: 'mcp-import-fixture', version: '1' },
	});
	const submitImport = t.mock.method(manager, 'import');
	const plugin = { app: { modalHost }, services: { tools: { mcp: manager } } } as unknown as ScribeAiPlugin;
	const dispose = renderMcpSettings(panel, plugin);
	t.after(() => { dispose(); manager.dispose(); root.remove(); });
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const fill = (input: HTMLTextAreaElement, value: string) => dispatchInDom(() => fireEvent.input(input, { target: { value } }));
	const host = within(document.body);
	const dialogs = within(modalHost);
	function open() {
		click(within(panel).getByRole('button', { name: 'Add server' }));
		click(host.getByRole('menuitem', { name: 'Import configuration' }));
		const dialog = within(dialogs.getByRole('dialog'));
		const input = dialog.getByRole<HTMLTextAreaElement>('textbox', { name: 'Server configuration' });
		const submit = dialog.getByRole<HTMLButtonElement>('button', { name: 'Import' });
		const cancel = dialog.getByRole<HTMLButtonElement>('button', { name: 'Cancel' });
		assert.ok(input.closest('.scribe-ui-dialog-body') && input.classList.contains('scribe-ui-textarea'));
		assert.ok(cancel.closest('.scribe-ui-dialog-actions') && cancel.classList.contains('scribe-ui-button'));
		assert.ok(submit.disabled && submit.dataset.variant === 'primary');
		assert.equal(input.getAttribute('spellcheck'), 'false');
		assert.equal(document.activeElement, input);
		return { dialog, input, submit, cancel };
	}

	const first = open();
	fill(first.input, '{ invalid');
	assert.ok(first.submit.disabled && first.dialog.getByText('Could not read the JSON configuration.'));
	fill(first.input, '[mcp_servers.toml_fixture]\ncommand = "fixture-program"');
	assert.ok(!first.submit.disabled && first.dialog.getByText('1 servers ready to import: toml_fixture'));
	click(first.cancel);
	assert.equal(dialogs.queryByRole('dialog'), null);
	assert.equal(submitImport.mock.callCount(), 0);
	assert.equal(secrets.size, 0);

	const second = open();
	const fixtureKey = 'mcp-import-inert-fixture';
	const configuration = JSON.stringify({ mcpServers: {
		existing: { command: 'fixture-program' },
		'Remote fixture': { url: 'https://mcp.invalid/mcp', headers: { Authorization: 'Bearer ' + fixtureKey } },
	} });
	fill(second.input, configuration);
	assert.ok(second.dialog.getByText('existing: A server with the same name exists and this entry was skipped.'));
	assert.ok(second.dialog.getByText('1 servers ready to import: Remote fixture'));
	assert.equal(secrets.size, 0);
	click(second.submit);
	second.submit.click();
	assert.equal(submitImport.mock.callCount(), 1);
	assert.ok(second.input.disabled && second.submit.disabled && second.cancel.disabled);
	await waitFor(() => assert.equal(writes.length, 1));
	writes[0]?.fail(new Error('Fixture write failed'));
	await second.dialog.findByText('Fixture write failed');
	assert.equal(second.input.value, configuration);
	assert.ok(!second.input.disabled && !second.submit.disabled && !second.cancel.disabled);
	assert.equal(current.servers.length, 1);
	assert.equal(secrets.size, 0);

	click(second.submit);
	await waitFor(() => assert.equal(writes.length, 2));
	dispatchInDom(() => fireEvent.keyDown(second.input, { key: 'Escape' }));
	assert.equal(dialogs.queryByRole('dialog'), null);
	const reopened = open();
	const newDraft = '[mcp_servers.another_fixture]\ncommand = "fixture-program"';
	fill(reopened.input, newDraft);
	writes[1]?.succeed();
	await host.findByText('Imported 1 servers.');
	assert.equal(dialogs.getByRole('textbox', { name: 'Server configuration' }), reopened.input);
	assert.equal(document.activeElement, reopened.input);
	assert.equal(reopened.input.value, newDraft);
	assert.ok(reopened.dialog.getByText('1 servers ready to import: another_fixture'));
	assert.equal(submitImport.mock.callCount(), 2);
	assert.deepEqual(current.servers.map(server => [server.name, server.enabled]), [['Existing', false], ['Remote fixture', false]]);
	assert.ok(!JSON.stringify(current).includes(fixtureKey));
	const secretRef = current.servers[1]?.secretRefs?.bearerToken;
	assert.ok(secretRef && secrets.get(secretRef) === fixtureKey);
	click(reopened.cancel);
	assert.equal(dialogs.queryByRole('dialog'), null);
});
