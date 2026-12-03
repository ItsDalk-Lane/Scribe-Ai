import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { ApprovalResult, ToolApproval } from '../../types';

function hostMock() {
	return registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:approval-controls-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:approval-controls-host' ? {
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
}

void test('permission cards group the command in their own bordered area and list every applicable choice', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const view = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'shell', title: 'Bash', target: '/work/project', after: 'npm test',
		decide: () => {},
	}} source={<span>Fixture source</span>} executionMode="ask" /></div>);
	assert.ok(view.container.textContent?.includes(text.chatApprovalLabel));
	assert.ok(view.container.textContent?.includes(text.chatApprovalHeading));
	assert.ok(view.container.textContent?.includes('Fixture source'));
	const content = view.container.querySelector('.scribe-approval-content');
	assert.ok(content);
	assert.ok(content.textContent?.includes('npm test'));
	assert.ok(view.container.textContent?.includes(text.chatShellDisclosure));
	assert.match(content.querySelector('.scribe-chat-pre')?.getAttribute('dir') ?? '', /^auto/);
	assert.equal(view.getAllByRole('radio').length, 5);
	assert.equal(view.container.querySelector('.scribe-approval-label')?.textContent, text.chatApprovalLabel);
	view.unmount();

	const access = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'access', title: 'Access files', target: '/outside/file.md',
		decide: () => {},
	}} executionMode="ask" /></div>);
	assert.equal(access.getAllByRole('radio').length, 4);
	assert.equal(access.container.querySelector('.scribe-approval-content'), null);
});

void test('vault-shell permission shows the vault sandbox scope without the unconfined warning', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	const reason = 'Writes are limited to the vault and network access is disabled.';
	const view = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'vault-shell', title: 'Bash', target: '/work/project', after: 'printf marker > evidence.md',
		reason, decide: () => {},
	}} executionMode="ask" /></div>);
	assert.ok(view.getByText(reason));
	assert.ok(!view.container.textContent?.includes(uiText().chatShellDisclosure));
	assert.equal(view.getAllByRole('radio').length, 5);
});

void test('choosing a row immediately returns the matching decision', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const approval: ToolApproval = { kind: 'shell', title: 'Bash', target: '/work/project', after: 'npm test' };
	const mount = () => {
		const decisions: ApprovalResult[] = [];
		const view = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{ ...approval, decide: (result) => decisions.push(result) }}
			executionMode="ask" /></div>);
		return { decisions, view };
	};
	const allow = mount();
	dispatchInDom(() => fireEvent.click(allow.view.getByText(text.chatApprovalAllow)));
	assert.deepEqual(allow.decisions, [{ allow: true }]);
	allow.view.unmount();

	const always = mount();
	dispatchInDom(() => fireEvent.click(always.view.getByText(text.chatApprovalAlways)));
	assert.deepEqual(always.decisions, [{ allow: true, remember: true }]);
	always.view.unmount();

	const deny = mount();
	dispatchInDom(() => fireEvent.click(deny.view.getByText(text.chatDeny)));
	assert.deepEqual(deny.decisions, [{ allow: false }]);
	deny.view.unmount();

	const switched = mount();
	dispatchInDom(() => fireEvent.click(switched.view.getByText(text.chatApprovalAllowSwitch)));
	assert.deepEqual(switched.decisions, [{ allow: true, switchMode: 'auto-review' }]);
	switched.view.unmount();

	const confirm = mount();
	dispatchInDom(() => fireEvent.click(confirm.view.getByRole('button', { name: text.chatApprovalConfirm })));
	assert.deepEqual(confirm.decisions, [{ allow: true }]);
});

void test('keyboard selection moves through the list and the final choice goes to the model', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const decisions: ApprovalResult[] = [];
	const view = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'shell', title: 'Bash', target: '/work/project', after: 'npm test',
		decide: (result) => decisions.push(result),
	}} executionMode="ask" /></div>);
	const list = view.container.querySelector<HTMLElement>('[role="radiogroup"]');
	assert.ok(list);
	dispatchInDom(() => {
		fireEvent.keyDown(list, { key: 'ArrowDown' });
		fireEvent.keyDown(list, { key: 'Enter' });
	});
	assert.deepEqual(decisions, [{ allow: true, remember: true }]);

	view.unmount();
	const telling: ApprovalResult[] = [];
	const tell = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'shell', title: 'Bash', target: '/work/project', after: 'npm test',
		decide: (result) => telling.push(result),
	}} executionMode="ask" /></div>);
	dispatchInDom(() => fireEvent.click(tell.getByText(text.chatApprovalTellModel)));
	const box = tell.getByPlaceholderText(text.chatApprovalTellPlaceholder);
	dispatchInDom(() => fireEvent.input(box, { target: { value: 'Use npm run lint instead' } }));
	dispatchInDom(() => fireEvent.keyDown(box, { key: 'Enter' }));
	assert.deepEqual(telling, [{ allow: false, instruction: 'Use npm run lint instead' }]);
});
