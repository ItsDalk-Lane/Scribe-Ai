import { flushSync } from 'react-dom';
import type { ComponentPropsWithRef } from 'react';
import { disclosureSummaryClass, preserveDisclosurePosition, toggleNativeDisclosure } from './host/disclosurePosition';

export function updateDisclosure(trigger: HTMLElement, update: () => void) {
	preserveDisclosurePosition(trigger, () => flushSync(update));
}

export function DisclosureSummary({ className, hideIndicator, onClick, ...props }: ComponentPropsWithRef<'summary'> & { hideIndicator?: boolean }) {
	return <summary {...props} className={className ? `${disclosureSummaryClass} ${className}` : disclosureSummaryClass}
		data-disclosure-indicator={hideIndicator ? 'hidden' : undefined} onClick={event => {
			onClick?.(event);
			toggleNativeDisclosure(event.currentTarget, event, event.target);
		}} />;
}
