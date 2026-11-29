import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { waitFor, within } from '@testing-library/react/pure';
import type ScribeAiPlugin from '../../main';
import type { McpServerDraft, McpSettings } from '../../tools/external/mcpConfig';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import type { McpServerView, McpSettingsManager } from '../mcpSettingsControls';
import { mockModalHost } from './modalHost';

void test('the MCP transport picker keeps all form drafts and scoping through selection, cancellation and save', async t => {
	mockModalHost(t);
	const { renderMcpSettings } = await import('../McpSettings');
	const document = testWindow.document as unknown as Document;
	const root = document.body.createDiv();
	const panel = root.createDiv();
	const modalHost = root.createDiv();
	let saved: McpServerDraft = {
		id: 'fixture', name: 'Legacy fixture', type: 'sse', enabled: false,
		url: 'https://mcp.invalid/events', secretRefs: { url: 'fixture-url', bearerToken: 'fixture-bearer' },
	};
	type Scope = { handle?: (event: KeyboardEvent) => boolean | undefined; parent?: Scope };
	const scopes = new Set<Scope>();
	const settingsScope = {};
	let missingSecret: string | undefined;
	const app = {
		modalHost, scope: settingsScope,
		keymap: { pushScope: (scope: Scope) => scopes.add(scope), popScope: (scope: Scope) => scopes.delete(scope) },
		secretStorage: { getSecret: (id: string) => id.startsWith('fixture-') && id !== missingSecret ? 'inert-fixture-value' : null },
	};
	const observers = new Set<() => void>();
	const save = t.mock.fn<McpSettingsManager['save']>(async draft => {
		saved = draft;
		for (const observe of observers) observe();
	});
	const setEnabled = t.mock.fn<McpSettingsManager['setEnabled']>(async () => assert.fail('This form test only saves disabled servers'));
	const mcp = {
		settings: (): McpSettings => ({ loading: 'auto', threshold: 4000, servers: [saved] }),
		snapshot: (): McpServerView[] => [{ server: saved, state: 'disabled', tools: [] }],
		draft: () => saved,
		subscribe: (observe: () => void) => { observers.add(observe); return () => { observers.delete(observe); }; },
		save, setEnabled,
	};
	const plugin = { app, services: { tools: { mcp } } } as unknown as ScribeAiPlugin;
	const dispose = renderMcpSettings(panel, plugin);
	t.after(() => { if (observers.size) dispose(); root.remove(); });
	const dialogs = within(modalHost);
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const fill = (element: HTMLInputElement | HTMLTextAreaElement, value: string) =>
		dispatchInDom(() => fireEvent.input(element, { target: { value } }));
	const wait = <T>(check: () => T) => waitFor(check, { onTimeout: error => error });
	const legacy = 'Server-sent events (legacy SSE)';
	const http = 'Streamable HTTP (recommended for remote servers)';
	const local = 'Local command (STDIO)';
	async function open() {
		click(within(panel).getByRole('button', { name: 'Legacy fixture · Disabled' }));
		const dialog = dialogs.getByRole('dialog');
		const editor = within(dialog);
		const trigger = await editor.findByRole<HTMLButtonElement>('combobox', { name: 'Connection type' });
		const selected = () => trigger.querySelector('.scribe-ui-select-value')?.textContent;
		function text(name: string) { return editor.getByRole<HTMLInputElement>('textbox', { name }); }
		async function openList(pressY?: number) {
			trigger.focus();
			if (pressY === undefined) dispatchInDom(() => fireEvent.keyDown(trigger, { key: 'ArrowDown' }));
			else dispatchInDom(() => {
				fireEvent.pointerDown(trigger, { pointerType: 'mouse', button: 0, clientY: pressY });
				fireEvent.mouseDown(trigger, { button: 0, clientY: pressY });
			});
			const popup = await wait(() => {
				const popup = within(document.body).queryByRole('listbox', { name: 'Connection type' });
				assert.ok(popup, 'the transport popup opens and uses the field name');
				return popup;
			});
			assert.ok(!dialog.contains(popup) && popup.ownerDocument === dialog.ownerDocument);
			await wait(() => assert.ok(scopes.size === 1));
			assert.ok([...scopes][0]?.parent?.parent === settingsScope);
			return within(popup);
		}
		async function choose(name: string) {
			const popup = await openList();
			const option = popup.getByRole('option', { name });
			dispatchInDom(() => {
				fireEvent.pointerDown(option, { pointerType: 'mouse', button: 0 });
				fireEvent.click(option, { detail: 1 });
			});
			await wait(() => assert.ok(!scopes.size && selected() === name, 'a transport choice closes the popup and updates the trigger'));
		}
		return { dialog, editor, trigger, selected, text, openList, choose };
	}

	const first = await open();
	assert.equal(first.selected(), legacy);
	assert.ok(first.trigger.classList.contains('scribe-ui-select-trigger'));
	assert.ok(first.text('Server URL').classList.contains('scribe-ui-input'));
	await first.openList();
	const escape = new testWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as KeyboardEvent;
	const scope = [...scopes][0];
	dispatchInDom(() => assert.equal(scope?.handle?.(escape), false));
	await wait(() => assert.ok(!scopes.size && !within(document.body).queryByRole('listbox') && first.dialog.isConnected));
	assert.ok(escape.defaultPrevented && document.activeElement === first.trigger);

	const pressY = 24;
	const held = await first.openList(pressY);
	// Exercise the mouseup that Base UI allows after its opening delay.
	await delay(450);
	dispatchInDom(() => fireEvent.mouseUp(held.getByRole('option', { name: http }), { clientY: pressY + 2 }));
	assert.equal(first.selected(), legacy);
	assert.equal(first.trigger.getAttribute('aria-expanded'), 'true');
	const cancelHold = new testWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as KeyboardEvent;
	dispatchInDom(() => assert.equal([...scopes][0]?.handle?.(cancelHold), false));
	await wait(() => assert.ok(!scopes.size && !within(document.body).queryByRole('listbox')));

	const dragged = (await first.openList(pressY)).getByRole('option', { name: http });
	dispatchInDom(() => {
		fireEvent.pointerMove(dragged, { pointerType: 'mouse', buttons: 1, clientY: pressY + 24, movementY: 24 });
		fireEvent.mouseUp(dragged, { clientY: pressY + 24 });
	});
	await wait(() => assert.ok(!scopes.size && first.selected() === http));
	fill(first.text('Server URL'), 'https://mcp.invalid/changed');
	await first.choose(local);
	assert.ok(!first.editor.queryByRole('textbox', { name: 'Server URL' }));
	fill(first.text('Command'), 'fixture-program');
	fill(first.text('Working directory'), 'relative/fixture-folder');
	await first.choose(legacy);
	assert.equal(first.text('Server URL').value, 'https://mcp.invalid/changed');
	await first.choose(local);
	assert.equal(first.text('Working directory').value, 'relative/fixture-folder');
	click(first.editor.getByRole('button', { name: 'Cancel' }));
	assert.equal(save.mock.callCount(), 0);

	const remote = await open();
	assert.equal(remote.selected(), legacy);
	assert.equal(remote.text('Server URL').value, 'https://mcp.invalid/events');
	click(remote.editor.getByText('Authentication', { selector: 'summary' }));
	const link = remote.editor.getByRole('button', { name: 'Bearer token · Connected' });
	assert.equal(link.dataset.testTooltip, 'Bearer token · Connected');
	assert.equal(link.getAttribute('aria-description'), 'Bearer token · Connected');
	assert.ok(!link.hasAttribute('title'));
	const anchor = link.parentElement?.querySelector<HTMLButtonElement>('.scribe-secret-host > button');
	const badge = link.querySelector<HTMLElement>('.scribe-ui-badge');
	assert.ok(anchor && badge && !badge.hidden);
	const removeLabel = 'Remove Bearer token link';
	const unlink = remote.editor.getByRole<HTMLButtonElement>('button', { name: removeLabel });
	assert.ok(unlink.classList.contains('scribe-ui-icon-button') && !unlink.hasAttribute('title'));
	assert.equal(unlink.dataset.testTooltip, removeLabel);
	assert.equal(unlink.getAttribute('aria-description'), removeLabel);
	click(unlink);
	assert.ok(unlink.hidden && badge.hidden && document.activeElement === link);
	assert.ok(remote.editor.getByRole('button', { name: 'Connect Bearer token' }) === link);
	assert.equal(link.dataset.testTooltip, 'Connect Bearer token');
	assert.equal(link.getAttribute('aria-description'), null);
	const nativeOpen = t.mock.fn(() => {});
	anchor.addEventListener('click', nativeOpen);
	click(link);
	assert.equal(nativeOpen.mock.callCount(), 1);
	assert.equal(link.getAttribute('aria-description'), null);
	const chooseBearer = () => dispatchInDom(() => fireEvent.change(anchor, { target: { value: 'fixture-replaced-bearer' } }));
	chooseBearer();
	assert.ok(remote.editor.getByRole('button', { name: 'Bearer token · Connected' }) === link);
	assert.equal(link.dataset.testTooltip, 'Bearer token · Connected');
	assert.equal(link.getAttribute('aria-description'), 'Bearer token · Connected');
	assert.ok(!unlink.hidden && unlink.dataset.testTooltip === removeLabel);
	missingSecret = 'fixture-replaced-bearer';
	chooseBearer();
	assert.ok(remote.editor.getByRole('button', { name: 'Connect Bearer token' }) === link);
	assert.equal(link.dataset.testTooltip, 'Connect Bearer token');
	assert.equal(link.getAttribute('aria-description'), null);
	assert.ok(unlink.hidden && badge.hidden);
	missingSecret = undefined;
	chooseBearer();
	assert.equal(link.getAttribute('aria-description'), 'Bearer token · Connected');
	await remote.choose(http);
	click(remote.editor.getByRole('button', { name: 'Save' }));
	await wait(() => assert.ok(!remote.dialog.isConnected));
	assert.equal(save.mock.calls[0]?.arguments[0].type, 'http');
	assert.equal(save.mock.calls[0]?.arguments[0].secretRefs?.url, 'fixture-url');
	assert.equal(save.mock.calls[0]?.arguments[0].secretRefs?.bearerToken, 'fixture-replaced-bearer');

	const localForm = await open();
	await localForm.choose(local);
	fill(localForm.text('Command'), 'fixture-program');
	fill(localForm.text('Working directory'), 'relative/cwd');
	click(localForm.editor.getByText('Advanced settings', { selector: 'summary' }));
	const required = localForm.editor.getByRole<HTMLInputElement>('checkbox', {
		name: 'Require this server to connect before chat can start when enabled',
	});
	assert.ok(required.classList.contains('scribe-ui-checkbox') && !required.checked);
	click(required);
	click(localForm.editor.getByRole('button', { name: 'Save' }));
	await wait(() => assert.ok(!localForm.dialog.isConnected));
	assert.equal(save.mock.calls[1]?.arguments[0].type, 'stdio');
	assert.equal(save.mock.calls[1]?.arguments[0].cwd, 'relative/cwd');
	assert.equal(save.mock.calls[1]?.arguments[0].required, true);
	assert.equal(save.mock.calls[1]?.arguments[0].enabled, false);
	assert.equal(setEnabled.mock.callCount(), 0);

	const final = await open();
	await final.openList();
	dispose();
	await wait(() => assert.ok(!final.dialog.isConnected && !within(document.body).queryByRole('listbox') && !scopes.size));
	assert.equal(observers.size, 0);
});
