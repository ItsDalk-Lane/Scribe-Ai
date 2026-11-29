export function updateOverflowTitle(element: HTMLElement, text: Element | null = element,
	apply?: (element: HTMLElement, value: string) => void) {
	const value = text && (text.scrollWidth > text.clientWidth || text.scrollHeight > text.clientHeight)
		? text.textContent ?? '' : '';
	if (apply) apply(element, value);
	else element.title = value;
}
