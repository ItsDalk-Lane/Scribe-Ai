import { useImperativeHandle, useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react';
import { useHostDocument } from './host/PortalProvider';

export interface NativeSlotProps extends Omit<ComponentPropsWithRef<'div'>, 'children' | 'dangerouslySetInnerHTML'> {
	mount: (element: HTMLDivElement) => void | (() => void);
}

export function NativeSlot({ mount, className, ref, ...props }: NativeSlotProps) {
	const element = useRef<HTMLDivElement>(null);
	const owner = useHostDocument();
	useImperativeHandle(ref, () => element.current!, []);
	useLayoutEffect(() => {
		const host = element.current;
		if (!host) return;
		let dispose;
		try { dispose = mount(host); }
		catch (error) { host.replaceChildren(); throw error; }
		return () => {
			try { dispose?.(); }
			finally { host.replaceChildren(); }
		};
	}, [mount, owner]);
	return <div {...props} ref={element} className={className ? 'scribe-ui-native-slot ' + className : 'scribe-ui-native-slot'}/>;
}
