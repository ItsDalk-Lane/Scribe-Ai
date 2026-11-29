import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { Button } from '../../ui/Button';
import { Popover } from '../../ui/Popover';
import { useHostDocument } from '../../ui/host/PortalProvider';
import { isImeComposing } from '../composerKeyboard';
import { uiText } from '../uiText';

interface SelectedPassage {
	quote: string;
	region: HTMLDivElement;
	column: HTMLDivElement;
	left: number;
	top: number;
	width: number;
	height: number;
}

const actionGap = 6;
const selectionTheme = {
	'--scribe-surface-raised': '--scribe-raised',
	'--scribe-border': '--scribe-border',
	'--scribe-shadow-popover': '--scribe-shadow',
	'--scribe-surface-hover': '--scribe-hover',
	'--scribe-surface-pressed': '--scribe-active',
	'--scribe-text': '--scribe-ink',
	'--scribe-accent': '--scribe-accent',
	'--scribe-font': '--font-interface',
	'--scribe-radius-host-sm': '--radius-s',
	'--scribe-cursor': '--cursor',
};

export default function TranscriptSelection({ scroll, content, onQuote, onSideChat }: {
	scroll: RefObject<HTMLDivElement | null>;
	content: RefObject<HTMLDivElement | null>;
	onQuote?: (quote: string) => void;
	onSideChat?: (quote: string) => void;
}) {
	const text = uiText();
	const toolbar = useRef<HTMLDivElement>(null);
	const lastAction = useRef<HTMLButtonElement>(null);
	const tabPosition = useRef<HTMLSpanElement>(null);
	const [hasToolbar, setHasToolbar] = useState(false);
	const bindToolbar = useCallback((element: HTMLDivElement | null) => {
		toolbar.current = element;
		setHasToolbar(element !== null);
	}, []);
	const [passage, setPassage] = useState<SelectedPassage | null>(null);
	const [layout, setLayout] = useState<{ height: number; direction: string; appearance: CSSProperties }>();
	const hostDocument = useHostDocument();
	const selectedRegion = passage?.region;

	useLayoutEffect(() => {
		const source = selectedRegion?.parentElement ?? selectedRegion;
		const panel = toolbar.current;
		const doc = source?.ownerDocument;
		const win = doc?.defaultView;
		if (!hasToolbar || !source || !panel || !doc || !win) return;
		let frame = 0;
		const measure = () => {
			frame = 0;
			if (source.ownerDocument !== doc) return;
			// The shared overlay sits outside the transcript and does not inherit its pane theme.
			const theme = win.getComputedStyle(source);
			const appearance = Object.fromEntries(Object.entries(selectionTheme).map(([token, name]) =>
				[token, theme.getPropertyValue(name).trim()]).filter(([, value]) => value)) as CSSProperties;
			setLayout({ height: panel.offsetHeight, direction: theme.direction, appearance });
		};
		const schedule = () => { if (!frame) frame = win.requestAnimationFrame(measure); };
		measure();
		const changes = new win.MutationObserver(schedule);
		for (let element: HTMLElement | null = source; element; element = element.parentElement) {
			changes.observe(element, { attributes: true, attributeFilter: ['dir', 'class', 'style'] });
		}
		const head = doc.head;
		changes.observe(head, { childList: true, characterData: true, subtree: true,
			attributes: true, attributeFilter: ['media', 'disabled', 'rel', 'href'] });
		head.addEventListener('load', schedule, true);
		const colorScheme = win.matchMedia('(prefers-color-scheme: dark)');
		colorScheme.addEventListener('change', schedule);
		const sizes = new win.ResizeObserver(schedule);
		sizes.observe(panel);
		return () => {
			win.cancelAnimationFrame(frame);
			changes.disconnect();
			sizes.disconnect();
			colorScheme.removeEventListener('change', schedule);
			head.removeEventListener('load', schedule, true);
		};
	}, [hasToolbar, hostDocument, selectedRegion]);

	useEffect(() => {
		const region = scroll.current;
		const column = content.current;
		const doc = region?.ownerDocument;
		const win = doc?.defaultView;
		if (!doc || !win || !region || !column) return;
		let frame = 0;
		let pointer: number | undefined;

		const update = () => {
			if (pointer !== undefined) return;
			const selection = doc.getSelection();
			const inside = selection && !selection.isCollapsed && column.contains(selection.anchorNode) && column.contains(selection.focusNode);
			if (!inside) {
				if (!toolbar.current?.contains(doc.activeElement)) setPassage(null);
				return;
			}
			const quote = selection.toString().trim();
			const bounds = region.getBoundingClientRect();
			const right = bounds.left + region.clientWidth;
			const rect = quote && Array.from(selection.getRangeAt(0).getClientRects()).find((line) =>
				line.width > 0 && line.height > 0 && line.bottom > bounds.top && line.top < bounds.bottom
				&& line.right > bounds.left && line.left < right);
			if (!rect) { setPassage(null); return; }
			const left = Math.max(rect.left, bounds.left);
			setPassage({ quote, region, column, left: left - bounds.left, top: rect.top - bounds.top,
				width: Math.min(rect.right, right) - left, height: rect.height });
		};
		const updateSoon = () => {
			win.cancelAnimationFrame(frame);
			frame = win.requestAnimationFrame(update);
		};
		const dismiss = () => {
			win.cancelAnimationFrame(frame);
			pointer = undefined;
			setPassage(null);
		};
		const start = (event: PointerEvent) => {
			if (!(event.target instanceof win.Node) || toolbar.current?.contains(event.target)) return;
			dismiss();
			if (event.button === 0 && column.contains(event.target)) pointer = event.pointerId;
		};
		const finish = (event: PointerEvent) => {
			if (pointer !== event.pointerId) return;
			pointer = undefined;
			updateSoon();
		};
		const focusActions = (event: KeyboardEvent) => {
			const first = toolbar.current?.querySelector('button');
			if (!first || event.defaultPrevented || isImeComposing(event)) return;
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				doc.getSelection()?.removeAllRanges();
				dismiss();
				return;
			}
			if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
			event.preventDefault();
			first.focus({ preventScroll: true });
		};
		const resize = new win.ResizeObserver(updateSoon);
		resize.observe(region);
		resize.observe(column);
		doc.addEventListener('selectionchange', updateSoon);
		doc.addEventListener('pointerdown', start, true);
		doc.addEventListener('pointerup', finish, true);
		doc.addEventListener('pointercancel', finish, true);
		region.addEventListener('scroll', updateSoon);
		region.addEventListener('keydown', focusActions);
		win.addEventListener('blur', dismiss);
		updateSoon();
		return () => {
			win.cancelAnimationFrame(frame);
			resize.disconnect();
			doc.removeEventListener('selectionchange', updateSoon);
			doc.removeEventListener('pointerdown', start, true);
			doc.removeEventListener('pointerup', finish, true);
			doc.removeEventListener('pointercancel', finish, true);
			region.removeEventListener('scroll', updateSoon);
			region.removeEventListener('keydown', focusActions);
			win.removeEventListener('blur', dismiss);
		};
	}, [content, scroll, hostDocument]);

	const anchor = useMemo(() => {
		if (!passage) return null;
		const { region, column, left, top, width, height } = passage;
		return { contextElement: column, getBoundingClientRect: () => {
			const bounds = region.getBoundingClientRect();
			const owner = region.ownerDocument.defaultView;
			return owner ? new owner.DOMRect(bounds.left + left, bounds.top + top, width, height) : bounds;
		} };
	}, [passage]);

	if (!passage) return null;
	const { quote, region } = passage;
	// Preserve the below-selection fallback even when the pane has to overlap the selection.
	const side = passage.top >= (layout?.height ?? 0) + 2 * actionGap ? 'top' : 'bottom';
	function clear() {
		region.ownerDocument.getSelection()?.removeAllRanges();
		setPassage(null);
	}
	return <>
		<Popover raised anchor={anchor} open ref={bindToolbar} className="scribe-selection-actions" role="group" aria-label={text.chatSelectionPreview}
			dir={layout?.direction || undefined} style={layout?.appearance}
			side={side} align="center" sideOffset={actionGap} collisionPadding={actionGap} initialFocus={false} finalFocus={false}
			collisionAvoidance={{ side: 'shift', align: 'shift', fallbackAxisSide: 'none' }}
			onAnchorHidden={() => setPassage(null)} onPointerDown={event => event.preventDefault()}
			onKeyDown={event => {
				const action = lastAction.current;
				const position = tabPosition.current;
				const doc = event.currentTarget.ownerDocument;
				if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey
					|| event.defaultPrevented || isImeComposing(event.nativeEvent)
					|| !action || event.target !== action || position?.ownerDocument !== doc) return;
				// Continue the same native Tab from the toolbar's original position in the transcript.
				position.focus({ preventScroll: true });
				doc.defaultView?.requestAnimationFrame(() => {
					// Return to the action if the host cancels native traversal after this handler.
					if (doc.activeElement === position && doc.hasFocus() && lastAction.current === action
						&& action.isConnected && action.ownerDocument === doc) action.focus({ preventScroll: true });
				});
			}}
			onOpenChange={(open, detail) => {
				if (open) return;
				if (detail.reason !== 'imperative-action' && (detail.reason !== 'escape-key' || isImeComposing(detail.event))) {
					detail.cancel();
					return;
				}
				const focusInToolbar = toolbar.current?.contains(region.ownerDocument.activeElement);
				clear();
				if (focusInToolbar) region.focus({ preventScroll: true });
			}}>
			{onQuote && <Button variant="ghost" size="sm" ref={onSideChat ? undefined : lastAction}
				onClick={() => { clear(); onQuote(quote); }}>{text.chatAddSelection}</Button>}
			{onSideChat && <Button variant="ghost" size="sm" ref={lastAction}
				onClick={() => { clear(); onSideChat(quote); }}>{text.sideChatAskSelection}</Button>}
		</Popover>
		<span ref={tabPosition} className="scribe-selection-tab-position" aria-hidden="true" tabIndex={hasToolbar ? 0 : -1}
			onFocus={event => {
				const last = lastAction.current;
				if (last?.ownerDocument === event.currentTarget.ownerDocument && !toolbar.current?.contains(event.relatedTarget)) {
					last.focus({ preventScroll: true });
				}
			}} />
	</>;
}
