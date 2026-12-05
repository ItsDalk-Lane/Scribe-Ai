import type { Keymap, Scope } from 'obsidian';
import { CSPProvider } from '@base-ui/react/csp-provider';
import { createContext, useCallback, useContext, useSyncExternalStore, type ReactNode } from 'react';

const scopeClass = 'scribe-ui';
type KeyboardHost = { keymap: Keymap; parentScope: Scope };
const OverlayHost = createContext<{ root: HTMLElement | null; container: HTMLElement | null; keyboard?: KeyboardHost } | null>(null);

export function useOverlayHost() {
	return useContext(OverlayHost);
}

function createContainer(root: HTMLElement): HTMLElement {
	const parent = root.closest<HTMLElement>('.scribe-note-dialog-container') ?? root.ownerDocument.body;
	return parent.createDiv({ cls: scopeClass });
}

function bindRoot(root: HTMLElement) {
	const addedScope = !root.classList.contains(scopeClass);
	root.classList.add(scopeClass);
	let container = createContainer(root);
	const listeners = new Set<() => void>();
	const off = root.onWindowMigrated(() => {
		if (!listeners.size || container.ownerDocument === root.ownerDocument) return;
		container.remove();
		container = createContainer(root);
		for (const listener of listeners) listener();
	});
	return {
		get container() { return container; },
		listeners,
		dispose() {
			off();
			container.remove();
			if (addedScope) root.classList.remove(scopeClass);
		}
	};
}

const roots = new WeakMap<HTMLElement, ReturnType<typeof bindRoot>>();

function subscribe(root: HTMLElement | null, listener: () => void) {
	if (!root) return () => {};
	const binding = roots.get(root) ?? bindRoot(root);
	roots.set(root, binding);
	binding.listeners.add(listener);
	return () => {
		if (binding.listeners.delete(listener) && !binding.listeners.size) {
			roots.delete(root);
			binding.dispose();
		}
	};
}

export function PortalProvider({ root, keyboard, children }: {
	root: HTMLElement | null;
	keyboard?: KeyboardHost;
	children: ReactNode;
}) {
	const listen = useCallback((listener: () => void) => subscribe(root, listener), [root]);
	const getContainer = useCallback(() => {
		if (!root) return null;
		const container = roots.get(root)?.container;
		return container?.ownerDocument === root.ownerDocument ? container : null;
	}, [root]);
	const container = useSyncExternalStore(listen, getContainer, () => null);
	return <CSPProvider disableStyleElements><OverlayHost.Provider value={{ root, container, keyboard }}>
		{children}
	</OverlayHost.Provider></CSPProvider>;
}

export function usePortalContainer(): HTMLElement | null {
	return useOverlayHost()?.container ?? null;
}

export function useHostDocument(): Document | undefined {
	const host = useOverlayHost();
	return host?.container?.ownerDocument ?? host?.root?.ownerDocument;
}
