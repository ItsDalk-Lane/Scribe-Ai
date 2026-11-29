import type { ComponentProps, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { PortalProvider } from './PortalProvider';

export function createHostContentRoot(target: HTMLElement, overlay: Omit<ComponentProps<typeof PortalProvider>, 'children'> = { root: null }) {
	const root = createRoot(target);
	return {
		render(children: ReactNode) {
			root.render(<PortalProvider {...overlay} children={children} />);
		},
		unmount: () => root.unmount(),
	};
}
