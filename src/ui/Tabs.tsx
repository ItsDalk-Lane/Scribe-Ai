import { Tabs as Parts } from '@base-ui/react/tabs';
import { useRender } from '@base-ui/react/use-render';
import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState } from 'react';

function useIds() { return useState(() => new Map<unknown, string>()); }
type Registry = ReturnType<typeof useIds>;
const Group = createContext<{ tabs: Registry; panels: Registry } | null>(null);

export function Tabs(props: Parts.Root.Props) {
	const tabs = useIds();
	const panels = useIds();
	return <Group.Provider value={{ tabs, panels }}><Parts.Root {...props}/></Group.Provider>;
}

// Base UI can register a generated ID even when the final host element has a caller-supplied ID.
function useActualId(registry: Registry | undefined, value: unknown, custom: boolean) {
	const setIds = registry?.[1];
	const fallbackId = useId();
	const readId = useRef<(() => void) | null>(null);
	useLayoutEffect(() => { readId.current?.(); });
	return useCallback((element: HTMLElement | null) => {
		if (!custom || !element || !setIds) return;
		let actualId: string | undefined;
		const publish = () => {
			if (!element.id) element.id = fallbackId;
			const id = element.id;
			if (id === actualId) return;
			actualId = id;
			setIds(previous => previous.get(value) === id ? previous : new Map(previous).set(value, id));
		};
		readId.current = publish;
		publish();
		const win = element.ownerDocument.defaultView;
		const observer = win && new win.MutationObserver(publish);
		observer?.observe(element, { attributes: true, attributeFilter: ['id'] });
		return () => {
			observer?.disconnect();
			readId.current = null;
			setIds(previous => {
				if (previous.get(value) !== actualId) return previous;
				const next = new Map(previous);
				next.delete(value);
				return next;
			});
		};
	}, [custom, value, setIds, fallbackId]);
}

export function TabPanel({ id, ...props }: Parts.Panel.Props) {
	const group = useContext(Group);
	const ref = useActualId(group?.panels, props.value, Boolean(id || props.render));
	const tabId = group?.tabs[0].get(props.value);
	return useRender({ ref, render: <Parts.Panel {...(tabId ? { 'aria-labelledby': tabId } : {})}
		{...props} {...(id !== undefined ? { id } : {})}/> });
}

export function TabList({ className, ...props }: Parts.List.Props) {
	return <Parts.List {...props} className={state =>
		['scribe-ui-tab-list', typeof className === 'function' ? className(state) : className].filter(Boolean).join(' ')}/>;
}

export function Tab({ className, ...props }: Parts.Tab.Props) {
	const group = useContext(Group);
	const ref = useActualId(group?.tabs, props.value, Boolean(props.render));
	const panelId = group?.panels[0].get(props.value);
	return useRender({ ref, render: <Parts.Tab {...(panelId ? { 'aria-controls': panelId } : {})} {...props}
		data-variant="ghost" className={state =>
			['scribe-ui-button scribe-ui-tab', typeof className === 'function' ? className(state) : className].filter(Boolean).join(' ')}/> });
}
