import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import type ScribeAiPlugin from '../../main';
import type { ScribeSettings } from '../../types';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { testWindow } from '../../ui/tests/domWindow';
import { registerSmoothCaret } from '../smoothCaret';

const document = testWindow.document as unknown as Document;
const CHAR = 8;
const LINE = 20;
const TONE = 'rgb(12, 34, 56)';
const zero = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
const rect = (left: number, top: number, width: number, height: number) =>
	({ ...zero, left, top, width, height, right: left + width, bottom: top + height });

interface Options { cls?: string; text?: string; attr?: Record<string, string> }

/**
 * happy-dom 不做布局：这里给一套确定的假布局。每个字符 8px 宽，每行 20px 高，
 * 输入框镜像每 10 个字换行。measurable 置 false 模拟重绘瞬间量不到位置。
 * 补丁装在文件级，拆卸排在所有用例的清理之后：覆盖层自己也要用这些宿主助手。
 */
const layout = { measurable: true, line: rect(50, 100, 200, LINE), field: rect(200, 300, 320, 96), mirror: rect(-9999, 0, 320, 400) };
const element = testWindow.Element.prototype as unknown as Record<string, unknown>;
const rangeProto = testWindow.Range.prototype as unknown as Record<string, unknown>;
const host = testWindow as unknown as Record<string, unknown>;
const saved = {
	box: element.getBoundingClientRect, rects: element.getClientRects, rangeRects: rangeProto.getClientRects,
	computed: host.getComputedStyle, createDiv: element.createDiv,
	createSpan: element.createSpan, toggleClass: element.toggleClass,
};
const computed = testWindow.getComputedStyle.bind(testWindow);
const overrides: Record<string, string> = { color: TONE, lineHeight: LINE + 'px', paddingLeft: '4px' };
host.getComputedStyle = (target: Parameters<typeof computed>[0]) => new Proxy(computed(target), {
	get: (style, key): unknown => typeof key === 'string' && key in overrides ? overrides[key] : Reflect.get(style, key),
});
element.getBoundingClientRect = function (this: Element) {
	if (this.classList.contains('scribe-caret-mirror')) return layout.mirror;
	if (this.classList.contains('cm-line')) return layout.measurable ? layout.line : zero;
	if (this.tagName === 'TEXTAREA') return layout.field;
	return zero;
};
element.getClientRects = function (this: Element) {
	if (!layout.measurable || !this.parentElement?.classList.contains('scribe-caret-mirror')) return [];
	const count = this.previousSibling?.textContent?.length ?? 0;
	return [rect(layout.mirror.left + (count % 10) * CHAR, layout.mirror.top + Math.floor(count / 10) * LINE, CHAR, LINE)];
};
rangeProto.getClientRects = function (this: Range) {
	if (!layout.measurable || this.startContainer.nodeType !== 3) return [];
	return [rect(layout.line.left + this.startOffset * CHAR, layout.line.top, CHAR, LINE)];
};
const append = (parent: Element, tag: string, options?: Options) => {
	const node = parent.ownerDocument.createElementNS(parent.namespaceURI, tag);
	if (options?.cls) node.className = options.cls;
	if (options?.text !== undefined) node.textContent = options.text;
	for (const [key, value] of Object.entries(options?.attr ?? {})) node.setAttribute(key, value);
	return parent.appendChild(node);
};
element.createDiv = function (this: Element, options?: Options) { return append(this, 'div', options); };
element.createSpan = function (this: Element, options?: Options) { return append(this, 'span', options); };
element.toggleClass = function (this: Element, name: string, value: boolean) { this.classList.toggle(name, value); };
after(() => {
	element.getBoundingClientRect = saved.box;
	element.getClientRects = saved.rects;
	rangeProto.getClientRects = saved.rangeRects;
	host.getComputedStyle = saved.computed;
	for (const key of ['createDiv', 'createSpan', 'toggleClass'] as const) {
		if (saved[key]) element[key] = saved[key];
		else delete element[key];
	}
});

function fixture(t: TestContext, smoothCaret = true) {
	layout.measurable = true;
	layout.line = rect(50, 100, 200, LINE);
	const settings = normalizeSettings({ smoothCaret });
	const listeners = new Set<() => void>();
	const cleanups: Array<() => void> = [];
	const plugin = {
		services: { settings },
		subscribeSettings: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
		register: (cleanup: () => void) => { cleanups.push(cleanup); },
	} as unknown as ScribeAiPlugin;
	const surface = document.body.createDiv({ cls: 'scribe-ui' });
	const unload = () => { for (const cleanup of cleanups) cleanup(); };
	t.after(() => { unload(); surface.remove(); });
	return {
		plugin, settings, host: surface, unload, listeners,
		notify: () => { for (const listener of [...listeners]) listener(); },
	};
}

const frame = () => new Promise<void>(resolve => { testWindow.requestAnimationFrame(() => resolve()); });
const caret = () => document.querySelector<HTMLElement>('.scribe-caret');
const shown = () => caret()?.classList.contains('scribe-caret-visible') ?? false;
const select = (node: Node, from: number, to = from) => {
	const selection = testWindow.getSelection();
	selection?.removeAllRanges();
	const range = document.createRange();
	range.setStart(node, from);
	range.setEnd(node, to);
	selection?.addRange(range as unknown as Parameters<NonNullable<typeof selection>['addRange']>[0]);
};
const signal = (type: string, target: EventTarget = document, bubbles = false) => {
	target.dispatchEvent(new testWindow.Event(type, { bubbles }) as unknown as Event);
	return frame();
};

/** 记录 class 变化：某次变更前的值里出现过 jump，说明那一帧按重新落点处理。记录在回调里收，微任务已把队列取空。 */
function watchJump(t: TestContext, el: HTMLElement) {
	const records: { oldValue: string | null }[] = [];
	const observer = new testWindow.MutationObserver(list => { records.push(...list); });
	observer.observe(el as unknown as Parameters<typeof observer.observe>[0],
		{ attributes: true, attributeOldValue: true, attributeFilter: ['class'] });
	t.after(() => observer.disconnect());
	return () => {
		const jumped = records.some(record => record.oldValue?.includes('scribe-caret-jump'));
		records.length = 0;
		return jumped;
	};
}

void test('开关关闭时不装光标，打开后装上，关掉和卸载都拆干净', async (t) => {
	const { plugin, settings, notify, unload, listeners } = fixture(t, false);
	registerSmoothCaret(plugin);
	assert.equal(caret(), null);
	assert.equal(document.body.classList.contains('scribe-caret-on'), false);

	settings.smoothCaret = true;
	notify();
	assert.ok(caret(), '打开后立刻装上覆盖层');
	assert.equal(document.body.classList.contains('scribe-caret-on'), true);

	settings.smoothCaret = false;
	notify();
	assert.equal(caret(), null);
	assert.equal(document.body.classList.contains('scribe-caret-on'), false);
	await signal('selectionchange');
	assert.equal(caret(), null, '关掉后监听不再重建覆盖层');

	settings.smoothCaret = true;
	notify();
	assert.ok(caret());
	unload();
	assert.equal(caret(), null);
	assert.equal(document.body.classList.contains('scribe-caret-on'), false);
	assert.equal(listeners.size, 0, '卸载后不再订阅设置');
	await signal('selectionchange');
	assert.equal(caret(), null);
});

void test('编辑器里的光标按相邻字符边缘定位，并跟随所在行的文字色', async (t) => {
	const { plugin, host } = fixture(t);
	const line = host.createDiv({ cls: 'cm-content' }).createDiv({ cls: 'cm-line', text: 'hello world' });
	registerSmoothCaret(plugin);
	select(line.firstChild!, 3);
	await signal('selectionchange');
	const el = caret();
	assert.ok(el);
	assert.equal(el.style.transform, 'translate3d(74px, 100px, 0)');
	assert.equal(el.style.height, LINE + 'px');
	assert.equal(el.style.getPropertyValue('--scribe-caret-tone'), TONE);
	assert.equal(shown(), true);
});

void test('空行退回整行，vim 模式与非折叠选区都不画', async (t) => {
	const { plugin, host } = fixture(t);
	const content = host.createDiv({ cls: 'cm-content' });
	const empty = content.createDiv({ cls: 'cm-line' });
	registerSmoothCaret(plugin);
	select(empty, 0);
	await signal('selectionchange');
	assert.equal(caret()?.style.transform, 'translate3d(54px, 100px, 0)');
	assert.equal(shown(), true);

	const line = content.createDiv({ cls: 'cm-line', text: 'hello world' });
	select(line.firstChild!, 1, 4);
	await signal('selectionchange');
	assert.equal(shown(), false, '有选区时不画竖条');

	select(line.firstChild!, 2);
	await signal('selectionchange');
	assert.equal(shown(), true);
	content.classList.add('cm-vimMode');
	await signal('selectionchange');
	assert.equal(shown(), false, 'vim 模式由宿主画光标');
});

void test('远距离重新落点不滑行，邻近移动保留滑行', async (t) => {
	const { plugin, host } = fixture(t);
	const line = host.createDiv({ cls: 'cm-content' }).createDiv({ cls: 'cm-line', text: 'hello world' });
	registerSmoothCaret(plugin);
	select(line.firstChild!, 0);
	await signal('selectionchange');
	const el = caret();
	assert.ok(el);
	const jumped = watchJump(t, el);

	select(line.firstChild!, 1);
	await signal('selectionchange');
	assert.equal(el.style.transform, 'translate3d(58px, 100px, 0)');
	assert.equal(jumped(), false, '移动一个字仍然滑行');

	layout.line = rect(50, 1000, 200, LINE);
	await signal('selectionchange');
	assert.equal(el.style.transform, 'translate3d(58px, 1000px, 0)');
	assert.equal(jumped(), true, '纵向跳过 900 像素时直接到位');
	assert.equal(el.classList.contains('scribe-caret-jump'), false, '落位后收回抑制');
});

void test('量不到位置时只藏一帧，落点保留下来', async (t) => {
	const { plugin, host } = fixture(t);
	const line = host.createDiv({ cls: 'cm-content' }).createDiv({ cls: 'cm-line', text: 'hello world' });
	registerSmoothCaret(plugin);
	select(line.firstChild!, 4);
	await signal('selectionchange');
	const el = caret();
	assert.ok(el);
	assert.equal(shown(), true);

	layout.measurable = false;
	await signal('selectionchange');
	assert.equal(shown(), false);
	assert.equal(el.style.transform, 'translate3d(82px, 100px, 0)', '藏起来时不移动');

	const jumped = watchJump(t, el);
	layout.measurable = true;
	select(line.firstChild!, 5);
	await signal('selectionchange');
	assert.equal(shown(), true);
	assert.equal(jumped(), false, '恢复后仍从原落点滑行，不当成首次定位');
});

void test('窗口失焦时藏起光标', async (t) => {
	const { plugin, host } = fixture(t);
	const line = host.createDiv({ cls: 'cm-content' }).createDiv({ cls: 'cm-line', text: 'hello world' });
	registerSmoothCaret(plugin);
	select(line.firstChild!, 2);
	await signal('selectionchange');
	assert.equal(shown(), true);
	const focus = document.hasFocus.bind(document);
	document.hasFocus = () => false;
	t.after(() => { document.hasFocus = focus; });
	await signal('selectionchange');
	assert.equal(shown(), false);
});

void test('聊天输入框用镜像量光标，并减去输入框自己的滚动量', async (t) => {
	const { plugin, host } = fixture(t);
	const field = append(host.createDiv({ cls: 'scribe-composer-skill-field' }),
		'textarea', { cls: 'scribe-ui-textarea scribe-input' }) as HTMLTextAreaElement;
	field.value = 'abcdefghijkl';
	registerSmoothCaret(plugin);
	field.focus();
	field.setSelectionRange(12, 12);
	field.scrollTop = 20;
	await signal('keyup', field, true);
	const el = caret();
	assert.ok(el);
	// 12 个字：镜像里换到第二行第 3 个字，横向 16px、纵向 20px，再减去 20px 滚动。
	assert.equal(el.style.transform, 'translate3d(216px, 300px, 0)');
	assert.equal(el.style.height, LINE + 'px');
	assert.equal(el.style.getPropertyValue('--scribe-caret-tone'), '', '输入框沿用样式表给的光标色');
	assert.equal(shown(), true);
	assert.ok(document.querySelector('.scribe-caret-mirror'), '镜像留在页面上复用');

	field.setSelectionRange(4, 8);
	await signal('select', field);
	assert.equal(shown(), false, '输入框里有选区时不画');

	field.setSelectionRange(2, 2);
	field.readOnly = true;
	await signal('select', field);
	assert.equal(shown(), false, '只读输入框没有光标');
});

void test('批注输入框同样生效，关掉后连镜像一起拆掉', async (t) => {
	const { plugin, host, settings, notify } = fixture(t);
	const popover = host.createDiv({ cls: 'scribe-ui-popover scribe-annotation-composer' });
	const field = append(popover.createDiv({ cls: 'scribe-annotation-field' }),
		'textarea', { cls: 'scribe-ui-textarea scribe-annotation-input' }) as HTMLTextAreaElement;
	field.value = 'abc';
	registerSmoothCaret(plugin);
	field.focus();
	field.setSelectionRange(3, 3);
	await signal('select', field);
	assert.equal(caret()?.style.transform, 'translate3d(224px, 300px, 0)');
	assert.equal(shown(), true);

	settings.smoothCaret = false;
	notify();
	assert.equal(document.querySelector('.scribe-caret-mirror'), null, '关掉后镜像不留在页面上');
	assert.equal(caret(), null);
});

void test('光标设置默认关闭，旧配置和非法值都能安全恢复', () => {
	assert.equal(normalizeSettings({}).smoothCaret, false);
	assert.equal(normalizeSettings(null).smoothCaret, false);
	assert.equal(normalizeSettings({ smoothCaret: true }).smoothCaret, true);
	assert.equal(normalizeSettings({ smoothCaret: 'yes' } as unknown as Partial<ScribeSettings>).smoothCaret, false);
});

void test('光标层高于弹层与提示：批注输入框就在弹层里，光标不能被浮层盖住', async () => {
	const css = await readFile(process.cwd() + '/styles.css', 'utf8');
	const declared = (name: string) => {
		const found = new RegExp('--' + name + ':\\s*([^;]+);', 'u').exec(css)?.[1];
		assert.ok(found, name + ' 应在样式表里定义');
		return found.trim();
	};
	// 层级只用到三种写法：整数、var(--名, 回退)、calc(相加)。宿主变量不在样式表里，取它的回退值。
	const layer = (expression: string): number => {
		const text = expression.trim();
		const inner = /^calc\((.+)\)$/u.exec(text)?.[1];
		if (inner) return inner.split('+').reduce((sum, part) => sum + layer(part), 0);
		const variable = /^var\((--[\w-]+)(?:,\s*(\d+))?\)$/u.exec(text);
		const name = variable?.[1];
		if (name) return css.includes(name + ':') ? layer(declared(name.slice(2))) : Number(variable?.[2]);
		assert.match(text, /^\d+$/u, '层级只支持整数、宿主变量回退和相加');
		return Number(text);
	};
	const caretLayer = layer(declared('scribe-caret-layer'));
	assert.ok(caretLayer > layer(declared('scribe-layer-popover')), '光标要在弹层之上');
	assert.ok(caretLayer > layer(declared('scribe-layer-tooltip')), '光标要在提示之上');
});

void test('独立窗口同样启用平滑光标，并在窗口关闭、开关切换和插件卸载时拆干净', async (t) => {
	const popout = new Window();
	t.after(() => popout.happyDOM.close());
	const popoutDoc = popout.document as unknown as Document;
	const popoutEl = popout.Element.prototype as unknown as Record<string, unknown>;
	const popoutRange = popout.Range.prototype as unknown as Record<string, unknown>;
	const popoutHost = popout as unknown as Record<string, unknown>;
	const popoutComputed = popout.getComputedStyle.bind(popout);
	popoutHost.getComputedStyle = (target: Parameters<typeof popoutComputed>[0]) => new Proxy(popoutComputed(target), {
		get: (style, key): unknown => typeof key === 'string' && key in overrides ? overrides[key] : Reflect.get(style, key),
	});
	popoutEl.getBoundingClientRect = element.getBoundingClientRect;
	popoutEl.getClientRects = element.getClientRects;
	popoutRange.getClientRects = rangeProto.getClientRects;
	popoutEl.createDiv = element.createDiv;
	popoutEl.createSpan = element.createSpan;
	popoutEl.toggleClass = element.toggleClass;

	const settings = normalizeSettings({ smoothCaret: true });
	const settingsListeners = new Set<() => void>();
	const cleanups: Array<() => void> = [];
	const workspaceListeners = new Map<string, Set<(...args: unknown[]) => void>>();
	const layoutReady: Array<() => void> = [];
	const leaves: Array<{ view?: { containerEl?: HTMLElement } }> = [];
	const emit = (name: string, ...args: unknown[]) => {
		for (const listener of [...(workspaceListeners.get(name) ?? [])]) listener(...args);
	};
	const plugin = {
		app: {
			workspace: {
				iterateAllLeaves: (cb: (leaf: { view?: { containerEl?: HTMLElement } }) => void) => { for (const leaf of leaves) cb(leaf); },
				on: (name: string, cb: (...args: unknown[]) => void) => {
					const set = workspaceListeners.get(name) ?? new Set();
					set.add(cb);
					workspaceListeners.set(name, set);
					return { name, cb };
				},
				onLayoutReady: (cb: () => void) => { layoutReady.push(cb); },
			},
		},
		services: { settings },
		subscribeSettings: (listener: () => void) => { settingsListeners.add(listener); return () => { settingsListeners.delete(listener); }; },
		register: (cleanup: () => void) => { cleanups.push(cleanup); },
		registerEvent: (ref: { name: string; cb: (...args: unknown[]) => void }) => {
			cleanups.push(() => { workspaceListeners.get(ref.name)?.delete(ref.cb); });
		},
	} as unknown as ScribeAiPlugin;
	const notify = () => { for (const listener of [...settingsListeners]) listener(); };
	const unload = () => { for (const cleanup of cleanups) cleanup(); };
	t.after(() => { unload(); });

	registerSmoothCaret(plugin);
	assert.ok(caret(), '主窗口已装上平滑光标');

	// 新打开的独立窗口自动挂载平滑光标，并在编辑器和批注输入框里分别生效。
	const popoutSurface = popoutDoc.body.createDiv({ cls: 'scribe-ui' });
	const popoutLine = popoutSurface.createDiv({ cls: 'cm-content' }).createDiv({ cls: 'cm-line', text: 'hello world' });
	emit('window-open', {}, popout);
	assert.equal(popoutDoc.body.classList.contains('scribe-caret-on'), true);
	const popoutCaret = () => popoutDoc.querySelector<HTMLElement>('.scribe-caret');
	assert.ok(popoutCaret(), '独立窗口装上独立的光标覆盖层');

	const popoutFrame = () => new Promise<void>(resolve => { popout.requestAnimationFrame(() => resolve()); });
	const popoutSelection = popout.getSelection();
	popoutSelection?.removeAllRanges();
	const range = popoutDoc.createRange();
	range.setStart(popoutLine.firstChild!, 3);
	range.setEnd(popoutLine.firstChild!, 3);
	popoutSelection?.addRange(range as unknown as Parameters<NonNullable<typeof popoutSelection>['addRange']>[0]);
	popoutDoc.dispatchEvent(new popout.Event('selectionchange') as unknown as Event);
	await popoutFrame();
	assert.equal(popoutCaret()?.style.transform, 'translate3d(74px, 100px, 0)');
	assert.equal(popoutCaret()?.classList.contains('scribe-caret-visible'), true);

	// 独立窗口内的批注输入框同样用独立窗口镜像测量光标。
	const popover = popoutSurface.createDiv({ cls: 'scribe-ui-popover scribe-annotation-composer' });
	const field = append(popover.createDiv({ cls: 'scribe-annotation-field' }),
		'textarea', { cls: 'scribe-ui-textarea scribe-annotation-input' }) as HTMLTextAreaElement;
	field.value = 'abc';
	field.focus();
	field.setSelectionRange(3, 3);
	field.dispatchEvent(new popout.Event('select', { bubbles: true }) as unknown as Event);
	await popoutFrame();
	assert.equal(popoutCaret()?.style.transform, 'translate3d(224px, 300px, 0)');
	assert.ok(popoutDoc.querySelector('.scribe-caret-mirror'));

	// 关闭平滑光标时，主窗口与独立窗口同步拆除覆盖层、镜像和 body 抑制类。
	settings.smoothCaret = false;
	notify();
	assert.equal(caret(), null);
	assert.equal(popoutCaret(), null);
	assert.equal(popoutDoc.querySelector('.scribe-caret-mirror'), null);
	assert.equal(popoutDoc.body.classList.contains('scribe-caret-on'), false);

	// 重新打开并模拟独立窗口关闭：只拆独立窗口，不影响主窗口。
	settings.smoothCaret = true;
	notify();
	assert.ok(popoutCaret());
	emit('window-close', {}, popout);
	assert.equal(popoutCaret(), null);
	assert.equal(popoutDoc.body.classList.contains('scribe-caret-on'), false);
	assert.ok(caret(), '主窗口平滑光标保持有效');

	// 启动时已恢复在布局里的独立窗口，在 onLayoutReady 后也能自动挂上。
	leaves.push({ view: { containerEl: popoutSurface } });
	for (const cb of layoutReady) cb();
	assert.ok(popoutCaret(), '布局就绪后补挂既有独立窗口');
});