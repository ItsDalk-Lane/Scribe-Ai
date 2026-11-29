import type { Keymap, Modal } from 'obsidian';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { PortalProvider } from './PortalProvider';

export function createModalContentRoot(modal: Modal, keymap: Keymap, target = modal.contentEl) {
	const root = createRoot(target);
	const keyboard = { keymap, parentScope: modal.scope };
	return {
		render(children: ReactNode) {
			root.render(<PortalProvider root={modal.contentEl} keyboard={keyboard} children={children} />);
		},
		unmount() { root.unmount(); },
	};
}
