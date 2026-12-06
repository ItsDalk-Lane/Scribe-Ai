import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { flushSync } from 'react-dom';
import { configure, within } from '@testing-library/react/pure';
import type { Modal, WorkspaceLeaf } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import type { UsageRecord } from '../../orchestration/storage/usageLedger';
import { compactTokens } from '../usage/usageFormat';
import { mockModalHost } from './modalHost';

const document = testWindow.document as unknown as Document;
const at = (day: number, hour = 10) => new Date(2026, 11, day, hour).getTime();
const entry = (time: number, total?: number, extra: Partial<UsageRecord> = {}): UsageRecord =>
	({ at: time, providerId: 'p', model: 'm', kind: 'main', ...(total !== undefined && { total }), ...extra });
/** 弹层关闭后有一帧退场过渡；等它卸载再断言，失败时只报告布尔值，不让测试框架去格式化页面节点。 */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const closed = async (selector: string) => {
	await tick();
	assert.equal(Boolean(document.querySelector(selector)), false, selector + ' is closed');
};

async function openUsage(t: TestContext, records: UsageRecord[], labels: Record<string, string> = {}, modal = false) {
	// 页面把“现在”当作滚动窗口的终点，固定它才能对照预设范围。
	t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 3, 16, 30) });
	mockModalHost(t);
	// 查询失败时只报告要找的角色和名称：整页节点转成文字在这份页面上会崩溃，而且极慢。
	configure({ getElementError: (message) => new Error(message ?? 'element not found') });
	const { UsageView, openUsageModal } = await import('../usage/UsageView');
	const host = document.body.createDiv();
	let panel: HTMLElement = host;
	let dialog: Modal | undefined;
	const listeners = new Set<() => void>();
	const plugin = { app: { modalHost: host, keymap: { pushScope() {}, popScope() {} } }, services: {
		usageLedger: { load: async () => records, subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); } },
		settings: { communication: { providerNames: labels }, customProviders: {} },
		communication: { models: { providers: () => [] } },
	} } as unknown as ScribeAiPlugin;
	const view = new UsageView({ contentEl: host } as unknown as WorkspaceLeaf, plugin);
	const dispose = () => { if (dialog) dialog.close(); else void view.onClose(); };
	flushSync(() => {
		if (modal) {
			dialog = openUsageModal(plugin, () => {});
			panel = dialog.contentEl;
		} else void view.onOpen();
	});
	t.after(() => { dispose(); host.remove(); });
	const click = (element: Element, shiftKey = false) => dispatchInDom(() => fireEvent.click(element, { shiftKey }));
	const cell = (title: string) => {
		const node = Array.from(panel.querySelectorAll<HTMLElement>('.scribe-usage-metric'))
			.find(metric => metric.querySelector('.scribe-usage-metric-title')?.textContent === title);
		assert.ok(node, title + ' is rendered');
		return node;
	};
	const value = (title: string) => cell(title).querySelector('.scribe-usage-metric-value')?.textContent;
	const chartTitle = () => panel.querySelector('.scribe-usage-bars-title')?.textContent;
	const trigger = (name: RegExp) => within(panel).getByRole('button', { name });
	return { panel, click, cell, value, chartTitle, trigger, page: within(document.body), dispose, listeners,
		notify: () => { for (const listener of listeners) listener(); } };
}

void test('usage page totals the ledger, switches the chart metric, collapses and filters by time, provider and model', async t => {
	const { click, cell, value, chartTitle, trigger, page, panel } = await openUsage(t, [
		entry(at(1), 9_999, { prompt: 5_000, cacheRead: 4_000 }),
		entry(at(2, 9), 20_000, { prompt: 10_000, cacheRead: 5_000 }),
		entry(at(2, 15), 5_000, { providerId: 'q', model: 'other' }),
		entry(at(3, 8), 7_000, { model: 'x' }),
	], { p: 'Renamed' });
	await closed('.scribe-usage-loading');
	assert.deepEqual([value('Total tokens'), value('Requests'), value('Peak day'), value('Cache hit rate')], ['41,999', '4', '25,000', '60.0%']);
	assert.equal(cell('Peak day').querySelector('.scribe-usage-metric-sub')?.textContent, '12/02/2026');
	assert.equal(panel.querySelectorAll('.scribe-usage-slot').length, 3);
	assert.equal(chartTitle(), 'Tokens · by day');

	click(within(panel).getByRole('tab', { name: /Requests/ }));
	assert.equal(chartTitle(), 'Requests · by day');
	assert.equal(within(panel).getByRole('tab', { name: /Requests/ }).getAttribute('aria-selected'), 'true');
	assert.equal(panel.querySelector('.scribe-usage-svg')?.getAttribute('data-metric'), 'requests');

	const collapse = trigger(/^Collapse the chart$/);
	click(collapse);
	assert.equal(Boolean(panel.querySelector('.scribe-usage-bars')), false);
	assert.equal(collapse.getAttribute('aria-expanded'), 'false');
	assert.equal(collapse.getAttribute('aria-label'), 'Expand the chart');
	click(within(panel).getByRole('button', { name: 'Expand the chart' }));
	assert.ok(panel.querySelector('.scribe-usage-bars'));

	// 快捷范围点选即生效：当天只剩一条记录，图表按小时分桶到当前时刻。
	click(trigger(/^Date range: All$/));
	const popover = page.getByRole('dialog', { name: 'Choose a time range' });
	assert.equal(within(popover).getByRole('button', { name: 'All', pressed: true }).getAttribute('aria-pressed'), 'true');
	click(within(popover).getByRole('button', { name: 'Today' }));
	await closed('[role="dialog"]');
	assert.equal(trigger(/^Date range: Today$/).getAttribute('aria-expanded'), 'false');
	assert.deepEqual([value('Total tokens'), value('Requests'), value('Peak day')], ['7,000', '1', '7,000']);
	assert.equal(panel.querySelectorAll('.scribe-usage-slot').length, 17);
	assert.equal(chartTitle(), 'Requests · by hour');

	// 自定义时刻：把开始时刻改成 9:00 并确定后，早于它的记录被排除；格式不对的时刻被退回并说明原因。
	click(trigger(/^Date range: Today$/));
	const custom = page.getByRole('dialog', { name: 'Choose a time range' });
	const start = within(custom).getByRole('textbox', { name: 'Start time' });
	dispatchInDom(() => fireEvent.change(start, { target: { value: '9:60' } }));
	dispatchInDom(() => fireEvent.keyDown(start, { key: 'Enter' }));
	assert.equal(within(custom).getByRole('alert').textContent, 'Use the 24-hour format HH:MM, for example 09:30.');
	assert.equal(start.getAttribute('aria-invalid'), 'true');
	dispatchInDom(() => fireEvent.change(start, { target: { value: '9:00' } }));
	dispatchInDom(() => fireEvent.keyDown(start, { key: 'Enter' }));
	assert.equal(Boolean(within(custom).queryByRole('alert')), false);
	assert.equal((start as HTMLInputElement).value, '09:00');
	click(within(custom).getByRole('button', { name: 'Apply' }));
	await closed('[role="dialog"]');
	assert.equal(trigger(/^Date range: 12\/03\/2026$/).textContent, '12/03/2026');
	assert.deepEqual([value('Total tokens'), value('Requests')], ['0', '0']);

	// 菜单里的请求数随时间范围变化；选供应商的子菜单里的模型后，指标只算这个模型。
	click(trigger(/^Provider and model/));
	let menu = page.getByRole('menu', { name: 'Choose a provider and model' });
	assert.match(within(menu).getByRole('menuitem', { name: /All providers/ }).textContent ?? '', /All providers0$/u);
	click(within(menu).getByRole('menuitem', { name: /^All providers/ }));
	await closed('[role="menu"]');
	click(trigger(/^Date range: 12\/03\/2026$/));
	click(within(page.getByRole('dialog', { name: 'Choose a time range' })).getByRole('button', { name: 'All' }));
	await closed('[role="dialog"]');
	click(trigger(/^Provider and model/));
	menu = page.getByRole('menu', { name: 'Choose a provider and model' });
	assert.match(within(menu).getByRole('menuitem', { name: /All providers/ }).textContent ?? '', /All providers4$/u);
	click(within(menu).getByRole('menuitem', { name: /^Renamed\s*3$/ }));
	const models = page.getAllByRole('menu').find(node => node.textContent?.includes('All models'));
	assert.ok(models, 'the provider submenu lists its models');
	click(within(models).getByRole('menuitem', { name: /^x\s*1$/ }));
	await closed('[role="menu"]');
	assert.equal(trigger(/^Provider and model: Renamed · x$/).textContent, 'Renamed · x');
	assert.deepEqual([value('Total tokens'), value('Requests'), value('Peak day')], ['7,000', '1', '7,000']);
	assert.equal(chartTitle(), 'Requests · by day');
});

void test('usage page switches to the heatmap after 30 days and narrows metrics to the selected days', async t => {
	const records = Array.from({ length: 40 }, (_, index) => entry(at(3, 10) - (39 - index) * 86_400_000, 1_000 * (index + 1)));
	const { click, value, chartTitle, trigger, panel, page } = await openUsage(t, records);
	await closed('.scribe-usage-loading');
	assert.equal(Boolean(panel.querySelector('.scribe-usage-bars')), false);
	const cells = Array.from(panel.querySelectorAll<SVGRectElement>('.scribe-usage-heat-cell'));
	assert.equal(cells.length, 40);
	assert.deepEqual([value('Total tokens'), value('Requests'), value('Peak day')], ['820,000', '40', '40,000']);
	assert.ok(page.getByRole('img', { name: 'Daily usage heatmap' }));
	const subtitle = () => panel.querySelector('.scribe-usage-heat-subtitle')?.textContent;
	assert.equal(subtitle(), 'Daily token use in the selected range. Darker cells mean more tokens.');
	click(within(panel).getByRole('tab', { name: /Peak day/ }));
	assert.equal(panel.querySelector('.scribe-usage-heat-cell[data-peak]')?.getAttribute('data-level'), '4');
	assert.equal(subtitle(), 'Daily token use in the selected range. The outlined cell is the peak day.');

	// 点选一天，再按住 Shift 点另一天：指标与摘要按选区统计，选区外的格子变暗。
	click(cells[10]!);
	assert.match(panel.querySelector('.scribe-usage-selection-badge')?.textContent ?? '', /1 days selected/u);
	assert.equal(value('Peak day'), '11,000');
	click(cells[14]!, true);
	assert.match(panel.querySelector('.scribe-usage-selection-badge')?.textContent ?? '', /5 days selected/u);
	assert.deepEqual([value('Total tokens'), value('Requests'), value('Peak day')], ['65,000', '5', '15,000']);
	assert.equal(panel.querySelectorAll('.scribe-usage-heat-cell[data-selected]').length, 5);
	assert.equal(panel.querySelectorAll('.scribe-usage-heat-cell[data-dimmed]').length, 35);
	assert.equal(panel.querySelector('.scribe-usage-stats')?.textContent, '65,000 tokens·5 requests·Peak 15,000·Cache hit rate —');

	// 选区不超过 30 天时可以转成柱状图：时间范围随之改成这段日期。
	click(within(panel).getByRole('button', { name: 'Show bars' }));
	assert.equal(Boolean(panel.querySelector('.scribe-usage-heat')), false);
	assert.equal(panel.querySelectorAll('.scribe-usage-slot').length, 5);
	assert.equal(chartTitle(), 'Daily peak trend · by day');
	assert.equal(value('Peak day'), '15,000');
	assert.match(trigger(/^Date range: /).textContent ?? '', / – /u);
});

void test('an oversized heatmap selection keeps the heatmap and shows the exact numbers on hover', async t => {
	const records = Array.from({ length: 40 }, (_, index) => entry(at(3, 10) - (39 - index) * 86_400_000, 1_000 * (index + 1)));
	// 一条没有拿到用量的记录：它计入请求数，提示里单独说明。
	records.push(entry(at(3, 11)));
	const { click, panel, notify } = await openUsage(t, records);
	await closed('.scribe-usage-loading');
	const cells = Array.from(panel.querySelectorAll<SVGRectElement>('.scribe-usage-heat-cell'));
	click(cells[0]!);
	click(cells[39]!, true);
	assert.match(panel.querySelector('.scribe-usage-selection-badge')?.textContent ?? '', /40 days selected/u);
	assert.equal(Boolean(within(panel).queryByRole('button', { name: 'Show bars' })), false);
	click(within(panel).getByRole('button', { name: 'Clear selection' }));
	assert.equal(Boolean(panel.querySelector('.scribe-usage-selection-badge')), false);
	assert.equal(panel.querySelector('.scribe-usage-hint')?.textContent, 'Shift-click to select consecutive days');

	// 数值悬停显示精确数字，没有拿到用量的请求单独说明；账本写入后页面随之更新。
	const values = Array.from(panel.querySelectorAll<HTMLElement>('.scribe-usage-metric-value'));
	const tokens = values[0]!;
	const tip = () => document.querySelector('.scribe-usage-tip');
	const pointer = (element: HTMLElement, type: 'pointerOver' | 'pointerOut') =>
		dispatchInDom(() => fireEvent[type](element, { pointerType: 'mouse', clientX: 40, clientY: 40 }));
	pointer(tokens, 'pointerOver');
	await tick();
	assert.equal(tip()?.textContent, 'Exact token totalTokens820,0001 requests reported no usage');
	pointer(tokens, 'pointerOut');
	await tick();
	assert.equal(Boolean(tip()), false);
	records.push(entry(at(3, 15), 123_456));
	notify();
	for (let i = 0; tokens.textContent !== compactTokens(943_456, 'en') && i < 50; i++) await tick();
	assert.deepEqual(values.map(node => node.textContent), ['943,456', '42', '163,456', '—']);
});

void test('the usage dialog owns the filters and releases the ledger subscription and popups on close', async t => {
	const { panel, click, trigger, page, dispose, listeners } = await openUsage(t, [], {}, true);
	await closed('.scribe-usage-loading');
	const dialog = page.getByRole('dialog', { name: 'Usage' });
	assert.equal(dialog.querySelector('.modal-title')?.textContent, '');
	assert.equal(panel.classList.contains('scribe-ui'), true);
	assert.equal(listeners.size, 1);
	click(trigger(/^Date range: All$/));
	assert.ok(page.getByRole('dialog', { name: 'Choose a time range' }), 'the date popover opens');
	dispose();
	assert.equal(listeners.size, 0);
	assert.equal(panel.classList.contains('scribe-ui'), false);
	assert.equal(page.queryByRole('dialog', { name: 'Choose a time range' }), null);
});
