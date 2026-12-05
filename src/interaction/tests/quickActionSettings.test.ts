import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { waitFor } from '@testing-library/react/pure';
import type ScribeAiPlugin from '../../main';
import type { QuickActionSettings, QuickEntry } from '../../orchestration/settings/quickActions';
import { testWindow } from '../../ui/tests/domWindow';
import { domWindow, layoutGrid, pointer } from '../../ui/tests/sortableDom';
import { mockModalHost } from './modalHost';

const dragCase = async (t: TestContext) => {
	mockModalHost(t);
	const { renderQuickActionSettings } = await import('../quickActions/settings');
	const document = testWindow.document as unknown as Document;
	const root = document.body.createDiv();
	const panel = root.createDiv();
	const settings = { providerModels: {}, quickActions: { enabled: true, limit: 4, entries: [
		{ id: 'a', kind: 'action', name: '改写', prompt: '改写 {}', visible: true },
		{ id: 'g', kind: 'group', name: '整理', visible: true, children: [
			{ id: 'g1', kind: 'action', name: '要点', prompt: '要点 {}', visible: true },
			{ id: 'g2', kind: 'action', name: '来源', prompt: '来源 {}', visible: true },
		] },
		{ id: 'b', kind: 'action', name: '总结', prompt: '总结 {}', visible: false },
	] } as QuickActionSettings };
	const listeners = new Set<() => void>();
	const plugin = {
		app: {},
		services: { settings, communication: { models: {} } },
		saveQuickActions: async (update: (current: QuickActionSettings) => void) => {
			update(settings.quickActions);
			for (const listener of listeners) listener();
		},
		subscribeSettings: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
	} as unknown as ScribeAiPlugin;
	const dispose = renderQuickActionSettings(panel, plugin);
	t.after(() => { dispose(); root.remove(); });
	const list = panel.querySelector<HTMLElement>('.scribe-quick-settings-list')!;
	const nested = () => list.querySelector<HTMLElement>('.scribe-quick-settings-children')!;
	const row = (id: string) => panel.querySelector<HTMLElement>(`[data-entry-id="${id}"]`)!;
	const grip = (id: string) => row(id).querySelector<HTMLElement>('.scribe-quick-drag')!;
	const layout = () => Array.from(list.children, (node) => (node as HTMLElement).dataset.entryId ?? 'children');
	const inner = () => Array.from(nested().children, (node) => (node as HTMLElement).dataset.entryId);
	const saved = (entries: QuickEntry[] = settings.quickActions.entries) => entries.flatMap((entry) =>
		entry.kind === 'group' ? [entry.id, entry.children.map(({ id }) => id).join('>')] : [entry.id]);
	// 嵌套累计矩形：行高 40、子列表高为子行之和，与真实布局一致；每次重建后重画。
	const heightOf = (element: HTMLElement): number => element.matches('.scribe-quick-settings-children')
		? Array.from(element.children).reduce((sum, node) => sum + heightOf(node as HTMLElement), 0) : 40;
	const paint = (container: HTMLElement, top = 0) => {
		let y = top;
		for (const node of Array.from(container.children) as HTMLElement[]) {
			const at = y, height = heightOf(node);
			Object.defineProperty(node, 'getBoundingClientRect', { configurable: true, value: () => new domWindow.DOMRect(0, at, 40, height) });
			if (node.matches('.scribe-quick-settings-children')) paint(node, at);
			y += height;
		}
		Object.defineProperty(container, 'getBoundingClientRect', { configurable: true, value: () => new domWindow.DOMRect(0, top, 40, y - top) });
	};
	const mid = (id: string) => { const bounds = row(id).getBoundingClientRect(); return bounds.top + bounds.height / 2; };
	const topOf = (id: string) => row(id).getBoundingClientRect().top;
	const drag = (id: string, y: number) => { pointer.down(grip(id), 10, mid(id)); pointer.move(10, y); };
	assert.deepEqual(layout(), ['a', 'g', 'b']);
	assert.ok(!grip('a').draggable && list.classList.contains('scribe-sortable'));
	paint(list);

	// 展开分组：子列表紧跟在分组行后面，自己也是一个拖动排序列表。
	panel.querySelector<HTMLElement>('[title="Expand or collapse group"]')!.click();
	assert.deepEqual(layout(), ['a', 'g', 'children', 'b']);
	assert.ok(nested().classList.contains('scribe-sortable'));
	assert.deepEqual(inner(), ['g1', 'g2']);
	paint(list);

	// 子列表内拖动：只调整组内顺序，顶层不动。
	drag('g2', topOf('g1') + 5);
	assert.deepEqual(inner(), ['g2', 'g1']);
	assert(nested().hasAttribute('data-sorting') && !list.hasAttribute('data-sorting'));
	pointer.up(10, topOf('g1') + 5);
	assert.deepEqual(saved(), ['a', 'g', 'g2>g1', 'b']);
	await new Promise(resolve => domWindow.setTimeout(resolve, 20));
	assert.ok(!nested().hasAttribute('data-sorting'));
	assert.deepEqual(layout(), ['a', 'g', 'children', 'b']);
	paint(list);

	// 顶层同层拖动：a 落到 g 与 b 之间，子列表留在 g 后面。
	drag('a', topOf('b') + 5);
	assert.deepEqual(layout(), ['g', 'children', 'a', 'b']);
	assert(list.hasAttribute('data-sorting'));
	pointer.up(10, topOf('b') + 5);
	assert.deepEqual(saved(), ['g', 'g2>g1', 'a', 'b']);
	await new Promise(resolve => domWindow.setTimeout(resolve, 20));
	assert.ok(!list.hasAttribute('data-sorting'));
	paint(list);

	// 展开的分组拖到列表外末尾：子列表随行一起移动；保存后浮层散去、焦点回到同一行的手柄。
	grip('g').focus();
	drag('g', list.getBoundingClientRect().bottom + 10);
	assert(list.hasAttribute('data-sorting'));
	pointer.up(10, list.getBoundingClientRect().bottom + 10);
	assert.deepEqual(saved(), ['a', 'b', 'g', 'g2>g1']);
	await new Promise(resolve => domWindow.setTimeout(resolve, 20));
	assert.ok(!list.hasAttribute('data-sorting'));
	assert.deepEqual(layout(), ['a', 'b', 'g', 'children']);
	assert.ok(list.querySelector('.scribe-sort-overlay') === null);
	assert.ok(document.activeElement === grip('g'), 'focus returns to the handle of the dragged group');
	paint(list);

	// 方向键换位沿用原入口，重建后焦点回到同一行的手柄。元素之间用严格相等比较，失败时不生成界面元素的差异。
	grip('b').dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
	assert.deepEqual(saved(), ['b', 'a', 'g', 'g2>g1']);
	assert.deepEqual(layout(), ['b', 'a', 'g', 'children']);
	assert.ok(document.activeElement === grip('b'), 'focus returns to the handle after moving with the arrow keys');
	paint(list);

	// 子行拖出到顶层：释放到指针所在的顶层落点，组内只剩其余成员。
	drag('g2', topOf('a') + 5);
	assert(nested().hasAttribute('data-sorting') && !list.hasAttribute('data-sorting'));
	pointer.up(10, topOf('a') + 5);
	assert.deepEqual(saved(), ['b', 'g2', 'a', 'g', 'g1']);
	await new Promise(resolve => domWindow.setTimeout(resolve, 20));
	assert.ok(!nested().hasAttribute('data-sorting'));
	assert.deepEqual(layout(), ['b', 'g2', 'a', 'g', 'children']);
	assert.deepEqual(inner(), ['g1']);
	paint(list);

	// 顶层行拖进展开的子列表：按子行中线落到组内指定位置。
	drag('a', topOf('g1') + 5);
	assert(list.hasAttribute('data-sorting') && !nested().hasAttribute('data-sorting'));
	pointer.up(10, topOf('g1') + 5);
	assert.deepEqual(saved(), ['b', 'g2', 'g', 'a>g1']);
	await new Promise(resolve => domWindow.setTimeout(resolve, 20));
	assert.ok(!list.hasAttribute('data-sorting'));
	assert.deepEqual(inner(), ['a', 'g1']);
	paint(list);

	// 停在折叠组行中段：拖入该组追加到末尾，并自动展开看到结果。
	panel.querySelector<HTMLElement>('[title="Expand or collapse group"]')!.click();
	assert.deepEqual(layout(), ['b', 'g2', 'g']);
	paint(list);
	drag('g2', mid('g'));
	assert(row('g').hasAttribute('data-drop-inside'));
	pointer.up(10, mid('g'));
	assert.deepEqual(saved(), ['b', 'g', 'a>g1>g2']);
	await new Promise(resolve => domWindow.setTimeout(resolve, 20));
	assert.ok(!list.hasAttribute('data-sorting'));
	assert.deepEqual(layout(), ['b', 'g', 'children']);
	assert.deepEqual(inner(), ['a', 'g1', 'g2']);
	assert(!row('g').hasAttribute('data-drop-inside'));
	paint(list);

	// 卸载：取消订阅，顶层与子列表都不再参与排序。
	const before = saved();
	dispose();
	assert.ok(!list.classList.contains('scribe-sortable') && !nested().classList.contains('scribe-sortable'));
	pointer.down(grip('b'), 10, mid('b'));
	pointer.move(10, mid('g'));
	pointer.up(10, mid('g'));
	assert.deepEqual(layout(), ['b', 'g', 'children']);
	assert.deepEqual(saved(), before);
	assert.equal(listeners.size, 0);
};

const limitCase = async (t: TestContext) => {
	mockModalHost(t);
	const { renderQuickActionSettings } = await import('../quickActions/settings');
	const document = testWindow.document as unknown as Document;
	const root = document.body.createDiv();
	const panel = root.createDiv();
	const settings = { providerModels: {}, quickActions: { enabled: true, limit: 4, entries: [
		{ id: 'x', kind: 'action', name: '外层操作', prompt: 'x {}', visible: true },
		{ id: 'l1', kind: 'group', name: '一层', visible: true, children: [
			{ id: 'l2', kind: 'group', name: '二层', visible: true, children: [
				{ id: 'l3', kind: 'group', name: '三层', visible: true, children: [
					{ id: 'y', kind: 'action', name: '深层操作', prompt: 'y {}', visible: true },
				] },
			] },
		] },
		{ id: 'm1', kind: 'group', name: '另一组', visible: true, children: [
			{ id: 'm2', kind: 'group', name: '另二层', visible: true, children: [] },
		] },
	] } as QuickActionSettings };
	const listeners = new Set<() => void>();
	const plugin = {
		app: {},
		services: { settings, communication: { models: {} } },
		saveQuickActions: async (update: (current: QuickActionSettings) => void) => {
			update(settings.quickActions);
			for (const listener of listeners) listener();
		},
		subscribeSettings: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
	} as unknown as ScribeAiPlugin;
	t.after(layoutGrid());
	const dispose = renderQuickActionSettings(panel, plugin);
	t.after(() => { dispose(); root.remove(); });
	const list = panel.querySelector<HTMLElement>('.scribe-quick-settings-list')!;
	const row = (id: string) => panel.querySelector<HTMLElement>(`[data-entry-id="${id}"]`)!;
	const grip = (id: string) => row(id).querySelector<HTMLElement>('.scribe-quick-drag')!;
	const region = (owner: string) => panel.querySelector<HTMLElement>(`.scribe-quick-settings-children[data-owner-id="${owner}"]`)!;
	const saved = (entries: QuickEntry[] = settings.quickActions.entries) => entries.flatMap((entry) =>
		entry.kind === 'group' ? [entry.id, entry.children.map(({ id }) => id).join('>')] : [entry.id]);
	const notices = () => Array.from(document.querySelectorAll('.notice'), node => node.textContent);
	const rect = (element: HTMLElement, top: number, height = 40) => Object.defineProperty(element, 'getBoundingClientRect', {
		configurable: true, value: () => new domWindow.DOMRect(0, top, 40, height),
	});
	for (const id of ['l1', 'l2', 'l3', 'm1']) row(id).querySelector<HTMLElement>('[title="Expand or collapse group"]')!.click();
	rect(row('x'), 0); rect(row('l1'), 40); rect(region('l1'), 80, 120);
	rect(row('l2'), 80); rect(region('l2'), 120, 80);
	rect(row('l3'), 120); rect(region('l3'), 160); rect(row('y'), 160);
	rect(row('m1'), 200); rect(region('m1'), 240); rect(row('m2'), 240);
	const before = saved();

	// 拖入自身子树：拒绝并提示，数据与画面保持原状。
	pointer.down(grip('l1'), 10, 60);
	pointer.move(10, 95);
	pointer.up(10, 95);
	assert.match(notices().at(-1) ?? '', /own subtree/u);
	assert.deepEqual(saved(), before);
	assert.deepEqual(Array.from(list.children, node => (node as HTMLElement).dataset.entryId ?? 'children'), ['x', 'l1', 'children', 'm1', 'children']);

	// 超过三层嵌套：把二层组拖进另一支的三层位置，拒绝并提示。
	pointer.down(grip('l2'), 10, 100);
	pointer.move(10, 260);
	pointer.up(10, 260);
	assert.match(notices().at(-1) ?? '', /three levels/u);
	assert.deepEqual(saved(), before);

	// 深层操作拖出到顶层不受深度限制。
	pointer.down(grip('y'), 10, 180);
	pointer.move(10, -50);
	pointer.up(10, -50);
	assert.deepEqual(saved(), ['y', 'x', 'l1', 'l2', 'm1', 'm2']);
};

const deleteCase = async (t: TestContext) => {
	mockModalHost(t);
	const { renderQuickActionSettings } = await import('../quickActions/settings');
	const document = testWindow.document as unknown as Document;
	const root = document.body.createDiv();
	const panel = root.createDiv();
	const settings = { providerModels: {}, quickActions: { enabled: true, limit: 4, entries: [
		{ id: 'a', kind: 'action', name: '改写', prompt: '改写 {}', visible: true },
		{ id: 'g', kind: 'group', name: '整理', visible: true, children: [
			{ id: 'g1', kind: 'action', name: '要点', prompt: '要点 {}', visible: true },
		] },
		{ id: 'h', kind: 'group', name: '嵌套', visible: true, children: [
			{ id: 'h1', kind: 'action', name: '外层', prompt: '外层 {}', visible: true },
			{ id: 'h2', kind: 'group', name: '内层', visible: true, children: [
				{ id: 'h3', kind: 'action', name: '深层', prompt: '深层 {}', visible: true },
			] },
		] },
	] } as QuickActionSettings };
	const listeners = new Set<() => void>();
	const modalHost = document.body.createDiv();
	const plugin = {
		app: { modalHost, scope: {} },
		services: { settings, communication: { models: {} } },
		saveQuickActions: async (update: (current: QuickActionSettings) => void) => {
			update(settings.quickActions);
			for (const listener of listeners) listener();
		},
		subscribeSettings: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
	} as unknown as ScribeAiPlugin;
	const dispose = renderQuickActionSettings(panel, plugin);
	t.after(() => { dispose(); root.remove(); modalHost.remove(); });
	const trash = (id: string) => panel.querySelector<HTMLElement>(`[data-entry-id="${id}"] [title="Delete action"]`)!;
	const dialog = () => modalHost.querySelector<HTMLElement>('[role="dialog"]');
	const button = (label: string) => Array.from(dialog()!.querySelectorAll('button')).find(node => node.textContent === label);
	const saved = (entries: QuickEntry[] = settings.quickActions.entries) => entries.flatMap((entry) =>
		entry.kind === 'group' ? [entry.id, entry.children.map(({ id }) => id).join('>')] : [entry.id]);

	// 释放：组成员回到上一级的原位置，弹窗说明两种去向。
	trash('g').click();
	assert(dialog());
	assert.match(dialog()!.textContent ?? '', /Release members to the parent level/u);
	assert(button('Release members') && button('Delete together') && button('Cancel'));
	button('Release members')!.click();
	await waitFor(() => assert.deepEqual(saved(), ['a', 'g1', 'h', 'h1>h2']));
	assert(!dialog());

	// 一起删除：嵌套子组连同整棵子树移除。
	trash('h').click();
	button('Delete together')!.click();
	await waitFor(() => assert.deepEqual(saved(), ['a', 'g1']));
	assert(!dialog());

	// 普通操作仍只有单个删除按钮；取消不改数据。
	trash('a').click();
	assert(!button('Release members') && button('Delete'));
	assert.doesNotMatch(dialog()!.textContent ?? '', /Release members to the parent level/u);
	button('Cancel')!.click();
	assert(!dialog());
	assert.deepEqual(saved(), ['a', 'g1']);
};

// 三个用例共用同一个测试窗口与原型补丁，串行执行避免互相干扰。
void test('quick action settings list', async t => {
	await t.test('reorder by dragging within a level and across levels, an expanded group travels with its children, and arrow keys still work', dragCase);
	await t.test('cross-level drag rejects moving a group into its own subtree or past three nesting levels', limitCase);
	await t.test('deleting a group offers releasing its members or deleting them with the group', deleteCase);
});
