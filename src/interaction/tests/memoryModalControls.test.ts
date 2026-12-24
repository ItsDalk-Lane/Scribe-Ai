import { renderInDom } from '../../ui/tests/renderInDom';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import type ScribeAiPlugin from '../../main';
import { mockModalHost } from './modalHost';

void test('Personalization keeps workspace trust and the long-term memory switch without mixed index or old topic controls', async t => {
	mockModalHost(t);
	const { renderContextPreferences } = await import('../ContextPreferences');
	const { container } = renderInDom(t, null);
	const saved: boolean[] = [];
	const settings: { memory?: { enabled: boolean } } = { memory: { enabled: false } };
	const plugin = {
		services: { localState: { directoryRulesTrusted: () => false }, settings },
		async saveMemorySettings(enabled: boolean) { saved.push(enabled); settings.memory = { enabled }; },
	} as unknown as ScribeAiPlugin;
	renderContextPreferences(container, plugin);
	const screen = within(container);
	assert.equal(screen.queryByRole('button', { name: 'Index settings' }), null);
	assert.equal(screen.queryByRole('button', { name: 'Search' }), null);
	assert.doesNotMatch(container.textContent ?? '', /saved memories/iu);
	assert.match(container.textContent ?? '', /Long-term memory/u);
	const toggles = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
	assert.equal(toggles.length, 2);
	assert.equal(toggles[0]?.checked, false);
	toggles[0].checked = true;
	toggles[0].dispatchEvent(new container.ownerDocument.defaultView!.Event('change', { bubbles: true }));
	await Promise.resolve();
	assert.deepEqual(saved, [true]);
});
