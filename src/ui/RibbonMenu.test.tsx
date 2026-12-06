import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import { testWindow } from './tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mockModalHost } from '../interaction/tests/modalHost';

void test('the ribbon trigger opens one ordered menu and choosing an action runs it once', async t => {
	mockModalHost(t);
	const { PortalProvider } = await import('./host/PortalProvider');
	const { RibbonMenu } = await import('./RibbonMenu');
	const body = testWindow.document.body as unknown as HTMLElement;
	const host = body.createDiv();
	t.after(() => host.remove());
	const selected: string[] = [];
	const actions = ([
		['bot-message-square', 'Agent chat'], ['pencil', 'Comments and remarks'],
		['chart-bar', 'Usage'], ['settings', 'Plugin settings'],
	] as const).map(([icon, label]) => ({ icon, label, run: () => { selected.push(label); } }));
	const view = renderInDom(t, <PortalProvider root={host}>
		<RibbonMenu icon="scribe-ai-ribbon" label="Scribe Ai" actions={actions}/>
	</PortalProvider>);
	const trigger = view.getByRole('button', { name: 'Scribe Ai' });
	const anchor = new testWindow.DOMRect(0, 0, 28, 24);
	trigger.getBoundingClientRect = () => anchor;
	trigger.getClientRects = () => [anchor] as unknown as DOMRectList;
	const menuSelector = '.scribe-ribbon-menu[role="menu"]';
	assert.ok(!body.querySelector(menuSelector));
	dispatchInDom(() => {
		fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
		fireEvent.mouseDown(trigger, { button: 0 });
	});
	const menu = body.querySelector(menuSelector);
	assert.ok(menu, 'The ribbon menu should mount after pressing its trigger');
	const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
	assert.deepEqual(items.map(item => item.getAttribute('aria-label')), actions.map(action => action.label));
	for (const item of items) {
		assert.equal(item.getAttribute('data-tooltip-position'), 'right');
		assert.equal(item.getAttribute('data-tooltip-delay'), '0');
	}
	dispatchInDom(() => fireEvent.click(items[3]!));
	assert.deepEqual(selected, ['Plugin settings']);
	assert.ok(!body.querySelector(menuSelector));
});
