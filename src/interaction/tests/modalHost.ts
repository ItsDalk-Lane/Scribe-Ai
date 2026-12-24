import { registerHooks } from 'node:module';
import type { TestContext } from 'node:test';

export function mockModalHost(t: TestContext) {
	const host = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:modal-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:modal-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					DOMParser: window.DOMParser, Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				function append(parent, tag, { cls, text, type, href, value, attr } = {}) {
					const node = parent.ownerDocument.createElement(tag);
					if (cls) node.className = cls;
					if (text !== undefined) node.textContent = text;
					if (type) node.type = type;
					if (value !== undefined) node.value = value;
					if (href !== undefined) node.setAttribute('href', href);
					for (const [key, value] of Object.entries(attr ?? {})) node.setAttribute(key, value);
					return parent.appendChild(node);
				}
				// 宿主的全局创建函数：产出尚未挂到页面上的元素。
				function detach(tag, { cls, text, attr } = {}) {
					const node = document.createElement(tag);
					if (cls) node.className = cls;
					if (text !== undefined) node.textContent = text;
					for (const [key, value] of Object.entries(attr ?? {})) node.setAttribute(key, value);
					return node;
				}
				const helpers = { createEl: (tag, options) => detach(tag, options), createDiv: options => detach('div', options),
					createSpan: options => detach('span', options) };
				Object.assign(global, helpers);
				Object.assign(window, helpers);
				Object.assign(window.HTMLElement.prototype, {
					createEl(tag, options) { return append(this, tag, options); },
					createSvg(tag, options) {
						const svg = this.ownerDocument.createElementNS('http://www.w3.org/2000/svg', tag);
						for (const [key, value] of Object.entries(options?.attr ?? {})) svg.setAttribute(key, value);
						return this.appendChild(svg);
					},
					createDiv(options) { return append(this, 'div', options); },
					createSpan(options) { return append(this, 'span', options); },
					setText(value) { this.textContent = value; },
					addClass(name) { this.classList.add(name); },
					hasClass(name) { return this.classList.contains(name); },
					setAttrs(attrs) {
						for (const [key, value] of Object.entries(attrs)) this.setAttribute(key, value);
					},
					toggleClass(name, force) { return this.classList.toggle(name, force); },
					empty() { this.replaceChildren(); },
					onWindowMigrated() { return () => {}; },
				});
				window.createFragment = function() {
					const fragment = this.document.createDocumentFragment();
					fragment.createEl = (tag, options) => append(fragment, tag, options);
					return fragment;
				};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, text) => {
					element.setAttribute('aria-label', text);
					if (text) element.dataset.testTooltip = text;
					else delete element.dataset.testTooltip;
				};
				exports.Notice = class {
					constructor(message, duration) {
						this.noticeEl = document.body.createDiv({ cls: 'notice', attr: { 'data-duration': duration ?? '' } });
						this.setMessage(message);
					}
					setMessage(message) { this.noticeEl.replaceChildren(message); return this; }
					hide() { this.noticeEl.remove(); }
				};
				exports.Menu = class {
					items = [];
					addItem(build) {
						const item = {
							setTitle(title) { this.title = title; return this; },
							setIcon() { return this; },
							setDisabled(disabled) { this.disabled = disabled; return this; },
							setChecked(checked) { this.checked = checked; return this; },
							onClick(select) { this.select = select; return this; },
						};
						build(item);
						this.items.push(item);
						return this;
					}
					showAtPosition(_position, ownerDocument) {
						this.container = ownerDocument.body.createDiv({ attr: { role: 'menu' } });
						for (const item of this.items) {
							const button = this.container.createEl('button', { text: item.title, attr: {
								role: item.checked === undefined ? 'menuitem' : 'menuitemcheckbox',
							} });
							if (item.checked !== undefined) button.setAttribute('aria-checked', String(item.checked));
							button.disabled = Boolean(item.disabled);
							button.addEventListener('click', () => { this.hide(); item.select?.(); });
						}
					}
					onHide(callback) { this.dismiss = callback; return this; }
					hide() { this.container?.remove(); this.dismiss?.(); }
				};
				exports.Scope = class {
					constructor(parent) { this.parent = parent; }
					register(_modifiers, _key, handler) { this.handle = handler; return handler; }
					unregister() { this.handle = undefined; }
				};
				exports.Component = class { load() {} unload() {} registerDomEvent() {} register() {} };
				exports.Plugin = class { constructor(app, manifest) { this.app = app; this.manifest = manifest; } };
				exports.MarkdownRenderer = { async render(_app, text, el) { el.textContent = text; } };
				exports.ItemView = class {
					constructor(leaf) { this.contentEl = leaf?.contentEl; }
				};
				exports.Platform = { isDesktopApp: true };
				exports.AbstractInputSuggest = class {
					constructor(_app, inputEl) { inputEl.suggest = this; }
				};
				exports.PluginSettingTab = class {
					constructor(app) { this.app = app; this.containerEl = app.settingsHost; }
					hide() {}
				};
				exports.Modal = class {
					constructor(app) {
						this.app = app;
						this.parent = app.modalHost;
						this.scope = new exports.Scope(app.scope);
						const fragment = this.parent.ownerDocument.createDocumentFragment();
						this.containerEl = this.modalEl = append(fragment, 'div', { cls: 'modal-container', attr: { role: 'dialog' } });
						this.titleEl = this.modalEl.createDiv({ cls: 'modal-title' });
						this.contentEl = this.modalEl.createDiv({ cls: 'modal-content' });
						this.modalEl.addEventListener('keydown', event => { if (event.key === 'Escape') this.close(); });
					}
					setTitle(title) { this.titleEl.setText(title); return this; }
					open() { this.parent.appendChild(this.modalEl); this.onOpen?.(); }
					close() { if (this.modalEl.isConnected) { this.modalEl.remove(); this.onClose?.(); } }
				};
					exports.ButtonComponent = class {
						constructor(parent) { this.buttonEl = parent.createEl('button', { type: 'button' }); }
						setButtonText(text) { this.buttonEl.setText(text); return this; }
						setClass(name) { this.buttonEl.addClass(name); return this; }
						setCta() { return this.setClass('mod-cta'); }
						setIcon() { return this; }
						setTooltip(text) { this.buttonEl.setAttribute('title', text); return this; }
						setDisabled(disabled) { this.buttonEl.disabled = disabled; return this; }
						onClick(callback) {
							this.buttonEl.addEventListener('click', event => { this.buttonEl.clickResult = callback(event); });
							return this;
						}
					};
					exports.ExtraButtonComponent = class {
						constructor(parent) { this.extraSettingsEl = parent.createEl('div', { cls: 'extra-setting-button' }); }
						setIcon() { return this; }
						setTooltip(text) { this.extraSettingsEl.setAttribute('aria-label', text); return this; }
						onClick(callback) { this.extraSettingsEl.addEventListener('click', callback); return this; }
					};
				exports.SecretComponent = class {
					constructor(_app, parent) { this.buttonEl = parent.createEl('button', { type: 'button' }); }
					setValue(value) { this.buttonEl.value = value; return this; }
					onChange(callback) {
						this.buttonEl.addEventListener('change', () => callback(this.buttonEl.value));
						return this;
					}
				};
				exports.ToggleComponent = class {
					constructor(parent) { this.toggleEl = parent.createEl('input', { type: 'checkbox' }); }
					setValue(value) { this.toggleEl.checked = value; return this; }
					setDisabled(disabled) { this.toggleEl.disabled = disabled; return this; }
					setTooltip(text) { exports.setTooltip(this.toggleEl, text); return this; }
					onChange(callback) {
						this.toggleEl.addEventListener('change', () => callback(this.toggleEl.checked));
						return this;
					}
				};
				exports.DropdownComponent = class {
					constructor(parent) { this.selectEl = parent.createEl('select'); }
					addOption(value, text) { this.selectEl.createEl('option', { text, attr: { value } }); return this; }
					setValue(value) { this.selectEl.value = value; return this; }
					getValue() { return this.selectEl.value; }
					setDisabled(disabled) { this.selectEl.disabled = disabled; return this; }
					onChange(callback) {
						this.selectEl.addEventListener('change', () => { this.selectEl.changeResult = callback(this.selectEl.value); });
						return this;
					}
				};
				exports.Setting = class {
					constructor(parent) {
						this.row = parent.createDiv({ cls: 'setting-item' });
						this.settingEl = this.row;
						const info = this.row.createDiv({ cls: 'setting-item-info' });
						this.nameEl = this.name = info.createDiv({ cls: 'setting-item-name' });
						this.descEl = this.desc = info.createDiv({ cls: 'setting-item-description' });
						this.controlEl = this.row.createDiv({ cls: 'setting-item-control' });
					}
					setName(text) { this.name.setText(text); return this; }
					setDesc(text) { this.desc.setText(text); return this; }
					setHeading() { return this; }
					addDropdown(build) { build(new exports.DropdownComponent(this.controlEl)); return this; }
					addSlider(build) {
						const input = this.controlEl.createEl('input', { type: 'range' });
						const slider = {
							setLimits(min, max, step) { input.min = String(min); input.max = String(max); input.step = String(step); return slider; },
							setValue(value) { input.value = String(value); return slider; },
							onChange(callback) { input.addEventListener('change', () => callback(Number(input.value))); return slider; }
						};
						build(slider);
						return this;
					}
					addText(build) { return this.addField('input', build); }
					addTextArea(build) { return this.addField('textarea', build); }
					addField(tag, build) {
						const inputEl = this.controlEl.createEl(tag);
						build({ inputEl,
							setValue(value) { inputEl.value = value; return this; },
							getValue() { return inputEl.value; },
							setPlaceholder(value) { inputEl.placeholder = value; return this; },
							setDisabled(value) { inputEl.disabled = value; return this; },
							onChange(callback) { inputEl.addEventListener('input', () => callback(inputEl.value)); return this; } });
						return this;
					}
					addToggle(build) {
						const inputEl = this.controlEl.createEl('input', { type: 'checkbox' });
						build({ setValue(value) { inputEl.checked = value; return this; },
							setDisabled(value) { inputEl.disabled = value; return this; },
							onChange(callback) { inputEl.addEventListener('change', () => { inputEl.changeResult = callback(inputEl.checked); }); return this; } });
						return this;
					}
					addColorPicker(build) {
						const inputEl = this.controlEl.createEl('input', { type: 'color' });
						build({ setValue(value) { inputEl.value = value; return this; },
							onChange(callback) { inputEl.addEventListener('input', () => { inputEl.changeResult = callback(inputEl.value); }); return this; } });
						return this;
					}
					addButton(build) { build(new exports.ButtonComponent(this.controlEl)); return this; }
					addExtraButton(build) { return this.addButton(build); }
				};
				exports.MarkdownRenderChild = class {
					constructor(containerEl) { this.containerEl = containerEl; }
					register(cleanup) { this.cleanup = cleanup; }
				};
				exports.editorInfoField = {};
			`,
		} : next(url, context),
	});
	t.after(() => host.deregister());
}
