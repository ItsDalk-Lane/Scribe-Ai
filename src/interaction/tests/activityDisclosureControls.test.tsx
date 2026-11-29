import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';

void test('activity controls keep the full action name and expose a tooltip only for a clipped or explicit title', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:timeline-controls-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:timeline-controls-host'
			? { source: `exports.setIcon = () => {};
				exports.setTooltip = (el, text) => el.setAttribute('aria-label', text);`, format: 'commonjs', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ActivityDisclosure } = await import('../components/ActivityDisclosure');
	function Timeline() {
		const [expanded, expand] = useState(false);
		return <ActivityDisclosure className="fixture" label="Reading the note" accessibilityLabel="Reading the selected note"
			icon="file-text" expanded={expanded} onToggle={() => expand(!expanded)}>Note details</ActivityDisclosure>;
	}
	const view = renderInDom(t, <Timeline/>);
	const toggle = view.getByRole('button', {name: 'Reading the selected note'});
	const label = view.container.querySelector('.scribe-activity-label');
	const pane = toggle.ownerDocument.getElementById(toggle.getAttribute('aria-controls') ?? '');
	assert.ok(label && pane);
	assert.equal(toggle.getAttribute('aria-label'), '');
	assert.equal(toggle.getAttribute('aria-description'), null);
	dispatchInDom(() => fireEvent.pointerEnter(toggle));
	assert.equal(toggle.getAttribute('aria-label'), '');
	Object.defineProperty(label, 'scrollWidth', {value: 250, configurable: true});
	dispatchInDom(() => fireEvent.pointerEnter(toggle));
	assert.equal(toggle.getAttribute('aria-label'), 'Reading the note');
	assert.equal(toggle.getAttribute('aria-description'), 'Reading the note');
	assert.equal(toggle.getAttribute('title'), null);
	assert.equal(view.getByRole('button', {name: 'Reading the selected note'}), toggle);
	dispatchInDom(() => fireEvent.click(toggle));
	assert.equal(pane.textContent, 'Note details');
	assert.equal(pane.hasAttribute('inert'), false);
	assert.equal(toggle.getAttribute('aria-label'), 'Reading the note');
	dispatchInDom(() => fireEvent.click(toggle));
	assert.equal(pane.hasAttribute('inert'), true);
	Object.defineProperty(label, 'scrollWidth', {value: 0, configurable: true});
	dispatchInDom(() => fireEvent.pointerEnter(toggle));
	assert.equal(toggle.getAttribute('aria-label'), '');
	assert.equal(toggle.getAttribute('aria-description'), null);
	assert.equal(view.getByRole('button', {name: 'Reading the selected note'}), toggle);

	const explicit = renderInDom(t, <ActivityDisclosure className="fixture"
		label="Visible name" title="Full filename" expanded={false} onToggle={() => {}}>Details</ActivityDisclosure>);
	const titled = explicit.getByRole('button', {name: 'Visible name'});
	assert.equal(titled.getAttribute('aria-label'), 'Full filename');
	assert.equal(titled.getAttribute('aria-description'), 'Full filename');
});
