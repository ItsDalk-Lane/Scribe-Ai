import { DirectionProvider } from '@base-ui/react/direction-provider';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { ListItem } from '../../ui/ListItem';
import { Popover } from '../../ui/Popover';
import { useHostDocument } from '../../ui/host/PortalProvider';
import { isImeComposing } from '../composerKeyboard';

interface JumpEntry {
	id: string;
	label: string;
	hasPreview: boolean;
}

interface Props<Entry extends JumpEntry> {
	entries: Entry[];
	liveEntry?: Entry;
	current?: string;
	label: string;
	/** The transcript's other edge; the preview and the compact list then open toward the transcript. */
	edge?: 'start' | 'end';
	icon?: string;
	onJump: (id: string) => void;
	renderPreview: (entry: Entry, onChoose: () => void) => ReactNode;
	renderListLabel: (entry: Entry) => ReactNode;
}

export default function JumpNavigator<Entry extends JumpEntry>({
	entries, liveEntry, current, label, edge = 'start', icon = 'list', onJump, renderPreview, renderListLabel,
}: Props<Entry>) {
	const listId = useId();
	const nav = useRef<HTMLElement>(null);
	const tabPosition = useRef<HTMLSpanElement>(null);
	const [list, setList] = useState<HTMLOListElement | null>(null);
	const [toggle, setToggle] = useState<HTMLButtonElement | null>(null);
	const [panel, setPanel] = useState<HTMLDivElement | null>(null);
	const [compactWidth, setCompactWidth] = useState<number>();
	const compact = compactWidth !== undefined;
	const [direction, setDirection] = useState<'ltr' | 'rtl'>('ltr');
	const [open, setOpen] = useState(false);
	const [anchor, setAnchor] = useState<{ id: string; element: HTMLButtonElement }>();
	const hostDocument = useHostDocument();
	const preview = !compact && anchor
		? entries.find(({ id }) => id === anchor.id) ?? (liveEntry?.id === anchor.id ? liveEntry : undefined) : undefined;
	const previewIndex = preview && (preview === liveEntry ? entries.length : entries.indexOf(preview));
	const previewId = preview?.id;
	const showPreview = preview?.hasPreview === true;
	const expanded = compact && open;
	const source = expanded ? toggle : showPreview ? anchor?.element : undefined;
	const collisionArea = useMemo(() => {
		const pane = source?.closest<HTMLElement>('.scribe-execution-view');
		return pane ? { root: pane } : undefined;
	}, [source]);

	const close = useCallback(() => {
		setOpen(false);
		setAnchor(undefined);
	}, []);
	const jump = useCallback((id: string) => {
		if (compact) toggle?.focus({ preventScroll: true });
		close();
		onJump(id);
	}, [compact, toggle, close, onJump]);

	useLayoutEffect(() => {
		const container = nav.current?.closest('.scribe-app');
		const win = container?.ownerDocument.defaultView;
		if (!container || !win || container.closest('.scribe-note-dialog')) return;
		const touch = win.matchMedia('(hover: none)');
		const measure = () => {
			if (container.ownerDocument !== win.document) return;
			setCompactWidth(container.getBoundingClientRect().width < 600 || touch.matches ? container.clientWidth : undefined);
		};
		measure();
		const resize = new win.ResizeObserver(measure);
		resize.observe(container);
		touch.addEventListener('change', measure);
		return () => { resize.disconnect(); touch.removeEventListener('change', measure); };
	}, [hostDocument]);

	useLayoutEffect(() => {
		const doc = source?.ownerDocument;
		const win = doc?.defaultView;
		if (!source || !win) return;
		const measure = () => {
			if (source.ownerDocument === doc) setDirection(win.getComputedStyle(source).direction === 'rtl' ? 'rtl' : 'ltr');
		};
		measure();
		const attributes = new win.MutationObserver(measure);
		for (let element: HTMLElement | null = source; element; element = element.parentElement) {
			attributes.observe(element, { attributes: true, attributeFilter: ['dir', 'class', 'style'] });
		}
		return () => attributes.disconnect();
	}, [source, hostDocument]);

	useLayoutEffect(close, [compact, close]);

	useLayoutEffect(() => {
		const win = list?.ownerDocument.defaultView;
		if (!list || !win) return;
		const showCurrent = () => {
			const active = list.querySelector('[aria-current]');
			if (!list.clientHeight || !active) return;
			const bounds = list.getBoundingClientRect();
			const row = active.getBoundingClientRect();
			if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
			if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
		};
		showCurrent();
		const resize = new win.ResizeObserver(showCurrent);
		resize.observe(list);
		return () => resize.disconnect();
	}, [current, list, hostDocument]);

	useEffect(() => {
		const rail = nav.current;
		const doc = rail?.ownerDocument;
		if ((!expanded && !preview) || !rail || !doc || (panel && panel.ownerDocument !== doc)) return;
		const inside = (event: Event) => {
			const path = event.composedPath();
			return path.includes(rail) || (panel !== null && path.includes(panel));
		};
		const dismiss = (event: PointerEvent) => {
			if (rail.ownerDocument === doc && !inside(event)) close();
		};
		const leave = () => {
			if (rail.ownerDocument === doc && !panel?.contains(doc.activeElement)) close();
		};
		const move = (event: PointerEvent) => {
			if (!panel || (event.pointerType !== 'mouse' && event.pointerType !== 'pen')
				|| inside(event) || panel.contains(doc.activeElement)) return;
			const railBounds = rail.getBoundingClientRect();
			const card = panel.getBoundingClientRect();
			const left = Math.min(railBounds.right, card.right);
			const right = Math.max(railBounds.left, card.left);
			// Keep the passage between the rail and its preview open while the mouse crosses it.
			if (event.clientX < left || event.clientX > right || event.clientY < card.top || event.clientY > card.bottom) leave();
		};
		doc.addEventListener('pointerdown', dismiss, true);
		if (showPreview && panel) {
			doc.addEventListener('pointermove', move, true);
			doc.documentElement.addEventListener('pointerleave', leave);
		}
		return () => {
			doc.removeEventListener('pointerdown', dismiss, true);
			doc.removeEventListener('pointermove', move, true);
			doc.documentElement.removeEventListener('pointerleave', leave);
		};
	}, [expanded, preview, showPreview, panel, close, hostDocument]);

	// 预览和当前轮次仍实时更新。保留历史标记在同一层的键，回答转为历史时不丢失焦点。
	const marker = useCallback((entry: Entry, index: number) => {
		const distance = previewIndex === undefined ? 0 : Math.abs(previewIndex - index);
		const reveal = (element: HTMLButtonElement) => {
			if (!compact) setAnchor({ id: entry.id, element });
		};
		return <ListItem key={entry.id} data-previewed={previewId === entry.id || undefined}
			data-preview-distance={distance > 0 && distance <= 3 ? distance : undefined}>
			<Button variant="ghost" size="sm" className="scribe-turn-marker"
				aria-current={current === entry.id ? 'location' : undefined} aria-label={entry.label}
				onMouseEnter={event => reveal(event.currentTarget)}
				onFocus={event => reveal(event.currentTarget)} onClick={() => jump(entry.id)}>
				<span className="scribe-turn-tick" aria-hidden="true" />
				{compact && <span className="scribe-turn-nav-label" aria-hidden="true">{renderListLabel(entry)}</span>}
			</Button>
		</ListItem>;
	}, [previewId, previewIndex, compact, current, jump, renderListLabel]);
	const visible = !compact || expanded;
	const markers = useMemo(() => visible ? entries.map(marker) : [], [visible, entries, marker]);
	const items = visible && <ol className="scribe-turn-nav-items" id={listId} ref={setList}>
		{liveEntry ? [...markers, marker(liveEntry, entries.length)] : markers}
	</ol>;
	return <nav className="scribe-turn-navigator" data-compact={compact || undefined} data-edge={edge === 'end' ? edge : undefined}
		aria-label={label} ref={nav}
		onMouseLeave={() => { if (preview && !showPreview) close(); }}
		onBlur={event => {
			const next = event.relatedTarget;
			if (next && !event.currentTarget.contains(next) && !panel?.parentElement?.contains(next)) close();
		}}
		onKeyDown={event => {
			if (event.defaultPrevented || isImeComposing(event.nativeEvent)) return;
			if (event.key === 'Escape' && preview && !showPreview) {
				event.preventDefault();
				event.stopPropagation();
				anchor?.element.focus({ preventScroll: true });
				close();
				return;
			}
			if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey) return;
			const action = list?.querySelector<HTMLButtonElement>('li:last-child > button');
			const position = tabPosition.current;
			const doc = event.currentTarget.ownerDocument;
			if (!action || event.target !== action || position?.ownerDocument !== doc) return;
			// Let native Tab continue after the navigator's inline position.
			position.focus({ preventScroll: true });
			doc.defaultView?.requestAnimationFrame(() => {
				if (doc.activeElement === position && doc.hasFocus() && action.isConnected && action.ownerDocument === doc) {
					action.focus({ preventScroll: true });
				}
			});
		}}>
		{!compact && items}
		{(compact || showPreview) && <DirectionProvider direction={direction}>
			<Popover raised dir={direction}
				trigger={compact ? <IconButton icon={icon} ref={setToggle} className="scribe-turn-nav-toggle" title={label}
					aria-label={label} aria-expanded={expanded} aria-controls={expanded ? listId : undefined} /> : undefined}
				anchor={compact ? undefined : source} open={expanded || showPreview} ref={setPanel}
				role={compact ? 'dialog' : 'presentation'} className={compact ? 'scribe-turn-list-panel' : 'scribe-turn-preview'}
				style={compact ? { '--scribe-turn-pane-width': `${compactWidth}px` } as CSSProperties : undefined}
				side={compact ? 'top' : edge === 'end' ? 'inline-start' : 'inline-end'} align={compact ? edge : 'center'} sideOffset={compact ? 4 : 24}
				collisionArea={collisionArea} collisionAvoidance={{ side: 'none', align: compact ? 'none' : 'shift' }}
				initialFocus={false} finalFocus={false} onAnchorHidden={close}
				onOpenChange={(next, detail) => {
					if (detail.reason === 'trigger-press') setOpen(next);
					else if (detail.reason === 'imperative-action' || (detail.reason === 'escape-key' && !isImeComposing(detail.event))) {
						const focused = source?.ownerDocument.activeElement;
						if (focused && (nav.current?.contains(focused) || panel?.contains(focused))) source?.focus({ preventScroll: true });
						close();
					} else detail.cancel();
				}}>
				{compact && items}
				{preview && <>{renderPreview(preview, () => jump(preview.id))}</>}
			</Popover>
		</DirectionProvider>}
		{panel && <span className="scribe-turn-tab-position" ref={tabPosition} aria-hidden="true" tabIndex={-1} />}
	</nav>;
}
