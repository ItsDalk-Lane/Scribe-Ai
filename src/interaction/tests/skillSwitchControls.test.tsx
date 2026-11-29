import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { LibrarySkill } from '../../skills/library/contracts';

void test('the skill switch requests the next enabled state and gates busy or broken skills', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:skill-switch-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:skill-switch-host'
			? { source: 'exports.getLanguage = () => "en";', format: 'commonjs', shortCircuit: true } : next(url, context),
	});
	t.after(() => mock.deregister());
	const { SkillSwitch } = await import('../skills/skillDetails');
	const skill: LibrarySkill = { name: 'fixture', description: '', path: 'fixture', source: { kind: 'local' },
		enabled: false, allowImplicit: false, userInvocable: true, usage: { count: 0 }, dependencies: [] };
	const requested: boolean[] = [];
	for (const [enabled, busy, error] of [[false, false, undefined], [true, false, undefined],
		[true, true, undefined], [true, false, 'load failed']] as const) {
		const view = renderInDom(t, <SkillSwitch skill={{...skill, enabled, error}} busy={busy}
			onToggle={next => requested.push(next)}/>);
		const button = view.getByRole<HTMLButtonElement>('switch', {name: 'Enable fixture'});
		assert.ok(button.classList.contains('scribe-ui-switch'));
		assert.equal(button.disabled, busy || Boolean(error));
		assert.equal(button.getAttribute('aria-checked'), String(enabled && !error));
		dispatchInDom(() => fireEvent.click(button));
		assert.equal(button.getAttribute('aria-checked'), String(enabled && !error));
		view.unmount();
	}
	assert.deepEqual(requested, [true, false]);
});
