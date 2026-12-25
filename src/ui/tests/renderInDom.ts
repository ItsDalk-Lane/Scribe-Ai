import { testWindow } from './domWindow';
import { configure, getConfig, within } from '@testing-library/react/pure';
import type { TestContext } from 'node:test';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

export { fireEvent } from '@testing-library/react/pure';

export function renderInDom(t: TestContext, content: ReactNode) {
	const document = testWindow.document;
	const container = document.body.appendChild(document.createElementNS(document.body.namespaceURI, 'section')) as unknown as HTMLElement;
	const root = createRoot(container);
	const unmount = () => root.unmount();
	t.after(() => {
		try { unmount(); }
		finally { container.remove(); }
	});
	const rerender = (next: ReactNode) => flushSync(() => root.render(next));
	rerender(content);
	return { ...within(container), container, rerender, unmount };
}

// The production React build used by node:test has flushSync but does not export act.
export function dispatchInDom(action: () => void) {
	const previous = getConfig();
	configure({ eventWrapper: flushSync });
	try { action(); }
	finally { configure(previous); }
}
