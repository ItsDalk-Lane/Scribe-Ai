import { testWindow } from '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { App } from 'obsidian';

const doc = testWindow.document;
const createElement = doc.createElement.bind(doc);

function withHostDom<Element extends HTMLElement>(element: Element): Element {
	const append = <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, options?: DomElementInfo) => {
		const child = withHostDom(createElement(tag) as unknown as HTMLElementTagNameMap[Tag]);
		const classes = options?.cls;
		if (classes) child.className = Array.isArray(classes) ? classes.join(' ') : classes;
		for (const [key, value] of Object.entries(options?.attr ?? {})) child.setAttribute(key, String(value));
		element.appendChild(child);
		return child;
	};
	element.createEl = append;
	element.createDiv = options => append('div', typeof options === 'string' ? { cls: options } : options);
	element.createSpan = options => append('span', typeof options === 'string' ? { cls: options } : options);
	element.setText = text => element.replaceChildren(text);
	element.addClass = (...classes) => element.classList.add(...classes);
	element.toggleClass = (classes, enabled) => {
		for (const name of typeof classes === 'string' ? [classes] : classes) element.classList.toggle(name, enabled);
	};
	return element;
}

void test('host credential controls keep the native picker, lock both buttons while saving and restore focus on unlink', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:credential-controls', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:credential-controls' ? {
			source: `exports.setIcon = () => {};
				exports.SecretComponent = class {
					constructor(app, host) {
						this.button = host.createEl('button');
						this.button.addEventListener('click', () => app.openPicker());
					}
					setValue(value) { this.button.value = value; }
					onChange() {}
				};`, format: 'commonjs', shortCircuit: true,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { renderCredentialLink } = await import('../credentialLink');
	const parent = withHostDom(doc.body.appendChild(createElement('section')) as unknown as HTMLElement);
	t.after(() => parent.remove());
	const name = parent.createSpan();
	const openPicker = t.mock.fn();
	const app = { openPicker } as unknown as App;
	let id = 'fixture';
	let finish = () => {};
	const saved = new Promise<void>(resolve => { finish = resolve; });
	renderCredentialLink(app, parent, name, {
		text: { credentialLink: 'Link', credentialLinked: 'Linked', credentialUnlink: 'Unlink' },
		read: () => id, isLinked: () => Boolean(id),
		change: async next => { await saved; id = next; },
	});
	const link = parent.querySelector<HTMLButtonElement>('.scribe-secret-button');
	const unlink = parent.querySelector<HTMLButtonElement>('.scribe-secret-unlink');
	assert.ok(link && unlink);
	assert.equal(link.dataset.variant, 'default');
	assert.equal(unlink.dataset.variant, 'ghost');
	assert.equal(unlink.querySelector('.scribe-ui-icon')?.getAttribute('aria-hidden'), 'true');
	assert.equal(unlink.getAttribute('aria-label'), 'Unlink');
	link.click();
	assert.equal(openPicker.mock.callCount(), 1);
	unlink.click();
	assert.ok(link.disabled && unlink.disabled);
	finish();
	await saved;
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(link.textContent, 'Link');
	assert.equal(link.disabled, false);
	assert.ok(unlink.classList.contains('scribe-hidden'));
	assert.equal(doc.activeElement, link);
});
