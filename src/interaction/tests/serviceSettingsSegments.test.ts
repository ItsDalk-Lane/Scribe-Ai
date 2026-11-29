import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor, within } from '@testing-library/react/pure';
import type ScribeAiPlugin from '../../main';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { DEFAULT_SUMMARY_LIMIT, normalizeWebSearchSettings } from '../../tools/external/webSearchSettings';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';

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
	const plugin = { services: { settings, communication: { models: { providers: () => [] } } }, saveWebSearchSettings } as unknown as ScribeAiPlugin;
	const dispose = renderServiceSettings(panel, plugin);
	t.after(() => { dispose(); panel.remove(); });
	const ui = within(panel);
	const advanced = ui.getByText('Advanced settings').closest('details');
	assert.ok(advanced);
	advanced.open = true;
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
