import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

void test('calendar keeps six rows, names each day, marks the range and limits selectable days and months', async t => {
	const mock = registerHooks({
		resolve: (id, ctx, next) => id === 'obsidian'
			? { url: 'test:calendar', format: 'commonjs', shortCircuit: true } : next(id, ctx),
		load: (url, ctx, next) => url === 'test:calendar'
			? { source: `exports.setIcon = () => {};
				exports.setTooltip = (el, text) => el.setAttribute('aria-label', text);`, format: 'commonjs', shortCircuit: true } : next(url, ctx),
	});
	t.after(() => mock.deregister());
	const { Calendar } = await import('./Calendar');
	const labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
	const markup = renderToStaticMarkup(<Calendar year={2026} month={10} label="November 2026" weekdays={labels}
		previousLabel="Previous month" nextLabel="Next month" dayLabel={day => 'Day ' + day} />);
	assert.equal((markup.match(/scribe-ui-calendar-day/gu) ?? []).length, 42);
	assert.equal((markup.match(/aria-label="Day 2026-/gu) ?? []).length, 42);
	assert.doesNotMatch(markup, / title=/u);

	const months: [number, number][] = [];
	const changed = (year: number, month: number) => { months.push([year, month]); };
	const picked: string[] = [];
	const view = renderInDom(t, <Calendar year={2026} month={10} label="November 2026" weekdays={labels}
		previousLabel="Previous month" nextLabel="Next month" dayLabel={day => 'Day ' + day}
		value={{ start: '2026-11-03', end: '2026-11-20' }} min="2026-11-10" max="2026-11-20"
		onMonthChange={changed} onSelect={day => picked.push(day)} />);
	assert.equal(view.getAllByRole('button').length, 44);
	assert.deepEqual(view.getAllByRole('button', { pressed: true }).map(button => button.textContent), ['3', '20']);
	const day = (name: string) => view.getByRole('button', { name });
	assert.equal(day('Day 2026-11-12').hasAttribute('disabled'), false);
	assert.equal(day('Day 2026-11-20').hasAttribute('disabled'), false);
	assert.equal(day('Day 2026-11-21').hasAttribute('disabled'), true);
	assert.equal(day('Day 2026-11-03').hasAttribute('disabled'), true);
	assert.equal(day('Day 2026-11-12').getAttribute('data-inside'), '');
	assert.equal(day('Day 2026-11-03').getAttribute('data-inside'), null);
	assert.equal(day('Day 2026-11-21').getAttribute('data-inside'), null);
	assert.equal(day('Day 2026-11-29').hasAttribute('data-outside'), false);
	assert.equal(day('Day 2026-12-01').getAttribute('data-outside'), '');
	assert.equal(day('Day 2026-12-05').hasAttribute('disabled'), true);
	assert.equal(day('Previous month').hasAttribute('disabled'), true);
	assert.equal(day('Next month').hasAttribute('disabled'), true);
	dispatchInDom(() => fireEvent.click(day('Day 2026-11-12')));
	assert.deepEqual(picked, ['2026-11-12']);
	assert.deepEqual(months, []);

	const open = renderInDom(t, <Calendar year={2026} month={10} label="November 2026" weekdays={labels}
		previousLabel="Previous month" nextLabel="Next month" dayLabel={day => 'Day ' + day} onMonthChange={changed} />);
	assert.equal(open.getByRole('button', { name: 'Next month' }).hasAttribute('disabled'), false);
	dispatchInDom(() => fireEvent.click(open.getByRole('button', { name: 'Previous month' })));
	dispatchInDom(() => fireEvent.click(open.getByRole('button', { name: 'Next month' })));
	assert.deepEqual(months, [[2026, 9], [2026, 11]]);
});
