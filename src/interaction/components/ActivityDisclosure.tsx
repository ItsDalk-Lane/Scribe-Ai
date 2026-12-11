import { updateDisclosure } from '../../ui/Disclosure';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { updateOverflowTitle } from '../overflowTitle';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { setTooltip } from '../../ui/host/tooltip';

function setDisclosureTooltip(element: HTMLElement, value: string) {
	setTooltip(element, value);
	if (value) element.setAttribute('aria-description', value);
	else element.removeAttribute('aria-description');
}

export default function ActivityDisclosure({
	icon, label, labelContent, title, accessibilityLabel, end, preview, expanded, onToggle, children, className, state,
	plain = false, keepMounted = false,
}: {
	icon?: string;
	label: string;
	labelContent?: ReactNode;
	title?: string;
	accessibilityLabel?: string;
	end?: ReactNode;
	preview?: ReactNode;
	expanded: boolean;
	onToggle: () => void;
	children: ReactNode;
	className: string;
	state?: string;
	plain?: boolean;
	keepMounted?: boolean;
}) {
	const bodyId = useId();
	const labelId = useId();
	const labelElement = useRef<HTMLSpanElement>(null);
	const toggle = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		const node = toggle.current;
		if (!node) return;
		if (title) setDisclosureTooltip(node, title);
		else updateOverflowTitle(node, null, setDisclosureTooltip);
	}, [title, plain, accessibilityLabel, label]);
	const open = plain || expanded;
	const [opened, setOpened] = useState(open);
	// 首次展开才渲染详情，之后保留内容以支持收起动画。
	if (open && !opened) setOpened(true);
	return (
		<div className={`scribe-activity-disclosure ${className}`} data-state={state} data-plain={plain || undefined}>
			{!plain && <div className="scribe-activity-heading">
				<Button variant="ghost" className="scribe-activity-toggle" aria-expanded={open} aria-controls={bodyId}
					aria-label={accessibilityLabel ?? label} aria-labelledby={labelId} onClick={event => updateDisclosure(event.currentTarget, onToggle)}
					ref={toggle}
					onPointerEnter={title ? undefined : ({ currentTarget }) => updateOverflowTitle(currentTarget, labelElement.current, setDisclosureTooltip)}>
					<span id={labelId} hidden children={accessibilityLabel ?? label}/>
				</Button>
				{icon && <Icon name={icon} />}
				<span ref={labelElement} className="scribe-activity-label" aria-hidden="true">
					{labelContent ?? label}
				</span>
				{end}
				<span className="scribe-activity-chevron"><Icon name="chevron-right" /></span>
			</div>}
			{preview}
			<div id={bodyId} className="scribe-activity-expansion" aria-hidden={!open} inert={!open}>
				<div className="scribe-activity-body">{(opened || keepMounted) && children}</div>
			</div>
		</div>
	);
}
