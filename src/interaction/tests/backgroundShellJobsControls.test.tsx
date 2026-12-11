import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import { composerShortcut } from '../composerKeyboard';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';
import type { Keymap, Scope } from 'obsidian';
import type { SavedShellJob, ShellJobs, ShellJobView } from '../../tools/external/shellJobs';

void test('background tasks preserve output, two-press stopping, and Escape ownership on the shared popup', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:background-task-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:background-task-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const child = this.appendChild(this.ownerDocument.createElement('div'));
					child.className = cls;
					return child;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, label) => element.setAttribute('aria-label', label);
				exports.Scope = class {
					register(_modifiers, _key, handle) { this.handle = handle; return handle; }
					unregister() {}
				};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: BackgroundShellJobs } = await import('../components/BackgroundShellJobs');
	const { default: MetricPopover, MetricPopoverProvider } = await import('../components/MetricPopover');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const scopes = new Set<{ handle(event: KeyboardEvent): boolean | undefined }>();
	const keymap = {
		pushScope(scope: { handle(event: KeyboardEvent): boolean | undefined }) { scopes.add(scope); },
		popScope(scope: { handle(event: KeyboardEvent): boolean | undefined }) { scopes.delete(scope); },
	} as unknown as Keymap;
	const keyboard = { keymap, parentScope: {} as Scope };
	const handleKey = (event: KeyboardEvent) => Array.from(scopes).at(-1)?.handle(event);
	doc.addEventListener('keydown', handleKey, true);
	t.after(() => doc.removeEventListener('keydown', handleKey, true));

	const now = Date.now();
	let running: ShellJobView = { id: 'live', name: 'Bash', command: 'Fixture running', status: 'running', startedAt: now - 10_000 };
	const completed: SavedShellJob = {
		id: 'saved', name: 'Bash', command: 'Fixture completed', status: 'success', content: 'Saved fixture output', exitCode: 0,
		startedAt: now - 20_000, finishedAt: now - 18_000,
	};
	let publish: (() => void) | undefined;
	let rejectStop = true;
	const markRead = t.mock.fn(async (_conversation: string, _key: string) => {});
	const stop = t.mock.fn(async (_conversation: string, key: string) => {
		assert.equal(key, 'live');
		if (rejectStop) throw new Error('Synthetic stop failure');
		running = { ...running, status: 'stopping' };
		publish?.();
	});
	const jobs = {
		list: () => [running],
		listSaved: async () => [completed],
		subscribe: (_conversation: string, update: () => void) => {
			publish = update;
			return () => { publish = undefined; };
		},
		outputSnapshot: (_conversation: string, key: string) => key === 'live' ? 'Synthetic live output' : undefined,
		markRead, stop,
	} as unknown as ShellJobs;

	const failingJobs = {
		...jobs, list: () => [],
		listSaved: async () => { throw new Error('Synthetic saved-task failure'); },
	} as unknown as ShellJobs;
	const stopChat = t.mock.fn();
	function Fixture({ errorOnly = false }: { errorOnly?: boolean }) {
		const [root, setRoot] = useState<HTMLDivElement | null>(null);
		return <div ref={setRoot}><PortalProvider root={root} keyboard={keyboard}>
			<div className="scribe-app" onKeyDown={event => {
				if (!event.defaultPrevented && composerShortcut(event.nativeEvent) === 'escape') stopChat();
			}}>
				<MetricPopoverProvider><MetricPopover label="Usage" heading="Usage detail" icon="database">Count</MetricPopover></MetricPopoverProvider>
				<BackgroundShellJobs conversationId="fixture" jobs={errorOnly ? failingJobs : jobs} />
				<Button>Next control</Button>
				<Textarea aria-label="Draft" />
			</div>
		</PortalProvider></div>;
	}

	const view = renderInDom(t, <Fixture />);
	const trigger = view.getByRole('button', { name: '1 background task' });
	dispatchInDom(() => {
		trigger.focus();
		fireEvent.keyDown(trigger, { key: 'ArrowDown' });
	});
	const dialog = await within(doc.body).findByRole('dialog', { name: 'Background tasks' });
	const panel = within(dialog);
	assert(dialog.classList.contains('scribe-ui-popover') && !view.container.contains(dialog));
	assert.equal(panel.getByRole('list', { name: 'Background tasks' }).tagName, 'UL');
	const row = panel.getByRole('button', { name: 'Show live output of Fixture running' });
	assert(doc.activeElement === row, 'ArrowDown focuses the first task');
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	click(row);
	const output = panel.getByLabelText('Output');
	assert.equal(output.tagName, 'PRE');
	await waitFor(() => assert.equal(output.textContent, 'Synthetic live output'));
	assert.deepEqual(markRead.mock.calls.map(call => call.arguments), [['fixture', 'live']]);

	const settled = dialog.querySelector<HTMLButtonElement>('.scribe-job-section-toggle')!;
	click(settled);
	const saved = dialog.querySelector<HTMLButtonElement>('.scribe-job-row.is-settled')!;
	click(saved);
	await waitFor(() => assert.equal(panel.getAllByLabelText('Output')[1]?.textContent, 'Saved fixture output'));
	assert.equal(row.getAttribute('aria-expanded'), 'true');
	assert.ok(panel.getAllByLabelText('Output')[0] === output);
	click(saved);
	click(settled);

	const stopButton = panel.getByRole('button', { name: 'Stop task Fixture running' });
	click(stopButton);
	assert.equal(stop.mock.callCount(), 0);
	assert(panel.getByRole('button', { name: 'Click again to confirm' }) === stopButton, 'Arming preserves the stop button');
	click(stopButton);
	await waitFor(() => assert.equal(stopButton.classList.contains('is-failed'), true));
	assert.equal(stop.mock.callCount(), 1);
	assert(panel.getByRole('button', { name: 'Could not stop the background task.' }) === stopButton, 'Failure preserves the stop button');
	rejectStop = false;
	click(stopButton);
	assert.equal(stop.mock.callCount(), 1);
	click(stopButton);
	await panel.findByText('Stopping', { exact: true });
	assert.deepEqual(stop.mock.calls.map(call => call.arguments), [['fixture', 'live'], ['fixture', 'live']]);
	assert(!stopButton.isConnected);

	click(panel.getByRole('button', { name: 'Finished 1' }));
	const completedRow = panel.getByRole('button', { name: 'Show live output of Fixture completed' });
	click(completedRow);
	await waitFor(() => assert.equal(within(completedRow.closest('li')!).getByLabelText('Output').textContent, completed.content));
	click(panel.getByRole('button', { name: 'Clear' }));
	assert(!panel.queryByRole('button', { name: 'Finished 1' }));
	assert.deepEqual(await jobs.listSaved('fixture'), [completed]);

	const escape = (element: HTMLElement) => dispatchInDom(() => fireEvent.keyDown(element, { key: 'Escape' }));
	escape(row);
	assert(doc.activeElement === trigger, 'Escape on the pinned panel restores the task trigger');

	const host = trigger.closest('.scribe-app');
	assert(host);
	Object.defineProperty(host, 'clientWidth', { value: 600 });
	const usage = view.getByRole('button', { name: 'Usage' });
	click(usage);
	const usagePanel = await within(doc.body).findByRole('dialog', { name: 'Usage detail' });
	assert(doc.activeElement === usagePanel, 'Opening the metric focuses its panel');
	dispatchInDom(() => fireEvent.pointerOver(trigger, { pointerType: 'mouse' }));
	await within(doc.body).findByRole('dialog', { name: 'Background tasks' });
	assert.equal(scopes.size, 2);
	escape(usagePanel);
	assert.equal(within(doc.body).queryByRole('dialog', { name: 'Background tasks' }), null);
	assert(within(doc.body).queryByRole('dialog', { name: 'Usage detail' }) === usagePanel, 'Escape closes only the latest preview');
	assert(doc.activeElement === usagePanel, 'The remaining metric keeps focus');
	escape(usagePanel);
	assert.equal(within(doc.body).queryByRole('dialog', { name: 'Usage detail' }), null);
	await waitFor(() => assert(doc.activeElement === usage, 'The metric returns focus on its own Escape'));

	trigger.focus();
	escape(trigger);
	assert.equal(stopChat.mock.callCount(), 0);
	const draft = view.getByRole('textbox', { name: 'Draft' });
	draft.focus();
	escape(draft);
	assert.equal(stopChat.mock.callCount(), 1);
	view.unmount();

	const errors = renderInDom(t, <Fixture errorOnly />);
	const errorTrigger = await errors.findByRole('button', { name: 'Background tasks' });
	errorTrigger.focus();
	dispatchInDom(() => fireEvent.keyDown(errorTrigger, { key: 'ArrowDown' }));
	const errorPanel = await within(doc.body).findByRole('dialog', { name: 'Background tasks' });
	assert.equal(within(errorPanel).getByRole('alert').textContent, 'Could not load saved background tasks.');
	dispatchInDom(() => { assert.equal(fireEvent.keyDown(errorTrigger, { key: 'Tab' }), false); });
	assert(doc.activeElement === errorTrigger, 'The error-only panel leaves Tab focus on its trigger');
	escape(errorTrigger);
	assert.equal(within(doc.body).queryByRole('dialog', { name: 'Background tasks' }), null);
});
