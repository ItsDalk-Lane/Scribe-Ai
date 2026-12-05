import { tr } from './locales/translate';
import { Modal } from 'obsidian';
import type { App } from 'obsidian';
import { dialogClass } from '../ui/presentation';

export const imagePreviewLabel = () => tr('enlarge-image');

export function openImagePreview(app: App, source: string, label: string, trigger: HTMLElement, remote = false): () => void {
	const modal = new Modal(app).setTitle(label || tr('image-preview'));
	modal.modalEl.addClass('scribe-image-preview-modal');
	let opened = true;
	modal.onOpen = () => {
		modal.contentEl.addClass('scribe-ui');
		const layout = modal.contentEl.createDiv({ cls: dialogClass('layout') });
		const body = layout.createDiv({ cls: dialogClass('body') });
		const image = body.createEl('img', { attr: { alt: label, referrerpolicy: 'no-referrer' } });
		image.addEventListener('error', () => {
			image.remove();
			body.createEl('p', {
				text: tr('could-not-load-the-image-the-file-or-link'),
				attr: { role: 'status' },
			});
			if (remote) body.createEl('a', {
				text: tr('open-original-link'), href: source,
				attr: { target: '_blank', rel: 'noopener noreferrer' },
			});
		}, { once: true });
		image.src = source;
	};
	modal.onClose = () => {
		opened = false;
		modal.contentEl.empty();
		queueMicrotask(() => {
			if (trigger.isConnected) trigger.focus({ preventScroll: true });
		});
	};
	modal.open();
	return () => { if (opened) modal.close(); };
}
