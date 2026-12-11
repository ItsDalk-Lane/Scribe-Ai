export const disclosureGesture = 'scribe-disclosure-gesture';
export const disclosureStart = 'scribe-disclosure-start';
export const disclosureSummaryClass = 'scribe-disclosure-summary';
const spaceProperty = '--scribe-disclosure-space';
const reserved = new WeakMap<HTMLElement, number>();

function reserveSpace(viewport: HTMLElement, space: number) {
	if (space <= 0) {
		viewport.style.removeProperty(spaceProperty);
		viewport.classList.remove('scribe-disclosure-spaced');
		viewport.removeEventListener('scroll', releaseSpace);
		reserved.delete(viewport);
		return;
	}
	if (!reserved.has(viewport)) {
		viewport.classList.add('scribe-disclosure-spaced');
		viewport.addEventListener('scroll', releaseSpace);
	}
	reserved.set(viewport, space);
	viewport.style.setProperty(spaceProperty, Math.ceil(space) + 'px');
}

function releaseSpace(this: HTMLElement) {
	const space = reserved.get(this);
	if (space === undefined) return;
	if (this.scrollTop <= 0) { reserveSpace(this, 0); return; }
	const unused = this.scrollHeight - this.clientHeight - this.scrollTop;
	if (unused >= 1) reserveSpace(this, space - Math.floor(unused));
}

function scrollViewport(trigger: HTMLElement): HTMLElement | undefined {
	const win = trigger.ownerDocument.defaultView;
	let nearest: HTMLElement | undefined;
	for (let el = trigger.parentElement; el && el !== trigger.ownerDocument.body; el = el.parentElement) {
		if (!el.clientHeight || !/^(auto|scroll)$/u.test(win?.getComputedStyle(el).overflowY ?? '')) continue;
		if (el.scrollHeight > el.clientHeight) return el;
		nearest ??= el;
	}
	return nearest;
}

export function restoreDisclosureScroll(viewport: HTMLElement, target: number) {
	const visible = viewport.clientHeight;
	const height = viewport.scrollHeight;
	const missing = target - (height - visible);
	if (missing > 0) {
		// scrollHeight is at least clientHeight, even when the content no longer fills the viewport.
		reserveSpace(viewport, (reserved.get(viewport) ?? 0) + missing + (height === visible ? visible : 0));
	}
	if (Math.abs(target - viewport.scrollTop) >= 1) viewport.scrollTop = target;
	releaseSpace.call(viewport);
}

/** Keep the activated control in view, including when folding the last item in a scrolled list. */
export function preserveDisclosurePosition(trigger: HTMLElement, update: () => void) {
	const viewport = scrollViewport(trigger);
	const win = trigger.ownerDocument.defaultView;
	const top = viewport && trigger.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
	const anchorViewport = trigger.dispatchEvent(new (win?.CustomEvent ?? CustomEvent)(disclosureStart, {
		bubbles: true, cancelable: true, detail: viewport,
	}));
	update();
	if (anchorViewport && viewport && top !== undefined && trigger.isConnected && viewport.contains(trigger)) {
		const currentTop = trigger.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
		restoreDisclosureScroll(viewport, Math.max(0, viewport.scrollTop + currentTop - top));
	}
	trigger.dispatchEvent(new (win?.Event ?? Event)(disclosureGesture, { bubbles: true }));
}

export function toggleNativeDisclosure(summary: HTMLElement, event: Pick<MouseEvent, 'defaultPrevented' | 'preventDefault'>, target: EventTarget | null) {
	const details = summary.parentElement as HTMLDetailsElement | null;
	if (event.defaultPrevented || details?.tagName !== 'DETAILS'
		|| (target as Element | null)?.closest?.('a[href],button,input,select,textarea,label')) return;
	event.preventDefault();
	preserveDisclosurePosition(summary, () => { details.open = !details.open; });
}

export function bindDisclosureSummary(summary: HTMLElement) {
	summary.classList.add(disclosureSummaryClass);
	summary.addEventListener('click', event => toggleNativeDisclosure(summary, event, event.target));
}
