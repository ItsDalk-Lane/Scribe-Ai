import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, Dispatch, ReactNode, SetStateAction } from 'react';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Popover } from '../../ui/Popover';
import { setTooltip } from '../../ui/host/tooltip';
import { isImeComposing } from '../composerKeyboard';
import { updateOverflowTitle } from '../overflowTitle';
import { usePopoverHover } from './usePopoverHover';

type ActiveMetric = { id: string; pinned: boolean; anchor: HTMLButtonElement } | null;
const ActiveMetric = createContext<[ActiveMetric, Dispatch<SetStateAction<ActiveMetric>>]>([null, () => {}]);

export function MetricPopoverProvider({ children }: { children: ReactNode }) {
	return <ActiveMetric.Provider value={useState<ActiveMetric>(null)}>{children}</ActiveMetric.Provider>;
}

export default function MetricPopover({ label, icon, heading, value, children, wrapValues = false, hover = false, showHeading = true,
	iconOnly = false, interactive = false, panelClassName }: {
	label: ReactNode; icon: string | ReactNode; heading: string; value?: string; children: ReactNode; wrapValues?: boolean; hover?: boolean; showHeading?: boolean;
	iconOnly?: boolean; interactive?: boolean; panelClassName?: string;
}) {
	const id = useId();
	const labelId = useId();
	const [active, setActive] = useContext(ActiveMetric);
	const trigger = useRef<HTMLButtonElement>(null);
	const [panel, setPanel] = useState<HTMLDivElement | null>(null);
	const labelElement = useRef<HTMLSpanElement>(null);
	const focusOnPin = useRef(false);
	const open = active?.id === id;
	const pinned = open && active.pinned;
	const anchor = open ? active.anchor : null;
	const host = anchor?.closest<HTMLElement>('.scribe-app');
	const inComposer = Boolean(anchor?.closest('.scribe-composer-context'));
	const rtl = anchor?.ownerDocument.defaultView?.getComputedStyle(anchor).direction === 'rtl';
	// Keep the composer aligned to the physical right edge and other metrics to the left.
	const align = inComposer !== rtl ? 'end' : 'start';
	const composer = inComposer ? null : host?.querySelector<HTMLElement>('.scribe-task-input');
	const collisionArea = useMemo(() => host ? { root: host, bottom: composer } : undefined, [host, composer]);
	const closePreview = useCallback(() => setActive((previous) => previous?.id === id && !previous.pinned ? null : previous), [id, setActive]);
	const preview = usePopoverHover(trigger, panel, hover && !active?.pinned, open && !pinned, () => {
		const button = trigger.current;
		if (button) setActive((previous) => previous?.pinned ? previous : { id, pinned: false, anchor: button });
	}, closePreview);

	const close = useCallback((restoreFocus: boolean) => {
		focusOnPin.current = false;
		setActive((previous) => previous?.id === id ? null : previous);
		if (!restoreFocus || !anchor) return;
		const doc = anchor.ownerDocument;
		const focused = doc.activeElement;
		doc.defaultView?.requestAnimationFrame(() => {
			if (anchor.isConnected && anchor.ownerDocument === doc && (doc.activeElement === focused || doc.activeElement === doc.body)
				&& !host?.querySelector('.scribe-metric-label[aria-expanded="true"]')) {
				anchor.focus({ preventScroll: true });
			}
		});
	}, [anchor, host, id, setActive]);

	function pin(focus = false) {
		const button = trigger.current;
		if (!button) return;
		preview.cancel();
		focusOnPin.current = focus;
		setActive({ id, pinned: true, anchor: button });
	}

	useEffect(() => () => setActive((previous) => previous?.id === id ? null : previous), [id, setActive]);

	useLayoutEffect(() => {
		const doc = panel?.ownerDocument;
		const win = doc?.defaultView;
		if (!open || !anchor || !panel || !doc || !win || anchor.ownerDocument !== doc) return;
		const transcript = anchor.closest<HTMLElement>('.scribe-chat-scroll');
		const ownsAnchor = () => anchor.isConnected && anchor.ownerDocument === doc;
		const outside = (event: Event) => {
			const path = event.composedPath();
			if (ownsAnchor() && !path.includes(anchor) && !path.includes(panel)) close(false);
		};
		const blur = () => { if (ownsAnchor()) close(pinned); };
		doc.addEventListener('click', outside, true);
		doc.addEventListener('focusin', outside, true);
		win.addEventListener('blur', blur);
		// The transcript decides when to dismiss a turn's metric, while the full pane positions it.
		const checkTranscript = () => {
			if (!transcript || !ownsAnchor()) return;
			const button = anchor.getBoundingClientRect();
			const viewport = transcript.getBoundingClientRect();
			if (button.bottom <= viewport.top || button.top >= viewport.bottom) close(pinned);
		};
		const resize = transcript && new win.ResizeObserver(checkTranscript);
		if (transcript && resize) {
			resize.observe(transcript);
			resize.observe(anchor);
			doc.addEventListener('scroll', checkTranscript, true);
			checkTranscript();
		}
		return () => {
			doc.removeEventListener('click', outside, true);
			doc.removeEventListener('focusin', outside, true);
			win.removeEventListener('blur', blur);
			doc.removeEventListener('scroll', checkTranscript, true);
			resize?.disconnect();
		};
	}, [open, pinned, anchor, panel, close]);

	useLayoutEffect(() => {
		if (!pinned || !panel || !focusOnPin.current) return;
		focusOnPin.current = false;
		panel.focus({ preventScroll: true });
	}, [pinned, panel]);

	function updateTooltip(element: HTMLButtonElement) {
		if (!iconOnly) updateOverflowTitle(element, labelElement.current, setTooltip);
	}

	return <div className="scribe-metric-anchor" onKeyDown={(event) => {
		if (!open || event.defaultPrevented || isImeComposing(event.nativeEvent)) return;
		if (interactive && event.key === 'Tab' && pinned && panel?.contains(event.target as Node)) return;
		if (event.key === 'Escape' || event.key === 'Tab') {
			if (pinned || event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
			}
			close(pinned);
		}
	}}>
		<Button variant="ghost" size="sm" ref={trigger} className="scribe-metric-label" aria-haspopup="dialog"
			aria-label={iconOnly ? (typeof label === 'string' ? label : heading) : undefined}
			aria-labelledby={iconOnly ? undefined : labelId} aria-expanded={open} aria-controls={open ? id : undefined}
			onFocus={(event) => updateTooltip(event.currentTarget)}
			onPointerEnter={(event) => { updateTooltip(event.currentTarget); preview.enter(event); }} onPointerLeave={preview.cancel}
			onClick={() => { if (pinned) close(true); else pin(true); }}>
			{typeof icon === 'string' ? <Icon name={icon} /> : icon}
			{!iconOnly && <span id={labelId} ref={labelElement}>{label}</span>}
		</Button>
		{open && <Popover raised id={id} anchor={anchor} open ref={setPanel}
			className={panelClassName ? 'scribe-metric-panel ' + panelClassName : 'scribe-metric-panel'} aria-label={heading} tabIndex={-1}
			dir={rtl ? 'rtl' : 'ltr'} side="top" align={align} sideOffset={4} collisionArea={collisionArea}
			collisionPadding={{ top: 6, right: 6, bottom: 4, left: 6 }}
			collisionAvoidance={{ side: inComposer ? 'none' : 'flip', align: 'shift', fallbackAxisSide: 'none' }}
			initialFocus={false} finalFocus={false} onAnchorHidden={() => close(false)}
			onOpenChange={(next, detail) => {
				if (next) return;
				if (detail.reason === 'imperative-action' || detail.reason === 'escape-key') close(pinned);
				else detail.cancel();
			}}
			data-wrap-values={wrapValues || undefined} data-hide-heading={!showHeading || undefined}
			onPointerDownCapture={() => { if (!interactive && !pinned) pin(); }} onFocusCapture={() => { if (!interactive && !pinned) pin(); }}>
			{showHeading && <header><strong>{typeof icon === 'string' && <Icon name={icon} />}{heading}</strong>{value && <span>{value}</span>}</header>}
			{children}
		</Popover>}
	</div>;
}

export function MetricRows({ rows }: { rows: readonly (readonly [string, string | undefined])[] }) {
	return <dl>{rows.map(([label, value]) => value === undefined ? null : <div key={label}>
		<dt>{label}</dt><dd onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>{value}</dd>
	</div>)}</dl>;
}

export function ContextRing({ percent }: { percent: number }) {
	return <span className="scribe-context-ring" aria-hidden="true"
		style={{ '--scribe-context-progress': `${Math.min(100, percent)}%` } as CSSProperties} />;
}
