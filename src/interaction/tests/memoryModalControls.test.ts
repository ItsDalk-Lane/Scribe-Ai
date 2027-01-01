import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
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
	assert.ok(screen.getByRole('button', { name: 'Open memory center' }));
	assert.ok(screen.getByRole('button', { name: 'Memory settings' }));
	assert.equal(toggles[0]?.checked, false);
	toggles[0].checked = true;
	toggles[0].dispatchEvent(new container.ownerDocument.defaultView!.Event('change', { bubbles: true }));
	await Promise.resolve();
	assert.deepEqual(trusted, [true]);
	assert.deepEqual(saved, []);
});

void test('个性化设置的两个记忆入口分别打开当前中心的条目页和设置页', async t => {
	mockModalHost(t);
	const { renderContextPreferences } = await import('../ContextPreferences');
	const { normalizeSettings } = await import('../../orchestration/settings/defaults');
	const { makeService, tempVault, TEST_OWNER } = await import('../../orchestration/memoryV2/tests/fixtures');
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	await service.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true });
	const { container } = renderInDom(t, null);
	const modalHost = document.body.createDiv();
	t.after(() => modalHost.remove());
	const plugin = {
		app: { vault: { adapter: { getBasePath: () => vault } }, modalHost, keymap: { pushScope() {}, popScope() {} } },
		services: {
			localState: { directoryRulesTrusted: () => false, memoryScope: TEST_OWNER },
			settings: normalizeSettings({ memory: { enabled: true } }), memoryV2: service, communication: { models: {} },
		},
	} as unknown as ScribeAiPlugin;
	renderContextPreferences(container, plugin);
	const modal = within(modalHost);
	for (const [button, tab] of [['Open memory center', 'Memories'], ['Memory settings', 'Settings']] as const) {
		dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: button })));
		try {
			await waitFor(() => assert.ok(modal.queryByRole('tab', { name: tab, selected: true }), button + ' 应选中 ' + tab),
				{ container: modalHost, timeout: 3000, onTimeout: error => error });
		} finally {
			const dialog = modal.queryByRole('dialog');
			if (dialog) dispatchInDom(() => fireEvent.keyDown(dialog, { key: 'Escape' }));
		}
		assert.equal(modalHost.childElementCount, 0);
	}
});
