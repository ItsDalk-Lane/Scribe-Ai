import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { Keymap } from 'obsidian';
import { center, domWindow, frame, layoutGrid, pointer } from '../tests/sortableDom';

const document = domWindow.document;
const styleOf = (row: Element) => (row as HTMLElement).style;
const nextTurn = () => new Promise<void>((resolve) => { domWindow.setTimeout(() => resolve()); });
const empty = (element: Element) => assert(element.querySelector('.scribe-sort-overlay, .scribe-sort-source') === null);
/** 没有行还带着钉住、等待隐藏的标记或让位偏移。 */
const clean = (list: Element) => Array.from(list.children).every((row) => !row.classList.contains('scribe-sort-pinned')
	&& !row.classList.contains('scribe-sort-waiting') && !styleOf(row).getPropertyValue('--scribe-sort-x') && !styleOf(row).getPropertyValue('--scribe-sort-y'));
/** 一行当前被钉在的纵向偏移；没有偏移时为空串。 */
const offset = (row: Element) => styleOf(row).getPropertyValue('--scribe-sort-y');
/** 这一行让过位。拖动进行中偏移是设下去就撤掉的，同步检查只能看到这个标记。 */
const shifted = (row: Element) => row.classList.contains('scribe-sort-shift');
const idOf = (node: Element) => (node as HTMLElement).dataset.id;
const activeIs = (element: Element, what: string) => assert.ok(document.activeElement === element, what);

// 作用域栈替身：只记按键处理函数，由测试在需要时派发。
function mockHost(t: test.TestContext, scoped: boolean) {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:sortable-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:sortable-host' ? { format: 'commonjs', shortCircuit: true, source: scoped ? `
			exports.Scope = class {
				keys = new Map();
				register(_modifiers, key, handler) { this.keys.set(key, handler); return key; }
				unregister(key) { this.keys.delete(key); }
				handle(event) { return this.keys.get(event.key)?.(event); }
			};` : 'exports.Scope = class {};' } : next(url, context),
	});
	t.after(() => mock.deregister());
}

function rowsOf(list: HTMLElement, names: string[]) {
	for (const name of names) {
		const row = list.createDiv({ cls: 'row' });
		row.dataset.id = name;
		row.createEl('button', { cls: 'handle' });
	}
	return Array.from(list.children) as HTMLElement[];
}

void test('a dragged row floats and follows the pointer while the others make room, and only a real move is reported', async t => {
	mockHost(t, true);
	const { makeSortable } = await import('./sortable');
	layoutGrid();
	const scopes: { handle(event: KeyboardEvent): unknown }[] = [];
	const keymap = {
		pushScope: (scope: unknown) => { scopes.push(scope as (typeof scopes)[number]); },
		popScope: (scope: unknown) => { assert.equal(scopes.pop(), scope); },
	} as unknown as Keymap;
	const escape = () => scopes.at(-1)?.handle(new domWindow.KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));

	const list = document.body.createDiv();
	const clicks: string[] = [];
	for (const row of rowsOf(list, ['a', 'b', 'c', 'd'])) {
		row.createSpan({ text: row.dataset.id });
		row.querySelector('button')!.addEventListener('click', () => { clicks.push(row.dataset.id ?? ''); });
	}
	t.after(() => list.remove());
	const order = () => Array.from(list.children, idOf);
	const handle = (id: string) => list.querySelector<HTMLElement>(`[data-id="${id}"] .handle`)!;
	const moves: string[][] = [];
	const dispose = makeSortable(list, { item: '.row', handle: '.handle', keymap,
		onReorder: (moved, target) => { moves.push([moved.dataset.id ?? '', target.dataset.id ?? '']); } });
	assert(list.classList.contains('scribe-sortable') && list.dataset.sortHole === 'ghost');

	// 移动不足阈值不算拖动，松手后一切照旧。
	pointer.down(handle('a'), 10, center(0));
	pointer.move(10, center(0) + 2);
	assert(!list.hasAttribute('data-sorting'));
	assert.equal(scopes.length, 0);
	pointer.up(10, center(0) + 2);
	assert.deepEqual(order(), ['a', 'b', 'c', 'd']);

	handle('a').focus();
	pointer.down(handle('a'), 10, center(0));
	pointer.move(10, center(2) + 20);
	assert(list.hasAttribute('data-sorting'));
	assert.deepEqual(order(), ['b', 'c', 'a', 'd']);
	assert.equal(scopes.length, 1);
	const floating = handle('a').closest<HTMLElement>('.row')!;
	assert(floating.classList.contains('scribe-sort-source'));
	const overlay = floating.querySelector<HTMLElement>('.scribe-sort-overlay');
	const clone = overlay?.firstElementChild;
	assert(overlay && clone instanceof domWindow.HTMLElement && clone.classList.contains('row'));
	assert(!clone.classList.contains('scribe-sort-source'));
	assert(clone.getAttribute('aria-hidden') === 'true' && clone.querySelector('.scribe-sort-overlay') === null);
	// 只有让位的行带让位标记；被拖的行里挂着以视口为参照的副本，不能带变换。
	assert.deepEqual(Array.from(list.children).filter((row) => row !== floating).map(shifted), [true, true, false]);
	assert(!shifted(floating));
	// 越过中线回到原位时不改动顺序；越过末尾一行时排到最后。
	pointer.move(10, center(0));
	assert.deepEqual(order(), ['a', 'b', 'c', 'd']);
	pointer.move(10, center(3) + 15);
	assert.deepEqual(order(), ['b', 'c', 'd', 'a']);
	// 松手：恢复原顺序并等调用方重排，期间画面钉在松手时的样子。
	pointer.up(10, center(3) + 15);
	assert.deepEqual(moves, [['a', 'd']]);
	assert.deepEqual(order(), ['a', 'b', 'c', 'd']);
	assert.equal(scopes.length, 0);
	assert(list.hasAttribute('data-sorting'));
	assert(floating.classList.contains('scribe-sort-waiting') && floating.querySelector('.scribe-sort-overlay') === overlay);
	assert(Array.from(list.children).filter((row) => row !== floating)
		.every((row) => offset(row) !== '' && row.classList.contains('scribe-sort-pinned')));
	// 拖动后鼠标带出的那一下点击不当作点击手柄；键盘触发的那一下和下一次按下之后的点击照常。
	const mouseClick = (element: Element) => element.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
	mouseClick(handle('a'));
	assert.deepEqual(clicks, []);
	handle('a').click();
	assert.deepEqual(clicks, ['a']);
	pointer.down(handle('a'), 10, center(0));
	pointer.up(10, center(0));
	mouseClick(handle('a'));
	assert.deepEqual(clicks, ['a', 'a']);

	// 与换位无关的重绘不动画面；顺序真正更新后才落位并清干净，焦点回到手柄。
	const note = list.createEl('p');
	await nextTurn();
	assert(list.hasAttribute('data-sorting'));
	note.remove();
	list.append(...Array.from(list.children).filter((row) => row !== floating), floating);
	await nextTurn();
	assert(!list.hasAttribute('data-sorting') && clean(list));
	empty(list);
	activeIs(handle('a'), 'focus returns to the handle of the dragged row');

	// 向上拖：落点是它将排到其后的那一行。
	pointer.down(handle('d'), 10, center(2));
	pointer.move(10, center(0) - 5);
	assert.deepEqual(order(), ['d', 'b', 'c', 'a']);
	pointer.up(10, center(0) - 5);
	assert.deepEqual(moves, [['a', 'd'], ['d', 'b']]);
	list.prepend(handle('d').closest('.row')!);
	await nextTurn();
	assert(!list.hasAttribute('data-sorting') && clean(list));
	empty(list);

	// 拖回原位不通知调用方。
	pointer.down(handle('b'), 10, center(1));
	pointer.move(10, center(3) + 10);
	assert.deepEqual(order(), ['d', 'c', 'a', 'b']);
	pointer.move(10, center(0) + 5);
	pointer.up(10, center(0) + 5);
	assert.deepEqual(order(), ['d', 'b', 'c', 'a']);
	assert.deepEqual(moves, [['a', 'd'], ['d', 'b']]);
	await nextTurn();
	assert(!list.hasAttribute('data-sorting') && clean(list));
	empty(list);

	// Esc 经宿主键盘栈取消拖动，作用域随之弹出；取消后指针仍在移动也不重新开始。
	pointer.down(handle('a'), 10, center(3));
	pointer.move(10, center(0) - 5);
	assert.deepEqual(order(), ['a', 'd', 'b', 'c']);
	assert.equal(escape(), false);
	assert.deepEqual(order(), ['d', 'b', 'c', 'a']);
	assert.equal(scopes.length, 0);
	assert(!list.hasAttribute('data-sorting'));
	assert.deepEqual(moves, [['a', 'd'], ['d', 'b']]);
	pointer.move(10, center(2));
	pointer.up(10, center(2));
	assert(!list.hasAttribute('data-sorting'));
	await nextTurn();
	assert(clean(list), list.outerHTML);
	empty(list);

	dispose();
	assert(!list.classList.contains('scribe-sortable') && list.dataset.sortHole === undefined);
});

void test('without a host keymap Escape is taken on the window, and disabled handles, other buttons, row bodies and single rows never start', async t => {
	mockHost(t, false);
	const { makeSortable } = await import('./sortable');
	layoutGrid();
	const list = document.body.createDiv();
	rowsOf(list, ['a', 'b', 'c']);
	t.after(() => list.remove());
	const order = () => Array.from(list.children, idOf);
	const handle = (index: number) => list.children[index]!.querySelector('button')!;
	const moves: string[] = [];
	makeSortable(list, { item: '.row', handle: '.handle',
		onReorder: (moved, target) => { moves.push((moved.dataset.id ?? '') + '>' + (target.dataset.id ?? '')); } });
	const keydown = () => domWindow.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
	const reached: string[] = [];
	const listen = (event: KeyboardEvent) => { if (!event.defaultPrevented) reached.push(event.key); };
	domWindow.addEventListener('keydown', listen);
	t.after(() => domWindow.removeEventListener('keydown', listen));

	pointer.down(handle(0), 10, center(0));
	pointer.move(10, center(2) + 10);
	assert.deepEqual(order(), ['b', 'c', 'a']);
	keydown();
	assert.deepEqual(reached, []);
	assert.deepEqual(order(), ['a', 'b', 'c']);
	pointer.up(10, center(2) + 10);
	keydown();
	assert.deepEqual(reached, ['Escape']);
	await nextTurn();

	// 禁用的手柄、鼠标右键、点在行身、只剩一行：都不开始。
	handle(0).disabled = true;
	pointer.down(handle(0), 10, center(0));
	pointer.move(10, center(2) + 10);
	assert.deepEqual(order(), ['a', 'b', 'c']);
	handle(0).disabled = false;
	pointer.up(10, center(2) + 10);
	handle(0).setAttribute('aria-disabled', 'true');
	pointer.down(handle(0), 10, center(0));
	pointer.move(10, center(2) + 10);
	assert.deepEqual(order(), ['a', 'b', 'c']);
	pointer.up(10, center(2) + 10);
	handle(0).removeAttribute('aria-disabled');
	pointer.down(handle(0), 10, center(0), 2);
	pointer.move(10, center(2) + 10);
	assert.deepEqual(order(), ['a', 'b', 'c']);
	pointer.up(10, center(2) + 10);
	pointer.down(list.children[1]!, 10, center(1));
	pointer.move(10, center(0));
	assert.deepEqual(order(), ['a', 'b', 'c']);
	pointer.up(10, center(0));
	list.children[2]!.remove();
	list.children[1]!.remove();
	pointer.down(handle(0), 10, center(0));
	pointer.move(10, center(2) + 10);
	pointer.up(10, center(2) + 10);
	assert(!list.hasAttribute('data-sorting'));
	assert.deepEqual(moves, []);
});

void test('nested lists, trailing blocks, end sentinels and horizontal chips each stay in their own lane', async t => {
	mockHost(t, false);
	const { makeSortable } = await import('./sortable');
	const moves: string[] = [];
	const report = (moved: HTMLElement, target: HTMLElement) => { moves.push((moved.dataset.id ?? '') + '>' + (target.dataset.id ?? '')); };

	// 外层：展开的子列表是紧跟其后的附属块，随行移动；末尾的添加按钮留在末尾。
	layoutGrid();
	const outer = document.body.createDiv();
	const [group, plain, last] = rowsOf(outer, ['group', 'plain', 'last']);
	assert(group && plain && last);
	const tail = document.body.createDiv({ cls: 'tail' });
	rowsOf(tail, ['innerA', 'innerB']);
	outer.insertBefore(tail, plain);
	outer.createEl('button', { cls: 'add' });
	const end = outer.lastElementChild!;
	t.after(() => outer.remove());
	makeSortable(outer, { item: '.row', handle: '.handle', tail: '.tail', end: '.add', onReorder: report });
	makeSortable(tail, { item: '.row', handle: '.handle', onReorder: report });
	const layout = () => Array.from(outer.children, (node) => idOf(node) ?? (node === tail ? 'tail' : 'add'));

	// 在内层手柄按下只由内层实例处理。
	pointer.down(tail.children[0]!.querySelector('button')!, 10, center(0));
	pointer.move(10, center(1) + 10);
	assert.deepEqual(layout(), ['group', 'tail', 'plain', 'last', 'add']);
	assert.deepEqual(Array.from(tail.children, idOf), ['innerB', 'innerA']);
	pointer.up(10, center(1) + 10);
	assert.deepEqual(moves, ['innerA>innerB']);
	tail.replaceChildren(...Array.from(tail.children).reverse());
	await nextTurn();
	assert(!tail.hasAttribute('data-sorting') && clean(tail));
	empty(tail);

	// 外层：其余行按中线让位，添加按钮始终在末尾，拖回原位不通知。保存未完成就开始下一次拖动时，上一轮先收场。
	pointer.down(last.querySelector('button')!, 10, center(2));
	pointer.move(10, center(0) - 5);
	assert.deepEqual(layout(), ['last', 'group', 'tail', 'plain', 'add']);
	// 附属块跟着分组行一起让位，添加按钮不动。
	assert(shifted(tail) && !shifted(end));
	pointer.move(10, center(2) + 20);
	pointer.move(10, center(4) + 20);
	assert.deepEqual(layout(), ['group', 'tail', 'plain', 'last', 'add']);
	pointer.up(10, center(4) + 20);
	assert.deepEqual(moves, ['innerA>innerB']);
	// 分组行被拖动时带上子列表。
	pointer.down(group.querySelector('button')!, 10, center(0));
	pointer.move(10, center(2) + 20);
	assert.deepEqual(layout(), ['plain', 'group', 'tail', 'last', 'add']);
	pointer.up(10, center(2) + 20);
	assert.deepEqual(moves, ['innerA>innerB', 'group>plain']);
	outer.replaceChildren(plain, group, tail, last, end);
	await nextTurn();
	assert.deepEqual(layout(), ['plain', 'group', 'tail', 'last', 'add']);
	assert(!outer.hasAttribute('data-sorting') && clean(outer) && clean(tail));
	empty(outer);

	// 横向：单行按左右判断，空位整枚不可见，添加按钮留在末尾。
	layoutGrid('x');
	const chips = document.body.createDiv();
	const items = ['off', 'low', 'mid', 'high'].map((name) => {
		const chip = chips.createSpan({ cls: 'chip' });
		chip.dataset.id = name;
		chip.createEl('button', { cls: 'grip' });
		return chip;
	});
	chips.createEl('button', { cls: 'add' });
	t.after(() => chips.remove());
	const chipMoves: string[] = [];
	makeSortable(chips, { item: '.chip', handle: '.grip', axis: 'x', hole: 'hidden', end: '.add',
		onReorder: (moved, target) => { chipMoves.push((moved.dataset.id ?? '') + '>' + (target.dataset.id ?? '')); } });
	assert(chips.dataset.sortHole === 'hidden');
	const chipLayout = () => Array.from(chips.children, (node) => idOf(node) ?? 'add');
	pointer.down(items[3]!.querySelector('button')!, center(3), 10);
	pointer.move(center(0) - 5, 10);
	assert.deepEqual(chipLayout(), ['high', 'off', 'low', 'mid', 'add']);
	pointer.move(center(4) + 30, 10);
	assert.deepEqual(chipLayout(), ['off', 'low', 'mid', 'high', 'add']);
	pointer.up(center(4) + 30, 10);
	assert.deepEqual(chipMoves, []);
	await nextTurn();
	pointer.down(items[0]!.querySelector('button')!, center(0), 10);
	pointer.move(center(2) + 10, 10);
	pointer.up(center(2) + 10, 10);
	assert.deepEqual(chipMoves, ['off>mid']);
	chips.replaceChildren(items[1]!, items[2]!, items[0]!, items[3]!, chips.lastElementChild!);
	await nextTurn();
	assert.deepEqual(chipLayout(), ['low', 'mid', 'off', 'high', 'add']);
	assert(!chips.hasAttribute('data-sorting'), chips.outerHTML);
	assert(clean(chips), chips.outerHTML);
	empty(chips);
});

void test('a rebuilt list lands the float on the new row and returns focus to it, a missing repaint times out in place, and unloading mid-drag cancels quietly', async t => {
	mockHost(t, false);
	const { makeSortable } = await import('./sortable');
	layoutGrid();
	const list = document.body.createDiv();
	rowsOf(list, ['a', 'b', 'c']);
	t.after(() => list.remove());
	const order = () => Array.from(list.children, idOf);
	const handle = (id: string) => list.querySelector<HTMLElement>(`[data-id="${id}"] .handle`)!;
	let reported = 0;
	const dispose = makeSortable(list, { item: '.row', handle: '.handle', onReorder: () => {
		reported++;
		list.replaceChildren();
		rowsOf(list, ['b', 'c', 'a']);
	} });
	handle('a').focus();
	pointer.down(handle('a'), 10, center(0));
	pointer.move(10, center(2) + 20);
	pointer.up(10, center(2) + 20);
	assert.deepEqual(order(), ['b', 'c', 'a']);
	await nextTurn();
	assert.equal(reported, 1);
	assert(!list.hasAttribute('data-sorting') && clean(list));
	empty(list);
	activeIs(handle('a'), 'focus follows the dragged row into the rebuilt list');

	// 调用方迟迟不重排：超时后各行回到原位，只通知一次。
	const other = document.body.createDiv();
	rowsOf(other, ['x', 'y', 'z']);
	t.after(() => other.remove());
	let silent = 0;
	makeSortable(other, { item: '.row', handle: '.handle', onReorder: () => { silent++; } });
	pointer.down(other.children[0]!.querySelector('button')!, 10, center(0));
	pointer.move(10, center(2) + 20);
	pointer.up(10, center(2) + 20);
	assert.equal(silent, 1);
	assert(other.hasAttribute('data-sorting'));
	await new Promise<void>((resolve) => { domWindow.setTimeout(() => resolve(), 480); });
	assert(!other.hasAttribute('data-sorting') && clean(other));
	empty(other);

	// 拖动途中卸载：不通知、不留状态，之后不再响应。
	pointer.down(handle('b'), 10, center(0));
	pointer.move(10, center(2) + 20);
	assert(list.hasAttribute('data-sorting'));
	dispose();
	assert(!list.hasAttribute('data-sorting') && clean(list));
	empty(list);
	pointer.up(10, center(2) + 20);
	assert.equal(reported, 1);
	pointer.down(handle('b'), 10, center(0));
	pointer.move(10, center(2) + 20);
	assert.deepEqual(order(), ['b', 'c', 'a']);
	pointer.up(10, center(2) + 20);
	assert.equal(reported, 1);

	// 拖动途中整个列表被移除：安静收场。
	const gone = document.body.createDiv();
	rowsOf(gone, ['x', 'y']);
	let late = 0;
	const disposeGone = makeSortable(gone, { item: '.row', handle: '.handle', onReorder: () => { late++; } });
	pointer.down(gone.children[0]!.querySelector('button')!, 10, center(0));
	pointer.move(10, center(1) + 20);
	gone.remove();
	await frame();
	await nextTurn();
	assert.equal(late, 0);
	pointer.up(10, center(1) + 20);
	assert(!gone.hasAttribute('data-sorting'));
	empty(gone);
	disposeGone();
});

void test('dragging past the edge of a scrolling list scrolls it without further pointer movement', async t => {
	mockHost(t, false);
	const { makeSortable } = await import('./sortable');
	layoutGrid();
	const scroller = document.body.createDiv();
	const list = scroller.createDiv();
	rowsOf(list, ['a', 'b', 'c']);
	t.after(() => scroller.remove());
	scroller.getBoundingClientRect = () => new domWindow.DOMRect(0, 0, 200, 200);
	Object.defineProperty(scroller, 'scrollHeight', { value: 400, configurable: true });
	Object.defineProperty(scroller, 'clientHeight', { value: 80, configurable: true });
	const computed = domWindow.getComputedStyle.bind(domWindow);
	const overflowOf = (element: Element) => element === scroller ? { ...computed(element), overflowY: 'auto' } : computed(element);
	domWindow.getComputedStyle = overflowOf;
	t.after(() => { domWindow.getComputedStyle = computed; });
	makeSortable(list, { item: '.row', handle: '.handle', onReorder: () => {} });
	pointer.down(list.children[0]!.querySelector('button')!, 10, center(0));
	pointer.move(10, 190);
	await frame();
	await frame();
	const scrolled = scroller.scrollTop;
	assert(scrolled > 0);
	pointer.move(10, 100);
	await frame();
	await frame();
	assert.equal(scroller.scrollTop, scrolled);
	pointer.up(10, 100);
});
