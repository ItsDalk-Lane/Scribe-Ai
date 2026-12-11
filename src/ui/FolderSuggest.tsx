import { Autocomplete as Parts } from '@base-ui/react/autocomplete';
import { useCallback, useMemo, useRef, useState } from 'react';
import { Input, type InputProps } from './Input';
import { keepComposition } from './host/popupKeyboard';
import { usePortalContainer } from './host/PortalProvider';
import { fitPopupToAvailableSpace, usePopupBoundary } from './host/usePopupBoundary';
import { useOverlayEscape } from './host/useOverlayEscape';

export interface FolderSuggestProps extends Omit<InputProps, 'value' | 'defaultValue' | 'onChange' | 'list' | 'type'> {
	/** 候选目录。可见性规则由调用方决定；组件只做匹配与排序。 */
	folders: readonly string[];
	value: string;
	onChange: (value: string) => void;
}

function matchesQuery(folder: string, query: string) {
	return folder.toLowerCase().includes(query.trim().toLowerCase());
}

/** 目录建议输入框：外观对齐宿主设置页的目录建议弹窗。自由文本始终有效，候选只辅助填充，选定不提交表单。 */
export function FolderSuggest({ folders, value, onChange, disabled, size, variant, htmlSize, ...inputAttributes }: FolderSuggestProps) {
	const container = usePortalContainer();
	const anchor = useRef<HTMLInputElement>(null);
	const [open, setOpen] = useState(false);
	// 与宿主建议一致：浅层目录在前，同层按字母序。
	const sorted = useMemo(() => [...folders].sort((a, b) =>
		a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0)), [folders]);
	const expanded = open && container !== null && sorted.some(folder => matchesQuery(folder, value));
	const { actionsRef, acceptChange } = useOverlayEscape(open, expanded);
	const closeWhenHidden = useCallback(() => {
		setOpen(false);
		actionsRef.current?.unmount();
	}, [actionsRef]);
	const boundary = usePopupBoundary(open, anchor, closeWhenHidden);
	const fitPopup = useCallback((popup: HTMLElement | null) => fitPopupToAvailableSpace(popup, true), []);
	return <Parts.Root<string> items={sorted} filter={(item, query) => matchesQuery(item, query)}
		autoHighlight="always" openOnInputClick disabled={disabled} value={value}
		onValueChange={next => onChange(next)}
		open={expanded}
		onOpenChange={(next, detail) => {
			if (disabled) { detail.cancel(); return; }
			if (!acceptChange(detail)) return;
			setOpen(next);
		}}
		actionsRef={actionsRef}>
		<Parts.Input ref={anchor} render={<Input size={size} variant={variant} htmlSize={htmlSize}/>} disabled={disabled}
			{...inputAttributes} onKeyDown={keepComposition} onKeyUp={keepComposition}/>
		<Parts.Portal container={container}>
			<Parts.Positioner className="scribe-ui-popover-positioner" sideOffset={4} align="start"
				collisionBoundary={boundary} collisionPadding={0}>
				<Parts.Popup ref={fitPopup} className="scribe-ui-popover scribe-folder-suggest">
					<Parts.List>{(item: string) =>
						<Parts.Item key={item} value={item} className="scribe-ui-popup-item scribe-folder-suggest-item">{item}</Parts.Item>}
					</Parts.List>
				</Parts.Popup>
			</Parts.Positioner>
		</Parts.Portal>
	</Parts.Root>;
}
