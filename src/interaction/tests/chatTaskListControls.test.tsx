import { useState } from 'react';
import { Textarea } from '../../ui/Textarea';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { ChatTaskBatch, ChatTaskStore } from '../../orchestration/storage/chatTasks';

void test('the current task list keeps its live count and all task statuses in the shared detail surface', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:task-list-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:task-list-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const node = this.appendChild(this.ownerDocument.createElement('div'));
					node.className = cls;
					return node;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, label) => element.setAttribute('aria-label', label);
				exports.Scope = class {};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ChatTaskProgress } = await import('../components/ChatTaskProgress');
	const { MetricPopoverProvider } = await import('../components/MetricPopover');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const batch: ChatTaskBatch = { id: 1, tasks: (['pending', 'in_progress', 'stopped', 'completed'] as const)
		.map(status => ({ id: status, subject: status, activeForm: 'Checking notes', status, description: '', blockedBy: [], blocks: [] })) };
	let stopped = false;
	const store = { list: async () => [batch], subscribe: () => () => { stopped = true; } } as unknown as ChatTaskStore;
	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		return <div ref={setHost}><PortalProvider root={host}><MetricPopoverProvider>
			<div className="scribe-app">
				<ChatTaskProgress conversationId="fixture" store={store}/>
				<Textarea aria-label="Draft" />
			</div>
		</MetricPopoverProvider></PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const trigger = await view.findByRole('button', { name: /1\/4/u });
	assert.equal(trigger.querySelector('.scribe-ui-spinner')?.getAttribute('aria-hidden'), 'true');
	const document = testWindow.document as unknown as Document;
	const click = () => dispatchInDom(() => fireEvent.click(trigger));
	const getDialog = () => document.getElementById(trigger.getAttribute('aria-controls') ?? '');
	const nextFrame = () => new Promise<void>(resolve => testWindow.requestAnimationFrame(() => resolve()));
	click();
	const dialog = getDialog();
	assert(dialog && dialog.classList.contains('scribe-ui-popover'));
	assert.equal(dialog.getAttribute('aria-label'), 'Task list');
	assert(!view.container.contains(dialog));
	assert.equal(document.activeElement, dialog);
	const rows = Array.from(dialog.querySelectorAll('ul > li.scribe-ui-list-item'));
	assert.deepEqual(rows.map(row => row.getAttribute('data-status')), batch.tasks.map(task => task.status));
	assert.match(rows[1]?.textContent ?? '', /In progress · Checking notes/u);
	assert.equal(dialog.querySelectorAll('li .scribe-ui-spinner').length, 1);
	dispatchInDom(() => fireEvent.keyDown(dialog, { key: 'Tab' }));
	await nextFrame();
	assert.equal(getDialog(), null);
	assert.equal(document.activeElement, trigger);

	click();
	assert(getDialog());
	const draft = view.getByRole('textbox', { name: 'Draft' });
	dispatchInDom(() => draft.focus());
	await nextFrame();
	assert.equal(getDialog(), null);
	assert.equal(document.activeElement, draft);
	view.unmount();
	assert.equal(stopped, true);
});
