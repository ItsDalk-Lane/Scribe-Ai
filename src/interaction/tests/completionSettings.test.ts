import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { within } from '@testing-library/react/pure';
import type ScribeAiPlugin from '../../main';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { normalizeCompletionSettings, type CompletionSettings } from '../../orchestration/completion/settings';
import type { CompletionMetrics } from '../../orchestration/completion/pipeline';
import { normalizeWebSearchSettings } from '../../tools/external/webSearchSettings';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';

const document = testWindow.document as unknown as Document;
const emptyMetrics: CompletionMetrics = { total: 0, lengthShare: 0, cacheHitRate: 0, medianMs: 0, p95Ms: 0, discards: [] };

function fixture(configuredModels: string[] = []) {
	const settings = normalizeSettings({
		webSearch: normalizeWebSearchSettings({ provider: 'exa' }),
		completion: normalizeCompletionSettings({ enabled: false }),
		providerModels: { example: configuredModels },
	});
	const listeners = new Set<() => void>();
	let metrics = emptyMetrics;
	let reject = false;
	const writes: CompletionSettings[] = [];
	const plugin = {
		app: { secretStorage: { getSecret: () => null } },
		subscribeSettings: () => () => {},
		services: {
			settings,
			communication: { models: { providers: () => [{ id: 'example', label: 'Example' }] } },
			completion: {
				available: () => false,
				canUsePromptModel: ({ model }: { model: string }) => model === 'plain' || model === 'optional',
				metrics: () => metrics,
				subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
			},
		},
		saveWebSearchSettings: async () => {},
		saveCompletionSettings: async (update: (current: CompletionSettings) => CompletionSettings) => {
			if (reject) throw new Error('Fixture write failed');
			const next = normalizeCompletionSettings(update(normalizeCompletionSettings(settings.completion)));
			writes.push(next);
			settings.completion = next;
		},
	} as unknown as ScribeAiPlugin;
	return {
		plugin, settings, writes, listeners,
		setMetrics: (next: CompletionMetrics) => { metrics = next; for (const listener of [...listeners]) listener(); },
		failWrites: (value: boolean) => { reject = value; },
	};
}

const rowFor = (panel: HTMLElement, name: string) => Array.from(panel.querySelectorAll<HTMLElement>('.setting-item'))
	.find((row) => row.querySelector('.setting-item-name')?.textContent === name);

const change = async (control: HTMLInputElement | HTMLSelectElement, value: string | boolean) => {
	if (typeof value === 'string') control.value = value;
	else (control as HTMLInputElement).checked = value;
	dispatchInDom(() => control.dispatchEvent(new testWindow.Event('change', { bubbles: true }) as unknown as Event));
	await setImmediate();
};

void test('自动补全页保存开关，写入失败时回到已保存值', async (t) => {
	mockModalHost(t);
	const { renderServiceSettings } = await import('../ServiceSettings');
	const { plugin, writes, failWrites } = fixture();
	const panel = document.body.createDiv();
	const dispose = renderServiceSettings(panel, plugin);
	t.after(() => { dispose(); panel.remove(); });
	const ui = within(panel);
	dispatchInDom(() => fireEvent.click(ui.getByRole('tab', { name: 'Auto-completion' })));
	assert.equal(panel.querySelector<HTMLElement>('#scribe-ai-service-completion')?.hidden, false);

	const row = rowFor(panel, 'Enable auto-completion');
	assert.ok(row);
	const toggle = within(row).getByRole<HTMLInputElement>('checkbox');
	assert.equal(toggle.checked, false);
	await change(toggle, true);
	assert.deepEqual(writes.map(({ enabled }) => enabled), [true]);
	assert.equal(toggle.checked, true);

	failWrites(true);
	await change(toggle, false);
	assert.equal(toggle.checked, true, '写入失败后回到已保存值');
	assert.deepEqual(writes.map(({ enabled }) => enabled), [true]);
	await ui.findByText('Fixture write failed');
});

void test('补全模型菜单只列出可用模型，自动触发独立保存且默认关闭', async (t) => {
	mockModalHost(t);
	const { renderCompletionSettings } = await import('../completionSettingsUi');
	const { plugin, settings, writes } = fixture(['plain', 'optional', 'required']);
	const panel = document.body.createDiv();
	const dispose = renderCompletionSettings(panel, plugin);
	t.after(() => { dispose(); panel.remove(); });
	const ui = within(panel);
	const trigger = rowFor(panel, 'Trigger after a 500 ms pause')?.querySelector('input');
	assert.ok(trigger);
	assert.equal(trigger.checked, false);
	await change(trigger, true);
	assert.equal(writes.at(-1)?.autoTrigger, true);
	assert.equal(writes.at(-1)?.enabled, false);

	const picker = ui.getByRole<HTMLSelectElement>('combobox', { name: 'Completion model' });
	assert.deepEqual(Array.from(picker.options).filter((option) => !option.hidden).map((option) => option.textContent),
		['DeepSeek (native completion)', 'Example / plain', 'Example / optional']);
	const endpointSettings = rowFor(panel, 'Endpoint')?.parentElement;
	assert.equal(endpointSettings?.hidden, false);
	await change(picker, JSON.stringify(['example', 'optional']));
	assert.deepEqual(settings.completion?.promptModel, { providerId: 'example', model: 'optional' });
	assert.equal(endpointSettings?.hidden, true);
	await change(picker, '');
	assert.equal(settings.completion?.promptModel, undefined);
	assert.equal(endpointSettings?.hidden, false);
});

void test('接口地址只接受不带凭据的 HTTPS，非法输入保留原值并提示', async (t) => {
	mockModalHost(t);
	const { renderServiceSettings } = await import('../ServiceSettings');
	const { plugin, settings, writes } = fixture();
	const panel = document.body.createDiv();
	const dispose = renderServiceSettings(panel, plugin);
	t.after(() => { dispose(); panel.remove(); });
	const ui = within(panel);
	dispatchInDom(() => fireEvent.click(ui.getByRole('tab', { name: 'Auto-completion' })));
	const input = rowFor(panel, 'Endpoint')?.querySelector<HTMLInputElement>('input');
	assert.ok(input);
	assert.equal(input.value, 'https://api.deepseek.com/beta');

	await change(input, 'http://user:pass@api.deepseek.com/beta');
	assert.equal(settings.completion?.baseUrl, 'https://api.deepseek.com/beta');
	assert.equal(input.value, 'http://user:pass@api.deepseek.com/beta', '非法输入保留在输入框里');
	await ui.findByText('Enter an HTTPS URL without credentials (HTTP is allowed for local services).');

	await change(input, 'https://api.deepseek.com/beta/');
	assert.equal(writes.at(-1)?.baseUrl, 'https://api.deepseek.com/beta');
	assert.equal(input.value, 'https://api.deepseek.com/beta');
});

void test('数值超出范围时回到已保存值', async (t) => {
	mockModalHost(t);
	const { renderServiceSettings } = await import('../ServiceSettings');
	const { plugin, writes } = fixture();
	const panel = document.body.createDiv();
	const dispose = renderServiceSettings(panel, plugin);
	t.after(() => { dispose(); panel.remove(); });
	const ui = within(panel);
	dispatchInDom(() => fireEvent.click(ui.getByRole('tab', { name: 'Auto-completion' })));
	const timeout = rowFor(panel, 'Timeout (ms)')?.querySelector<HTMLInputElement>('input');
	assert.ok(timeout);
	await change(timeout, '99999');
	assert.equal(timeout.value, '6000');
	assert.equal(writes.length, 0);
	await change(timeout, '8000');
	assert.equal(writes.at(-1)?.timeoutMs, 8000);
	const temperature = rowFor(panel, 'Temperature')?.querySelector<HTMLInputElement>('input');
	assert.ok(temperature);
	await change(temperature, '0.6');
	assert.equal(writes.at(-1)?.temperature, 0.6);
});

void test('触发按键录制组合键后保存，Esc 取消录制', async (t) => {
	mockModalHost(t);
	const { renderServiceSettings } = await import('../ServiceSettings');
	const { plugin, writes } = fixture();
	const panel = document.body.createDiv();
	const dispose = renderServiceSettings(panel, plugin);
	t.after(() => { dispose(); panel.remove(); });
	const ui = within(panel);
	dispatchInDom(() => fireEvent.click(ui.getByRole('tab', { name: 'Auto-completion' })));
	const input = rowFor(panel, 'Trigger key')?.querySelector<HTMLInputElement>('input');
	assert.ok(input);
	assert.equal(input.value, 'Tab');
	assert.equal(input.readOnly, true);

	const key = (init: { key: string; ctrlKey?: boolean }) => dispatchInDom(() => input.dispatchEvent(
		new testWindow.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }) as unknown as Event));
	dispatchInDom(() => input.dispatchEvent(new testWindow.Event('focus') as unknown as Event));
	assert.equal(input.value, 'Press a key…');
	key({ key: 'Control', ctrlKey: true });
	assert.equal(writes.length, 0, '只按修饰键时继续等');
	key({ key: ' ', ctrlKey: true });
	await setImmediate();
	assert.equal(writes.at(-1)?.triggerKey, 'Ctrl-Space');
	assert.equal(input.value, 'Ctrl-Space');

	dispatchInDom(() => input.dispatchEvent(new testWindow.Event('focus') as unknown as Event));
	key({ key: 'Escape' });
	dispatchInDom(() => input.dispatchEvent(new testWindow.Event('blur') as unknown as Event));
	assert.equal(writes.length, 1, 'Esc 取消录制不写入');
	assert.equal(input.value, 'Ctrl-Space');
});

void test('最近补全统计随管线通知刷新，卸载后不再订阅', async (t) => {
	mockModalHost(t);
	const { renderServiceSettings } = await import('../ServiceSettings');
	const { plugin, listeners, setMetrics } = fixture();
	const panel = document.body.createDiv();
	let dispose = renderServiceSettings(panel, plugin);
	t.after(() => { dispose(); panel.remove(); });
	const ui = within(panel);
	dispatchInDom(() => fireEvent.click(ui.getByRole('tab', { name: 'Auto-completion' })));
	assert.ok(rowFor(panel, 'Recent completions')?.querySelector('.setting-item-description')?.textContent?.includes('No completions yet'));
	assert.equal(listeners.size, 1);

	setMetrics({ total: 4, lengthShare: 0.25, cacheHitRate: 0.5, medianMs: 300, p95Ms: 900, discards: [['duplicate_suffix', 2]] });
	const description = rowFor(panel, 'Recent completions')?.querySelector('.setting-item-description')?.textContent ?? '';
	assert.ok(description.includes('Last 4'));
	assert.ok(description.includes('cache hit 50%'));
	assert.ok(description.includes('Duplicates suffix 2'));

	dispose();
	assert.equal(listeners.size, 0);
});
