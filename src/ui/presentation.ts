export type ControlSize = 'sm' | 'md';
export type ButtonVariant = 'default' | 'primary' | 'ghost' | 'danger';
export type BadgeTone = 'neutral' | 'active' | 'done' | 'stopped' | 'error';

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
