import { testWindow } from '../../ui/tests/domWindow';
import { renderInDom } from '../../ui/tests/renderInDom';
import { flushSync } from 'react-dom';
import { createRef, useImperativeHandle, useState } from 'react';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { ExecutionMode } from '../../types';

void test('the execution-mode chooser hands off the explicit choice before animations and clears inactive panes', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:execution-mode-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:execution-mode-host' ? {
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
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const { default: ExecutionModePicker } = await import('../components/ExecutionModePicker');
	const doc = testWindow.document as unknown as Document;
	const button = createRef<HTMLButtonElement>();
	const controls = createRef<{ setDisabled(disabled: boolean): void; setSelected(selected: boolean): void }>();
	const change = t.mock.fn((value: ExecutionMode, trigger: HTMLButtonElement) => {
		assert.equal(trigger, button.current);
		assert.equal(doc.activeElement, trigger);
		return value;
	});
	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [disabled, setDisabled] = useState(false);
		const [selected, setSelected] = useState(true);
		useImperativeHandle(controls, () => ({ setDisabled, setSelected }), []);
		return <div ref={setHost}><PortalProvider root={host}>
			<div hidden={!selected}>
				{selected && <ExecutionModePicker value="ask" disabled={disabled} onChange={change} triggerRef={button} />}
			</div>
		</PortalProvider></div>;
	}
	renderInDom(t, <Fixture />);
	const trigger = button.current;
	assert(trigger);
	assert.equal(trigger.getAttribute('role'), 'combobox');
	assert.equal(trigger.type, 'button');
	assert.match(trigger.getAttribute('aria-description') ?? '', /^Ask for approval/u);
	const open = (control: HTMLButtonElement) => {
		control.focus();
		flushSync(() => control.click());
		assert.equal(control.getAttribute('aria-expanded'), 'true');
	};
	function choose(label: string) {
		assert(trigger);
		open(trigger);
		const choice = Array.from(doc.querySelectorAll<HTMLElement>('[role="option"]')).find(element => element.textContent?.startsWith(label));
		assert(choice);
		flushSync(() => choice.focus());
		flushSync(() => choice.click());
		assert.equal(trigger.getAttribute('aria-expanded'), 'false');
	}
	choose('Ask for approval');
	assert.equal(change.mock.callCount(), 0);
	choose('Full access');
	assert.deepEqual(change.mock.calls.map(call => call.result), ['full-access']);
	// A caller that has not confirmed the choice still controls the displayed mode.
	assert.match(doc.getElementById(trigger.getAttribute('aria-labelledby') ?? '')?.textContent ?? '', /Ask for approval/u);
	open(trigger);
	flushSync(() => controls.current?.setDisabled(true));
	assert(trigger.disabled);
	assert.equal(trigger.getAttribute('aria-expanded'), 'false');
	flushSync(() => controls.current?.setDisabled(false));
	open(trigger);
	assert(doc.querySelector('.scribe-execution-menu'));
	flushSync(() => controls.current?.setSelected(false));
	assert(!trigger.isConnected);
	assert.equal(doc.querySelector('.scribe-execution-menu'), null);
	flushSync(() => controls.current?.setSelected(true));
	assert.equal(button.current?.getAttribute('aria-expanded'), 'false');
	assert.deepEqual(change.mock.calls.map(call => call.result), ['full-access']);
});
