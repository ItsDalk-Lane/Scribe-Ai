import { testWindow } from './domWindow';

/** 测试窗口按页面标准类型使用：happy-dom 自带的类型与它不完全一致。 */
export const domWindow = testWindow as unknown as typeof window;

const { HTMLElement } = testWindow as unknown as { HTMLElement: { prototype: HTMLElement } };
// happy-dom 没有 Obsidian 给元素加的方法：拖动排序靠批量样式写让位偏移，测试靠创建方法搭列表。
// 已有更完整的替身（如弹窗宿主替身）时保留那份。
const append = (parent: HTMLElement, tag: string, options?: { cls?: string; text?: string }) => {
	const node = parent.ownerDocument.createElementNS(parent.namespaceURI, tag);
	if (options?.cls) node.className = options.cls;
	if (options?.text !== undefined) node.textContent = options.text;
	parent.append(node);
	return node;
};
const hostMethods = {
	setCssProps(this: HTMLElement, props: Record<string, string>) {
		for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
	},
	createEl(this: HTMLElement, tag: string, options?: { cls?: string; text?: string }) { return append(this, tag, options); },
	createDiv(this: HTMLElement, options?: { cls?: string; text?: string }) { return append(this, 'div', options); },
	createSpan(this: HTMLElement, options?: { cls?: string; text?: string }) { return append(this, 'span', options); },
};
for (const [name, method] of Object.entries(hostMethods)) {
	if (!(name in HTMLElement.prototype)) Object.assign(HTMLElement.prototype, { [name]: method });
}

const SIZE = 40;

/** happy-dom 没有布局：按元素在父元素里的序号把它排成等大的格子，纵向列表按行、横向列表按列。返回还原函数。 */
export function layoutGrid(axis: 'x' | 'y' = 'y') {
	const prototype = (testWindow as unknown as { Element: { prototype: Element } }).Element.prototype;
	const own = Object.getOwnPropertyDescriptor(prototype, 'getBoundingClientRect');
	Object.defineProperty(prototype, 'getBoundingClientRect', {
		configurable: true,
		writable: true,
		value(this: Element) {
			if (this === domWindow.document.documentElement) return new domWindow.DOMRect(0, 0, 1000, 1000);
			if (this.classList.contains('scribe-sort-overlay')) return new domWindow.DOMRect(0, 0, SIZE, SIZE);
			const parent = this.parentElement;
			const at = parent ? Array.prototype.indexOf.call(parent.children, this) : 0;
			return new domWindow.DOMRect(axis === 'x' ? at * SIZE : 0, axis === 'y' ? at * SIZE : 0, SIZE, SIZE);
		},
	});
	return () => {
		if (own) Object.defineProperty(prototype, 'getBoundingClientRect', own);
		else Reflect.deleteProperty(prototype, 'getBoundingClientRect');
	};
}

const pointerEvent = (type: string, x: number, y: number, button: number) =>
	new domWindow.PointerEvent(type, { button, pointerId: 1, clientX: x, clientY: y, bubbles: true, cancelable: true });

export const pointer = {
	down: (target: Element, x: number, y: number, button = 0) => target.dispatchEvent(pointerEvent('pointerdown', x, y, button)),
	// 按下之后监听挂在窗口上，移动与松手直接派发给窗口。
	move: (x: number, y: number) => domWindow.dispatchEvent(pointerEvent('pointermove', x, y, 0)),
	up: (x: number, y: number) => domWindow.dispatchEvent(pointerEvent('pointerup', x, y, 0)),
};

/** 第 index 行（横向时为列）的中心。 */
export const center = (index: number) => index * SIZE + SIZE / 2;

/** 等浏览器画完一帧。 */
export const frame = () => new Promise<void>((resolve) => { domWindow.requestAnimationFrame(() => resolve()); });
