import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { App } from 'obsidian';
import type { ChatPlan } from '../../orchestration/chatPlan';

void test('the plan editor keeps its multiline draft and original revision through saving', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:plan-controls-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:plan-controls-host'
			? { source: 'exports.getLanguage = () => "en";', format: 'commonjs', shortCircuit: true } : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ChatPlanCard } = await import('../components/ChatPlanCard');
	const app = { workspace: { getActiveFile: () => null } } as unknown as App;
	const plan: ChatPlan = { taskId: 'fixture', title: 'Plan', markdown: '', criteria: [], revision: 'revision-1',
		request: { conversationId: 'fixture', instruction: 'Fixture', refs: [{ path: 'Example.md' }] } };
	const saved: string[][] = [], actions: string[] = [];
	let finish = () => {};
	const waitForSave = new Promise<void>(resolve => { finish = resolve; });
	const view = renderInDom(t, <div className="scribe-ui"><ChatPlanCard app={app} plan={plan} disabled={false}
		onRevise={() => actions.push('revise')} onExecute={mode => actions.push(mode)}
		onSave={(draft, revision) => { saved.push([draft, revision]); return waitForSave; }}/></div>);
	const click = (name: string) => dispatchInDom(() => fireEvent.click(view.getByRole('button', { name })));
	click('Revise');
	click('Execute in a fresh context');
	click('Execute plan');
	assert.deepEqual(actions, ['revise', 'fresh', 'continue']);
	click('Edit plan');
	const field = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Edit plan text' });
	assert.equal(field.tagName, 'TEXTAREA');
	assert.equal(view.container.querySelector('details')?.open, true);
	assert.equal(view.container.querySelector('li.scribe-ui-list-item')?.textContent, 'Example.md');
	dispatchInDom(() => fireEvent.change(field, { target: { value: '第一行\n第二行' } }));
	click('Save changes');
	assert.equal(field.disabled, true);
	assert.deepEqual(saved, [['第一行\n第二行', 'revision-1']]);
	finish();
	await waitForSave;
});
