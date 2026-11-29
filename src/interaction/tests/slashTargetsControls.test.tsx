import { renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import type ScribeAiPlugin from '../../main';
import type { McpServerView } from '../mcpSettingsControls';
import type { SlashUi } from '../slashUi';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

void test('the MCP command restores a refreshed service and ignores stale controls', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:slash-targets-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:slash-targets-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				exports.getLanguage = () => 'en';
				exports.Platform = { isMacOS: true };
				exports.Modal = class {};
				exports.Component = class {};
				exports.Notice = class {};
			`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { chooseSlashMcp } = await import('../slashActions');
	const doc = testWindow.document as unknown as Document;
	const view = renderInDom(t, <><div data-testid="slash-content" /><Button>Outside</Button></>);
	const host = view.getByTestId('slash-content');
	const rows = within(host);
	const outside = view.getByRole('button', { name: 'Outside' });
	const ready: McpServerView = { server: { id: 'fixture-ready', name: 'Fixture service', type: 'http', enabled: true },
		state: 'ready', prompts: true, tools: [] };
	const other: McpServerView = { server: { id: 'fixture-other', name: 'Other service', type: 'sse', enabled: false },
		state: 'disabled', tools: [] };
	let servers = [ready, other];
	const listeners = new Set<() => void>();
	const publish = (next: McpServerView[]) => {
		servers = next;
		listeners.forEach(notify => notify());
	};
	const plugin = { services: { tools: { mcp: {
		snapshot: () => servers,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
	} } } } as unknown as ScribeAiPlugin;
	let cleanup: (() => void) | void;
	const closePanel = () => {
		cleanup?.();
		cleanup = undefined;
	};
	t.after(closePanel);
	const ui: Pick<SlashUi, 'custom'> = {
		custom: (_title, draw) => new Promise(resolve => {
			cleanup = draw(host, value => {
				closePanel();
				resolve(value);
			});
		}),
	};
	const request = t.mock.fn(() => { throw new Error('The fixture forbids MCP requests'); });
	let settled = false;
	const choice = chooseSlashMcp(plugin, ui as SlashUi, request).then(value => {
		settled = true;
		return value;
	});
	const original = await rows.findByRole('button', { name: 'Fixture service HTTP Connected' });
	original.focus();
	assert(doc.activeElement === original);
	assert(rows.getByRole('button', { name: 'Choose prompt template' }));

	const renamed = { ...ready, server: { ...ready.server, name: 'Renamed service' } };
	publish([other, renamed]);
	const refreshed = await rows.findByRole<HTMLButtonElement>('button', { name: 'Renamed service HTTP Connected' });
	assert(doc.activeElement === refreshed, 'The refreshed service should keep focus');
	assert(!original.isConnected);

	publish([other, { ...renamed, state: 'auth' }]);
	assert(refreshed.isConnected);
	refreshed.click();
	await setImmediate();
	assert(!settled, 'A control from an outdated snapshot should be ignored');
	assert((await rows.findByRole<HTMLButtonElement>('button', { name: 'Renamed service HTTP Sign-in required' })).disabled);
	assert(!rows.queryByRole('button', { name: 'Choose prompt template' }));
	assert(doc.activeElement === doc.body);

	outside.focus();
	publish([ready, other]);
	const current = await rows.findByRole<HTMLButtonElement>('button', { name: 'Fixture service HTTP Connected' });
	assert(doc.activeElement === outside);
	const late = [...listeners][0];
	assert(late);
	current.click();
	assert.deepEqual(await choice, { kind: 'mcp', id: 'fixture-ready', label: 'Fixture service' });
	assert.equal(request.mock.callCount(), 0);
	assert.equal(listeners.size, 0);
	late();
	assert.equal(host.childElementCount, 0);
});
