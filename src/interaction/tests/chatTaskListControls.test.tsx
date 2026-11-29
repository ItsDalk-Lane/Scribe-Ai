import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { ChatTaskBatch, ChatTaskStore } from '../../orchestration/storage/chatTasks';

void test('the current task list keeps its live count and all task statuses in the existing detail surface', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:task-list-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:task-list-host'
			? { source: 'exports.getLanguage = () => "en"; exports.setIcon = () => {};', format: 'commonjs', shortCircuit: true } : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ChatTaskProgress } = await import('../components/ChatTaskProgress');
	const { MetricPopoverProvider } = await import('../components/MetricPopover');
	const batch: ChatTaskBatch = { id: 1, tasks: (['pending', 'in_progress', 'stopped', 'completed'] as const)
		.map(status => ({ id: status, subject: status, activeForm: 'Checking notes', status, description: '', blockedBy: [], blocks: [] })) };
	let stopped = false;
	const store = { list: async () => [batch], subscribe: () => () => { stopped = true; } } as unknown as ChatTaskStore;
	const view = renderInDom(t, <MetricPopoverProvider><div className="scribe-app scribe-ui">
		<ChatTaskProgress conversationId="fixture" store={store}/>
	</div></MetricPopoverProvider>);
	const trigger = await view.findByRole('button', { name: /1\/4/u });
	assert.equal(trigger.querySelector('.scribe-ui-spinner')?.getAttribute('aria-hidden'), 'true');
	dispatchInDom(() => fireEvent.click(trigger));
	const dialog = view.getByRole('dialog', { name: 'Task list' });
	const rows = Array.from(dialog.querySelectorAll('ul > li.scribe-ui-list-item'));
	assert.deepEqual(rows.map(row => row.getAttribute('data-status')), batch.tasks.map(task => task.status));
	assert.match(rows[1]?.textContent ?? '', /In progress · Checking notes/u);
	assert.equal(dialog.querySelectorAll('li .scribe-ui-spinner').length, 1);
	view.unmount();
	assert.equal(stopped, true);
});
