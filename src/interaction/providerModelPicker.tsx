import { useLayoutEffect, useState, type ReactElement, type Ref } from 'react';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { EmptyState } from '../ui/EmptyState';
import { Icon } from '../ui/Icon';
import { IconButton } from '../ui/IconButton';
import { Input } from '../ui/Input';
import { ListItem } from '../ui/ListItem';
import { NativeSlot, type NativeSlotProps } from '../ui/NativeSlot';
import { Popover, type PopoverProps } from '../ui/Popover';
import { Tab, TabList, TabPanel, Tabs } from '../ui/Tabs';
import { setTooltip } from '../ui/host/tooltip';
import type { ConfiguredModelType } from '../types';
import { isImeComposing } from './composerKeyboard';
import { updateOverflowTitle } from './overflowTitle';

export interface PickerAutoOpen {
	allowed: () => boolean;
	cancel: () => void;
}

function ModelPickerPopover({ automatic, open, ...props }: PopoverProps & { automatic?: PickerAutoOpen }) {
	const [confirmed, setConfirmed] = useState<PickerAutoOpen>();
	useLayoutEffect(() => {
		if (!automatic) return;
		if (automatic.allowed()) setConfirmed(automatic);
		else automatic.cancel();
	}, [automatic]);
	return <Popover {...props} open={open && (!automatic || confirmed === automatic)} />;
}

export function renderModelPickerPopover(label: string, disabled: boolean, { triggerRef, ...props }:
	PopoverProps & { triggerRef: Ref<HTMLButtonElement>; automatic?: PickerAutoOpen }) {
	return <ModelPickerPopover {...props} className="scribe-model-panel"
		sideOffset={({ anchor, positioner }) => -(anchor.height + positioner.height) / 2}
		collisionAvoidance={{ side: 'shift', align: 'shift' }} collisionPadding={8}
		passEscape={(event) => event.repeat} finalFocus={false}
		trigger={<Button className="scribe-model-trigger" disabled={disabled} ref={triggerRef}>
			<span>{label}</span>
			<Icon name="chevron-down" className="scribe-model-trigger-icon" />
		</Button>} />;
}

export function renderModelPickerRow({ model, selectable, added, mountCapabilities, removeLabel, toggle }: {
	model: string;
	selectable: boolean;
	added: boolean;
	mountCapabilities: NativeSlotProps['mount'];
	removeLabel: string;
	toggle: () => void;
}) {
	return <ListItem as="div" key={model} className="scribe-model-candidate">
		{selectable && <Checkbox shape="round" aria-label={model} checked={added} onChange={toggle} />}
		<div className="scribe-model-panel-summary">
			<span className="scribe-model-panel-name" onPointerEnter={({ currentTarget }) =>
				updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>{model}</span>
			<NativeSlot className="scribe-model-candidate-capabilities" mount={mountCapabilities} />
		</div>
		{added && !selectable && <IconButton icon="x" size="sm" variant="ghost" aria-label={removeLabel} onClick={toggle} />}
	</ListItem>;
}

export function renderModelPickerTab(type: ConfiguredModelType, label: string) {
	return <Tab key={type} value={type}>{label}</Tab>;
}

export function renderModelPickerEmpty(message: string) {
	return <EmptyState className="scribe-models-empty">{message}</EmptyState>;
}

interface PickerPanel {
	title: string;
	titleId: string;
	searchLabel: string;
	setSearchElement: (element: HTMLInputElement | null) => void;
	query: string;
	setQuery: (query: string) => void;
	manualPlaceholder: string;
	setManualElement: (element: HTMLInputElement | null) => void;
	setManual: (manual: string) => void;
	addManual: () => void;
	mountAddButton: NativeSlotProps['mount'];
	typeLabel: string;
	activeType?: ConfiguredModelType;
	selectType: (type: ConfiguredModelType) => void;
	types: readonly ConfiguredModelType[];
	tabs: readonly ReactElement[];
	panelStatus: string;
	rows: readonly ReactElement[];
	empty: ReactElement | null;
}

export function renderModelPickerPanel({ title, titleId, searchLabel, setSearchElement, query, setQuery,
	manualPlaceholder, setManualElement, setManual, addManual, mountAddButton,
	typeLabel, activeType, selectType, types, tabs, panelStatus, rows, empty }: PickerPanel) {
	const statusRow = panelStatus ? <div className="scribe-dialog-muted" role="status">{panelStatus}</div> : null;
	const list = <>
		<div className="scribe-model-checklist" role="list">{rows}</div>
		{empty}
	</>;
	return <>
		<div id={titleId} className="scribe-model-panel-title">{title}</div>
		<Input type="search" className="scribe-provider-search" placeholder={searchLabel} aria-label={searchLabel}
			ref={setSearchElement} value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
		<div className="scribe-manual-model-row">
			<Input placeholder={manualPlaceholder} ref={setManualElement}
				onChange={(event) => setManual(event.currentTarget.value)}
				onKeyDown={(event) => {
					if (event.key !== 'Enter' || isImeComposing(event.nativeEvent)) return;
					event.preventDefault();
					addManual();
				}} />
			<NativeSlot mount={mountAddButton} />
		</div>
		{activeType ? <Tabs className="scribe-model-types" value={activeType} onValueChange={selectType}>
			<TabList className="scribe-model-type-tabs" aria-label={typeLabel} activateOnFocus>{tabs}</TabList>
			{statusRow}
			{types.map((type) => <TabPanel key={type} value={type} keepMounted tabIndex={-1} className="scribe-model-type-results">
				{type === activeType && list}
			</TabPanel>)}
		</Tabs> : <>
			{statusRow}
			<div className="scribe-model-type-results" role="group">{list}</div>
		</>}
	</>;
}
