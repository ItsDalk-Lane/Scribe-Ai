import assert from 'node:assert/strict';
import test from 'node:test';
import { StrictMode, useLayoutEffect } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { PortalProvider, usePortalContainer } from './PortalProvider';

class TestElement {
	nodeType = 1;
	nodeName = 'DIV';
	tagName = 'DIV';
	namespaceURI = 'http://www.w3.org/1999/xhtml';
	textContent = '';
	children = new Set<TestElement>();
	parent: TestElement | null = null;
	classes = new Set<string>();
	classList = { add: (name: string) => this.classes.add(name), remove: (name: string) => this.classes.delete(name),
		contains: (name: string) => this.classes.has(name) };
	listeners = new Set<() => void>();
	constructor(public ownerDocument: TestDocument) {}
	get element() { return this as unknown as HTMLElement; }
	addEventListener() {}
	closest(selector: string): TestElement | null {
		return this.classes.has(selector.slice(1)) ? this : this.parent?.closest(selector) ?? null;
	}
	createDiv({ cls }: { cls: string }) {
		const element = this.ownerDocument.createElement();
		element.classList.add(cls);
		element.parent = this;
		this.children.add(element);
		return element;
	}
	remove() { this.parent?.children.delete(this); this.parent = null; }
	onWindowMigrated(listener: () => void) {
		this.listeners.add(listener);
		return () => { assert(this.listeners.delete(listener)); };
	}
	moveTo(doc: TestDocument) {
		this.ownerDocument = doc;
		for (const listener of this.listeners) listener();
	}
}

class TestDocument {
	nodeType = 9;
	defaultView = { document: this, HTMLIFrameElement: class {} };
	documentElement = new TestElement(this);
	body = new TestElement(this);
	createElement() { return new TestElement(this); }
	addEventListener() {}
}

function Probe({ record }: { record: (node: HTMLElement | null) => void }) {
	const container = usePortalContainer();
	useLayoutEffect(() => record(container), [record, container]);
	return null;
}

void test('views and modals acquire local portal containers and release the last subscription', () => {
	const main = new TestDocument(), popup = new TestDocument();
	const view = main.createElement(), modal = main.createElement();
	modal.classList.add('scribe-ui');
	const reactRoot = createRoot(view.element), modalRoot = createRoot(modal.element);
	const first: (HTMLElement | null)[] = [], second: (HTMLElement | null)[] = [], dialog: (HTMLElement | null)[] = [];
	function render(root: TestElement | null, duplicate: boolean) {
		flushSync(() => reactRoot.render(<StrictMode>
			<PortalProvider root={root?.element ?? null}><Probe record={node => {first.push(node);}}/></PortalProvider>
			{duplicate && <PortalProvider root={view.element}><Probe record={node => {second.push(node);}}/></PortalProvider>}
		</StrictMode>));
	}
	flushSync(() => modalRoot.render(<StrictMode><PortalProvider root={modal.element}>
		<Probe record={node => {dialog.push(node);}}/>
	</PortalProvider></StrictMode>));
	render(view, true);
	const original = first[first.length - 1], separate = dialog[dialog.length - 1];
	assert(first.includes(null));
	assert(original && original.classList.contains('scribe-ui'));
	assert.equal(original, second[second.length - 1]);
	assert.notEqual(original, separate);
	assert.equal(view.listeners.size, 1);
	assert(view.classes.has('scribe-ui') && modal.classes.has('scribe-ui'));
	assert.equal(main.body.children.size, 2);

	render(view, false);
	assert.equal(first[first.length - 1], original);
	const [oldCallback] = view.listeners;
	assert(oldCallback);
	for (const doc of [popup, main, popup]) {
		const previous = first[first.length - 1];
		flushSync(() => view.moveTo(doc));
		const current = first[first.length - 1];
		assert(current && previous && current !== previous);
		assert.equal(current.ownerDocument, doc);
		assert(doc.body.children.has(current as unknown as TestElement));
		assert.equal((previous as unknown as TestElement).parent, null);
		assert.equal(dialog[dialog.length - 1], separate);
		flushSync(() => view.moveTo(doc));
		assert.equal(first[first.length - 1], current);
	}

	render(null, false);
	assert.equal(first[first.length - 1], null);
	assert(!view.classes.has('scribe-ui'));
	assert.equal(view.listeners.size, 0);
	assert.equal(popup.body.children.size, 0);
	render(modal, false);
	assert.equal(first[first.length - 1], separate);
	flushSync(oldCallback);
	assert.equal(popup.body.children.size, 0);
	assert.equal(main.body.children.size, 1);
	reactRoot.unmount();
	reactRoot.unmount();
	assert.equal(main.body.children.size, 1);
	assert.equal(modal.listeners.size, 1);
	modalRoot.unmount();
	assert.equal(main.body.children.size, 0);
	assert.equal(modal.listeners.size, 0);
	assert(modal.classes.has('scribe-ui'));
});

void test('note conversation previews stay inside the active Obsidian modal', () => {
	const doc = new TestDocument();
	const dialog = doc.body.createDiv({ cls: 'scribe-note-dialog-container' });
	const content = dialog.createDiv({ cls: 'modal-content' });
	const root = createRoot(content.element);
	let portal: HTMLElement | null = null;
	flushSync(() => root.render(<PortalProvider root={content.element}><Probe record={node => { portal = node; }} /></PortalProvider>));
	assert.ok(Array.from(dialog.children).some((element) => element.element === portal));
	root.unmount();
	assert.equal(dialog.children.size, 1);
});
