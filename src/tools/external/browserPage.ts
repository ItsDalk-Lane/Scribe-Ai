export interface BrowserControl {
	ref: string;
	label: string;
	anchorText?: string;
	role: string;
	state?: string;
	target?: string;
	destinationKey?: string;
	displayTarget?: string;
}

interface OptionPage {
	options: { label: string; selected: boolean; disabled: boolean }[];
	nextOptionOffset?: number;
}

export interface BrowserSnapshot {
	page: string;
	location: string;
	source: string;
	title: string;
	controls: BrowserControl[];
	selectorHints?: { selector: string; seen: number; avgChars: number; numericOnly?: true }[];
	text: string[];
	limited: boolean;
	controlOffset: number;
	textOffset: number;
	moreControls: boolean;
	moreText: boolean;
	frameLayout?: { direct: number; measured: number; intersectingViewport: number };
	viewport: { x: number; y: number };
}

export type ElementStep =
	| { action: 'click'; ref: string }
	| { action: 'fill' | 'select'; ref: string; value: string }
	| { action: 'focus'; ref: string };

export type BrowserStep = Exclude<ElementStep, { action: 'focus' }>
	| { action: 'wait'; text: string }
	| { action: 'scroll'; value: string; ref?: string }
	| { action: 'key'; value: string; ref?: string };

export type ExtractField = 'textContent' | 'href' | 'title' | 'alt' | 'aria-label';
export interface ExtractResult {
	count: number;
	total?: number;
	nextOffset?: number;
	rows: Record<string, string>[];
	title: string;
	firstIsHeading?: true;
	groupHeadings?: { first: number; last: number; heading: string }[];
	moreHeadings?: boolean;
}

export type PageRequest = { origin: string; expires: number } & (
	| { kind: 'extract'; page: string; location: string; selector: string; fields: Record<string, ExtractField>; trim: boolean; countOnly: boolean; catalog?: boolean; offset?: number; limit?: number }
	| { kind: 'snapshot'; controlOffset?: number; textOffset?: number }
	| { kind: 'scroll'; direction: string; ref?: string; page: string; location: string }
	| { kind: 'verify'; page: string; location: string }
	| { kind: 'keyboard'; page: string; location: string }
	| { kind: 'wait'; text: string; page: string; location: string }
	| { kind: 'options'; page: string; location: string; control: BrowserControl; offset: number }
	| { kind: 'act'; page: string; location: string; control: BrowserControl; step: ElementStep }
);

// 这些小函数会被逐个序列化到网页环境，只引用参数和浏览器原生接口。
// 所有命令先检查来源、时限与页面身份，单纯核验时到此为止。
function checkedPage(request: PageRequest) {
	if ((location.origin === 'null' ? window.origin : location.origin) !== request.origin || Date.now() > request.expires) {
		throw new Error('Address changed or action timed out. Inspect the tab again.');
	}
	const world = window as Window & { scribeBrowserPage?: {
		page: string; next: number; refs: WeakMap<Element, string>; controls: Map<string, Element>;
	} };
	const state = world.scribeBrowserPage ??= {
		page: Array.from(crypto.getRandomValues(new Uint32Array(3))).join('-'),
		next: 1, refs: new WeakMap<Element, string>(), controls: new Map<string, Element>(),
	};
	if ('page' in request && (state.page !== request.page || location.href !== request.location)) {
		throw new Error('Page navigated. Refresh the snapshot.');
	}
	return state;
}

function textTools() {
	const privateField = 'input:is([type=password],[type=file]), [autocomplete*="password" i], [autocomplete="one-time-code" i],'
		+ ' [autocomplete^="cc-" i], [autocomplete*=" cc-" i]';
	const compact = (value: string | null | undefined, max: number) => {
		const text = value?.replace(/[\s\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim() ?? '';
		return text.length > max ? text.slice(0, max - 1) + '…' : text;
	};
	const destination = (value: string | null) => {
		if (!value) return '';
		try {
			const url = new URL(value, document.baseURI);
			if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
			return url.protocol;
		} catch { return ''; }
	};
	const visible = (element: Element): boolean => {
		if (element.closest('[inert], [aria-hidden=true], [hidden]')) return false;
		// A text-only wrapper can use display: contents and have no box of its own.
		if (element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return true;
		const style = getComputedStyle(element);
		return style.display === 'contents' && style.visibility === 'visible' && style.opacity !== '0'
			&& Boolean(element.parentElement && visible(element.parentElement));
	};
	const ignored = 'script,style,noscript,template,svg,textarea,select,input,[contenteditable],[aria-hidden=true]';
	return { privateField, compact, destination, visible, ignored };
}

function controlTools(text: ReturnType<typeof textTools>) {
	const { privateField, compact, destination, visible } = text;
	const controlQuery = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=true],'
		+ ' [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem],'
		+ ' [role=menuitemcheckbox], [role=menuitemradio], [role=combobox], [role=option], [role=textbox]';
	const eligible = (element: Element): element is HTMLElement => element.namespaceURI === 'http://www.w3.org/1999/xhtml' && element.matches(controlQuery)
		&& !element.closest(privateField) && visible(element);
	const optionName = (option: HTMLOptionElement) => (option.label || option.textContent || '').trim();
	const describe = (element: HTMLElement, ref: string): BrowserControl => {
		const input = element.localName === 'input' ? element as HTMLInputElement : undefined;
		const select = element.localName === 'select' ? element as HTMLSelectElement : undefined;
		const button = element.localName === 'button' ? element as HTMLButtonElement : undefined;
		const field = input ?? select ?? button ?? (element.localName === 'textarea' ? element as HTMLTextAreaElement : undefined);
		const labelled = element.getAttribute('aria-labelledby')?.split(/\s+/u).map(id => document.getElementById(id)?.textContent).join(' ');
		const labels = field?.labels && Array.from(field.labels).map(label => select && label.contains(select)
			? label.innerText.replace(select.innerText, '') : label.innerText).join(' ');
		const role = element.getAttribute('role') || (input ? input.type : element.localName === 'a' ? 'link' : element.localName);
		const label = [labelled, element.getAttribute('aria-label'), labels,
			!field || button ? element.innerText : null,
			input?.matches('[type=submit], [type=button], [type=reset]') ? input.value : null,
			element.getAttribute('placeholder'), element.getAttribute('title'),
		].map(value => compact(value, 100)).find(Boolean) ?? '';
		const flags = ['expanded', 'checked', 'pressed', 'selected'].flatMap(key => {
			const value = element.getAttribute('aria-' + key);
			return value === null ? [] : [key + '=' + compact(value, 12)];
		});
		if (element.matches(':disabled') || element.closest('[aria-disabled=true]')) flags.push('disabled');
		if (input?.matches('[type=checkbox], [type=radio]')) flags.push(input.checked ? 'checked' : 'unchecked');
		if (select) {
			const options = Array.from(select.options).slice(0, 12).map(option => compact(optionName(option), 32) + (option.selected ? ' ✓' : ''));
			flags.push(options.join(' | ') + (select.options.length > options.length ? ' | …' : ''));
		}
		const form = (button ?? input)?.form;
		const address = element.getAttribute('href') ?? element.getAttribute('formaction') ?? (form ? form.getAttribute('action') || location.href : null);
		const target = destination(address);
		const destinationKey = address !== null ? JSON.stringify([element.baseURI, address,
			element.getAttribute('formmethod') ?? form?.method, element.getAttribute('formtarget') ?? element.getAttribute('target') ?? form?.target]) : undefined;
		return { ref, role: compact(role, 26), label, ...(flags.length && { state: compact(flags.join(', '), 220) }),
			...(element.localName === 'a' && target && { anchorText: compact(element.innerText, 301) }),
			...(target && { target }), ...(destinationKey && { destinationKey }) };
	};
	return { ...text, controlQuery, eligible, optionName, describe };
}

type PageState = ReturnType<typeof checkedPage>;
type Controls = ReturnType<typeof controlTools>;
type ReadRequest = Extract<PageRequest, { kind: 'snapshot' | 'wait' }>;
type ControlRequest = Extract<PageRequest, { kind: 'act' | 'options' | 'keyboard' | 'scroll' }>;

function extractRows(request: Extract<PageRequest, { kind: 'extract' }>, tools: ReturnType<typeof textTools>): ExtractResult {
	const { privateField, compact, destination, visible, ignored } = tools;
	let matches: NodeListOf<Element>;
	try { matches = document.querySelectorAll(request.selector); }
	catch { throw new Error('Invalid CSS selector.'); }
	const rows: ExtractResult['rows'] = [];
	let firstIsHeading = false;
	let count = 0, size = 0;
	const start = request.offset ?? 0;
	const excluded = ignored + ',' + privateField;
	const visibleText = (element: Element, limit: number) => {
		let value = '';
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const parent = node.parentElement;
			if (parent && !parent.closest(excluded) && visible(parent)) value += node.nodeValue ?? '';
			if (value.length > limit) break;
		}
		return value;
	};
	// 只取紧邻列表的可见标题。保留相对本次目录的序号，绝不从标题推断权限。
	const groupHeadings: NonNullable<ExtractResult['groupHeadings']> = [];
	let previousList: Element | null = null;
	let moreHeadings = false;
	const observeGroup = (element: Element, index: number) => {
		const list = element.closest('ol,ul,[role=list]');
		if (list && list === previousList) {
			const last = groupHeadings.at(-1);
			if (last && last.last === index - 1) last.last = index;
			return;
		}
		previousList = list;
		const heading = list?.previousElementSibling;
		if (!heading?.matches('h1,h2,h3,h4,h5,h6,[role=heading],summary')
			|| heading.closest(excluded) || !visible(heading)) return;
		if (groupHeadings.length >= 4) { moreHeadings = true; return; }
		const label = compact(visibleText(heading, 256), 80);
		if (label) groupHeadings.push({ first: index, last: index, heading: label });
	};
	for (let i = 0; i < matches.length; i++) {
		const element = matches[i]!;
		if (element.closest(excluded) || !visible(element)) continue;
		count++;
		if (request.countOnly || count <= start || (request.limit !== undefined && rows.length >= request.limit)) continue;
		if (rows.length >= 5000) throw new Error('Over 5000 matches. Narrow the selection.');
		if (request.catalog && !moreHeadings) observeGroup(element, rows.length + 1);
		if (!rows.length) firstIsHeading = !!element.closest('h1,h2,h3,h4,h5,h6,[role=heading]');
		const row: Record<string, string> = {};
		for (const [key, field] of Object.entries(request.fields)) {
			let value = '';
			if (field === 'textContent') {
				value = visibleText(element, 2_097_152);
				if (value.length > 2_097_152) throw new Error('Item text too long. Narrow the selection.');
			} else if (field === 'href') {
				const url = destination(element.getAttribute('href'));
				if (/^https?:\/\//u.test(url)) value = url;
			} else value = element.getAttribute(field) ?? '';
			size += value.length;
			if (size > 2_097_152) throw new Error('Extraction too large. Narrow the selection.');
			row[key] = request.trim ? value.trim() : value;
		}
		rows.push(row);
	}
	const end = start + rows.length;
	return { count: request.countOnly ? count : rows.length, rows, title: compact(document.title, 300),
		...(firstIsHeading && { firstIsHeading: true as const }),
		...(groupHeadings.length && { groupHeadings }), ...(moreHeadings ? { moreHeadings } : {}),
		...((request.limit !== undefined || start > 0) && { total: count, ...(end < count && { nextOffset: end }) }) };
}

function updatePage(request: ControlRequest, state: PageState, tools: Controls, start: () => void): OptionPage | boolean | BrowserSnapshot['viewport'] {
	const { privateField, destination, visible, eligible, describe, optionName } = tools;
	if (request.kind === 'keyboard') {
		const active = document.activeElement;
		if (active?.matches('iframe, frame') || active?.closest(privateField)) throw new Error('Focus a regular control before sending keys.');
		if (active?.matches('a[href]') && !/^https?:/u.test(destination(active.getAttribute('href')))) throw new Error('This link does not support keyboard actions.');
		window.focus();
		return true;
	}
	if (request.kind === 'scroll') {
		const element = request.ref ? state.controls.get(request.ref) : document.scrollingElement;
		if (!element?.isConnected || !visible(element)) throw new Error('Scroll target unavailable. Inspect again.');
		const horizontal = request.direction === 'left' || request.direction === 'right';
		const sign = request.direction === 'up' || request.direction === 'left' ? -1 : 1;
		start();
		element.scrollBy({ left: horizontal ? sign * element.clientWidth : 0, top: horizontal ? 0 : sign * element.clientHeight, behavior: 'instant' });
		return { x: element.scrollLeft, y: element.scrollTop };
	}
	const { ref, label, role, target, destinationKey } = request.control;
	const element = state.controls.get(ref);
	if (!element?.isConnected || !eligible(element)
		|| element.matches(':disabled') || element.closest('[aria-disabled=true]')) {
		throw new Error('Control missing, hidden or disabled. Refresh the snapshot.');
	}
	const current = describe(element, ref);
	if (current.label !== label || current.role !== role || current.destinationKey !== destinationKey) {
		throw new Error('Control changed. Refresh the snapshot.');
	}
	if (request.kind === 'options') {
		if (element.localName !== 'select') throw new Error('Choose a native dropdown. Expand custom menus before taking a snapshot.');
		const list = (element as HTMLSelectElement).options;
		const options: OptionPage['options'] = [];
		for (let i = request.offset; i < Math.min(list.length, request.offset + 20); i++) {
			const option = list[i]!;
			options.push({ label: optionName(option).slice(0, 2000), selected: option.selected,
				disabled: option.disabled || !!option.closest('optgroup:disabled') });
		}
		const end = request.offset + options.length;
		return { options, ...(end < list.length && { nextOptionOffset: end }) };
	}
	const { step } = request;
	if (step.action === 'focus') { element.focus(); return true; }
	if (step.action === 'click') {
		if (target && !/^https?:\/\//u.test(target)) throw new Error('Only HTTP and HTTPS links are allowed.');
		start();
		element.click();
	} else if (step.action === 'select') {
		if (element.localName !== 'select') throw new Error('Not a native dropdown. Expand and click an option.');
		const select = element as HTMLSelectElement;
		const options = Array.from(select.options).filter(option => !option.disabled && !option.closest('optgroup:disabled'));
		const labelMatches = options.filter(option => optionName(option) === step.value);
		const matches = labelMatches.length ? labelMatches : options.filter(option => option.value === step.value);
		const [option] = matches;
		if (matches.length !== 1 || !option) throw new Error('No unique matching option. Select by page label.');
		start();
		if (select.multiple) option.selected = true;
		else select.selectedIndex = option.index;
		element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
		element.dispatchEvent(new Event('change', { bubbles: true }));
	} else {
		const field = element as HTMLInputElement | HTMLTextAreaElement;
		if (element.localName === 'textarea' || (element.localName === 'input'
			&& ['text', 'search', 'email', 'tel', 'url', 'number', 'date', 'month', 'week', 'time', 'datetime-local'].includes(field.type))) {
			if (field.readOnly) throw new Error('Read-only input.');
			const prototype = element.localName === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
			start();
			Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, step.value);
			if (field.validity.badInput || (step.value && !field.value)) throw new Error('Input rejected this value.');
		} else if (element.isContentEditable) {
			start();
			element.textContent = step.value;
		} else throw new Error('Choose an editable regular input.');
		element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
		element.dispatchEvent(new Event('change', { bubbles: true }));
	}
	return true;
}

function readPage(request: ReadRequest, state: PageState, tools: Controls): BrowserSnapshot | boolean {
	const { privateField, compact, visible, ignored, controlQuery, eligible, describe } = tools;
	const text: string[] = [];
	const root = Array.from(document.querySelectorAll('main, [role=main]')).find(visible) ?? document.body;
	const textOffset = request.kind === 'snapshot' ? request.textOffset ?? 0 : 0;
	const controlOffset = request.kind === 'snapshot' ? request.controlOffset ?? 0 : 0;
	const windowSize = 240;
	// 从已经观察到的可见文本推断 CSS 候选，不取隐藏节点、输入、id、链接参数或整份 HTML。
	const hints = new Map<string, { seen: number; chars: number; numeric: boolean }>();
	const observed = new WeakSet<Element>();
	const css = (el: Element) => {
		const cls = Array.from(el.classList).find(value => /^[a-z_][a-z_-]{0,31}$/iu.test(value)
			&& !/token|secret|password|credential|session|^active$|^selected$/iu.test(value));
		return el.localName + (cls ? '.' + cls : '');
	};
	const observe = (parent: Element, line: string) => {
		if (request.kind !== 'snapshot' || !root || parent.closest(privateField)) return;
		const target = parent.closest('a[href]') ?? parent;
		if (observed.has(target) || target === root) return;
		observed.add(target);
		const scope = target.parentElement?.closest('main,article,section,nav,ol,ul,div[class]');
		const selector = (scope && scope !== target ? css(scope) + ' ' : '') + css(target) + (target.localName === 'a' ? '[href]' : '');
		if (selector.length > 96 || (hints.size >= 64 && !hints.has(selector))) return;
		const hint = hints.get(selector) ?? { seen: 0, chars: 0, numeric: true };
		hint.seen++;
		hint.chars += line.length;
		hint.numeric &&= /^[\p{N}\s.,，+%]+$/u.test(line);
		hints.set(selector, hint);
	};
	let textIndex = 0;
	let moreText = false;
	let found = false;
	if (root) {
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		const block = 'h1,h2,h3,h4,h5,h6,p,li,td,th,div,section,article,header,footer,dt,dd,pre,button';
		let previous: Element | null = null;
		let parts: string[] = [];
		const flush = () => {
			const line = parts.join(' ');
			parts = [];
			if (request.kind === 'wait') {
				if (line.toLowerCase().includes(request.text.toLowerCase())) found = true;
				return;
			}
			for (let start = 0; start < line.length; start += 480) {
				if (textIndex++ < textOffset) continue;
				if (text.length === windowSize) { moreText = true; return; }
				text.push(line.slice(start, start + 480));
			}
		};
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const parent = node.parentElement;
			const line = node.nodeValue?.replace(/\s+/gu, ' ').trim();
			if (!line || !parent || parent.closest(ignored) || !visible(parent)) continue;
			observe(parent, line);
			const group = parent.closest(block) ?? parent;
			if (group !== previous) flush();
			if (moreText || found) break;
			parts.push(line);
			previous = group;
		}
		flush();
	}
	if (request.kind === 'wait') return found;

	state.controls.clear();
	const controls: BrowserControl[] = [];
	let controlIndex = 0;
	let moreControls = false;
	const nodes = document.querySelectorAll(controlQuery);
	for (let i = 0; i < nodes.length; i++) {
		const element = nodes[i]!;
		if (!eligible(element) || controlIndex++ < controlOffset) continue;
		if (controls.length === windowSize) { moreControls = true; break; }
		let ref = state.refs.get(element);
		if (!ref) { ref = 'e' + state.page.split('-')[0] + '-' + state.next++; state.refs.set(element, ref); }
		state.controls.set(ref, element);
		controls.push(describe(element, ref));
	}
	const selectorHints = [...hints].filter(([selector, h]) => h.seen >= 2 || /(?:^| )h1(?:\.|$)/u.test(selector))
		.sort(([, a], [, b]) => b.chars - a.chars).slice(0, 6)
		.map(([selector, h]) => ({ selector, seen: h.seen, avgChars: Math.round(h.chars / h.seen), ...(h.numeric && { numericOnly: true as const }) }));
	// 框架树只说明已加载。单独测量本页直接嵌入的框架，不跨域读内容，不推断是否拦截操作。
	const frames = document.querySelectorAll('iframe,frame');
	const measured = Math.min(32, frames.length);
	let intersectingViewport = 0;
	for (let i = 0; i < measured; i++) {
		const frame = frames[i]!;
		if (!frame.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
		const box = frame.getBoundingClientRect();
		if (box.width > 0 && box.height > 0 && box.left < window.innerWidth && box.top < window.innerHeight
			&& box.bottom > 0 && box.right > 0) intersectingViewport++;
	}
	return { page: state.page, location: location.href, source: location.href, ...(selectorHints.length && { selectorHints }),
		...(measured && { frameLayout: { direct: frames.length, measured, intersectingViewport } }),
		viewport: { x: window.scrollX, y: window.scrollY }, title: compact(document.title, 150), controls, text, controlOffset, textOffset, moreControls, moreText, limited: moreText || moreControls };
}

// 只传递本次需要的固定函数。模型提供的参数始终作为数据，不能选择或拼接脚本源码。
export function browserPageScript(request: PageRequest): string {
	let run = 'true';
	if (request.kind === 'extract') run = `(${extractRows.toString()})(request, (${textTools.toString()})())`;
	else if (request.kind !== 'verify') {
		const action = request.kind === 'snapshot' || request.kind === 'wait' ? readPage : updatePage;
		run = `(${action.toString()})(request, state, (${controlTools.toString()})((${textTools.toString()})()), () => { started = true; })`;
	}
	return `(() => { let started = false; try {
		const request = ${JSON.stringify(request)};
		const state = (${checkedPage.toString()})(request);
		return { value: ${run} };
	} catch (error) { return { error: String(error.message || error), started }; } })()`;
}
