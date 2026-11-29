import { useLayoutEffect, useState, type CSSProperties } from 'react';
import { useHostDocument } from '../../ui/host/PortalProvider';

const readingTokens = {
	'--scribe-surface-subtle': '--scribe-surface',
	'--scribe-surface-raised': '--scribe-raised',
	'--scribe-radius-host-md': '--scribe-radius-code',
	'--scribe-border': '--scribe-border',
	'--scribe-text': '--scribe-ink',
	'--scribe-text-muted': '--scribe-muted',
	'--scribe-surface-hover': '--scribe-hover',
	'--scribe-danger': '--scribe-error',
	'--scribe-success': '--scribe-success',
	'--scribe-accent': '--scribe-accent',
	'--scribe-font': '--font-interface',
};

export function useSlashReadingTheme(anchor: HTMLElement | null) {
	const doc = useHostDocument();
	const [theme, setTheme] = useState<CSSProperties>();
	useLayoutEffect(() => {
		const win = doc?.defaultView;
		if (!anchor || !doc || !win || anchor.ownerDocument !== doc) {
			setTheme(undefined);
			return;
		}
		let frame = 0;
		const update = () => {
			frame = 0;
			if (anchor.ownerDocument !== doc) return;
			// The portal is outside the pane that supplies these presentation values.
			const style = win.getComputedStyle(anchor);
			const paneTheme = Object.fromEntries(Object.entries(readingTokens).map(([token, property]) =>
				[token, style.getPropertyValue(property).trim()] as const).filter(([, value]) => value));
			const body = win.getComputedStyle(doc.body);
			const paneValues = anchor.computedStyleMap?.();
			const bodyValues = doc.body.computedStyleMap?.();
			for (const property of new Set([...Array.from(style), ...Array.from(body)])) {
				if (!property.startsWith('--') || property.startsWith('--scribe-')) continue;
				// CSSOM serializes both an empty token and an unset value as an empty string.
				const value = style.getPropertyValue(property) || (paneValues?.has(property) ? ' ' : '');
				const inherited = body.getPropertyValue(property) || (bodyValues?.has(property) ? ' ' : '');
				if (value !== inherited) paneTheme[property] = value || 'initial';
			}
			setTheme(paneTheme);
		};
		const schedule = () => { if (!frame) frame = win.requestAnimationFrame(update); };
		update();
		const observer = new win.MutationObserver(schedule);
		for (let element: HTMLElement | null = anchor; element; element = element.parentElement) {
			observer.observe(element, { attributes: true, attributeFilter: ['dir', 'class', 'style'] });
		}
		const head = doc.head;
		observer.observe(head, { childList: true, characterData: true, subtree: true,
			attributes: true, attributeFilter: ['media', 'disabled', 'rel', 'href'] });
		head.addEventListener('load', schedule, true);
		const scheme = win.matchMedia('(prefers-color-scheme: dark)');
		scheme.addEventListener('change', schedule);
		return () => {
			win.cancelAnimationFrame(frame);
			observer.disconnect();
			head.removeEventListener('load', schedule, true);
			scheme.removeEventListener('change', schedule);
		};
	}, [anchor, doc]);
	return theme;
}
