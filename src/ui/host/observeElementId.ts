export function observeElementId(element: HTMLElement, changed: () => void) {
	const win = element.ownerDocument.defaultView;
	if (!win) return;
	const observer = new win.MutationObserver(changed);
	observer.observe(element, { attributes: true, attributeFilter: ['id'] });
	return () => observer.disconnect();
}
