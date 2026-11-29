export type ControlSize = 'sm' | 'md';
export type ButtonVariant = 'default' | 'primary' | 'ghost' | 'danger';
export type BadgeTone = 'neutral' | 'active' | 'done' | 'stopped' | 'error';
export type CheckboxShape = 'square' | 'round';
export type InputVariant = 'default' | 'error';

function classes(base: string, custom?: string) {
	return custom ? base + ' ' + custom : base;
}

export function buttonAppearance(variant: ButtonVariant, size: ControlSize, className?: string) {
	return { 'data-variant': variant, 'data-size': size, className: classes('scribe-ui-button', className) };
}

export function iconButtonClass(className?: string) {
	return classes('scribe-ui-icon-button', className);
}

export function iconAppearance(size: ControlSize, className?: string) {
	return { 'data-size': size, className: classes('scribe-ui-icon', className) };
}

export function badgeAppearance(tone: BadgeTone, className?: string) {
	return { 'data-tone': tone, className: classes('scribe-ui-badge', className) };
}

export function inputAppearance(variant: InputVariant, size: ControlSize, className?: string) {
	return { 'data-size': size, 'data-variant': variant, className: classes('scribe-ui-input', className) };
}

export function textareaAppearance(variant: InputVariant, className?: string) {
	return { 'data-variant': variant, className: classes('scribe-ui-input scribe-ui-textarea', className) };
}

export function checkboxAppearance(shape: CheckboxShape = 'square', className?: string) {
	return { 'data-shape': shape, className: classes('scribe-ui-checkbox', className) };
}

export function switchClass(className?: string) {
	return classes('scribe-ui-switch', className);
}

export function dialogClass(part: 'layout' | 'heading' | 'body' | 'actions', className?: string) {
	return classes('scribe-ui-dialog-' + part, className);
}

export function listItemClass(className?: string) {
	return classes('scribe-ui-list-item', className);
}

export function spinnerClass(className?: string) { return classes('scribe-ui-spinner', className); }

export function emptyStateClass(className?: string) {
	return classes('scribe-ui-empty-state', className);
}

export function segmentedRadioClass(part: 'group' | 'label' | 'input' | 'text', className?: string) {
	return classes(part === 'input' ? 'scribe-ui-radio' : 'scribe-ui-radio-' + part, className);
}
