import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import type { App, Keymap, Scope } from 'obsidian';
import type { SkillRegistry, SubagentController, SubagentSnapshot, SubagentView } from '../../types';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';

void test('subagent management keeps native Escape, instruction state, and the detail handoff', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:subagent-menu-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:subagent-menu-host' ? {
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
				exports.setTooltip = (element, title) => element.setAttribute('aria-label', title);
				exports.Scope = class {
					register(_modifiers, _key, handle) { this.handle = handle; return handle; }
					unregister() {}
				};
				exports.Menu = class Menu {
					items = new Map();
					onHide(callback) { this.hidden = callback; }
					addItem(builder) {
						let title;
						builder({ setTitle(value) { title = value; return this; },
							onClick: action => this.items.set(title, action) });
					}
					showAtPosition(position, doc) { Menu.active = this; this.position = position; this.document = doc; }
					hide() { if (Menu.active === this) { Menu.active = undefined; this.hidden(); } }
					select(title) { const action = this.items.get(title); this.hide(); action(); }
				};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: SubagentsPanel, SubagentDetail, renderSubagentsActivity } = await import('../components/SubagentsPanel');
	const { default: MetricPopover, MetricPopoverProvider } = await import('../components/MetricPopover');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const { Menu } = await import('obsidian');
	const hostMenu = Menu as typeof Menu & { active?: {
		items: Map<string, () => void>; document: Document; position: { x: number; y: number }; hide(): void; select(title: string): void;
	} };
	const activeMenu = () => hostMenu.active;
	const doc = testWindow.document as unknown as Document;
	const scopes = new Set<{ handle(event: KeyboardEvent): boolean | undefined }>();
	const keymap = {
		pushScope(scope: { handle(event: KeyboardEvent): boolean | undefined }) { scopes.add(scope); },
		popScope(scope: { handle(event: KeyboardEvent): boolean | undefined }) { scopes.delete(scope); },
	} as unknown as Keymap;
	const keyboard = { keymap, parentScope: {} as Scope };
	const handleKey = (event: KeyboardEvent) => {
		if (Array.from(scopes).at(-1)?.handle(event) === false) return;
		const menu = activeMenu();
		if (menu && event.key === 'Escape') {
			menu.hide();
			event.preventDefault();
			event.stopPropagation();
		}
	};
	doc.addEventListener('keydown', handleKey, true);
	t.after(() => doc.removeEventListener('keydown', handleKey, true));

	const model = { providerId: 'fixture', model: 'fixture-model' };
	const worker: SubagentView = { id: 'worker', name: 'Worker', role: 'General', rootTaskId: 'root', model, status: 'running', runs: [] };
	const child: SubagentView = { ...worker, id: 'child', name: 'Nested worker', parentId: worker.id, closed: true, status: 'done' };
	const waiting: SubagentView = { ...worker, id: 'waiting', name: 'Waiting worker', status: 'awaiting-approval' };
	const lastRun = {
		model, request: { conversationId: 'fixture', instruction: 'Fixture only', refs: [] },
		state: { taskId: 'paused-run', turn: 1, status: 'interrupted' as const, messages: [], pendingCalls: [] },
	};
	const paused: SubagentView = { ...worker, id: 'paused', name: 'Paused worker', status: 'interrupted', runs: [lastRun] };
	const failure: SubagentView = {
		...worker, name: 'Failed worker', status: 'failed',
		runs: [{ ...lastRun, finalized: true, state: { ...lastRun.state, status: 'failed' } }],
	};
	const snapshot: SubagentSnapshot = { agents: [worker, child, waiting, paused], requests: [] };
	let settleSend: (error?: Error) => void;
	const addInstruction = t.mock.fn<SubagentController['addInstruction']>(() => new Promise((resolve, reject) => {
		settleSend = error => error ? reject(error) : resolve();
	}));
	const stop = t.mock.fn<SubagentController['stop']>(async () => {});
	const reopen = t.mock.fn<SubagentController['reopen']>(async () => {});
	const resume = t.mock.fn<SubagentController['resume']>(async () => {});
	const controller: SubagentController = {
		addInstruction, stop, reopen, resume, close: async () => {},
		subscribe: () => () => {}, snapshot: () => snapshot, load: async () => {}, respond: () => {},
	};
	const inspect = t.mock.fn((id: string, node: HTMLButtonElement) => {
		assert.equal(node.isConnected, true);
		assert.equal(node.dataset.agentId, id);
		assert.equal(node.ownerDocument, doc);
	});

	let reportListError = () => {};
	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [selected, setSelected] = useState<string>();
		const [loadFailed, setLoadFailed] = useState(false);
		reportListError = () => setLoadFailed(true);
		return <div ref={setHost}><PortalProvider root={host} keyboard={keyboard}>
			<MetricPopoverProvider><div className="scribe-app">
				<MetricPopover label="Usage" heading="Usage detail" icon="database" hover>Count</MetricPopover>
				<SubagentsPanel controller={controller} conversationId="fixture"
					snapshot={loadFailed ? { agents: [], requests: [], error: 'Synthetic list error' } : snapshot} executionMode="auto-review"
					onSelect={(id, node) => { inspect(id, node); setSelected(id); }} />
				<Button>Next capsule</Button>
				{renderSubagentsActivity({ agents: [failure], taskId: 'root', onSelect: inspect, received: new Set() })}
				{selected === child.id && <SubagentDetail agent={child} app={{} as App} skills={{} as SkillRegistry}
					onCloseTab={() => setSelected(undefined)} />}
			</div></MetricPopoverProvider>
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const dialog = () => within(doc.body).queryByRole('dialog', { name: 'Subagents' });
	const capsule = view.getByRole('button', { name: /^Subagents Active/u });
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const escape = (element: HTMLElement) => dispatchInDom(() => fireEvent.keyDown(element, { key: 'Escape' }));
	assert.equal(view.getByRole('group', { name: 'Subagents' }).hasAttribute('aria-label'), false);
	click(capsule);
	const surface = await within(doc.body).findByRole('dialog', { name: 'Subagents' });
	assert(surface.classList.contains('scribe-ui-popover') && !view.container.contains(surface));
	assert.equal(surface.hasAttribute('aria-label'), false);
	const panel = within(surface);
	const first = panel.getByRole('button', { name: 'Worker Working' });
	let alreadyPrevented = false;
	const cancelLateTab = (event: KeyboardEvent) => {
		if (event.key !== 'Tab') return;
		alreadyPrevented = event.defaultPrevented;
		event.preventDefault();
	};
	const window = doc.defaultView;
	window?.addEventListener('keydown', cancelLateTab);
	t.after(() => window?.removeEventListener('keydown', cancelLateTab));
	for (const [source, shiftKey] of [[capsule, false], [first, true]] as const) {
		source.focus();
		dispatchInDom(() => fireEvent.keyDown(source, { key: 'Tab', shiftKey }));
		assert.equal(alreadyPrevented, false);
		await waitFor(() => assert(doc.activeElement === source, 'A late host cancellation keeps the source focused'));
	}
	window?.removeEventListener('keydown', cancelLateTab);
	const more = panel.getByRole('button', { name: 'Actions for Worker' });
	more.focus();
	click(more);
	const firstMenu = activeMenu();
	assert(firstMenu?.document === doc);
	assert.deepEqual(firstMenu.position, { x: more.getBoundingClientRect().left, y: more.getBoundingClientRect().bottom });
	escape(more);
	assert(!activeMenu() && dialog() === surface && doc.activeElement === more);
	escape(more);
	assert(dialog() === null && doc.activeElement === capsule);

	click(capsule);
	const content = within(await within(doc.body).findByRole('dialog', { name: 'Subagents' }));
	const childRow = content.getByRole('button', { name: 'Nested worker · Worker Closed' });
	dispatchInDom(() => fireEvent.contextMenu(childRow));
	const childMenu = activeMenu();
	assert(childMenu?.document === doc);
	assert.deepEqual(Array.from(childMenu.items.keys()), ['Reopen subagent', 'Stop all subagents']);
	dispatchInDom(() => activeMenu()?.select('Reopen subagent'));
	click(content.getByRole('button', { name: 'Actions for Paused worker' }));
	dispatchInDom(() => activeMenu()?.select('Resume task'));
	click(content.getByRole('button', { name: 'Stop · Worker' }));
	const manage = content.getByRole('button', { name: 'Actions for Worker' });
	click(manage);
	dispatchInDom(() => activeMenu()?.select('Stop all subagents'));
	assert.deepEqual(reopen.mock.calls.map(call => call.arguments), [['fixture', 'child']]);
	assert.deepEqual(resume.mock.calls.map(call => call.arguments), [['fixture', 'paused', 'auto-review']]);
	assert.deepEqual(stop.mock.calls.map(call => call.arguments), [['fixture', 'worker'], ['fixture']]);

	click(manage);
	dispatchInDom(() => activeMenu()?.select('Add an instruction'));
	const draft = await content.findByRole<HTMLTextAreaElement>('textbox', { name: 'Add an instruction' });
	const send = content.getByRole<HTMLButtonElement>('button', { name: 'Send' });
	assert(send.disabled);
	dispatchInDom(() => fireEvent.change(draft, { target: { value: '   ' } }));
	assert(send.disabled);
	dispatchInDom(() => fireEvent.change(draft, { target: { value: '  Synthetic instruction  ' } }));
	click(send);
	assert(send.disabled);
	assert.equal(addInstruction.mock.callCount(), 1);
	settleSend!(new Error('Synthetic failure'));
	await waitFor(() => assert.equal(content.getByRole('alert').textContent, 'Synthetic failure'));
	assert.equal(draft.value, '  Synthetic instruction  ');
	await waitFor(() => assert(!send.disabled));
	click(send);
	settleSend!();
	await waitFor(() => assert(!content.queryByRole('textbox', { name: 'Add an instruction' })));
	assert.deepEqual(addInstruction.mock.calls.map(call => call.arguments), [['fixture', 'worker', 'Synthetic instruction', 'auto-review'],
		['fixture', 'worker', 'Synthetic instruction', 'auto-review']]);

	click(childRow);
	assert.equal(inspect.mock.callCount(), 1);
	assert.equal(dialog(), null);
	const trace = view.getByRole('region', { name: 'Subagent transcript' });
	assert.equal(trace.hasAttribute('aria-label'), false);
	const closeDetail = view.getByRole('button', { name: 'Close tab · Nested worker' });
	assert.equal(closeDetail.getAttribute('aria-label'), 'Close tab');
	assert(!closeDetail.hasAttribute('title'));
	click(closeDetail);
	assert(!view.queryByRole('region', { name: 'Subagent transcript' }));

	click(view.getByRole('button', { name: 'Usage' }));
	const usage = await within(doc.body).findByRole('dialog', { name: 'Usage detail' });
	dispatchInDom(() => fireEvent.pointerOver(capsule, { pointerType: 'mouse' }));
	await within(doc.body).findByRole('dialog', { name: 'Subagents' });
	assert.equal(scopes.size, 2);
	escape(usage);
	assert(dialog() === null && doc.activeElement === usage, 'Escape closes the newer hover preview and preserves metric focus');
	escape(usage);
	await waitFor(() => assert(!within(doc.body).queryByRole('dialog', { name: 'Usage detail' })));

	click(capsule);
	const changingSurface = await within(doc.body).findByRole('dialog', { name: 'Subagents' });
	within(changingSurface).getByRole('button', { name: 'Worker Working' }).focus();
	const usageButton = view.getByRole('button', { name: 'Usage' });
	dispatchInDom(() => fireEvent.pointerOver(usageButton, { pointerType: 'mouse' }));
	const metricPreview = await within(doc.body).findByRole('dialog', { name: 'Usage detail' });
	const openScopes = Array.from(scopes);
	assert.equal(openScopes.length, 2);

	reportListError();
	const alert = await within(doc.body).findByRole('alert');
	assert.equal(alert.textContent, 'Synthetic list error');
	const emptySurface = dialog();
	assert(emptySurface?.contains(alert));
	changingSurface.focus();
	assert(doc.activeElement !== emptySurface && doc.activeElement !== changingSurface);
	assert(metricPreview.isConnected, 'Removing the focused row must not dismiss the adjacent metric');
	assert.deepEqual(Array.from(scopes), openScopes);

	escape(doc.body);
	assert(!metricPreview.isConnected && dialog() === emptySurface);
	const next = view.getByRole('button', { name: 'Next capsule' });
	next.focus();
	changingSurface.focus();
	assert(doc.activeElement === next, 'A queued refocus from the former surface leaves the next capsule focused');
});
