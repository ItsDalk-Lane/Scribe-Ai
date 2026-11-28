import assert from 'node:assert/strict';
import test from 'node:test';
import type { Keymap, Scope } from 'obsidian';
import { acceptOverlayChange, bindOverlayEscape, createEscapeLayer } from './overlayEscape';

class TestScope {
	handlers = new Map<string | null, (event: KeyboardEvent) => boolean | undefined>();
	constructor(readonly parent?: TestScope) {}
	register(modifiers: string[] | null, key: string | null, fn: (event: KeyboardEvent) => boolean | undefined) {
		assert.deepEqual(modifiers, key === null ? null : []);
		this.handlers.set(key, fn);
		return key;
	}
	unregister(key: string | null) { this.handlers.delete(key); }
	handle(event: KeyboardEvent): boolean | undefined {
		const fn = this.handlers.get(event.key);
		if (fn && !event.shiftKey) return fn(event);
		return this.handlers.get(null)?.(event) ?? this.parent?.handle(event);
	}
}

class TestDocument extends EventTarget {
	defaultView = new EventTarget();
	body = {};
	activeElement = this.body;
	focused = false;
	scopes: TestScope[] = [];
	hasFocus() { return this.focused; }
	element() {
		const element = { ownerDocument: this, contains: (node: unknown): boolean => node === element };
		return element as unknown as HTMLElement;
	}
	focus(target = this.body) {
		this.activeElement = target;
		this.focused = true;
		this.defaultView.dispatchEvent(new Event('focus'));
		this.dispatchEvent(new Event('focusin'));
	}
	blur() { this.focused = false; this.defaultView.dispatchEvent(new Event('blur')); }
}

void test('the focused host closes the top popup before editor handlers and preserves IME defaults', () => {
	const main = new TestDocument(), popup = new TestDocument();
	let active = main;
	const parent = new TestScope();
	let modalClosed = 0, commands = 0;
	parent.register([], 'Escape', () => { modalClosed++; return false; });
	parent.register([], 'Enter', () => { commands++; return false; });
	const keymap = {
		pushScope(scope: TestScope) { active.scopes.push(scope); },
		popScope(scope: TestScope) {
			for (const doc of [main, popup]) doc.scopes = doc.scopes.filter(item => item !== scope);
		},
	} as unknown as Keymap;
	const firstRoot = main.element(), firstPortal = main.element(), secondRoot = popup.element(), secondPortal = popup.element();
	const attach = (root: HTMLElement, portal: HTMLElement) => {
		const scope = new TestScope(parent);
		const dismissals: number[] = [];
		const detach = bindOverlayEscape(root, portal, keymap, scope as unknown as Scope, createEscapeLayer(() => {dismissals.push(1);}));

		return { scope, detach, dismissals };
	};
	function dispatch(key: string, isComposing = false, keyCode = 0) {
		let stopped = false, defaultPrevented = false;
		const event = { key, keyCode, isComposing, preventDefault() { defaultPrevented = true; }, stopPropagation() { stopped = true; } };
		const scope = active.scopes[active.scopes.length - 1] ?? parent;
		const prevented = scope.handle(event as KeyboardEvent) === false || defaultPrevented;
		return { prevented, stopped };
	}

	main.focus(firstRoot);
	const outer = attach(firstRoot, firstPortal), inner = attach(firstRoot, firstPortal);
	const remote = attach(secondRoot, secondPortal);
	assert.deepEqual(main.scopes, [outer.scope, inner.scope]);
	assert.equal(popup.scopes.length, 0);
	assert.deepEqual(dispatch('Escape'), { prevented: true, stopped: true });
	assert.equal(inner.dismissals.length, 1);
	assert.equal(outer.dismissals.length, 0);
	assert.deepEqual(dispatch('Escape', true), { prevented: false, stopped: false });
	assert.deepEqual(dispatch('Escape', false, 229), { prevented: false, stopped: true });
	assert.equal(modalClosed, 0);
	assert(dispatch('Enter').prevented);
	assert.equal(commands, 1);
	inner.detach();
	assert.deepEqual(main.scopes, [outer.scope]);

	main.focus(main.element());
	assert.equal(main.scopes.length, 0);
	assert(dispatch('Escape').prevented);
	assert.equal(modalClosed, 1);
	main.focus(firstPortal);
	assert.deepEqual(main.scopes, [outer.scope]);
	main.blur();
	active = popup;
	popup.focus(secondPortal);
	assert.deepEqual(popup.scopes, [remote.scope]);
	assert.equal(main.scopes.length, 0);
	// An adopted DOM root may already belong to the next window before React commits its new portal.
	Object.assign(secondRoot,{ownerDocument:main});
	assert(dispatch('Escape').prevented);
	assert.equal(modalClosed, 2);
	outer.detach();
	remote.detach();
	remote.detach();
	assert.equal(remote.scope.handlers.size, 0);
	popup.focus(secondPortal);
	assert.equal(popup.scopes.length, 0);
	assert(dispatch('Escape').prevented);
	assert.equal(modalClosed, 3);
});

void test('rebinding in reverse order keeps the most recently opened layer on top', () => {
	const doc = new TestDocument(), root = doc.element(), portal = doc.element();
	const keymap = { pushScope() {}, popScope() {} } as unknown as Keymap;
	doc.focus(root);
	const calls: number[] = [];
	const earlier = createEscapeLayer(() => calls.push(1)), latest = createEscapeLayer(() => calls.push(2));
	const firstScope = new TestScope(), secondScope = new TestScope();
	const offLatest = bindOverlayEscape(root, portal, keymap, firstScope as unknown as Scope, latest);
	const offEarlier = bindOverlayEscape(root, portal, keymap, secondScope as unknown as Scope, earlier);
	const event = { key:'Escape', preventDefault() {}, stopPropagation() {} } as KeyboardEvent;
	secondScope.handle(event);
	assert.deepEqual(calls, [2]);
	offLatest();
	secondScope.handle(event);
	assert.deepEqual(calls, [2, 1]);
	offEarlier();
	let canceled = false, propagated = false;
	const change = { reason:'escape-key', cancel() { canceled = true; }, allowPropagation() { propagated = true; } };
	assert(!acceptOverlayChange(change));
	assert(canceled && propagated);
	assert(acceptOverlayChange({ ...change, reason:'outside-press' }));
});
