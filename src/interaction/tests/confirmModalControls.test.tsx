import { dispatchInDom, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type ScribeAiPlugin from '../../main';
import type { App } from 'obsidian';

type HostButton = HTMLButtonElement & { clickResult?: Promise<void> };

void test('chat removal confirmation uses shared content and saves the checkbox choice only after confirmation', async t => {
	const host = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:confirm-modal-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:confirm-modal-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, { Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node });
				function append(parent, tag, { cls, text, type, attr } = {}) {
					const node = parent.ownerDocument.createElement(tag);
					if (cls) node.className = cls;
					if (text !== undefined) node.textContent = text;
					if (type) node.type = type;
					for (const [key, value] of Object.entries(attr ?? {})) node.setAttribute(key, value);
					node.createEl = (tag, options) => append(node, tag, options);
					node.createDiv = options => append(node, 'div', options);
					node.createSpan = options => append(node, 'span', options);
					node.setText = value => { node.textContent = value; };
					node.addClass = name => node.classList.add(name);
					return parent.appendChild(node);
				}
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = () => {};
				exports.Component = class {};
				exports.ItemView = class {};
				exports.PluginSettingTab = class {};
				exports.Modal = class {
					constructor(app) {
						this.parent = app.modalHost;
						const fragment = this.parent.ownerDocument.createDocumentFragment();
						this.shell = append(fragment, 'div', { attr: { role: 'dialog' } });
						this.titleEl = this.shell.createDiv({ cls: 'modal-title' });
						this.contentEl = this.shell.createDiv({ cls: 'modal-content' });
					}
					open() { this.parent.appendChild(this.shell); this.onOpen?.(); }
					close() { if (this.shell.isConnected) { this.shell.remove(); this.onClose?.(); } }
				};
				exports.ButtonComponent = class {
					constructor(parent) { this.buttonEl = parent.createEl('button', { type: 'button' }); }
					setButtonText(text) { this.buttonEl.setText(text); return this; }
					setClass(name) { this.buttonEl.addClass(name); return this; }
					setDisabled(disabled) { this.buttonEl.disabled = disabled; return this; }
					onClick(callback) {
						this.buttonEl.addEventListener('click', event => { this.buttonEl.clickResult = callback(event); });
						return this;
					}
				};
			`,
		} : next(url, context),
	});
	t.after(() => host.deregister());
	const { default: Chat } = await import('../App');
	const { confirmAction } = await import('../ConfirmModal');
	const doc = testWindow.document as unknown as Document;
	const hostView = renderInDom(t, <Button>History</Button>);
	const dialogs = within(hostView.container);
	const app = { modalHost: hostView.container } as unknown as App;
	const historyButton = hostView.getByRole<HTMLButtonElement>('button', { name: 'History' });
	const noop = () => {};
	const saveSettings = t.mock.fn(async () => {});
	let finishDelete = () => {};
	const pendingDelete = new Promise<void>(resolve => { finishDelete = resolve; });
	const onDelete = t.mock.fn((_id: string) => pendingDelete);
	const settings = { providerModels: {}, providerId: '', model: '', thinkingByModel: {}, confirmChatRemoval: true };
	const plugin = {
		services: {
			app, settings, orchestration: { sessions: {}, conversations: { chatTasks: { list: async () => [], subscribe: () => noop } } },
			communication: { models: {}, modelCatalog: { subscribeProtocols: () => noop } },
			localState: { restoreGoal: async () => ({}) }, tools: {},
		},
		subscribeSettings: () => noop, saveSettings,
	} as unknown as ScribeAiPlugin;
	const view = renderInDom(t, <Chat plugin={plugin}
		historyTrigger={{ button: historyButton, registerToggle: noop }}
		conversation={{ id: 'active', runs: [] }} conversations={[{ id: 'fixture', title: 'Fixture chat', updatedAt: 1 }]}
		mode="ask" onModeChange={noop} selected open initialError="" onNew={noop} onFork={noop} onActivity={noop}
		onArchive={async () => {}} onOpen={async () => {}} onRename={async () => true} onDelete={onDelete} onRefresh={async () => {}} />);
	const remove = view.getByRole('button', { name: 'Delete chat Fixture chat' });
	const openRemoval = () => {
		dispatchInDom(() => remove.click());
		return dialogs.getByRole('dialog');
	};
	const first = openRemoval();
	const cancel = within(first).getByRole('button', { name: 'Cancel' });
	const box = within(first).getByRole<HTMLInputElement>('checkbox', { name: 'Don’t ask again' });
	assert.equal(first.querySelector('.modal-title')?.textContent, 'Delete chat');
	const message = first.querySelector('.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body p');
	assert.ok(message, 'The host body uses the shared dialog layout');
	assert.equal(message.textContent,
		'Permanently delete “Fixture chat” and all of its messages? This cannot be undone. Its side chat will also close and any unsent side-chat draft will be lost.');
	assert.equal(first.querySelector('.scribe-ui-dialog-actions')?.children.length, 2);
	assert.equal(doc.activeElement, cancel);
	assert.ok(box.classList.contains('scribe-ui-checkbox'));
	assert.equal(box.dataset.shape, 'square');
	assert.equal(box.checked, false);
	box.labels?.[0]?.click();
	assert.equal(box.checked, true);
	assert.equal(settings.confirmChatRemoval, true);
	cancel.click();
	await new Promise<void>(resolve => testWindow.requestAnimationFrame(() => resolve()));
	assert.equal(dialogs.queryByRole('dialog'), null);
	assert.equal(doc.activeElement, remove);
	assert.equal(onDelete.mock.callCount(), 0);
	assert.equal(saveSettings.mock.callCount(), 0);

	const reopened = within(openRemoval());
	const nextBox = reopened.getByRole<HTMLInputElement>('checkbox', { name: 'Don’t ask again' });
	assert.equal(nextBox.checked, false);
	nextBox.click();
	const confirm = reopened.getByRole<HostButton>('button', { name: 'Delete chat' });
	assert.ok(confirm.classList.contains('mod-warning'));
	dispatchInDom(() => { confirm.click(); confirm.click(); });
	assert.equal(confirm.disabled, true);
	assert.equal(reopened.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled, false);
	assert.equal(settings.confirmChatRemoval, false);
	assert.equal(saveSettings.mock.callCount(), 1);
	assert.deepEqual(onDelete.mock.calls.map(call => call.arguments), [['fixture']]);
	assert.ok(dialogs.getByRole('dialog'));
	finishDelete();
	await confirm.clickResult;
	assert.equal(dialogs.queryByRole('dialog'), null);
	assert.equal(confirm.disabled, false);

	const failure = new Error('Fixture failure');
	const onClose = t.mock.fn();
	const close = confirmAction(app, { title: 'Other action', message: 'Other prompt', cancelText: 'Cancel', confirmText: 'Confirm',
		onConfirm: () => Promise.reject(failure), onClose });
	assert.equal(dialogs.queryByRole('checkbox'), null);
	const retry = dialogs.getByRole<HostButton>('button', { name: 'Confirm' });
	retry.click();
	assert.equal(retry.disabled, true);
	await assert.rejects(Promise.resolve(retry.clickResult), failure);
	assert.equal(retry.disabled, false);
	assert.equal(onClose.mock.callCount(), 0);
	assert.ok(retry.isConnected);
	close();
	assert.equal(onClose.mock.callCount(), 1);
	assert.equal(dialogs.queryByRole('dialog'), null);
});
