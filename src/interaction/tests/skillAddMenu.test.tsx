import { testWindow } from '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { flushSync } from 'react-dom';
import type ScribeAiPlugin from '../../main';
import type { SkillPageHandle } from '../skills/skillUi';

void test('the skill menu keeps the settings keymap and does not take focus back from a dialog or outside action', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:skill-add-menu-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:skill-add-menu-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				Object.assign(window.HTMLElement.prototype, {
					createDiv({ cls = '', text = '' } = {}) {
						const child = this.appendChild(this.ownerDocument.createElement('div'));
						child.className = cls;
						child.textContent = text;
						return child;
					},
					addClass(cls) { this.classList.add(cls); },
					setText(text) { this.textContent = text; },
					empty() { this.replaceChildren(); },
					onWindowMigrated: () => () => {},
				});
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.Scope = class {
					constructor(parent) { this.parent = parent; }
					register(_modifiers, _key, callback) { this.keydown = callback; return callback; }
					unregister() { this.keydown = undefined; }
				};
				exports.Setting = class {
					setName() { return this; }
					setDesc() { return this; }
					addButton() { return this; }
					addText() { return this; }
				};
				exports.Modal = class {
					modalEl = document.createElement('section');
					titleEl = this.modalEl.appendChild(document.createElement('h2'));
					contentEl = this.modalEl.appendChild(document.createElement('div'));
					constructor() { this.modalEl.addEventListener('close', () => this.close()); }
					open() {
						document.activeElement?.blur();
						document.body.append(this.modalEl);
						this.onOpen();
						this.contentEl.querySelector('button:not([disabled])')?.focus();
					}
					close() { this.modalEl.remove(); this.onClose(); }
				};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { renderSkillSettings } = await import('../skills/skillUi');
	const document = testWindow.document as unknown as Document;
	const container = document.body.createDiv();
	const outside = document.body.createDiv();
	outside.tabIndex = 0;
	const parentScope = {};
	type Scope = { parent: object; keydown(event: KeyboardEvent): boolean | undefined };
	const scopes = new Set<Scope>();
	const app = { setting: { scope: parentScope, close() {} }, scope: {}, keymap: {
		pushScope(scope: Scope) { scopes.add(scope); }, popScope(scope: Scope) { scopes.delete(scope); },
	} };
	const skills = {
		library: { list: async () => [], builtinStatus: async () => [], searchSystem: async () => ({ candidates: [], warnings: [] }) },
		budgetStatus: () => ({ omitted: [], shortened: false }), options: () => ({ sharedDirectories: [] }), subscribe: () => () => {},
	};
	const plugin = { app, services: { orchestration: { skills }, settings: {} } } as unknown as ScribeAiPlugin;
	let page: SkillPageHandle | undefined;
	flushSync(() => { page = renderSkillSettings(plugin, container, () => {}); });
	t.after(() => { page?.dispose(); container.remove(); outside.remove(); });
	const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
	assert(trigger);
	const items = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
	const openMenu = (name: string) => {
		trigger.focus();
		flushSync(() => trigger.click());
		const item = items().find(node => node.textContent === name);
		assert(item);
		flushSync(() => item.focus());
		assert.equal(document.activeElement, item);
		return item;
	};
	for (const name of ['System search', 'Local import']) {
		const item = openMenu(name);
		flushSync(() => item.click());
		await Promise.resolve();
		assert.equal(items().length, 0);
		const dialog = Array.from(document.querySelectorAll<HTMLElement>('.scribe-skill-modal')).find(node => node.querySelector('h2')?.textContent === name);
		assert(dialog && dialog.querySelector('button'));
		assert(document.activeElement === document.body || dialog.contains(document.activeElement), `${name} keeps focus away from the background settings`);
		dialog.dispatchEvent(new testWindow.Event('close') as unknown as Event);
	}
	openMenu('Local import');
	const [scope] = scopes;
	assert.equal(scope?.parent, parentScope);
	const escape = new testWindow.KeyboardEvent('keydown', { key: 'Escape', cancelable: true }) as unknown as KeyboardEvent;
	flushSync(() => { scope.keydown(escape); });
	await Promise.resolve();
	assert(escape.defaultPrevented);
	assert.equal(document.activeElement, trigger);
	assert.equal(scopes.size, 0);

	openMenu('Local import');
	flushSync(() => {
		outside.dispatchEvent(new testWindow.PointerEvent('pointerdown', { pointerType: 'mouse', bubbles: true }) as unknown as PointerEvent);
		outside.focus();
	});
	await Promise.resolve();
	assert.equal(items().length, 0);
	assert.equal(document.activeElement, outside);

	openMenu('Local import');
	flushSync(() => { void page?.beforeLeave(); });
	await Promise.resolve();
	assert.equal(items().length, 0);
	assert.notEqual(document.activeElement, trigger);
});
