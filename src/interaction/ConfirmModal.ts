import { App, ButtonComponent, Modal } from 'obsidian';
import { createHostCheckbox, createHostDialogLayout } from '../ui/host/nativeControls';

export function confirmAction(
	app: App,
	options: {
		title: string;
		message: string;
		items?: { label: string; entries: readonly string[] };
		confirmText: string;
		cancelText: string;
		secondary?: { label: string; onClick: (document: Document) => Promise<void> };
		onConfirm: () => void | Promise<void>;
		onClose?: () => void;
		/** 可选勾选框；何时生效由调用方决定。 */
		checkbox?: { label: string; checked: boolean; onChange: (checked: boolean) => void | Promise<void> };
	},
) {
	const modal = new Modal(app);
	modal.titleEl.setText(options.title);
	modal.contentEl.addClass('scribe-confirm-modal');
	const { body, actions } = createHostDialogLayout(modal.contentEl);
	body.createEl('p', { text: options.message, cls: 'scribe-confirm-message' });
	let itemsList: HTMLUListElement | undefined;
	if (options.items?.entries.length) {
		itemsList = body.createEl('ul', { cls: 'scribe-confirm-items', attr: { 'aria-label': options.items.label, tabindex: '0' } });
		for (const text of options.items.entries) itemsList.createEl('li', { text });
	}
	if (options.checkbox) {
		const label = body.createEl('label', { cls: 'scribe-confirm-checkbox' });
		const box = createHostCheckbox(label);
		box.checked = options.checkbox.checked;
		label.createSpan({ text: options.checkbox.label });
		const { onChange } = options.checkbox;
		box.addEventListener('change', () => void onChange(box.checked));
	}
	const button = (text: string) => new ButtonComponent(actions).setButtonText(text);
	const cancel = button(options.cancelText).onClick(() => modal.close());
	const secondary = options.secondary && button(options.secondary.label).onClick(async () => {
		secondary?.setDisabled(true);
		confirm.setDisabled(true);
		try { await options.secondary!.onClick(modal.contentEl.ownerDocument); }
		finally { secondary?.setDisabled(false); confirm.setDisabled(false); }
	});
	const confirm = button(options.confirmText).setClass('mod-warning').onClick(async () => {
		confirm.setDisabled(true);
		secondary?.setDisabled(true);
		try {
			await options.onConfirm();
			modal.close();
		} finally {
			confirm.setDisabled(false);
			secondary?.setDisabled(false);
		}
	});
	modal.onOpen = () => {
		const focusCancel = () => cancel.buttonEl.focus({ preventScroll: true });
		focusCancel();
		// Obsidian can move focus to the first tabbable element after onOpen.
		const document = itemsList?.ownerDocument;
		document?.defaultView?.requestAnimationFrame(() => {
			if (document.activeElement === itemsList) focusCancel();
		});
	};
	if (options.onClose) modal.onClose = options.onClose;
	modal.open();
	return () => modal.close();
}
