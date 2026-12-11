export interface BrowserControl {
	ref: string;
	label: string;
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
	text: string[];
	limited: boolean;
	controlOffset: number;
	textOffset: number;
	moreControls: boolean;
	moreText: boolean;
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

export type PageRequest = { origin: string; expires: number } & (
	| { kind: 'snapshot'; controlOffset?: number; textOffset?: number }
	| { kind: 'scroll'; direction: string; ref?: string; page: string; location: string }
	| { kind: 'verify'; page: string; location: string }
	| { kind: 'keyboard'; page: string; location: string }
	| { kind: 'wait'; text: string }
	| { kind: 'options'; page: string; location: string; control: BrowserControl; offset: number }
	| { kind: 'act'; page: string; location: string; control: BrowserControl; step: ElementStep }
);

// Serialized as one fixed function. Model arguments are passed as data.
export function inspectBrowserPage(request: PageRequest): BrowserSnapshot | OptionPage | boolean | BrowserSnapshot['viewport'] {
	if ((location.origin === 'null' ? window.origin : location.origin) !== request.origin || Date.now() > request.expires) {
		throw new Error('网页地址已变化，或操作已超时。请重新查看标签。');
	}
	const world = window as Window & { scribeBrowserPage?: {
		page: string; next: number; refs: WeakMap<Element, string>; controls: Map<string, Element>;
	} };
	const state = world.scribeBrowserPage ??= {
		page: Array.from(crypto.getRandomValues(new Uint32Array(3))).join('-'),
		next: 1, refs: new WeakMap<Element, string>(), controls: new Map<string, Element>(),
	};
	const controlQuery = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=true],'
		+ ' [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem],'
		+ ' [role=menuitemcheckbox], [role=menuitemradio], [role=combobox], [role=option], [role=textbox]';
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
			...(target && { target }), ...(destinationKey && { destinationKey }) };
	};

	if ('page' in request) {
		if (state.page !== request.page || location.href !== request.location) throw new Error('页面已跳转，请重新读取快照。');
		if (request.kind === 'verify' || request.kind === 'keyboard') {
			if (request.kind === 'keyboard') {
				const active = document.activeElement;
				if (active?.matches('iframe, frame') || active?.closest(privateField)) throw new Error('请先定位要接收按键的普通控件。');
				if (active?.matches('a[href]') && !/^https?:/u.test(destination(active.getAttribute('href')))) throw new Error('当前链接不支持键盘操作。');
				window.focus();
			}
			return true;
		}
		if (request.kind === 'scroll') {
			const element = request.ref ? state.controls.get(request.ref) : document.scrollingElement;
			if (!element?.isConnected || !visible(element)) throw new Error('滚动目标不可用，请重新观察。');
			const horizontal = request.direction === 'left' || request.direction === 'right';
			const sign = request.direction === 'up' || request.direction === 'left' ? -1 : 1;
			element.scrollBy({ left: horizontal ? sign * element.clientWidth : 0, top: horizontal ? 0 : sign * element.clientHeight, behavior: 'instant' });
			return { x: element.scrollLeft, y: element.scrollTop };
		}
		const { ref, label, role, target, destinationKey } = request.control;
		const element = state.controls.get(ref);
		if (!element?.isConnected || !eligible(element)
			|| element.matches(':disabled') || element.closest('[aria-disabled=true]')) {
			throw new Error('目标控件已消失、隐藏或不可用，请重新读取快照。');
		}
		const current = describe(element, ref);
		if (current.label !== label || current.role !== role || current.destinationKey !== destinationKey) {
			throw new Error('目标控件已经变化，请重新读取快照。');
		}
		if (request.kind === 'options') {
			if (element.localName !== 'select') throw new Error('请选择原生下拉框。自定义菜单可展开后查看快照。');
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
			if (target && !/^https?:\/\//u.test(target)) throw new Error('只允许使用 HTTP 或 HTTPS 的网页链接。');
			element.click();
		} else if (step.action === 'select') {
			if (element.localName !== 'select') throw new Error('此目标不是原生下拉框。请展开后点击对应选项。');
			const select = element as HTMLSelectElement;
			const options = Array.from(select.options).filter(option => !option.disabled && !option.closest('optgroup:disabled'));
			const labelMatches = options.filter(option => optionName(option) === step.value);
			const matches = labelMatches.length ? labelMatches : options.filter(option => option.value === step.value);
			const [option] = matches;
			if (matches.length !== 1 || !option) throw new Error('找不到唯一匹配的下拉选项，请按页面标签选择。');
			if (select.multiple) option.selected = true;
			else select.selectedIndex = option.index;
			element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
			element.dispatchEvent(new Event('change', { bubbles: true }));
		} else {
			const field = element as HTMLInputElement | HTMLTextAreaElement;
			if (element.localName === 'textarea' || (element.localName === 'input'
				&& ['text', 'search', 'email', 'tel', 'url', 'number', 'date', 'month', 'week', 'time', 'datetime-local'].includes(field.type))) {
				if (field.readOnly) throw new Error('此输入框是只读的。');
				const prototype = element.localName === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
				Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, step.value);
				if (field.validity.badInput || (step.value && !field.value)) throw new Error('此输入框拒绝了该值。');
			} else if (element.isContentEditable) element.textContent = step.value;
			else throw new Error('请选择可填写的普通输入框。');
			element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
			element.dispatchEvent(new Event('change', { bubbles: true }));
		}
		return true;
	}

	const text: string[] = [];
	const root = Array.from(document.querySelectorAll('main, [role=main]')).find(visible) ?? document.body;
	const textOffset = request.kind === 'snapshot' ? request.textOffset ?? 0 : 0;
	const controlOffset = request.kind === 'snapshot' ? request.controlOffset ?? 0 : 0;
	const windowSize = 240;
	let textIndex = 0;
	let moreText = false;
	let found = false;
	if (root) {
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		const ignored = 'script,style,noscript,template,svg,textarea,select,input,[contenteditable],[aria-hidden=true]';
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
	return { page: state.page, location: location.href, source: location.href,
		viewport: { x: window.scrollX, y: window.scrollY }, title: compact(document.title, 150), controls, text, controlOffset, textOffset, moreControls, moreText, limited: moreText || moreControls };
}
