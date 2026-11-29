import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createRef, useState } from 'react';

void test('the chat model picker preserves the trigger, browsing, and asynchronous selection handoff', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:chat-model-picker-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:chat-model-picker-host' ? {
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
				window.HTMLElement.prototype.setText = function(text) { this.textContent = text; };
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, title) => {
					element.setAttribute('aria-label', title);
					element.setAttribute('data-host-tooltip', title);
				};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ChatModelPicker } = await import('../components/ChatModelPicker');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const triggerRef = createRef<HTMLButtonElement>();
	let defer = false;
	const pending: { finish?: (success: boolean) => void } = {};
	const select = t.mock.fn(async (value: string) => defer
		? new Promise<boolean>(resolve => { pending.finish = resolve; }) : value === 'b');
	const submitted = t.mock.fn();
	function Fixture() {
		const [root, setRoot] = useState<HTMLDivElement | null>(null);
		const [value, setValue] = useState('a');
		const [saving, setSaving] = useState(false);
		return <div ref={setRoot}><PortalProvider root={root}>
			<div className="scribe-app"><form className="scribe-compose-form" onSubmit={event => {
				event.preventDefault();
				submitted();
			}}>
				<ChatModelPicker groups={[
					{ id: 'fixture-one', label: 'First provider', models: [{ id: 'Alpha', value: 'a', vision: true }] },
					{ id: 'fixture-two', label: 'Second provider', models: [{ id: 'Beta', value: 'b' }, { id: 'Rejected', value: 'c' }] },
				]} value={value} thinking={{ levels: ['low', 'high'] }} disabled={false} saving={saving} selecting={saving}
					triggerRef={triggerRef} onThinkingChange={() => {}} onSelect={async key => {
						setSaving(true);
						try {
							if (!await select(key)) return false;
							setValue(key);
							return true;
						} finally {
							setSaving(false);
						}
					}} />
				<Button type="submit">Send</Button>
			</form></div>
		</PortalProvider></div>;
	}

	const view = renderInDom(t, <Fixture />);
	const body = within(doc.body);
	const trigger = view.getByRole('button', { name: /Choose a model · Alpha/u });
	assert(trigger === triggerRef.current && triggerRef.current?.type === 'button', 'The composer retains the native model button');
	assert.match(trigger.getAttribute('data-host-tooltip') ?? '', /^Alpha/u);
	assert.equal(trigger.getAttribute('title'), null);
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	click(trigger);
	const dialog = await body.findByRole('dialog', { name: 'Choose a model' });
	assert(dialog.classList.contains('scribe-ui-popover') && !view.container.contains(dialog), 'The model popup is owned by the host portal');
	assert.equal(dialog.parentElement?.hasAttribute('data-raised'), true);
	assert.equal(trigger.getAttribute('aria-controls'), dialog.id);
	assert.equal(dialog.getAttribute('aria-label'), null);
	assert.equal(within(dialog).getByRole('group', { name: 'Choose a model' }).getAttribute('aria-label'), null);
	const provider = within(dialog).getByRole('button', { name: /First provider/u });
	assert(doc.activeElement === provider, 'Opening focuses the provider button');
	const search = within(dialog).getByRole<HTMLInputElement>('searchbox');
	assert(search.form === null, 'Model search belongs to the popup and cannot submit the chat form');
	const alpha = within(dialog).getByRole('button', { name: 'Alpha Vision' });
	const label = alpha.querySelector('span');
	assert(label);
	Object.defineProperties(label, { scrollWidth: { value: 40 }, clientWidth: { value: 20 } });
	dispatchInDom(() => fireEvent.pointerOver(alpha, { pointerType: 'mouse' }));
	assert.equal(alpha.getAttribute('data-host-tooltip'), 'Alpha');
	assert(within(dialog).getByRole('button', { name: 'Alpha Vision' }) === alpha, 'Overflow help preserves model capabilities in the name');
	dispatchInDom(() => fireEvent.change(search, { target: { value: 'no match' } }));
	const empty = within(dialog).getByRole('status');
	assert(empty.classList.contains('scribe-ui-empty-state'));
	assert.match(empty.textContent ?? '', /No models match/u);
	click(provider);
	const providers = within(dialog).getByRole('group', { name: 'Choose a provider' });
	assert.equal(providers.getAttribute('aria-label'), null);
	click(within(providers).getByRole('button', { name: 'Second provider' }));
	assert(doc.activeElement === search && search.value === '', 'Browsing clears search and moves focus');
	assert(within(dialog).queryByRole('slider') === null, 'Reasoning remains in the selected model group');
	assert.equal(select.mock.callCount(), 0);
	dispatchInDom(() => fireEvent.change(search, { target: { value: 'reject' } }));
	click(within(dialog).getByRole('button', { name: 'Rejected' }));
	await waitFor(() => assert(!dialog.querySelector('[aria-busy="true"]'), 'The pending model choice settles'));
	assert.equal(search.value, 'reject');
	assert(dialog.isConnected);
	dispatchInDom(() => fireEvent.change(search, { target: { value: 'beta' } }));
	click(within(dialog).getByRole('button', { name: 'Beta' }));
	await waitFor(() => assert.equal(trigger.getAttribute('aria-expanded'), 'false'));
	assert(doc.activeElement === triggerRef.current, 'A successful selection restores the actual trigger');
	assert(view.getByRole('button', { name: /Choose a model · Beta/u }) === triggerRef.current, 'The title tooltip preserves the accessible trigger name');
	assert.deepEqual(select.mock.calls.map(call => call.arguments[0]), ['c', 'b']);
	assert.equal(submitted.mock.callCount(), 0);
	click(trigger);
	const reopened = await body.findByRole('dialog', { name: 'Choose a model' });
	const secondProvider = within(reopened).getByRole('button', { name: /Second provider/u });
	dispatchInDom(() => secondProvider.blur());
	await waitFor(() => assert.equal(trigger.getAttribute('aria-expanded'), 'false'));

	defer = true;
	click(trigger);
	const busyDialog = await body.findByRole('dialog', { name: 'Choose a model' });
	const rejected = within(busyDialog).getByRole('button', { name: 'Rejected' });
	rejected.focus();
	click(rejected);
	assert(pending.finish);
	const send = view.getByRole('button', { name: 'Send' });
	dispatchInDom(() => send.focus());
	pending.finish(true);
	await waitFor(() => assert(view.getByRole('button', { name: /Choose a model · Rejected/u })));
	assert(doc.activeElement === send, 'A completed model change leaves an already focused chat control alone');
	assert.equal(submitted.mock.callCount(), 0);
});
