import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { Input } from '../../ui/Input';
import { ListItem } from '../../ui/ListItem';
import { Popover } from '../../ui/Popover';
import { useHostDocument } from '../../ui/host/PortalProvider';
import { setTooltip } from '../../ui/host/tooltip';
import { composerShortcut, isImeComposing } from '../composerKeyboard';
import { updateOverflowTitle } from '../overflowTitle';
import { paintProviderIcon } from '../paintProviderIcon';
import { thinkingLabel, uiText } from '../uiText';
import type { ChatModelGroup } from '../useChatModel';
import ThinkingSlider from './ThinkingSlider';
import type { ThinkingSelection } from './ThinkingSlider';

interface Props {
	groups: ChatModelGroup[];
	value: string;
	thinking: ThinkingSelection;
	disabled: boolean;
	saving: boolean;
	selecting: boolean;
	triggerRef?: RefObject<HTMLButtonElement | null>;
	onSelect: (value: string) => Promise<boolean>;
	onThinkingChange: (level: string) => void;
}

interface ModelPanelLayout {
	direction: 'ltr' | 'rtl';
	width: number;
	providerSide: 'before' | 'after' | 'inside';
	providerWidth: number;
}

const providerGap = 4;

function useModelPanelLayout(button: HTMLButtonElement | null, panel: HTMLDivElement | null, open: boolean) {
	const hostDocument = useHostDocument();
	const [layout, setLayout] = useState<ModelPanelLayout>();
	const pane = button?.closest<HTMLElement>('.scribe-app');
	const collisionArea = useMemo(() => pane ? { root: pane } : undefined, [pane]);
	useLayoutEffect(() => {
		const doc = button?.ownerDocument;
		const win = doc?.defaultView;
		if (!open || !pane || !button || !doc || !win) return;
		const measure = () => {
			if (button.ownerDocument !== doc) return;
			const bounds = pane.getBoundingClientRect();
			const anchor = button.getBoundingClientRect();
			const left = Math.max(0, bounds.left) + 4;
			const right = Math.min(doc.documentElement.clientWidth, bounds.right) - 4;
			const direction = win.getComputedStyle(button).direction === 'rtl' ? 'rtl' : 'ltr';
			const rtl = direction === 'rtl';
			const inline = rtl ? right - anchor.left : anchor.right - left;
			const width = Math.max(0, Math.floor(inline >= 310 ? Math.max(170, inline - 146) : inline));
			const parentWidth = Math.min(width, panel?.getBoundingClientRect().width ?? width);
			const before = inline - parentWidth;
			const after = rtl ? anchor.left - left : right - anchor.right;
			const providerSide = before >= 142 ? 'before' : after >= 142 ? 'after' : 'inside';
			const providerWidth = Math.max(0, Math.floor((providerSide === 'before' ? before : after) - providerGap));
			setLayout(previous => previous?.direction === direction && previous.width === width
				&& previous.providerSide === providerSide && previous.providerWidth === providerWidth
				? previous : { direction, width, providerSide, providerWidth });
		};
		measure();
		const sizes = new win.ResizeObserver(measure);
		sizes.observe(pane);
		sizes.observe(button);
		if (panel) sizes.observe(panel);
		const composer = button.closest('.scribe-compose-form');
		if (composer) sizes.observe(composer);
		const direction = new win.MutationObserver(measure);
		for (let element: HTMLElement | null = button; element; element = element.parentElement) {
			direction.observe(element, { attributes: true, attributeFilter: ['dir', 'class', 'style'] });
		}
		doc.addEventListener('scroll', measure, true);
		win.addEventListener('resize', measure);
		return () => {
			sizes.disconnect();
			direction.disconnect();
			doc.removeEventListener('scroll', measure, true);
			win.removeEventListener('resize', measure);
		};
	}, [button, panel, open, pane, hostDocument]);
	return { layout, collisionArea };
}

function ProviderIcon({ id, label }: Pick<ChatModelGroup, 'id' | 'label'>) {
	const attach = useCallback((element: HTMLSpanElement | null) => {
		if (!element) return;
		element.replaceChildren();
		paintProviderIcon(element, id, label);
	}, [id, label]);
	return <span ref={attach} className="scribe-chat-provider-icon" aria-hidden="true" />;
}

function PickerLabel({ id, 'aria-label': label }: { id: string; 'aria-label': string }) {
	return <span id={id} hidden children={label} />;
}

export default function ChatModelPicker({ groups, value, thinking, disabled, saving, selecting, triggerRef, onSelect, onThinkingChange }: Props) {
	const text = uiText();
	const id = useId();
	const modelNameId = useId();
	const dialogLabelId = `${id}-dialog-label`;
	const providerLabelId = `${id}-provider-label`;
	const optionsLabelId = `${id}-options-label`;
	const opening = useRef<symbol | null>(null);
	const [button, setButton] = useState<HTMLButtonElement | null>(null);
	const [panel, setPanel] = useState<HTMLDivElement | null>(null);
	const popup = useRef<HTMLDivElement>(null);
	const providerTrigger = useRef<HTMLButtonElement>(null);
	const searchInput = useRef<HTMLInputElement>(null);
	const providerOptions = useRef<HTMLDivElement>(null);
	const tabPosition = useRef<HTMLSpanElement>(null);
	const [open, setOpen] = useState(false);
	const [browsed, setBrowsed] = useState('');
	const [providersOpen, setProvidersOpen] = useState(false);
	const [query, setQuery] = useState('');
	const currentGroup = groups.find(({ models }) => models.some((model) => model.value === value));
	const current = currentGroup?.models.find((model) => model.value === value);
	const group = groups.find(({ id }) => id === browsed) ?? currentGroup ?? groups.find(({ models }) => models.length) ?? groups[0];
	const models = group?.models.filter(({ id }) => id.toLowerCase().includes(query.trim().toLowerCase())) ?? [];
	const level = thinking.level ?? thinking.levels[0];
	const effort = current && level ? thinkingLabel(text, level) : undefined;
	const modelLabel = current && (effort ? `${current.id} · ${effort}` : current.id);
	const modelName = modelLabel ? `${text.chatChooseModel} · ${modelLabel}` : text.chatChooseModel;
	const expanded = open && !disabled && Boolean(group);
	const { layout, collisionArea } = useModelPanelLayout(button, panel, expanded);

	const bindTrigger = useCallback((element: HTMLButtonElement | null) => {
		if (triggerRef) triggerRef.current = element;
		setButton(element);
	}, [triggerRef]);
	const bindPopup = useCallback((element: HTMLDivElement | null) => {
		popup.current = element;
		setPanel(element);
	}, []);

	const close = useCallback((restore = false) => {
		opening.current = null;
		setOpen(false);
		if (restore) button?.focus({ preventScroll: true });
	}, [button]);

	useEffect(() => {
		if (disabled) close();
	}, [disabled, close]);

	useLayoutEffect(() => {
		if (button) setTooltip(button, modelLabel ?? text.chatModelMissing);
	}, [button, modelLabel, modelName, text.chatModelMissing]);

	useLayoutEffect(() => {
		if (expanded && panel) providerTrigger.current?.focus({ preventScroll: true });
	}, [expanded, panel]);

	useEffect(() => {
		const doc = panel?.ownerDocument;
		if (!expanded || !button || !panel || !doc || button.ownerDocument !== doc) return;
		const dismiss = (event: PointerEvent) => {
			const path = event.composedPath();
			if (button.ownerDocument === doc && !path.includes(button) && !path.includes(panel)) close();
		};
		doc.addEventListener('pointerdown', dismiss, true);
		return () => doc.removeEventListener('pointerdown', dismiss, true);
	}, [expanded, button, panel, close]);

	function show() {
		opening.current = Symbol();
		setBrowsed('');
		setQuery('');
		setProvidersOpen(false);
		setOpen(true);
	}

	function escape() {
		if (providersOpen) {
			providerTrigger.current?.focus({ preventScroll: true });
			setProvidersOpen(false);
		} else close(true);
	}

	async function choose(model: string) {
		const activePanel = popup.current;
		const session = opening.current;
		if (saving || !activePanel || !session) return;
		const doc = activePanel.ownerDocument;
		if (!await onSelect(model) || opening.current !== session || popup.current !== activePanel || activePanel.ownerDocument !== doc) return;
		const focused = doc.activeElement;
		close(Boolean(button?.isConnected && button.ownerDocument === doc && doc.hasFocus()
			&& (focused === button || activePanel.contains(focused))));
	}

	return <div className="scribe-chat-model-picker" onBlur={(event) => {
		if (!expanded || !panel) return;
		const picker = event.currentTarget;
		const contains = (target: Node | null) => picker.contains(target) || panel.parentElement?.contains(target);
		if (event.relatedTarget) {
			if (!contains(event.relatedTarget)) close();
			return;
		}
		const doc = picker.ownerDocument;
		doc.defaultView?.requestAnimationFrame(() => {
			if (picker.ownerDocument === doc && popup.current === panel && panel.ownerDocument === doc
				&& !contains(doc.activeElement)) close();
		});
	}} onKeyDown={(event) => {
		if (!expanded || event.defaultPrevented) return;
		if (composerShortcut(event.nativeEvent) === 'escape') {
			event.preventDefault();
			event.stopPropagation();
			escape();
			return;
		}
		if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || isImeComposing(event.nativeEvent)) return;
		const actions = panel?.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"])');
		const action = actions?.item(actions.length - 1);
		const position = tabPosition.current;
		const doc = event.currentTarget.ownerDocument;
		if (!action || event.target !== action || position?.ownerDocument !== doc) return;
		// Continue native Tab at the model trigger's inline location, even though the popup is portaled.
		position.focus({ preventScroll: true });
		doc.defaultView?.requestAnimationFrame(() => {
			if (doc.activeElement === position && doc.hasFocus() && action.isConnected && action.ownerDocument === doc) {
				action.focus({ preventScroll: true });
			}
		});
	}}>
		<Popover trigger={<Button ref={bindTrigger} variant="ghost" size="sm" className="scribe-compose-model" disabled={disabled || !group}
			aria-label={modelName} aria-labelledby={modelNameId} aria-haspopup="dialog"
			aria-expanded={expanded} aria-controls={expanded ? id : undefined} aria-disabled={saving || undefined}
			onKeyDown={(event) => {
				if (!expanded && !saving && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
					event.preventDefault();
					show();
				}
			}}>
			<span>{current?.id ?? text.chatNoModelSelected}</span>
			{effort && <span className="scribe-compose-effort">{effort}</span>}
			<Icon name="chevron-down" />
			<span id={modelNameId} hidden children={modelName} />
		</Button>}
			raised id={id} anchor={button} open={expanded} className="scribe-chat-model-panel" ref={bindPopup} aria-labelledby={dialogLabelId}
			dir={layout?.direction} side="top" align="end" sideOffset={4} collisionPadding={4}
			collisionArea={collisionArea} collisionAvoidance={{ side: 'none', align: 'none' }}
			initialFocus={false} finalFocus={false} passEscape={event => event.repeat}
			onAnchorHidden={() => close()} data-provider-side={layout?.providerSide}
			style={layout && { '--scribe-model-width': `${layout.width}px`, '--scribe-provider-width': `${layout.providerWidth}px` } as CSSProperties}
			onOpenChange={(next, detail) => {
				if (detail.reason === 'trigger-press') {
					if (expanded) close();
					else if (next && !saving && !disabled && group) show();
					else detail.cancel();
				} else if (detail.reason === 'imperative-action'
					|| (detail.reason === 'escape-key' && composerShortcut(detail.event) === 'escape')) {
					if (providersOpen) detail.cancel();
					escape();
				} else detail.cancel();
			}}>
			<PickerLabel id={dialogLabelId} aria-label={text.chatChooseModel} />
			{group && <>
				<div className="scribe-chat-provider-row" onPointerLeave={(event) => {
					if (event.pointerType !== 'mouse') return;
					if (providerOptions.current?.contains(event.currentTarget.ownerDocument.activeElement)) return;
					setProvidersOpen(false);
				}} onBlur={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget)) setProvidersOpen(false);
				}}>
					<Button variant="ghost" className="scribe-chat-provider-trigger" ref={providerTrigger}
						aria-label={`${text.chatChooseProvider} · ${group.label}`} aria-expanded={providersOpen}
						aria-controls={providersOpen ? `${id}-providers` : undefined}
						onPointerEnter={(event) => { if (event.pointerType === 'mouse') setProvidersOpen(true); }}
						onClick={() => setProvidersOpen(true)}>
						<ProviderIcon id={group.id} label={group.label} /><span>{group.label}</span><Icon name="chevron-right" />
					</Button>
					{providersOpen && <div className="scribe-chat-provider-flyout">
						<div className="scribe-ui-popover scribe-chat-provider-options" ref={providerOptions}
							id={`${id}-providers`} role="group" aria-labelledby={providerLabelId}>
							<PickerLabel id={providerLabelId} aria-label={text.chatChooseProvider} />
							<ul>
								{groups.map(({ id, label }) => <ListItem key={id}><Button variant="ghost" aria-current={id === group.id || undefined} onClick={() => {
									setBrowsed(id);
									setQuery('');
									searchInput.current?.focus({ preventScroll: true });
									setProvidersOpen(false);
								}}>
									<ProviderIcon id={id} label={label} /><span>{label}</span>{id === group.id && <Icon name="check" />}
								</Button></ListItem>)}
							</ul>
						</div>
					</div>}
				</div>
				<div className="scribe-chat-model-body">
					<label className="scribe-chat-model-search">
						<span>{text.models}</span>
						<Icon name="search" />
						<Input ref={searchInput} size="sm" type="search" aria-label={text.searchAvailableModels} placeholder={text.searchAvailableModels}
							value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
					</label>
					<div className="scribe-chat-model-options" role="group" aria-labelledby={optionsLabelId} aria-busy={saving || undefined}
						onKeyDown={(event) => {
							if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
							event.preventDefault();
							const rows = Array.from(event.currentTarget.querySelectorAll('button'));
							const index = rows.findIndex((row) => row === event.target);
							const next = rows[(index + (event.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length];
							next?.focus();
						}}>
						<PickerLabel id={optionsLabelId} aria-label={text.chatChooseModel} />
						{models.length > 0 && <ul>
							{models.map((model, index) => {
								const nameId = `${id}-model-${index}`;
								const visionId = `${nameId}-vision`;
								return <ListItem key={model.value}><Button variant="ghost"
									onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget.querySelector('span'), setTooltip)}
									aria-labelledby={model.vision ? `${nameId} ${visionId}` : nameId}
									aria-current={value === model.value || undefined} aria-disabled={saving || undefined} onClick={() => void choose(model.value)}>
									<span id={nameId}>{model.id}</span>
									{model.vision && <small id={visionId}>{text.chatVisionModel}</small>}
									{value === model.value && <Icon name="check" />}
								</Button></ListItem>;
							})}
						</ul>}
						{!models.length && <EmptyState role="status">{group.models.length ? text.noModelsMatch : text.noModelsAdded}</EmptyState>}
					</div>
					{currentGroup === group && <ThinkingSlider {...thinking} disabled={disabled || selecting} onChange={onThinkingChange} />}
				</div>
			</>}
		</Popover>
		{panel && <span ref={tabPosition} className="scribe-chat-model-tab-position" tabIndex={-1} aria-hidden="true" />}
	</div>;
}
