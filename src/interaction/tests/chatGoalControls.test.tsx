import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';
import type { useChatGoal } from '../useChatGoal';

void test('goal controls forward the same commands and keep the status clock named', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:goal-controls-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:goal-controls-host'
			? { source: `exports.getLanguage = () => 'en'; exports.setIcon = () => {};
				exports.setTooltip = (el, text) => el.setAttribute('aria-label', text);`, format: 'commonjs', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ChatGoalStatus } = await import('../components/ChatGoalStatus');
	const commands: string[] = [];
	function Goal() {
		const [opened, setOpened] = useState(false);
		const [status, setStatus] = useState<'active' | 'paused'>('active');
		const goal = {
			value: { objective: 'Review notes', status, criteria: ['Compare versions'], usedRounds: 1, totalRounds: 2 },
			opened, setOpened, elapsedMs: 900,
			command: async (name: string) => {
				commands.push(name);
				if (name === 'pause') setStatus('paused');
				if (name === 'resume') setStatus('active');
				return true;
			},
		} as ReturnType<typeof useChatGoal>;
		return <ChatGoalStatus goal={goal}/>;
	}
	const view = renderInDom(t, <Goal/>);
	const toggle = view.getByRole('button', {name: /In progress Review notes/u});
	dispatchInDom(() => fireEvent.click(toggle));
	assert.equal(toggle.getAttribute('aria-expanded'), 'true');
	assert.equal(view.getByRole('listitem').textContent, 'Compare versions');
	const clock = view.container.querySelector('time');
	assert.ok(clock);
	assert.equal(clock.getAttribute('aria-label'), 'AI work time');
	assert.equal(clock.getAttribute('aria-description'), 'AI work time');
	const id = clock.getAttribute('aria-labelledby') ?? '';
	assert.match(clock.ownerDocument.getElementById(id)?.textContent ?? '', /^AI work time · /u);
	for (const name of ['Pause', 'Resume', 'Edit', 'Clear']) {
		dispatchInDom(() => fireEvent.click(view.getByRole('button', {name})));
	}
	assert.deepEqual(commands, ['pause', 'resume', 'edit', 'clear']);
});
