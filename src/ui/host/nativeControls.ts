import { badgeAppearance, buttonAppearance, checkboxAppearance, dialogClass, iconAppearance, iconButtonClass, inputAppearance, segmentedRadioClass, switchClass, textareaAppearance } from '../presentation';
import type { BadgeTone, ButtonVariant, ControlSize } from '../presentation';

export function createHostButton(parent: HTMLElement, customClass: string, variant: ButtonVariant = 'default', size: ControlSize = 'md') {
	const { className, ...attributes } = buttonAppearance(variant, size, customClass);
	return parent.createEl('button', { cls: className, attr: { type: 'button', ...attributes } });
}

export function createHostIcon<Name extends string>(parent: HTMLElement, name: Name, draw: (element: HTMLElement, name: Name) => void,
	size: ControlSize = 'sm') {
	const { className, ...attributes } = iconAppearance(size);
	const element = parent.createSpan({ cls: className, attr: { 'aria-hidden': 'true', ...attributes } });
	draw(element, name);
	return element;
}

export function createHostIconButton(parent: HTMLElement, name: string, label: string,
	draw: (element: HTMLElement, name: string) => void, className: string, size: ControlSize = 'md') {
	const button = createHostButton(parent, iconButtonClass(className), 'ghost', size);
	button.setAttribute('aria-label', label);
	createHostIcon(button, name, draw, size);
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

export function createHostSwitch(parent: HTMLElement, label: string, checked: boolean, onCheckedChange: (checked: boolean) => void) {
	const button = parent.createEl('button', {
		cls: switchClass(),
		attr: { type: 'button', role: 'switch', 'aria-checked': String(checked), 'aria-label': label },
	});
	button.addEventListener('click', () => onCheckedChange(button.getAttribute('aria-checked') !== 'true'));
	return button;
}

export function createHostTextarea(parent: HTMLElement, options: Omit<DomElementInfo, 'cls'>, customClass?: string) {
	const { className, ...attributes } = textareaAppearance('default', customClass);
	return parent.createEl('textarea', { ...options, cls: className, attr: { ...options.attr, ...attributes } });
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

export function createHostSegmentedRadioGroup(parent: HTMLElement, name: string, labelledBy?: string) {
	return parent.createEl('fieldset', {
		cls: segmentedRadioClass('group'),
		attr: { role: 'radiogroup', name, ...(labelledBy ? { 'aria-labelledby': labelledBy } : {}) },
	});
}

export function createHostSegmentedRadio(group: HTMLFieldSetElement, value: string, label: string) {
	const option = group.createEl('label', { cls: segmentedRadioClass('label') });
	const input = option.createEl('input', { cls: segmentedRadioClass('input'), attr: { type: 'radio', name: group.name, value } });
	const content = option.createSpan({ cls: segmentedRadioClass('text') });
	content.createSpan({ text: label });
	return { input, content };
}
