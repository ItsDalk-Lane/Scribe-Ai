import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

void test('approval cards retain the scope, decision and accessible name for both action buttons', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:approval-controls-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:approval-controls-host'
			? { source: 'exports.getLanguage = () => "en"; exports.setIcon = () => {};', format: 'commonjs', shortCircuit: true } : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	for (const kind of ['shell', 'vault-shell', 'access', 'web-search'] as const) {
		const decisions: boolean[] = [];
		const view = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
			kind, title: 'Fixture for ' + kind, target: 'Fixture scope', after: 'Fixture details',
			decide: allow => decisions.push(allow),
		}} source={<span>Fixture source</span>}/></div>);
		const group = view.container.querySelector('[role="group"]');
		assert.ok(group);
		assert.ok(group.textContent?.includes('Fixture scope'));
		assert.ok(view.container.textContent?.includes('Fixture source'));
		const deny = view.getByRole<HTMLButtonElement>('button', { name: uiText().chatDeny });
		const allow = view.getByRole<HTMLButtonElement>('button', { name: uiText().chatApprove });
		assert.equal(deny.type, 'button');
		assert.equal(allow.dataset.variant, kind === 'shell' || kind === 'vault-shell' ? 'danger' : 'primary');
		dispatchInDom(() => { fireEvent.click(deny); fireEvent.click(allow); });
		assert.deepEqual(decisions, [false, true]);
		view.unmount();
	}
});
