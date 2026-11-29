import { badgeAppearance, buttonAppearance, checkboxAppearance, dialogClass, iconAppearance, iconButtonClass, inputAppearance } from '../presentation';
import type { BadgeTone, ButtonVariant } from '../presentation';

export function createHostButton(parent: HTMLElement, customClass: string, variant: ButtonVariant = 'default') {
	const { className, ...attributes } = buttonAppearance(variant, 'md', customClass);
	return parent.createEl('button', { cls: className, attr: { type: 'button', ...attributes } });
}

export function createHostIcon<Name extends string>(parent: HTMLElement, name: Name, draw: (element: HTMLElement, name: Name) => void,
	size: 'sm' | 'md' = 'sm') {
	const { className, ...attributes } = iconAppearance(size);
	const element = parent.createSpan({ cls: className, attr: { 'aria-hidden': 'true', ...attributes } });
	draw(element, name);
	return element;
}

export function createHostIconButton(parent: HTMLElement, name: string, label: string,
	draw: (element: HTMLElement, name: string) => void, className: string) {
	const button = createHostButton(parent, iconButtonClass(className), 'ghost');
	button.setAttribute('aria-label', label);
	createHostIcon(button, name, draw, 'md');
	return button;
}

export function createHostBadge(parent: HTMLElement, tone: BadgeTone, customClass?: string, attr?: DomElementInfo['attr']) {
	const { className, ...attributes } = badgeAppearance(tone, customClass);
	return parent.createSpan({ cls: className, attr: { ...attr, ...attributes } });
}

export function createHostInput(parent: HTMLElement, options: Omit<DomElementInfo, 'cls'>, customClass?: string) {
	const { className, ...attributes } = inputAppearance('default', 'md', customClass);
	return parent.createEl('input', { ...options, cls: className, attr: { ...options.attr, ...attributes } });
}

export function createHostCheckbox(parent: HTMLElement) {
	const { className, ...attributes } = checkboxAppearance();
	return parent.createEl('input', { cls: className, type: 'checkbox', attr: attributes });
}

export function createHostDialogContainer(parent: HTMLElement) {
	parent.addClass('scribe-ui');
	return parent.createDiv({ cls: dialogClass('layout') });
}

export function createHostDialogLayout(parent: HTMLElement) {
	const layout = createHostDialogContainer(parent);
	const body = layout.createDiv({ cls: dialogClass('body') });
	const actions = layout.createDiv({ cls: dialogClass('actions') });
	return { body, actions };
}
