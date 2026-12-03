import { createContext, useCallback, useContext, useMemo, useState, type ComponentProps, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Popover } from '../../ui/Popover';

export interface UsageTipRow { label: string; value?: string; dot?: 'chart' | 'peak' }
export interface UsageTip { title?: string; text?: string; rows?: readonly UsageTipRow[] }

type Anchor = NonNullable<ComponentProps<typeof Popover>['anchor']>;
interface Hovered { tip: UsageTip; anchor: Anchor; side: 'bottom' | 'right'; align: 'start' | 'center' | 'end'; offset: number }

interface HoverApi {
	/** 把提示放在某个元素的下方；align 为 end 时与元素右沿对齐，用于说明图标。 */
	show: (tip: UsageTip, element: HTMLElement, align?: 'center' | 'end') => void;
	/** 让提示跟随鼠标，右侧放不下时翻到左侧。 */
	follow: (tip: UsageTip, context: HTMLElement, x: number, y: number) => void;
	hide: () => void;
}
const Hover = createContext<HoverApi | null>(null);

export function useUsageHover(): HoverApi {
	const hover = useContext(Hover);
	if (!hover) throw new Error('用量页缺少悬浮提示容器');
	return hover;
}

/** 触屏没有悬停，点按不弹提示。 */
export function isMouse(event: ReactPointerEvent): boolean {
	return event.pointerType === 'mouse';
}

function pointer(context: HTMLElement, x: number, y: number): Anchor {
	const rect = { x, y, left: x, top: y, right: x, bottom: y, width: 0, height: 0, toJSON: () => ({}) } as DOMRect;
	return { contextElement: context, getBoundingClientRect: () => rect };
}

/** 用量页同一时刻只显示一个悬浮提示：指标数值、说明图标和图表格子共用。 */
export function UsageHoverProvider({ children }: { children: ReactNode }) {
	const [hovered, setHovered] = useState<Hovered | null>(null);
	const show = useCallback((tip: UsageTip, element: HTMLElement, align: 'center' | 'end' = 'center') =>
		setHovered({ tip, anchor: element, side: 'bottom', align, offset: align === 'end' ? 6 : 8 }), []);
	const follow = useCallback((tip: UsageTip, context: HTMLElement, x: number, y: number) =>
		setHovered({ tip, anchor: pointer(context, x, y), side: 'right', align: 'center', offset: 14 }), []);
	const hide = useCallback(() => setHovered(null), []);
	const api = useMemo(() => ({ show, follow, hide }), [show, follow, hide]);
	return <Hover.Provider value={api}>{children}
		{hovered && <Popover open anchor={hovered.anchor} role="tooltip" className="scribe-usage-tip" side={hovered.side} align={hovered.align}
			sideOffset={hovered.offset} collisionPadding={8} initialFocus={false} finalFocus={false}
			onOpenChange={(next, detail) => {
				if (next) return;
				if (detail.reason === 'escape-key' || detail.reason === 'imperative-action') hide();
				else detail.cancel();
			}}>
			{hovered.tip.title && <div className="scribe-usage-tip-title">{hovered.tip.title}</div>}
			{hovered.tip.text && <p className="scribe-usage-tip-text">{hovered.tip.text}</p>}
			{hovered.tip.rows && <dl className="scribe-usage-tip-rows">{hovered.tip.rows.map((row, index) => <div key={index}>
				<dt>{row.dot && <span className="scribe-usage-tip-dot" data-peak={row.dot === 'peak' ? '' : undefined} />}{row.label}</dt>
				{row.value !== undefined && <dd>{row.value}</dd>}
			</div>)}</dl>}
		</Popover>}
	</Hover.Provider>;
}
