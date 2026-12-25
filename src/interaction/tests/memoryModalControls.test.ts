import { renderInDom } from '../../ui/tests/renderInDom';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import type ScribeAiPlugin from '../../main';
import { mockModalHost } from './modalHost';

void test('个性化设置保留目录信任开关和记忆中心，旧开关退出', async t => {
	mockModalHost(t);
	const { renderContextPreferences } = await import('../ContextPreferences');
	const { container } = renderInDom(t, null);
	const saved: boolean[] = [];
	const trusted: boolean[] = [];
	const settings: { memory?: { enabled: boolean } } = { memory: { enabled: false } };
	const plugin = {
		services: { localState: { directoryRulesTrusted: () => false, saveDirectoryRulesTrust: async (enable: boolean) => { trusted.push(enable); } }, settings },
		async saveMemorySettings(enabled: boolean) { saved.push(enabled); settings.memory = { enabled }; },
	} as unknown as ScribeAiPlugin;
	renderContextPreferences(container, plugin);
	const screen = within(container);
	assert.equal(screen.queryByRole('button', { name: 'Index settings' }), null);
	assert.equal(screen.queryByRole('button', { name: 'Search' }), null);
	assert.doesNotMatch(container.textContent ?? '', /saved memories/iu);
	assert.match(container.textContent ?? '', /Memory/u);
	const toggles = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
	assert.equal(toggles.length, 1);
	assert.match(container.textContent ?? '', /memory and its permissions/iu);
	assert.ok(screen.getAllByRole('button').length >= 2);
	assert.equal(toggles[0]?.checked, false);
	toggles[0].checked = true;
	toggles[0].dispatchEvent(new container.ownerDocument.defaultView!.Event('change', { bubbles: true }));
	await Promise.resolve();
	assert.deepEqual(trusted, [true]);
	assert.deepEqual(saved, []);
});
