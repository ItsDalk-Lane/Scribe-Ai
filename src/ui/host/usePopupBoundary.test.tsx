import assert from 'node:assert/strict';
import test from 'node:test';
import { renderInDom } from '../tests/renderInDom';
import { PortalProvider } from './PortalProvider';
import { usePopupBoundary, type PopupCollisionArea } from './usePopupBoundary';

void test('allowing the modal chrome horizontally preserves the scrolling content bounds vertically', t => {
	const fixture = renderInDom(t,
		<div data-testid="shell"><div data-testid="content"><button>Anchor</button></div></div>);
	const doc = fixture.container.ownerDocument;
	const shell = fixture.getByTestId('shell');
	const content = fixture.getByTestId('content');
	const anchor = fixture.getByRole('button', { name: 'Anchor' });
	const portal = renderInDom(t, null).container;
	Object.assign(doc.body, {
		createDiv: ({ cls }: { cls: string }) => {
			portal.className = cls;
			return portal;
		},
	});
	Object.assign(content, { onWindowMigrated: () => () => {} });
	function setRect(element: HTMLElement, x: number, y: number, width: number, height: number) {
		Object.defineProperties(element, {
			getBoundingClientRect: { value: () => ({ x, y, width, height, left: x, right: x + width, top: y, bottom: y + height }) },
			clientWidth: { value: width }, offsetWidth: { value: width },
			clientHeight: { value: height }, offsetHeight: { value: height },
		});
	}
	setRect(doc.documentElement, 0, 0, 1024, 800);
	setRect(shell, 230, 100, 560, 600);
	setRect(content, 247, 130, 526, 553);
	function Probe({ area }: { area?: PopupCollisionArea }) {
		return <output>{JSON.stringify(usePopupBoundary(true, anchor, undefined, area))}</output>;
	}
	const view = renderInDom(t, <PortalProvider root={content}>
		<Probe/><Probe area={{ root: shell }}/><Probe area={{ root: shell, horizontalOnly: true }}/>
	</PortalProvider>);
	assert.deepEqual(view.getAllByRole('status').map(node => JSON.parse(node.textContent ?? 'null') as unknown), [
		{ x: 247, y: 130, width: 526, height: 553 },
		{ x: 230, y: 100, width: 560, height: 600 },
		{ x: 230, y: 130, width: 560, height: 553 },
	]);
});
