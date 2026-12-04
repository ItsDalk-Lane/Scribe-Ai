import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor, within } from '@testing-library/react/pure';
import type ScribeAiPlugin from '../../main';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { DEFAULT_SUMMARY_LIMIT, normalizeWebSearchSettings } from '../../tools/external/webSearchSettings';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';

const completionStub = {
	available: () => false,
	metrics: () => ({ total: 0, lengthShare: 0, cacheHitRate: 0, medianMs: 0, p95Ms: 0, discards: [] }),
	subscribe: () => () => {},
};
/** 文件解析密钥行要读宿主密钥库并经专用入口保存。 */
const fileParsingStub = {
	app: { secretStorage: { getSecret: () => null } },
	subscribeSettings: () => () => {},
	saveFileParsingSettings: async () => {},
};

void test('summary mode keeps the saved radio and length row through pending, refused and late writes', async t => {
	mockModalHost(t);
	const { renderServiceSettings } = await import('../ServiceSettings');
	const document = testWindow.document as unknown as Document;
	const panel = document.body.createDiv();
	const settings = normalizeSettings({ webSearch: normalizeWebSearchSettings({ provider: 'exa', summaryLimit: 0 }) });
	const writes: { limit: number; succeed: () => void; reject: (error: Error) => void }[] = [];
	const saveWebSearchSettings: ScribeAiPlugin['saveWebSearchSettings'] = update => {
		const next = update(normalizeWebSearchSettings(settings.webSearch));
		return new Promise((resolve, reject) => {
			writes.push({ limit: next.summaryLimit, reject, succeed: () => { settings.webSearch = next; resolve(); } });
		});
	};
	const plugin = { ...fileParsingStub, services: { settings, completion: completionStub, communication: { models: { providers: () => [] } } }, saveWebSearchSettings } as unknown as ScribeAiPlugin;
	const dispose = renderServiceSettings(panel, plugin);
	t.after(() => { dispose(); panel.remove(); });
	const ui = within(panel);
	dispatchInDom(() => fireEvent.click(ui.getByRole('tab', { name: 'Web search' })));
	assert.equal(panel.querySelector<HTMLElement>('#scribe-ai-service-search')?.hidden, false);
	const group = within(ui.getByRole('radiogroup', { name: 'Summary method' }));
	const full = group.getByRole<HTMLInputElement>('radio', { name: 'Keep full' });
	const truncate = group.getByRole<HTMLInputElement>('radio', { name: 'Truncate' });
	const length = ui.getByText('Truncate length').closest<HTMLElement>('.setting-item');
	assert.ok(length);
	const check = (limited: boolean) => {
		assert.equal(full.checked, !limited);
		assert.equal(truncate.checked, limited);
		assert.equal(length.style.display, limited ? '' : 'none');
	};
	const click = (radio: HTMLInputElement) => dispatchInDom(() => fireEvent.click(radio));
	check(false);
	truncate.focus();
	click(truncate);
	check(false);
	assert.equal(document.activeElement, truncate);
	assert.deepEqual(writes.map(write => write.limit), [DEFAULT_SUMMARY_LIMIT]);
	writes[0]?.reject(new Error('Fixture write failed'));
	await ui.findByText('Fixture write failed');
	check(false);

	click(truncate);
	check(false);
	writes[1]?.succeed();
	await waitFor(() => check(true));
	click(truncate);
	check(true);
	assert.deepEqual(writes.map(write => write.limit), [DEFAULT_SUMMARY_LIMIT, DEFAULT_SUMMARY_LIMIT, DEFAULT_SUMMARY_LIMIT]);
	writes[2]?.succeed();
	await Promise.resolve();

	click(full);
	check(true);
	assert.equal(writes[3]?.limit, 0);
	dispose();
	writes[3]?.succeed();
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(settings.webSearch?.summaryLimit, 0);
	check(true);
	assert.equal(writes.length, 4);
});

void test('service settings reopen on the last selected sub-tab', async (t) => {
	mockModalHost(t);
	const { renderServiceSettings } = await import('../ServiceSettings');
	const document = testWindow.document as unknown as Document;
	const panel = document.body.createDiv();
	const settings = normalizeSettings({ webSearch: normalizeWebSearchSettings({ provider: 'exa' }) });
	const plugin = {
		...fileParsingStub,
		services: { settings, completion: completionStub, communication: { models: { providers: () => [] } } },
		saveWebSearchSettings: async () => {},
	} as unknown as ScribeAiPlugin;
	const dispose = renderServiceSettings(panel, plugin);
	const ui = within(panel);
	const click = (name: string) => dispatchInDom(() => fireEvent.click(ui.getByRole('tab', { name })));
	click('Media');
	assert.equal(panel.querySelector<HTMLElement>('#scribe-ai-service-media')?.hidden, false);
	click('Web search');
	assert.equal(panel.querySelector<HTMLElement>('#scribe-ai-service-search')?.hidden, false);
	dispose();
	assert.equal(panel.querySelector('#scribe-ai-service-search'), null);

	const disposeAgain = renderServiceSettings(panel, plugin);
	const reopened = within(panel);
	assert.equal(reopened.getByRole('tab', { name: 'Web search' }).getAttribute('aria-selected'), 'true');
	assert.equal(panel.querySelector<HTMLElement>('#scribe-ai-service-search')?.hidden, false);
	disposeAgain();
	panel.remove();
});

void test('DeepSeek localization IP appears only for DeepSeek and only a literal address is saved', async (t) => {
	mockModalHost(t);
	const { renderServiceSettings } = await import('../ServiceSettings');
	const document = testWindow.document as unknown as Document;
	const panel = document.body.createDiv();
	const settings = normalizeSettings({ webSearch: normalizeWebSearchSettings({ provider: 'exa' }) });
	const saved: string[] = [];
	const saveWebSearchSettings: ScribeAiPlugin['saveWebSearchSettings'] = async update => {
		settings.webSearch = update(normalizeWebSearchSettings(settings.webSearch));
		saved.push(settings.webSearch.localization);
	};
	const plugin = {
		...fileParsingStub,
		services: { settings, completion: completionStub, communication: { models: { providers: () => [] } },
			webSearch: { credentialId: () => undefined, isConfigured: () => false, test: async () => [] } },
		saveWebSearchSettings,
	} as unknown as ScribeAiPlugin;
	let dispose = renderServiceSettings(panel, plugin);
	t.after(() => { dispose(); panel.remove(); });
	const ui = within(panel);
	dispatchInDom(() => fireEvent.click(ui.getByRole('tab', { name: 'Web search' })));
	assert.equal(ui.queryByText('Localization IP'), null, 'exa 不显示本地化 IP');

	settings.webSearch = normalizeWebSearchSettings({ provider: 'deepseek', localization: '203.0.113.7' });
	dispose();
	dispose = renderServiceSettings(panel, plugin);
	const reopened = within(panel);
	dispatchInDom(() => fireEvent.click(reopened.getByRole('tab', { name: 'Web search' })));
	const row = reopened.getByText('Localization IP').closest<HTMLElement>('.setting-item');
	assert.ok(row);
	const input = row.querySelector<HTMLInputElement>('input')!;
	assert.equal(input.value, '203.0.113.7');
	const change = (value: string) => dispatchInDom(() => {
		fireEvent.input(input, { target: { value } });
		fireEvent.change(input);
	});
	change('not an address');
	await reopened.findByText('Enter an IPv4 or IPv6 address.');
	assert.deepEqual(saved, []);
	change(' 2001:db8::1 ');
	await waitFor(() => assert.deepEqual(saved, ['2001:db8::1']));
	assert.equal(input.value, '2001:db8::1');
});
