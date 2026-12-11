import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';
import { within } from '@testing-library/react/pure';

void test('the hook skill dropdown filters independently of the selection and keeps multiple skills checked', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:hook-skill-popover-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:hook-skill-popover-host' ? { format: 'commonjs', shortCircuit: true, source: `
			Object.assign(global, {
				Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
				MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
				requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
			});
			window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
				const child = this.appendChild(this.ownerDocument.createElement('div'));
				child.className = cls;
				return child;
			};
			window.HTMLElement.prototype.onWindowMigrated = () => () => {};
			exports.getLanguage = () => 'en';
			exports.setIcon = () => {};
			exports.setTooltip = () => {};
			exports.Platform = { isMacOS: true };
			exports.Scope = class {};
		` } : next(url, context),
	});
	t.after(() => mock.deregister());
	const { HookSkillPicker } = await import('../automation/HookSkillPicker');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	function Fixture() {
		const [root, setRoot] = useState<HTMLDivElement | null>(null);
		const [value, setValue] = useState<string[]>(['markdown']);
		return <div ref={setRoot}><PortalProvider root={root}>
			<HookSkillPicker id="hook-skills" disabled={false} options={[
				{ value: 'markdown', label: 'Obsidian Markdown' }, { value: 'json', label: 'JSON Canvas' },
				{ value: 'viz', label: 'Visualize' },
			]} value={value} onChange={setValue} />
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const body = within(testWindow.document.body as unknown as HTMLElement);
	const trigger = view.getByRole('button', { name: 'Skills Obsidian Markdown' });
	Object.defineProperty(trigger, 'getClientRects', { value: () => [new testWindow.DOMRect(0, 0, 280, 28)] });
	assert.equal(body.queryAllByRole('checkbox').length, 0);
	dispatchInDom(() => fireEvent.click(trigger));
	const popup = await body.findByRole('dialog', { name: 'Skills' });
	const list = within(popup);
	const search = list.getByRole('textbox', { name: 'Search skills' });
	dispatchInDom(() => fireEvent.input(search, { inputType: 'insertText', target: { value: 'canvas' } }));
	assert.equal(list.queryAllByRole('checkbox', { name: 'Obsidian Markdown' }).length, 0);
	dispatchInDom(() => fireEvent.click(list.getByRole('checkbox', { name: 'JSON Canvas' })));
	assert.equal(trigger.getAttribute('aria-expanded'), 'true');
	assert.match(trigger.getAttribute('aria-label') ?? '', /Obsidian Markdown.*JSON Canvas/u);
	dispatchInDom(() => fireEvent.input(search, { inputType: 'deleteContentBackward', target: { value: '' } }));
	const first = list.getByRole<HTMLInputElement>('checkbox', { name: 'Obsidian Markdown' });
	assert.equal(first.checked, true);
	assert.equal(list.getByRole<HTMLInputElement>('checkbox', { name: 'JSON Canvas' }).checked, true);
	dispatchInDom(() => fireEvent.click(first));
	assert.equal(trigger.getAttribute('aria-label'), 'Skills JSON Canvas');
	dispatchInDom(() => fireEvent.click(trigger));
	assert.equal(trigger.getAttribute('aria-expanded'), 'false');
});
